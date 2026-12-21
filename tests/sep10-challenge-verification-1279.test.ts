/**
 * Offline unit tests for SEP-10 Stellar authentication challenge generation
 * and verification (issue #1279).
 *
 * Covers challenge construction invariants (home domain, web_auth_domain,
 * network passphrase, sequence 0, canonical 48-byte nonce, fee, server
 * signature), signed challenge verification across unfunded and multisig
 * funded accounts, time-bound edge cases (expired, clock-skew tolerance,
 * not-yet-valid, over-long windows, post-lookup expiry race), signature and
 * signer mismatches, network/domain mismatches, replay prevention, and
 * Horizon failure handling — all offline without Horizon or PostgreSQL.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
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

const h = vi.hoisted(() => {
  const consumed = new Map<string, Date>();
  const sep10Challenge = {
    create: vi.fn(
      async ({
        data,
      }: {
        data: { fingerprint: string; clientAccount: string; expiresAt: Date };
      }) => {
        if (consumed.has(data.fingerprint)) {
          const err = Object.assign(new Error("Unique constraint failed"), {
            code: "P2002",
          });
          // Match PrismaClientKnownRequestError check in sep10.ts by falling
          // through to $executeRaw when not an instance of Prisma error, or
          // use $executeRaw directly below.
          throw err;
        }
        consumed.set(data.fingerprint, data.expiresAt);
        return data;
      }
    ),
    deleteMany: vi.fn(async ({ where }: { where: { expiresAt: { lt: Date } } }) => {
      const cutoff = where.expiresAt.lt.getTime();
      let count = 0;
      for (const [fp, exp] of consumed) {
        if (exp.getTime() < cutoff) {
          consumed.delete(fp);
          count += 1;
        }
      }
      return { count };
    }),
  };

  const executeRaw = vi.fn(
    async (sql: { strings: string[]; values: unknown[] }) => {
      const text = sql.strings.join("?");
      if (text.includes("INSERT INTO")) {
        const [fingerprint, expiresAt] = sql.values as [string, Date];
        if (consumed.has(fingerprint)) return 0;
        consumed.set(fingerprint, expiresAt);
        return 1;
      }
      if (text.includes("DELETE FROM")) {
        const now = Date.now();
        let deleted = 0;
        for (const [key, exp] of consumed) {
          if (exp.getTime() <= now) {
            consumed.delete(key);
            deleted += 1;
          }
        }
        return deleted;
      }
      return 0;
    }
  );

  const loadAccount = vi.fn();
  const auditMock = vi.fn(async () => undefined);

  return { consumed, sep10Challenge, executeRaw, loadAccount, auditMock };
});

vi.mock("../src/db", () => ({
  prisma: {
    $executeRaw: h.executeRaw,
    sep10Challenge: {
      deleteMany: h.sep10Challenge.deleteMany,
    },
  },
}));

vi.mock("../src/services/stellar", async (importActual) => {
  const actual = await importActual<typeof import("../src/services/stellar")>();
  return {
    ...actual,
    stellar: {
      ...actual.stellar,
      loadAccount: h.loadAccount,
    },
  };
});

vi.mock("../src/services/audit", () => ({
  audit: h.auditMock,
}));

import {
  CHALLENGE_VALIDITY_SECONDS,
  authenticateChallenge,
  buildChallenge,
  cleanupExpiredChallenges,
  extractHomeDomain,
  parseTransaction,
  serverKeypair,
  validateChallengeTimeBounds,
  verifyChallenge,
} from "../src/services/sep10";
import { AuditAction } from "../src/services/audit-actions";
import { config } from "../src/config";
import { CLOCK_SKEW_TOLERANCE_SECONDS } from "../src/lib/time-bounds";

function unfundedAccountSnapshot() {
  return {
    exists: false,
    sequence: "0",
    balances: [],
    signers: [],
    thresholds: { low: 0, med: 0, high: 0 },
  };
}

function fundedAccountSnapshot(params: {
  signers: Array<{ key: string; weight: number }>;
  medThreshold: number;
  lowThreshold?: number;
  highThreshold?: number;
}) {
  return {
    exists: true,
    sequence: "100",
    balances: [],
    signers: params.signers,
    thresholds: {
      low: params.lowThreshold ?? 1,
      med: params.medThreshold,
      high: params.highThreshold ?? params.medThreshold,
    },
  };
}

function signChallenge(
  xdr: string,
  signers: Keypair[],
  networkPassphrase: string = config.networkPassphrase
): string {
  const tx = new Transaction(xdr, networkPassphrase);
  for (const kp of signers) {
    tx.sign(kp);
  }
  return tx.toXDR();
}

describe("SEP-10 challenge generation and verification (#1279)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.consumed.clear();
    h.loadAccount.mockResolvedValue(unfundedAccountSnapshot());
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe("buildChallenge", () => {
    it("generates a SEP-10 challenge with expected home domain, web_auth_domain, network passphrase, sequence 0, and canonical 48-byte nonce", () => {
      const client = Keypair.random();
      const { transaction, networkPassphrase } = buildChallenge(
        client.publicKey()
      );

      expect(networkPassphrase).toBe(config.networkPassphrase);
      const tx = parseTransaction(transaction);

      expect(tx.source).toBe(serverKeypair().publicKey());
      expect(tx.sequence).toBe("0");
      expect(tx.memo.type).toBe(MemoNone);
      expect(Number(tx.fee)).toBe(Number(BASE_FEE) * 2);
      expect(tx.operations).toHaveLength(2);
      expect(extractHomeDomain(tx)).toBe(config.SEP10_HOME_DOMAIN);

      const authOp = tx.operations[0] as {
        type: string;
        source?: string;
        name: string;
        value?: Buffer;
      };
      expect(authOp.type).toBe("manageData");
      expect(authOp.source).toBe(client.publicKey());
      expect(authOp.name).toBe(`${config.SEP10_HOME_DOMAIN} auth`);
      expect(authOp.value).toBeDefined();
      const nonceB64 = Buffer.from(authOp.value!).toString("utf8");
      expect(nonceB64).toHaveLength(64);
      expect(Buffer.from(nonceB64, "base64")).toHaveLength(48);

      const webAuthOp = tx.operations[1] as {
        type: string;
        source?: string;
        name: string;
        value?: Buffer;
      };
      expect(webAuthOp.type).toBe("manageData");
      expect(webAuthOp.source).toBe(serverKeypair().publicKey());
      expect(webAuthOp.name).toBe("web_auth_domain");
      expect(Buffer.from(webAuthOp.value!).toString("utf8")).toBe(
        config.WEB_AUTH_DOMAIN
      );

      expect(tx.timeBounds).toBeDefined();
      const minTime = Number(tx.timeBounds!.minTime);
      const maxTime = Number(tx.timeBounds!.maxTime);
      expect(maxTime - minTime).toBe(CHALLENGE_VALIDITY_SECONDS);
      expect(tx.signatures).toHaveLength(1);
      expect(
        serverKeypair().verify(tx.hash(), tx.signatures[0].signature())
      ).toBe(true);

      expect(h.auditMock).toHaveBeenCalledWith(
        expect.objectContaining({
          action: AuditAction.AUTH_CHALLENGE_CREATED,
          entityType: "auth_challenge",
          entityId: client.publicKey(),
        })
      );
    });

    it("rejects malformed strings, Stellar secret seeds, and muxed accounts", () => {
      const secret = Keypair.random().secret();
      const muxed =
        "MAAAAAAAAAAAJURADBZXNBBQPOSUVA2LDATHAZDNIJ5ZY4KV3VDICL3ZFDLSX";

      for (const badAccount of ["", "not-a-key", secret, muxed]) {
        expect(() => buildChallenge(badAccount)).toThrowError(
          /Not a valid Stellar public key/i
        );
      }
    });
  });

  describe("verifyChallenge & authenticateChallenge — valid flows", () => {
    it("authenticates an unfunded account signed by its master key and returns account + challengeHash", async () => {
      const client = Keypair.random();
      const { transaction, networkPassphrase } = buildChallenge(
        client.publicKey()
      );
      const signedXdr = signChallenge(transaction, [client], networkPassphrase);
      const expectedHash = new Transaction(signedXdr, networkPassphrase)
        .hash()
        .toString("hex");

      const result = await authenticateChallenge(signedXdr);
      expect(result).toEqual({
        account: client.publicKey(),
        challengeHash: expectedHash,
      });
      expect(h.auditMock).toHaveBeenCalledWith(
        expect.objectContaining({
          action: AuditAction.AUTH_CHALLENGE_VERIFIED,
          entityId: client.publicKey(),
          metadata: { challengeHash: expectedHash },
        })
      );
    });

    it("authenticates a funded multisig account when ed25519 signers meet the medium threshold", async () => {
      const client = Keypair.random();
      const coSignerA = Keypair.random();
      const coSignerB = Keypair.random();

      h.loadAccount.mockResolvedValueOnce(
        fundedAccountSnapshot({
          medThreshold: 3,
          signers: [
            { key: client.publicKey(), weight: 1 },
            { key: coSignerA.publicKey(), weight: 2 },
            { key: coSignerB.publicKey(), weight: 2 },
            // Non-ed25519 signer entry should be safely ignored
            { key: "TAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAB23N", weight: 10 },
          ],
        })
      );

      const { transaction, networkPassphrase } = buildChallenge(
        client.publicKey()
      );
      const signedXdr = signChallenge(
        transaction,
        [client, coSignerA],
        networkPassphrase
      );

      const verified = await verifyChallenge(signedXdr);
      expect(verified).toBe(client.publicKey());
    });

    it("uses fallback threshold 1 when a funded account has med threshold 0", async () => {
      const client = Keypair.random();
      h.loadAccount.mockResolvedValueOnce(
        fundedAccountSnapshot({
          medThreshold: 0,
          signers: [{ key: client.publicKey(), weight: 1 }],
        })
      );

      const { transaction, networkPassphrase } = buildChallenge(
        client.publicKey()
      );
      const signedXdr = signChallenge(transaction, [client], networkPassphrase);
      await expect(verifyChallenge(signedXdr)).resolves.toBe(
        client.publicKey()
      );
    });
  });

  describe("time-bound validation & expiration edge cases", () => {
    it("rejects an expired challenge with CHALLENGE_EXPIRED and emits audit log", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-12-20T12:00:00.000Z"));

      const client = Keypair.random();
      const { transaction, networkPassphrase } = buildChallenge(
        client.publicKey()
      );
      const signedXdr = signChallenge(transaction, [client], networkPassphrase);

      vi.advanceTimersByTime(
        (CHALLENGE_VALIDITY_SECONDS + CLOCK_SKEW_TOLERANCE_SECONDS + 5) * 1000
      );

      await expect(verifyChallenge(signedXdr)).rejects.toMatchObject({
        status: 401,
        code: "CHALLENGE_EXPIRED",
      });
      expect(h.auditMock).toHaveBeenCalledWith(
        expect.objectContaining({
          action: AuditAction.AUTH_CHALLENGE_EXPIRED,
          entityId: client.publicKey(),
        })
      );
    });

    it("accepts a challenge inside the clock-skew tolerance boundary", () => {
      const now = new Date("2026-12-20T12:05:00.000Z");
      const nowSec = Math.floor(now.getTime() / 1000);
      const bounds = {
        minTime: nowSec - CHALLENGE_VALIDITY_SECONDS,
        maxTime: nowSec - CLOCK_SKEW_TOLERANCE_SECONDS + 1,
      };
      expect(() => validateChallengeTimeBounds(bounds, now)).not.toThrow();
    });

    it("rejects a not-yet-valid future challenge with CHALLENGE_NOT_YET_VALID", () => {
      const now = new Date("2026-12-20T12:00:00.000Z");
      const nowSec = Math.floor(now.getTime() / 1000);
      const bounds = {
        minTime: nowSec + CLOCK_SKEW_TOLERANCE_SECONDS + 30,
        maxTime:
          nowSec + CLOCK_SKEW_TOLERANCE_SECONDS + 30 + CHALLENGE_VALIDITY_SECONDS,
      };
      expect(() => validateChallengeTimeBounds(bounds, now)).toThrowError(
        expect.objectContaining({
          status: 401,
          code: "CHALLENGE_NOT_YET_VALID",
        })
      );
    });

    it("rejects an over-long challenge window with CHALLENGE_WINDOW_TOO_LONG", () => {
      const now = new Date("2026-12-20T12:00:00.000Z");
      const nowSec = Math.floor(now.getTime() / 1000);
      const bounds = {
        minTime: nowSec,
        maxTime:
          nowSec + CHALLENGE_VALIDITY_SECONDS + CLOCK_SKEW_TOLERANCE_SECONDS + 60,
      };
      expect(() => validateChallengeTimeBounds(bounds, now)).toThrowError(
        expect.objectContaining({
          status: 401,
          code: "CHALLENGE_WINDOW_TOO_LONG",
        })
      );
    });

    it("rejects missing, unbounded (maxTime=0), or inverted time bounds with INVALID_CHALLENGE", () => {
      const now = new Date("2026-12-20T12:00:00.000Z");
      const nowSec = Math.floor(now.getTime() / 1000);

      for (const badBounds of [
        null,
        { minTime: nowSec, maxTime: 0 },
        { minTime: nowSec + 100, maxTime: nowSec + 50 },
      ]) {
        expect(() => validateChallengeTimeBounds(badBounds, now)).toThrowError(
          expect.objectContaining({
            status: 401,
            code: "INVALID_CHALLENGE",
          })
        );
      }
    });

    it("rejects a challenge that expires while Horizon signer lookup is in flight", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-12-20T12:00:00.000Z"));

      const client = Keypair.random();
      const { transaction, networkPassphrase } = buildChallenge(
        client.publicKey()
      );
      const signedXdr = signChallenge(transaction, [client], networkPassphrase);

      h.loadAccount.mockImplementationOnce(async () => {
        vi.advanceTimersByTime(
          (CHALLENGE_VALIDITY_SECONDS + CLOCK_SKEW_TOLERANCE_SECONDS + 10) *
            1000
        );
        return unfundedAccountSnapshot();
      });

      await expect(verifyChallenge(signedXdr)).rejects.toMatchObject({
        status: 401,
        code: "CHALLENGE_EXPIRED",
      });
      // Must not have consumed the expired challenge
      expect(h.consumed.size).toBe(0);
    });
  });

  describe("signature, signer, envelope, network, and domain rejections", () => {
    it("rejects an unsigned challenge with INVALID_SIGNATURE and does not consume it", async () => {
      const client = Keypair.random();
      const { transaction } = buildChallenge(client.publicKey());

      await expect(verifyChallenge(transaction)).rejects.toMatchObject({
        status: 401,
        code: "INVALID_SIGNATURE",
      });
      expect(h.consumed.size).toBe(0);
      expect(h.auditMock).toHaveBeenCalledWith(
        expect.objectContaining({
          action: AuditAction.AUTH_CHALLENGE_REJECTED,
          entityId: client.publicKey(),
        })
      );
    });

    it("rejects a challenge signed by a mismatched client keypair with INVALID_SIGNATURE", async () => {
      const client = Keypair.random();
      const impostor = Keypair.random();
      const { transaction, networkPassphrase } = buildChallenge(
        client.publicKey()
      );
      const signedXdr = signChallenge(
        transaction,
        [impostor],
        networkPassphrase
      );

      await expect(verifyChallenge(signedXdr)).rejects.toMatchObject({
        status: 401,
        code: "INVALID_SIGNATURE",
      });
    });

    it("rejects a funded multisig account whose signers do not meet medium threshold", async () => {
      const client = Keypair.random();
      const coSigner = Keypair.random();

      h.loadAccount.mockResolvedValueOnce(
        fundedAccountSnapshot({
          medThreshold: 3,
          signers: [
            { key: client.publicKey(), weight: 1 },
            { key: coSigner.publicKey(), weight: 2 },
          ],
        })
      );

      const { transaction, networkPassphrase } = buildChallenge(
        client.publicKey()
      );
      // Only weight 1 signed, below medThreshold 3
      const signedXdr = signChallenge(transaction, [client], networkPassphrase);

      await expect(verifyChallenge(signedXdr)).rejects.toMatchObject({
        status: 401,
        code: "INVALID_SIGNATURE",
      });
    });

    it("rejects a challenge signed by a rogue server keypair with opaque INVALID_CHALLENGE", async () => {
      const client = Keypair.random();
      const rogueServer = Keypair.random();
      const forged = WebAuth.buildChallengeTx(
        rogueServer,
        client.publicKey(),
        config.SEP10_HOME_DOMAIN,
        CHALLENGE_VALIDITY_SECONDS,
        config.networkPassphrase,
        config.WEB_AUTH_DOMAIN
      );
      const signedXdr = signChallenge(forged, [client], config.networkPassphrase);

      await expect(verifyChallenge(signedXdr)).rejects.toMatchObject({
        status: 401,
        code: "INVALID_CHALLENGE",
      });
    });

    it("rejects a server-signed challenge issued for another Stellar network with NETWORK_MISMATCH", async () => {
      const client = Keypair.random();
      const otherNetwork =
        config.networkPassphrase === Networks.TESTNET
          ? Networks.PUBLIC
          : Networks.TESTNET;
      const otherNetChallenge = WebAuth.buildChallengeTx(
        serverKeypair(),
        client.publicKey(),
        config.SEP10_HOME_DOMAIN,
        CHALLENGE_VALIDITY_SECONDS,
        otherNetwork,
        config.WEB_AUTH_DOMAIN
      );
      const signedXdr = signChallenge(otherNetChallenge, [client], otherNetwork);

      await expect(verifyChallenge(signedXdr)).rejects.toMatchObject({
        status: 401,
        code: "NETWORK_MISMATCH",
      });
    });

    it("rejects a server-signed challenge issued for a different home domain with HOME_DOMAIN_MISMATCH", async () => {
      const client = Keypair.random();
      const otherDomainChallenge = WebAuth.buildChallengeTx(
        serverKeypair(),
        client.publicKey(),
        "other-anchor.example",
        CHALLENGE_VALIDITY_SECONDS,
        config.networkPassphrase,
        config.WEB_AUTH_DOMAIN
      );
      const signedXdr = signChallenge(
        otherDomainChallenge,
        [client],
        config.networkPassphrase
      );

      await expect(verifyChallenge(signedXdr)).rejects.toMatchObject({
        status: 401,
        code: "HOME_DOMAIN_MISMATCH",
      });
    });

    it("rejects a server-signed envelope carrying a memo or non-zero sequence with INVALID_CHALLENGE", async () => {
      const client = Keypair.random();
      const nowSec = Math.floor(Date.now() / 1000);
      const nonce = Buffer.alloc(48, 7).toString("base64");

      const withMemo = new TransactionBuilder(
        new Account(serverKeypair().publicKey(), "-1"),
        {
          fee: BASE_FEE,
          networkPassphrase: config.networkPassphrase,
          timebounds: {
            minTime: nowSec,
            maxTime: nowSec + CHALLENGE_VALIDITY_SECONDS,
          },
        }
      )
        .addMemo(Memo.text("unexpected"))
        .addOperation(
          Operation.manageData({
            source: client.publicKey(),
            name: `${config.SEP10_HOME_DOMAIN} auth`,
            value: nonce,
          })
        )
        .addOperation(
          Operation.manageData({
            source: serverKeypair().publicKey(),
            name: "web_auth_domain",
            value: config.WEB_AUTH_DOMAIN,
          })
        )
        .build();
      withMemo.sign(serverKeypair(), client);

      await expect(verifyChallenge(withMemo.toXDR())).rejects.toMatchObject({
        status: 401,
        code: "INVALID_CHALLENGE",
      });

      const nonZeroSeq = new TransactionBuilder(
        new Account(serverKeypair().publicKey(), "41"),
        {
          fee: BASE_FEE,
          networkPassphrase: config.networkPassphrase,
          timebounds: {
            minTime: nowSec,
            maxTime: nowSec + CHALLENGE_VALIDITY_SECONDS,
          },
        }
      )
        .addOperation(
          Operation.manageData({
            source: client.publicKey(),
            name: `${config.SEP10_HOME_DOMAIN} auth`,
            value: nonce,
          })
        )
        .addOperation(
          Operation.manageData({
            source: serverKeypair().publicKey(),
            name: "web_auth_domain",
            value: config.WEB_AUTH_DOMAIN,
          })
        )
        .build();
      nonZeroSeq.sign(serverKeypair(), client);

      await expect(verifyChallenge(nonZeroSeq.toXDR())).rejects.toMatchObject({
        status: 401,
        code: "INVALID_CHALLENGE",
      });
    });

    it("fails closed with 502 UPSTREAM_ERROR when Horizon signer lookup fails", async () => {
      const client = Keypair.random();
      const { transaction, networkPassphrase } = buildChallenge(
        client.publicKey()
      );
      const signedXdr = signChallenge(transaction, [client], networkPassphrase);

      h.loadAccount.mockRejectedValueOnce(new Error("Horizon 503"));

      await expect(verifyChallenge(signedXdr)).rejects.toMatchObject({
        status: 502,
      });
      expect(h.consumed.size).toBe(0);
    });

    it("rejects single-use challenge replays and cleans up expired entries via cleanupExpiredChallenges", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-12-20T12:00:00.000Z"));

      const client = Keypair.random();
      const { transaction, networkPassphrase } = buildChallenge(
        client.publicKey()
      );
      const signedXdr = signChallenge(transaction, [client], networkPassphrase);

      await expect(verifyChallenge(signedXdr)).resolves.toBe(
        client.publicKey()
      );
      await expect(verifyChallenge(signedXdr)).rejects.toMatchObject({
        status: 401,
        code: "INVALID_CHALLENGE",
      });
      expect(h.consumed.size).toBe(1);

      vi.advanceTimersByTime(
        (CHALLENGE_VALIDITY_SECONDS + CLOCK_SKEW_TOLERANCE_SECONDS + 10) * 1000
      );
      const removed = await cleanupExpiredChallenges();
      expect(removed).toBe(1);
      expect(h.consumed.size).toBe(0);
    });
  });
});
