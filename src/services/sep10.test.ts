/**
 * Issue #1218 — SEP-10 challenge verification hardening: time bounds, home
 * domain, and client signature checks.
 *
 * This repository already has deep SEP-10 coverage under tests/ (notably
 * tests/sep10-challenge-validation.test.ts and tests/sep10-timebounds.test.ts),
 * built across several earlier issues (#540, #632, #709, #925). Reading
 * src/services/sep10.ts shows the three checks #1218 asks for are already
 * implemented there:
 *   - validateChallengeTimeBounds / inspectChallengeTimeBounds verify the
 *     envelope's time bounds against server time with a configurable
 *     clock-skew tolerance (CLOCK_SKEW_TOLERANCE_SECONDS) and a configurable
 *     maximum validity window (SEP10_CHALLENGE_VALIDITY_SECONDS).
 *   - validateChallengeHomeDomain rejects a missing or mismatched home domain.
 *   - verifyChallenge rejects a challenge whose client signature does not
 *     verify against the public key implied by the challenge's own source
 *     account (SEP-10 has no separate "public key in the request" parameter;
 *     the account to authenticate *is* the client signer the envelope names).
 *
 * This file is the colocated src/services/sep10.test.ts the issue names
 * explicitly, covering those three scenarios directly against the service's
 * exported functions. It does not re-litigate the exhaustive scenario list
 * already covered under tests/ — see the files above for that.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Account, BASE_FEE, Keypair, Transaction, TransactionBuilder, WebAuth } from "@stellar/stellar-sdk";

const h = vi.hoisted(() => {
  const store = new Map<string, number>();
  const executeRaw = vi.fn(async (sql: { strings: string[]; values: unknown[] }) => {
    const text = sql.strings.join("?");
    if (text.includes("INSERT INTO")) {
      const [id, expiresAt] = sql.values as [string, Date];
      if (store.has(id)) return 0;
      store.set(id, expiresAt.getTime());
      return 1;
    }
    if (text.includes("DELETE FROM")) {
      const now = Date.now();
      let deleted = 0;
      for (const [key, expiresAt] of store) {
        if (expiresAt <= now) {
          store.delete(key);
          deleted += 1;
        }
      }
      return deleted;
    }
    return 0;
  });
  return { store, executeRaw };
});

vi.mock("../db", () => ({
  prisma: { $executeRaw: h.executeRaw },
}));

// The verify path loads the client account from Horizon to check signer
// thresholds for a funded account; treating it as unfunded exercises the pure
// master-key signature check without any network dependency.
vi.mock("./stellar", async (importActual) => {
  const actual = await importActual<typeof import("./stellar")>();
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

import {
  buildChallenge,
  CHALLENGE_VALIDITY_SECONDS,
  extractHomeDomain,
  inspectChallengeTimeBounds,
  serverKeypair,
  validateChallengeHomeDomain,
  validateChallengeTimeBounds,
  verifyChallenge,
} from "./sep10";
import { config } from "../config";
import { CLOCK_SKEW_TOLERANCE_SECONDS } from "../lib/time-bounds";

function signAndEncode(client: Keypair, transaction: string): string {
  const tx = new Transaction(transaction, config.networkPassphrase);
  tx.sign(client);
  return tx.toXDR();
}

function validExchange(): { client: Keypair; signedXdr: string } {
  const client = Keypair.random();
  const { transaction } = buildChallenge(client.publicKey());
  return { client, signedXdr: signAndEncode(client, transaction) };
}

describe("SEP-10 challenge verification hardening (#1218)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.store.clear();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe("time bounds", () => {
    it("rejects a challenge whose window closed, with a configurable skew tolerance", () => {
      const now = 1_000_000;
      const bounds = { minTime: now - CHALLENGE_VALIDITY_SECONDS - 10, maxTime: now - 10 };

      // Outside the tolerance: expired.
      expect(
        inspectChallengeTimeBounds(bounds, {
          now: new Date(now * 1000),
          clockSkewToleranceSeconds: 5,
        })
      ).toMatchObject({ valid: false, reason: "expired" });

      // The same window, inside a wider configured tolerance: accepted.
      expect(
        inspectChallengeTimeBounds(bounds, {
          now: new Date(now * 1000),
          clockSkewToleranceSeconds: 15,
        })
      ).toMatchObject({ valid: true });
    });

    it("rejects an expired challenge end-to-end against server time", async () => {
      vi.useFakeTimers();
      const { signedXdr } = validExchange();
      vi.advanceTimersByTime(
        (CHALLENGE_VALIDITY_SECONDS + CLOCK_SKEW_TOLERANCE_SECONDS + 1) * 1000
      );

      await expect(verifyChallenge(signedXdr)).rejects.toMatchObject({
        status: 401,
        code: "CHALLENGE_EXPIRED",
      });
    });

    it("throws CHALLENGE_EXPIRED / CHALLENGE_NOT_YET_VALID / CHALLENGE_WINDOW_TOO_LONG distinctly via validateChallengeTimeBounds", () => {
      const now = new Date(1_000_000 * 1000);

      expect(() =>
        validateChallengeTimeBounds(
          { minTime: 1_000_000 - 600, maxTime: 1_000_000 - 100 },
          now
        )
      ).toThrowError(expect.objectContaining({ code: "CHALLENGE_EXPIRED" }));

      expect(() =>
        validateChallengeTimeBounds(
          { minTime: 1_000_000 + 100, maxTime: 1_000_000 + 400 },
          now
        )
      ).toThrowError(expect.objectContaining({ code: "CHALLENGE_NOT_YET_VALID" }));

      expect(() =>
        validateChallengeTimeBounds(
          { minTime: 1_000_000 - 10, maxTime: 1_000_000 + CHALLENGE_VALIDITY_SECONDS * 10 },
          now
        )
      ).toThrowError(expect.objectContaining({ code: "CHALLENGE_WINDOW_TOO_LONG" }));
    });
  });

  describe("home domain validation", () => {
    it("extracts the home domain from a well-formed challenge", () => {
      const client = Keypair.random();
      const { transaction } = buildChallenge(client.publicKey());
      const tx = new Transaction(transaction, config.networkPassphrase);
      expect(extractHomeDomain(tx)).toBe(config.SEP10_HOME_DOMAIN);
    });

    it("rejects a challenge with no manageData home-domain operation", () => {
      const client = Keypair.random();
      // A challenge missing the `<domain> auth` manageData operation entirely
      // — extractHomeDomain must return null rather than matching anything.
      const txBuilder = new TransactionBuilder(new Account(client.publicKey(), "-1"), {
        fee: BASE_FEE,
        networkPassphrase: config.networkPassphrase,
      })
        .setTimeout(300)
        .build();
      const tx = new Transaction(txBuilder.toXDR(), config.networkPassphrase);

      expect(extractHomeDomain(tx)).toBeNull();
      expect(() => validateChallengeHomeDomain(tx, config.SEP10_HOME_DOMAIN)).toThrowError(
        expect.objectContaining({ code: "HOME_DOMAIN_MISMATCH" })
      );
    });

    it("rejects a challenge signed by this server for the wrong home domain", async () => {
      const client = Keypair.random();
      const transaction = WebAuth.buildChallengeTx(
        serverKeypair(),
        client.publicKey(),
        "wrong-domain.example.com",
        CHALLENGE_VALIDITY_SECONDS,
        config.networkPassphrase,
        config.WEB_AUTH_DOMAIN
      );

      await expect(verifyChallenge(signAndEncode(client, transaction))).rejects.toMatchObject({
        status: 401,
        code: "HOME_DOMAIN_MISMATCH",
      });
    });

    it("rejects a challenge end-to-end when it was not signed by this server at all", async () => {
      const client = Keypair.random();
      const otherServer = Keypair.random();
      const transaction = WebAuth.buildChallengeTx(
        otherServer,
        client.publicKey(),
        "wrong-domain.example.com",
        CHALLENGE_VALIDITY_SECONDS,
        config.networkPassphrase,
        config.WEB_AUTH_DOMAIN
      );

      await expect(verifyChallenge(signAndEncode(client, transaction))).rejects.toMatchObject({
        status: 401,
        // Not signed by this server's keypair, so this is reported as the
        // deliberately opaque INVALID_CHALLENGE rather than
        // HOME_DOMAIN_MISMATCH — see the precedence note in sep10.ts.
        code: "INVALID_CHALLENGE",
      });
    });
  });

  describe("client signature verification", () => {
    it("rejects a challenge signed by a key other than the account named in the challenge", async () => {
      const client = Keypair.random();
      const impostor = Keypair.random();
      const { transaction } = buildChallenge(client.publicKey());

      await expect(verifyChallenge(signAndEncode(impostor, transaction))).rejects.toMatchObject({
        status: 401,
        code: "INVALID_SIGNATURE",
      });
    });

    it("rejects an unsigned challenge", async () => {
      const client = Keypair.random();
      const { transaction } = buildChallenge(client.publicKey());

      await expect(verifyChallenge(transaction)).rejects.toMatchObject({
        status: 401,
        code: "INVALID_SIGNATURE",
      });
    });

    it("accepts a challenge correctly signed by the account it names", async () => {
      const { client, signedXdr } = validExchange();
      await expect(verifyChallenge(signedXdr)).resolves.toBe(client.publicKey());
    });
  });
});
