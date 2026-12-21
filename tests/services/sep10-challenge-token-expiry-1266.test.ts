import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import jwt from "jsonwebtoken";
import {
  BASE_FEE,
  Keypair,
  Networks,
  Operation,
  Transaction,
  TransactionBuilder,
  WebAuth,
} from "@stellar/stellar-sdk";

vi.mock("../../src/db", () => ({
  prisma: {},
}));

import { config } from "../../src/config";
import { AppError, ErrorCode } from "../../src/errors";
import { CLOCK_SKEW_TOLERANCE_SECONDS } from "../../src/lib/time-bounds";
import * as auditModule from "../../src/services/audit";
import { AuditAction } from "../../src/services/audit-actions";
import {
  authenticateChallenge,
  buildChallenge,
  CHALLENGE_VALIDITY_SECONDS,
  extractHomeDomain,
  serverKeypair,
  validateChallengeHomeDomain,
  validateChallengeTimeBounds,
} from "../../src/services/sep10";
import { inspectTokenExpiry, signToken, verifyToken } from "../../src/services/jwt";
import { stellar } from "../../src/services/stellar";

function buildCustomChallengeTx(opts: {
  clientKeypair: Keypair;
  homeDomain: string;
  webAuthDomain?: string;
  networkPassphrase?: string;
  minTime: number;
  maxTime: number;
  opNameOverride?: string;
}): Transaction {
  const server = serverKeypair();
  const networkPassphrase = opts.networkPassphrase ?? config.networkPassphrase;
  const nonce = Buffer.alloc(48, 0xab).toString("base64");
  const tx = new TransactionBuilder(
    {
      accountId: () => server.publicKey(),
      sequenceNumber: () => "-1",
      incrementSequenceNumber: () => undefined,
    } as never,
    {
      fee: String(Number(BASE_FEE) * 2),
      networkPassphrase,
      timebounds: { minTime: opts.minTime, maxTime: opts.maxTime },
    }
  )
    .addOperation(
      Operation.manageData({
        source: opts.clientKeypair.publicKey(),
        name: opts.opNameOverride ?? `${opts.homeDomain} auth`,
        value: nonce,
      })
    )
    .addOperation(
      Operation.manageData({
        source: server.publicKey(),
        name: "web_auth_domain",
        value: opts.webAuthDomain ?? config.WEB_AUTH_DOMAIN,
      })
    )
    .build();

  tx.sign(server);
  tx.sign(opts.clientKeypair);
  return tx;
}

