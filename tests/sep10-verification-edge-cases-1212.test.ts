/**
 * Issue #1212 — SEP-10 challenge verification edge cases.
 *
 * Targets the checklist from the issue directly, offline and with zero
 * network/database dependencies (mocked Stellar keys and envelopes only):
 *
 *   - expired `minTime`/`maxTime` time bounds
 *   - a mismatched home domain
 *   - an invalid signature
 *   - a wrong network passphrase
 *   - an unexpected source account
 *
 * Expired bounds, home-domain mismatch, invalid-signature, and network
 * mismatch already have broad coverage in tests/sep10-challenge-verification-1279.test.ts;
 * this file adds the one scenario that had none — an envelope whose top-level
 * source account is not the server's — and re-asserts the other four against
 * the same checklist so the issue's acceptance criteria are each named by one
 * test, not implied by a differently-scoped one.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  Account,
  BASE_FEE,
  Keypair,
  Networks,
  Operation,
  Transaction,
  TransactionBuilder,
  WebAuth,
} from "@stellar/stellar-sdk";

const h = vi.hoisted(() => {
  const consumed = new Map<string, Date>();
  const executeRaw = vi.fn(
    async (sql: { strings: string[]; values: unknown[] }) => {
      const text = sql.strings.join("?");
      if (text.includes("INSERT INTO")) {
        const [fingerprint, expiresAt] = sql.values as [string, Date];
        if (consumed.has(fingerprint)) return 0;
        consumed.set(fingerprint, expiresAt);
        return 1;
      }
      return 0;
    }
  );
  const loadAccount = vi.fn();
  const auditMock = vi.fn(async () => undefined);
  return { consumed, executeRaw, loadAccount, auditMock };
});

vi.mock("../src/db", () => ({
  prisma: {
    $executeRaw: h.executeRaw,
    sep10Challenge: { deleteMany: vi.fn(async () => ({ count: 0 })) },
  },
}));

vi.mock("../src/services/stellar", async (importActual) => {
  const actual = await importActual<typeof import("../src/services/stellar")>();
  return {
    ...actual,
    stellar: { ...actual.stellar, loadAccount: h.loadAccount },
  };
});

vi.mock("../src/services/audit", () => ({ audit: h.auditMock }));

import {
  CHALLENGE_VALIDITY_SECONDS,
  serverKeypair,
  validateChallengeTimeBounds,
  verifyChallenge,
} from "../src/services/sep10";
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

function signChallenge(
  xdr: string,
  signers: Keypair[],
  networkPassphrase: string = config.networkPassphrase
): string {
  const tx = new Transaction(xdr, networkPassphrase);
  for (const kp of signers) tx.sign(kp);
  return tx.toXDR();
}

/** A hand-built, otherwise well-formed two-operation challenge envelope. */
function rawChallenge(params: {
  sourceAccountId: string;
  clientAccountId: string;
  homeDomain?: string;
  networkPassphrase?: string;
  minTimeOffsetSeconds?: number;
  maxTimeOffsetSeconds?: number;
}) {
  const {
    sourceAccountId,
    clientAccountId,
    homeDomain = config.SEP10_HOME_DOMAIN,
    networkPassphrase = config.networkPassphrase,
    minTimeOffsetSeconds = 0,
    maxTimeOffsetSeconds = CHALLENGE_VALIDITY_SECONDS,
  } = params;
  const nowSec = Math.floor(Date.now() / 1000);
  const nonce = Buffer.alloc(48, 7).toString("base64");

  return new TransactionBuilder(new Account(sourceAccountId, "-1"), {
    fee: BASE_FEE,
    networkPassphrase,
    timebounds: {
      minTime: nowSec + minTimeOffsetSeconds,
      maxTime: nowSec + maxTimeOffsetSeconds,
    },
  })
    .addOperation(
      Operation.manageData({
        source: clientAccountId,
        name: `${homeDomain} auth`,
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
}

beforeEach(() => {
  vi.clearAllMocks();
  h.consumed.clear();
  h.loadAccount.mockResolvedValue(unfundedAccountSnapshot());
});

describe("SEP-10 verification edge cases (#1212)", () => {
  it("rejects an envelope whose top-level source account is not the server's, even when validly signed", async () => {
    const client = Keypair.random();
    const impostor = Keypair.random();

    // The envelope is well-formed and signed by both the impostor "server"
    // account and the client, but its source is never this server's key —
    // it must never be accepted as if it were.
    const tx = rawChallenge({
      sourceAccountId: impostor.publicKey(),
      clientAccountId: client.publicKey(),
    });
    tx.sign(impostor, client);

    await expect(verifyChallenge(tx.toXDR())).rejects.toMatchObject({
      status: 401,
    });
  });

  it("rejects an envelope sourced by the client's own account instead of the server's", async () => {
    const client = Keypair.random();

    const tx = rawChallenge({
      sourceAccountId: client.publicKey(),
      clientAccountId: client.publicKey(),
    });
    tx.sign(serverKeypair(), client);

    await expect(verifyChallenge(tx.toXDR())).rejects.toMatchObject({
      status: 401,
      code: "INVALID_CHALLENGE",
    });
  });

  it("rejects a challenge whose maxTime has passed (expired bound)", async () => {
    const client = Keypair.random();
    const tx = rawChallenge({
      sourceAccountId: serverKeypair().publicKey(),
      clientAccountId: client.publicKey(),
      minTimeOffsetSeconds: -CHALLENGE_VALIDITY_SECONDS * 2,
      maxTimeOffsetSeconds: -(CLOCK_SKEW_TOLERANCE_SECONDS + 30),
    });
    tx.sign(serverKeypair(), client);

    await expect(verifyChallenge(tx.toXDR())).rejects.toMatchObject({
      status: 401,
      code: "CHALLENGE_EXPIRED",
    });
  });

  it("rejects a challenge whose minTime has not yet arrived", () => {
    const now = new Date("2026-12-20T12:00:00.000Z");
    const nowSec = Math.floor(now.getTime() / 1000);
    const bounds = {
      minTime: nowSec + CLOCK_SKEW_TOLERANCE_SECONDS + 30,
      maxTime: nowSec + CLOCK_SKEW_TOLERANCE_SECONDS + 30 + CHALLENGE_VALIDITY_SECONDS,
    };
    expect(() => validateChallengeTimeBounds(bounds, now)).toThrowError(
      expect.objectContaining({ status: 401, code: "CHALLENGE_NOT_YET_VALID" })
    );
  });

  it("rejects a mismatched home domain", async () => {
    const client = Keypair.random();
    const challenge = WebAuth.buildChallengeTx(
      serverKeypair(),
      client.publicKey(),
      "not-this-anchor.example",
      CHALLENGE_VALIDITY_SECONDS,
      config.networkPassphrase,
      config.WEB_AUTH_DOMAIN
    );
    const signedXdr = signChallenge(challenge, [client], config.networkPassphrase);

    await expect(verifyChallenge(signedXdr)).rejects.toMatchObject({
      status: 401,
      code: "HOME_DOMAIN_MISMATCH",
    });
  });

  it("rejects an invalid signature (envelope not signed by the server or the client)", async () => {
    const client = Keypair.random();
    const anotherClient = Keypair.random();
    const tx = rawChallenge({
      sourceAccountId: serverKeypair().publicKey(),
      clientAccountId: client.publicKey(),
    });
    // Signed by the server (so it passes the server-signature gate) but by
    // the WRONG client key, never the one named as the auth operation source.
    tx.sign(serverKeypair(), anotherClient);

    await expect(verifyChallenge(tx.toXDR())).rejects.toMatchObject({
      status: 401,
    });
  });

  it("rejects an unsigned envelope outright", async () => {
    const client = Keypair.random();
    const tx = rawChallenge({
      sourceAccountId: serverKeypair().publicKey(),
      clientAccountId: client.publicKey(),
    });

    await expect(verifyChallenge(tx.toXDR())).rejects.toMatchObject({
      status: 401,
    });
  });

  it("rejects a challenge signed for the wrong network passphrase with NETWORK_MISMATCH", async () => {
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
});
