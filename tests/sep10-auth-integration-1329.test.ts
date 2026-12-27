/**
 * Issue #1329 — End-to-end integration test suite for SEP-10 authentication
 * challenge generation, client signing simulation, verification, and JWT
 * session issuance.
 *
 * Runs completely offline (Prisma and Horizon calls are mocked) while
 * exercising the real Fastify application, Zod validation hooks, SEP-10
 * service, `@stellar/stellar-sdk` WebAuth primitives, and JWT middleware.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { randomBytes } from "node:crypto";
import jwt from "jsonwebtoken";
import {
  Account,
  BASE_FEE,
  Keypair,
  Memo,
  MemoNone,
  Networks,
  Operation,
  Transaction,
  TransactionBuilder,
  WebAuth,
} from "@stellar/stellar-sdk";

const mocks = vi.hoisted(() => ({
  prisma: {
    user: {
      upsert: vi.fn(),
      findUnique: vi.fn(),
    },
    auditLog: {
      create: vi.fn(async () => ({})),
    },
  },
}));

vi.mock("../src/db", () => ({ prisma: mocks.prisma }));

vi.mock("../src/services/stellar", async (importActual) => {
  const actual = await importActual<typeof import("../src/services/stellar")>();
  return {
    ...actual,
    stellar: {
      ...actual.stellar,
      loadAccount: vi.fn(async () => ({
        exists: false,
        sequence: "0",
        balances: [],
        signers: [],
        thresholds: { low: 0, med: 0, high: 0 },
      })),
    },
  };
});

vi.mock("../src/services/refresh-token", async (importActual) => {
  const actual = await importActual<typeof import("../src/services/refresh-token")>();
  return {
    ...actual,
    issueRefreshToken: vi.fn(async () => ({
      token: "rt_sep10_1329_integration",
      expiresAt: new Date("2026-12-31T00:00:00.000Z"),
    })),
  };
});

import Fastify, { type FastifyInstance } from "fastify";
import { buildApp } from "../src/app";
import { config } from "../src/config";
import { verifyToken } from "../src/plugins/auth";
import errorHandlerPlugin from "../src/plugins/error-handler";
import sep10Routes from "../src/routes/sep10";
import { CHALLENGE_VALIDITY_SECONDS, serverKeypair } from "../src/services/sep10";
import { stellar } from "../src/services/stellar";

let app: Awaited<ReturnType<typeof buildApp>>;
let sep10App: FastifyInstance;

function makeUserRecord(publicKey: string) {
  return {
    id: `usr_${publicKey.slice(0, 8)}`,
    stellarPublicKey: publicKey,
    displayName: `${publicKey.slice(0, 4)}…${publicKey.slice(-4)}`,
    avatarUrl: null,
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
  };
}

function signXdr(xdr: string, ...signers: Keypair[]): string {
  const tx = new Transaction(xdr, config.networkPassphrase);
  for (const signer of signers) {
    tx.sign(signer);
  }
  return tx.toXDR();
}

function buildCustomChallenge(params: {
  client: Keypair;
  server?: Keypair;
  minTime: number;
  maxTime: number;
  networkPassphrase?: string;
  homeDomain?: string;
  webAuthDomain?: string;
  sequence?: string;
  memoText?: string;
  signWithServer?: boolean;
  signWithClient?: boolean;
}): string {
  const server = params.server ?? serverKeypair();
  const networkPassphrase = params.networkPassphrase ?? config.networkPassphrase;
  const homeDomain = params.homeDomain ?? config.SEP10_HOME_DOMAIN;
  const webAuthDomain = params.webAuthDomain ?? config.WEB_AUTH_DOMAIN;

  const builder = new TransactionBuilder(
    new Account(server.publicKey(), params.sequence ?? "-1"),
    {
      fee: BASE_FEE,
      networkPassphrase,
      timebounds: { minTime: params.minTime, maxTime: params.maxTime },
    }
  )
    .addOperation(
      Operation.manageData({
        name: `${homeDomain} auth`,
        value: randomBytes(48).toString("base64"),
        source: params.client.publicKey(),
      })
    )
    .addOperation(
      Operation.manageData({
        name: "web_auth_domain",
        value: webAuthDomain,
        source: server.publicKey(),
      })
    );

  if (params.memoText) {
    builder.addMemo(Memo.text(params.memoText));
  }

  const tx = builder.build();
  if (params.signWithServer !== false) {
    tx.sign(server);
  }
  if (params.signWithClient !== false) {
    tx.sign(params.client);
  }
  return tx.toXDR();
}

beforeAll(async () => {
  app = await buildApp({ rateLimit: "off" });
  sep10App = Fastify({ logger: false });
  await sep10App.register(errorHandlerPlugin);
  await sep10App.register(sep10Routes);
  await sep10App.ready();
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.prisma.user.upsert.mockImplementation(async ({ where }) =>
    makeUserRecord(where.stellarPublicKey)
  );
  mocks.prisma.user.findUnique.mockImplementation(async ({ where }) => {
    if (!where?.id) return null;
    return {
      id: where.id,
      stellarPublicKey: "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
      displayName: "SEP-10 User",
      avatarUrl: null,
      createdAt: new Date("2026-01-01T00:00:00.000Z"),
    };
  });
});

afterAll(async () => {
  await app?.close();
  await sep10App?.close();
});

describe("SEP-10 authentication integration suite (#1329)", () => {
  describe("End-to-end challenge generation, signing, verification, and session access", () => {
    it("completes the full /auth/challenge -> sign -> /auth/verify -> /me lifecycle with jti bound to challenge hash", async () => {
      const client = Keypair.random();
      const userRecord = makeUserRecord(client.publicKey());
      mocks.prisma.user.upsert.mockResolvedValueOnce(userRecord);
      mocks.prisma.user.findUnique.mockResolvedValueOnce(userRecord);

      // 1. Request challenge
      const challengeRes = await app.inject({
        method: "POST",
        url: "/auth/challenge",
        payload: { account: client.publicKey() },
      });

      expect(challengeRes.statusCode).toBe(200);
      const challengeBody = challengeRes.json();
      expect(challengeBody.networkPassphrase).toBe(config.networkPassphrase);

      const unsignedTx = new Transaction(
        challengeBody.transaction,
        config.networkPassphrase
      );
      expect(unsignedTx.source).toBe(serverKeypair().publicKey());
      expect(String(unsignedTx.sequence)).toBe("0");
      expect(unsignedTx.memo.type).toBe(MemoNone);
      expect(unsignedTx.operations).toHaveLength(2);
      expect(
        WebAuth.verifyTxSignedBy(unsignedTx, serverKeypair().publicKey())
      ).toBe(true);

      const bounds = unsignedTx.timeBounds!;
      expect(Number(bounds.maxTime) - Number(bounds.minTime)).toBeLessThanOrEqual(
        CHALLENGE_VALIDITY_SECONDS
      );

      // 2. Client signs challenge and submits to /auth/verify
      const signedXdr = signXdr(challengeBody.transaction, client);
      const expectedChallengeHash = new Transaction(
        signedXdr,
        config.networkPassphrase
      )
        .hash()
        .toString("hex");

      const verifyRes = await app.inject({
        method: "POST",
        url: "/auth/verify",
        payload: {
          transaction: signedXdr,
          home_domain: config.SEP10_HOME_DOMAIN,
        },
      });

      expect(verifyRes.statusCode).toBe(200);
      const verifyBody = verifyRes.json();
      expect(verifyBody.refreshToken).toBe("rt_sep10_1329_integration");
      expect(verifyBody.user.stellarPublicKey).toBe(client.publicKey());
      expect(verifyToken(verifyBody.token)).toEqual({
        id: userRecord.id,
        stellarPublicKey: client.publicKey(),
      });

      const decodedJwt = jwt.decode(verifyBody.token) as jwt.JwtPayload;
      expect(decodedJwt.jti).toBe(expectedChallengeHash);

      // 3. Access protected /me route using issued JWT
      const meRes = await app.inject({
        method: "GET",
        url: "/me",
        headers: {
          authorization: `Bearer ${verifyBody.token}`,
        },
      });

      expect(meRes.statusCode).toBe(200);
      expect(meRes.json().user).toMatchObject({
        id: userRecord.id,
        stellarPublicKey: client.publicKey(),
      });
    });

    it("supports challenge generation and verification across dedicated /sep10 GET and POST routes", async () => {
      const clientA = Keypair.random();
      const getChallengeRes = await sep10App.inject({
        method: "GET",
        url: `/sep10/challenge?account=${clientA.publicKey()}`,
      });
      expect(getChallengeRes.statusCode).toBe(200);
      const signedA = signXdr(getChallengeRes.json().transaction, clientA);

      const verifyARes = await sep10App.inject({
        method: "POST",
        url: "/sep10/verify",
        payload: { transaction: signedA },
      });
      expect(verifyARes.statusCode).toBe(200);
      expect(verifyARes.json()).toMatchObject({
        account: clientA.publicKey(),
        challengeHash: expect.stringMatching(/^[0-9a-f]{64}$/),
      });

      const clientB = Keypair.random();
      const postChallengeRes = await sep10App.inject({
        method: "POST",
        url: "/sep10/challenge",
        payload: { account: clientB.publicKey() },
      });
      expect(postChallengeRes.statusCode).toBe(200);
      const signedB = signXdr(postChallengeRes.json().transaction, clientB);

      const verifyBRes = await sep10App.inject({
        method: "POST",
        url: "/sep10/verify",
        payload: { transaction: signedB },
      });
      expect(verifyBRes.statusCode).toBe(200);
      expect(verifyBRes.json().account).toBe(clientB.publicKey());
    });

    it("supports versioned /api/v1/auth/challenge and /api/v1/auth/verify routes", async () => {
      const client = Keypair.random();
      const challengeRes = await app.inject({
        method: "POST",
        url: "/api/v1/auth/challenge",
        payload: { account: client.publicKey() },
      });
      expect(challengeRes.statusCode).toBe(200);

      const signed = signXdr(challengeRes.json().transaction, client);
      const verifyRes = await app.inject({
        method: "POST",
        url: "/api/v1/auth/verify",
        payload: { transaction: signed },
      });
      expect(verifyRes.statusCode).toBe(200);
      expect(verifyRes.json().user.stellarPublicKey).toBe(client.publicKey());
    });
  });

  describe("Request schema validation", () => {
    it("rejects invalid Stellar public keys on /auth/challenge and /sep10/challenge", async () => {
      const authRes = await app.inject({
        method: "POST",
        url: "/auth/challenge",
        payload: { account: "NOT_A_STELLAR_KEY" },
      });
      expect(authRes.statusCode).toBe(400);
      expect(authRes.json().code).toBe("VALIDATION_ERROR");

      const sep10Res = await sep10App.inject({
        method: "GET",
        url: "/sep10/challenge?account=INVALID",
      });
      expect(sep10Res.statusCode).toBe(400);
      expect(sep10Res.json().code).toBe("VALIDATION_ERROR");
    });

    it("rejects non-canonical base64 XDR and unsupported client_domain claims on /auth/verify", async () => {
      const malformedRes = await app.inject({
        method: "POST",
        url: "/auth/verify",
        payload: { transaction: "!!!not-base64!!!" },
      });
      expect(malformedRes.statusCode).toBe(400);
      expect(malformedRes.json().code).toBe("VALIDATION_ERROR");

      const client = Keypair.random();
      const challenge = await app.inject({
        method: "POST",
        url: "/auth/challenge",
        payload: { account: client.publicKey() },
      });
      const signed = signXdr(challenge.json().transaction, client);

      const clientDomainRes = await app.inject({
        method: "POST",
        url: "/auth/verify",
        payload: {
          transaction: signed,
          client_domain: "wallet.example.com",
        },
      });
      expect(clientDomainRes.statusCode).toBe(400);
      expect(mocks.prisma.user.upsert).not.toHaveBeenCalled();
    });
  });

  describe("Time-bound and expiration enforcement", () => {
    it("rejects an expired challenge with 401 CHALLENGE_EXPIRED", async () => {
      const client = Keypair.random();
      const now = Math.floor(Date.now() / 1000);
      const expiredXdr = buildCustomChallenge({
        client,
        minTime: now - 600,
        maxTime: now - 120,
      });

      const res = await app.inject({
        method: "POST",
        url: "/auth/verify",
        payload: { transaction: expiredXdr },
      });

      expect(res.statusCode).toBe(401);
      expect(res.json().code).toBe("CHALLENGE_EXPIRED");
      expect(mocks.prisma.user.upsert).not.toHaveBeenCalled();
    });

    it("rejects a not-yet-valid challenge with 401 CHALLENGE_NOT_YET_VALID", async () => {
      const client = Keypair.random();
      const now = Math.floor(Date.now() / 1000);
      const futureXdr = buildCustomChallenge({
        client,
        minTime: now + 180,
        maxTime: now + 480,
      });

      const res = await app.inject({
        method: "POST",
        url: "/auth/verify",
        payload: { transaction: futureXdr },
      });

      expect(res.statusCode).toBe(401);
      expect(res.json().code).toBe("CHALLENGE_NOT_YET_VALID");
      expect(mocks.prisma.user.upsert).not.toHaveBeenCalled();
    });

    it("rejects a challenge whose validity window exceeds server policy with 401 CHALLENGE_WINDOW_TOO_LONG", async () => {
      const client = Keypair.random();
      const now = Math.floor(Date.now() / 1000);
      const longWindowXdr = buildCustomChallenge({
        client,
        minTime: now,
        maxTime: now + CHALLENGE_VALIDITY_SECONDS + 900,
      });

      const res = await app.inject({
        method: "POST",
        url: "/auth/verify",
        payload: { transaction: longWindowXdr },
      });

      expect(res.statusCode).toBe(401);
      expect(res.json().code).toBe("CHALLENGE_WINDOW_TOO_LONG");
      expect(mocks.prisma.user.upsert).not.toHaveBeenCalled();
    });
  });

  describe("Signature, network, domain, and envelope tamper resistance", () => {
    it("rejects wrong-key and unsigned challenges with INVALID_SIGNATURE without burning the challenge", async () => {
      const client = Keypair.random();
      const wrongSigner = Keypair.random();
      const challengeRes = await app.inject({
        method: "POST",
        url: "/auth/challenge",
        payload: { account: client.publicKey() },
      });
      const unsignedXdr = challengeRes.json().transaction as string;

      // Unsigned (server signature only)
      const unsignedVerify = await app.inject({
        method: "POST",
        url: "/auth/verify",
        payload: { transaction: unsignedXdr },
      });
      expect(unsignedVerify.statusCode).toBe(401);
      expect(unsignedVerify.json().code).toBe("INVALID_SIGNATURE");

      // Signed by attacker key
      const wrongVerify = await app.inject({
        method: "POST",
        url: "/auth/verify",
        payload: { transaction: signXdr(unsignedXdr, wrongSigner) },
      });
      expect(wrongVerify.statusCode).toBe(401);
      expect(wrongVerify.json().code).toBe("INVALID_SIGNATURE");

      // Legitimate client can still redeem the untouched challenge once
      const validVerify = await app.inject({
        method: "POST",
        url: "/auth/verify",
        payload: { transaction: signXdr(unsignedXdr, client) },
      });
      expect(validVerify.statusCode).toBe(200);
      expect(validVerify.json().user.stellarPublicKey).toBe(client.publicKey());
    });

    it("rejects a challenge signed by an unknown server key with opaque INVALID_CHALLENGE", async () => {
      const client = Keypair.random();
      const rogueServer = Keypair.random();
      const now = Math.floor(Date.now() / 1000);
      const forgedXdr = buildCustomChallenge({
        client,
        server: rogueServer,
        minTime: now,
        maxTime: now + 300,
      });

      const res = await app.inject({
        method: "POST",
        url: "/auth/verify",
        payload: { transaction: forgedXdr },
      });

      expect(res.statusCode).toBe(401);
      expect(res.json().code).toBe("INVALID_CHALLENGE");
    });

    it("rejects a challenge signed for an incorrect Stellar network passphrase with NETWORK_MISMATCH", async () => {
      const client = Keypair.random();
      const wrongNetwork =
        config.networkPassphrase === Networks.TESTNET
          ? Networks.PUBLIC
          : Networks.TESTNET;
      const now = Math.floor(Date.now() / 1000);
      const wrongNetworkXdr = buildCustomChallenge({
        client,
        minTime: now,
        maxTime: now + 300,
        networkPassphrase: wrongNetwork,
      });

      const res = await app.inject({
        method: "POST",
        url: "/auth/verify",
        payload: { transaction: wrongNetworkXdr },
      });

      expect(res.statusCode).toBe(401);
      expect(res.json().code).toBe("NETWORK_MISMATCH");
    });

    it("rejects a challenge for a mismatched home domain or web_auth_domain", async () => {
      const client = Keypair.random();
      const now = Math.floor(Date.now() / 1000);

      const wrongHomeDomainXdr = buildCustomChallenge({
        client,
        minTime: now,
        maxTime: now + 300,
        homeDomain: "evil.example.com",
      });
      const homeRes = await app.inject({
        method: "POST",
        url: "/auth/verify",
        payload: { transaction: wrongHomeDomainXdr },
      });
      expect(homeRes.statusCode).toBe(401);
      expect(homeRes.json().code).toBe("HOME_DOMAIN_MISMATCH");

      const wrongWebAuthXdr = buildCustomChallenge({
        client,
        minTime: now,
        maxTime: now + 300,
        webAuthDomain: "phishing.example.com",
      });
      const webAuthRes = await app.inject({
        method: "POST",
        url: "/auth/verify",
        payload: { transaction: wrongWebAuthXdr },
      });
      expect(webAuthRes.statusCode).toBe(401);
      expect(webAuthRes.json().code).toBe("INVALID_CHALLENGE");
    });

    it("rejects structurally invalid envelopes carrying a memo or non-zero sequence number", async () => {
      const client = Keypair.random();
      const now = Math.floor(Date.now() / 1000);

      const memoXdr = buildCustomChallenge({
        client,
        minTime: now,
        maxTime: now + 300,
        memoText: "unexpected-memo",
      });
      const memoRes = await app.inject({
        method: "POST",
        url: "/auth/verify",
        payload: { transaction: memoXdr },
      });
      expect(memoRes.statusCode).toBe(401);
      expect(memoRes.json().code).toBe("INVALID_CHALLENGE");

      const nonZeroSeqXdr = buildCustomChallenge({
        client,
        minTime: now,
        maxTime: now + 300,
        sequence: "41",
      });
      const seqRes = await app.inject({
        method: "POST",
        url: "/auth/verify",
        payload: { transaction: nonZeroSeqXdr },
      });
      expect(seqRes.statusCode).toBe(401);
      expect(seqRes.json().code).toBe("INVALID_CHALLENGE");
    });
  });

  describe("Funded multisig accounts, upstream resilience, and replay protection", () => {
    it("enforces medium threshold for funded multisig accounts", async () => {
      const account = Keypair.random();
      const signerA = Keypair.random();
      const signerB = Keypair.random();
      const multisigAccount = {
        exists: true,
        sequence: "10",
        balances: [],
        signers: [
          { key: signerA.publicKey(), weight: 1 },
          { key: signerB.publicKey(), weight: 1 },
        ],
        thresholds: { low: 1, med: 2, high: 2 },
      };

      const challengeRes = await app.inject({
        method: "POST",
        url: "/auth/challenge",
        payload: { account: account.publicKey() },
      });
      const unsignedXdr = challengeRes.json().transaction as string;

      vi.mocked(stellar.loadAccount).mockResolvedValueOnce(multisigAccount);
      const partialRes = await app.inject({
        method: "POST",
        url: "/auth/verify",
        payload: { transaction: signXdr(unsignedXdr, signerA) },
      });
      expect(partialRes.statusCode).toBe(401);
      expect(partialRes.json().code).toBe("INVALID_SIGNATURE");

      vi.mocked(stellar.loadAccount).mockResolvedValueOnce(multisigAccount);
      const fullRes = await app.inject({
        method: "POST",
        url: "/auth/verify",
        payload: { transaction: signXdr(unsignedXdr, signerA, signerB) },
      });
      expect(fullRes.statusCode).toBe(200);
      expect(fullRes.json().user.stellarPublicKey).toBe(account.publicKey());
    });

    it("fails closed with 502 UPSTREAM_ERROR when Horizon signer lookup is unavailable", async () => {
      const client = Keypair.random();
      const challengeRes = await app.inject({
        method: "POST",
        url: "/auth/challenge",
        payload: { account: client.publicKey() },
      });
      const signedXdr = signXdr(challengeRes.json().transaction, client);

      vi.mocked(stellar.loadAccount).mockRejectedValueOnce(
        new Error("Horizon timeout")
      );

      const res = await app.inject({
        method: "POST",
        url: "/auth/verify",
        payload: { transaction: signedXdr },
      });

      expect(res.statusCode).toBe(502);
      expect(res.json().code).toBe("UPSTREAM_ERROR");
      expect(mocks.prisma.user.upsert).not.toHaveBeenCalled();
    });

    it("allows only one winner when the same signed challenge is submitted concurrently", async () => {
      const client = Keypair.random();
      const challengeRes = await app.inject({
        method: "POST",
        url: "/auth/challenge",
        payload: { account: client.publicKey() },
      });
      const signedXdr = signXdr(challengeRes.json().transaction, client);

      const [first, second] = await Promise.all([
        app.inject({
          method: "POST",
          url: "/auth/verify",
          payload: { transaction: signedXdr },
        }),
        app.inject({
          method: "POST",
          url: "/auth/verify",
          payload: { transaction: signedXdr },
        }),
      ]);

      const statuses = [first.statusCode, second.statusCode].sort();
      expect(statuses).toEqual([200, 401]);

      const rejected = first.statusCode === 401 ? first : second;
      expect(rejected.json().code).toBe("INVALID_CHALLENGE");
      expect(mocks.prisma.user.upsert).toHaveBeenCalledTimes(1);
    });
  });
});