describe("SEP-10 challenge validation and token expiry handling (#1266)", () => {
  let auditSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    auditSpy = vi.spyOn(auditModule, "audit").mockResolvedValue(undefined);
    vi.spyOn(stellar, "loadAccount").mockResolvedValue({
      exists: false,
      signers: [],
      thresholds: { low: 0, med: 0, high: 0 },
    } as never);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("SEP-10 home domain and time-bounds validation", () => {
    it("authenticates a freshly issued and properly signed challenge", async () => {
      const client = Keypair.random();
      const { transaction, networkPassphrase } = buildChallenge(client.publicKey());
      const tx = new Transaction(transaction, networkPassphrase);
      tx.sign(client);

      const result = await authenticateChallenge(tx.toXDR());
      expect(result.account).toBe(client.publicKey());
      expect(result.challengeHash).toMatch(/^[a-f0-9]{64}$/);
    });

    it("rejects empty or whitespace-padded home domains in extractHomeDomain", () => {
      const client = Keypair.random();
      const now = Math.floor(Date.now() / 1000);

      const emptyDomainTx = buildCustomChallengeTx({
        clientKeypair: client,
        homeDomain: "",
        minTime: now - 5,
        maxTime: now + CHALLENGE_VALIDITY_SECONDS,
        opNameOverride: " auth",
      });
      expect(extractHomeDomain(emptyDomainTx)).toBeNull();

      const paddedDomainTx = buildCustomChallengeTx({
        clientKeypair: client,
        homeDomain: config.SEP10_HOME_DOMAIN,
        minTime: now - 5,
        maxTime: now + CHALLENGE_VALIDITY_SECONDS,
        opNameOverride: ` ${config.SEP10_HOME_DOMAIN} auth`,
      });
      expect(extractHomeDomain(paddedDomainTx)).toBeNull();
    });

    it("rejects mismatched home domain with HOME_DOMAIN_MISMATCH and writes an audit event", async () => {
      const client = Keypair.random();
      const now = Math.floor(Date.now() / 1000);
      const wrongDomain = "evil.example.org";
      const tx = buildCustomChallengeTx({
        clientKeypair: client,
        homeDomain: wrongDomain,
        minTime: now - 5,
        maxTime: now + CHALLENGE_VALIDITY_SECONDS,
      });

      await expect(authenticateChallenge(tx.toXDR())).rejects.toMatchObject({
        status: 401,
        code: ErrorCode.HOME_DOMAIN_MISMATCH,
      });

      expect(auditSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          action: AuditAction.AUTH_CHALLENGE_REJECTED,
          entityType: "auth_challenge",
          entityId: client.publicKey(),
          outcome: "failure",
          metadata: expect.objectContaining({
            reason: "home_domain_mismatch",
            expectedHomeDomain: config.SEP10_HOME_DOMAIN,
            receivedHomeDomain: wrongDomain,
          }),
        })
      );
    });

    it("rejects validateChallengeHomeDomain when expectedDomain is empty", () => {
      const client = Keypair.random();
      const now = Math.floor(Date.now() / 1000);
      const tx = buildCustomChallengeTx({
        clientKeypair: client,
        homeDomain: config.SEP10_HOME_DOMAIN,
        minTime: now - 5,
        maxTime: now + CHALLENGE_VALIDITY_SECONDS,
      });

      expect(() => validateChallengeHomeDomain(tx, "", client.publicKey())).toThrow(AppError);
    });

    it("rejects unbounded minTime === 0 in validateChallengeTimeBounds", () => {
      const now = new Date("2026-12-20T08:00:00Z");
      const nowSec = Math.floor(now.getTime() / 1000);

      expect(() =>
        validateChallengeTimeBounds(
          { minTime: 0, maxTime: nowSec + CHALLENGE_VALIDITY_SECONDS },
          now
        )
      ).toThrowError(
        expect.objectContaining({
          status: 401,
          code: ErrorCode.INVALID_CHALLENGE,
        })
      );
    });

    it("rejects expired, not-yet-valid, and over-long windows with explicit codes and audit logs", () => {
      const now = new Date("2026-12-20T08:00:00Z");
      const nowSec = Math.floor(now.getTime() / 1000);
      const account = Keypair.random().publicKey();

      expect(() =>
        validateChallengeTimeBounds(
          {
            minTime: nowSec - CHALLENGE_VALIDITY_SECONDS - 100,
            maxTime: nowSec - CLOCK_SKEW_TOLERANCE_SECONDS - 1,
          },
          now,
          account
        )
      ).toThrowError(expect.objectContaining({ code: ErrorCode.CHALLENGE_EXPIRED }));

      expect(() =>
        validateChallengeTimeBounds(
          {
            minTime: nowSec + CLOCK_SKEW_TOLERANCE_SECONDS + 10,
            maxTime: nowSec + CLOCK_SKEW_TOLERANCE_SECONDS + 100,
          },
          now,
          account
        )
      ).toThrowError(expect.objectContaining({ code: ErrorCode.CHALLENGE_NOT_YET_VALID }));

      expect(auditSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          action: AuditAction.AUTH_CHALLENGE_REJECTED,
          entityId: account,
          outcome: "failure",
          metadata: { reason: "not_yet_valid" },
        })
      );

      expect(() =>
        validateChallengeTimeBounds(
          {
            minTime: nowSec - 5,
            maxTime: nowSec + CHALLENGE_VALIDITY_SECONDS + CLOCK_SKEW_TOLERANCE_SECONDS + 60,
          },
          now,
          account
        )
      ).toThrowError(expect.objectContaining({ code: ErrorCode.CHALLENGE_WINDOW_TOO_LONG }));

      expect(auditSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          action: AuditAction.AUTH_CHALLENGE_REJECTED,
          entityId: account,
          outcome: "failure",
          metadata: { reason: "window_too_long" },
        })
      );
    });

    it("rejects a challenge signed for another Stellar network and logs network_mismatch", async () => {
      const client = Keypair.random();
      const otherNetwork =
        config.networkPassphrase === Networks.PUBLIC ? Networks.TESTNET : Networks.PUBLIC;
      const xdr = WebAuth.buildChallengeTx(
        serverKeypair(),
        client.publicKey(),
        config.SEP10_HOME_DOMAIN,
        CHALLENGE_VALIDITY_SECONDS,
        otherNetwork,
        config.WEB_AUTH_DOMAIN
      );
      const tx = new Transaction(xdr, otherNetwork);
      tx.sign(client);

      await expect(authenticateChallenge(tx.toXDR())).rejects.toMatchObject({
        status: 401,
        code: ErrorCode.NETWORK_MISMATCH,
      });

      expect(auditSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          action: AuditAction.AUTH_CHALLENGE_REJECTED,
          entityId: client.publicKey(),
          outcome: "failure",
          metadata: { reason: "network_mismatch" },
        })
      );
    });

    it("rejects replayed challenges and writes a challenge_replayed audit event", async () => {
      const client = Keypair.random();
      const { transaction, networkPassphrase } = buildChallenge(client.publicKey());
      const tx = new Transaction(transaction, networkPassphrase);
      tx.sign(client);
      const signedXdr = tx.toXDR();

      await expect(authenticateChallenge(signedXdr)).resolves.toMatchObject({
        account: client.publicKey(),
      });

      await expect(authenticateChallenge(signedXdr)).rejects.toMatchObject({
        status: 401,
        code: ErrorCode.INVALID_CHALLENGE,
      });

      expect(auditSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          action: AuditAction.AUTH_CHALLENGE_REJECTED,
          entityId: client.publicKey(),
          outcome: "failure",
          metadata: { reason: "challenge_replayed" },
        })
      );
    });
  });

  describe("JWT token expiry handling", () => {
    it("inspects expiry metadata for a valid token and detects near-expiry window", () => {
      const user = {
        id: "usr_sep10_1266",
        stellarPublicKey: Keypair.random().publicKey(),
      };
      const token = signToken(user, { jwtid: "challenge-hash-1266" });
      const decoded = jwt.decode(token) as { iat: number; exp: number };

      const freshNow = new Date(decoded.iat * 1000);
      const freshStatus = inspectTokenExpiry(token, freshNow);
      expect(freshStatus.user).toEqual(user);
      expect(freshStatus.expiresAt.getTime()).toBe(decoded.exp * 1000);
      expect(freshStatus.remainingSeconds).toBe(decoded.exp - decoded.iat);
      expect(freshStatus.isNearExpiry).toBe(false);

      const nearExpiryNow = new Date((decoded.exp - (freshStatus.marginSeconds + 5)) * 1000);
      const nearStatus = inspectTokenExpiry(token, nearExpiryNow);
      expect(nearStatus.isNearExpiry).toBe(true);

      const insideMarginNow = new Date((decoded.exp - Math.max(1, freshStatus.marginSeconds - 1)) * 1000);
      expect(() => verifyToken(token, insideMarginNow)).toThrowError(
        expect.objectContaining({
          status: 401,
          code: ErrorCode.TOKEN_EXPIRED,
        })
      );
    });

    it("rejects tokens with inverted lifetime (exp <= iat) as INVALID_TOKEN", () => {
      const nowSec = Math.floor(Date.now() / 1000);
      const invertedToken = jwt.sign(
        {
          sub: "usr_inverted",
          pk: Keypair.random().publicKey(),
          iat: nowSec + 4,
          exp: nowSec + 2,
        },
        config.JWT_SECRET,
        {
          algorithm: "HS256",
          issuer: config.JWT_ISSUER,
          audience: config.JWT_AUDIENCE,
        }
      );

      expect(() => verifyToken(invertedToken, new Date(nowSec * 1000))).toThrowError(
        expect.objectContaining({
          status: 401,
          code: ErrorCode.INVALID_TOKEN,
        })
      );
    });
  });
});
