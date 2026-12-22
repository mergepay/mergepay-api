/**
 * Unit tests for the SEP-10 challenge/verify Zod validation schemas
 * (`src/validations/sep10.ts`) — Issue #1214.
 *
 * These exercise the request-shape layer directly, independent of the
 * cryptographic verifier in `src/services/sep10.ts`: a value that is
 * well-formed XDR but describes a challenge this server never issued is the
 * verifier's 401 to report, not this layer's 400. What these schemas answer
 * is only "is the request even shaped correctly" — a required `account`/
 * `transaction` field, a Stellar-shaped public key, canonical base64 XDR
 * aligned to whole 4-byte words, and (for `home_domain`/`client_domain`) a
 * valid domain grammar — before any signature work happens.
 *
 * Covers: valid transactions, malformed base64 strings, missing fields, and
 * invalid client domains, per the issue's acceptance criteria.
 */
import { describe, it, expect } from "vitest";
import { Keypair, TransactionBuilder, Networks, Operation, Account } from "@stellar/stellar-sdk";
import { config } from "../../config";
import {
  sep10ChallengeRequestSchema,
  sep10ChallengeQuerySchema,
  sep10VerifyRequestSchema,
  sep10QuerySchema,
  validateSep10DomainClaims,
  assertSep10TransactionEnvelope,
} from "../../validations/sep10";

/** A real, checksum-valid Stellar account id — not a hand-typed placeholder. */
function validAccountId(): string {
  return Keypair.random().publicKey();
}

/**
 * A real signed SEP-10-shaped challenge envelope, base64-XDR encoded, built
 * with the actual SDK so it decodes to a whole number of XDR words exactly
 * the way a real wallet's response would.
 */
function validChallengeXdr(): string {
  const serverKeypair = Keypair.random();
  const clientKeypair = Keypair.random();
  const account = new Account(serverKeypair.publicKey(), "-1");
  const tx = new TransactionBuilder(account, {
    fee: "100",
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(
      Operation.manageData({
        name: `${config.SEP10_HOME_DOMAIN} auth`,
        value: Buffer.alloc(64),
        source: clientKeypair.publicKey(),
      })
    )
    .setTimeout(300)
    .build();
  tx.sign(serverKeypair);
  return tx.toXDR();
}

describe("sep10ChallengeRequestSchema (POST /auth/challenge body) — valid inputs", () => {
  it("accepts a well-formed account", () => {
    const account = validAccountId();
    const result = sep10ChallengeRequestSchema.safeParse({ account });

    expect(result.success).toBe(true);
    if (result.success) expect(result.data.account).toBe(account);
  });
});

describe("sep10ChallengeRequestSchema — missing/invalid fields", () => {
  it("rejects a missing account", () => {
    const result = sep10ChallengeRequestSchema.safeParse({});

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues[0]?.path).toEqual(["account"]);
    }
  });

  it("rejects a non-string account", () => {
    const result = sep10ChallengeRequestSchema.safeParse({ account: 12345 });

    expect(result.success).toBe(false);
  });

  it("rejects an account of the wrong length", () => {
    const result = sep10ChallengeRequestSchema.safeParse({ account: "GSHORT" });

    expect(result.success).toBe(false);
  });

  it("rejects an account with an invalid checksum (right length, wrong content)", () => {
    // Same length (56) as a real G... key, but not a valid StrKey-encoded
    // ed25519 public key.
    const result = sep10ChallengeRequestSchema.safeParse({
      account: "G" + "A".repeat(55),
    });

    expect(result.success).toBe(false);
  });

  it("rejects an account that does not start with G", () => {
    const kp = Keypair.random();
    const malformed = "M" + kp.publicKey().slice(1);
    const result = sep10ChallengeRequestSchema.safeParse({ account: malformed });

    expect(result.success).toBe(false);
  });

  it("rejects an unknown extra field via .strict()", () => {
    const result = sep10ChallengeRequestSchema.safeParse({
      account: validAccountId(),
      extra: "unexpected",
    });

    expect(result.success).toBe(false);
  });
});

describe("sep10QuerySchema — POST endpoints take no query parameters", () => {
  it("accepts an empty query", () => {
    expect(sep10QuerySchema.safeParse({}).success).toBe(true);
  });

  it("rejects any query parameter at all", () => {
    expect(sep10QuerySchema.safeParse({ account: "G..." }).success).toBe(false);
  });
});

describe("sep10ChallengeQuerySchema (GET /auth?account=...)", () => {
  it("accepts a valid account", () => {
    const account = validAccountId();
    const result = sep10ChallengeQuerySchema.safeParse({ account });

    expect(result.success).toBe(true);
  });

  it("accepts a valid account with a matching home_domain", () => {
    const result = sep10ChallengeQuerySchema.safeParse({
      account: validAccountId(),
      home_domain: config.SEP10_HOME_DOMAIN,
    });

    expect(result.success).toBe(true);
  });

  it("rejects a home_domain with an invalid shape (a URL, not a hostname)", () => {
    const result = sep10ChallengeQuerySchema.safeParse({
      account: validAccountId(),
      home_domain: "http://example.com/path",
    });

    expect(result.success).toBe(false);
  });

  it("rejects a client_domain with an invalid shape", () => {
    const result = sep10ChallengeQuerySchema.safeParse({
      account: validAccountId(),
      client_domain: "not a domain!!",
    });

    expect(result.success).toBe(false);
  });

  it("rejects a missing account", () => {
    const result = sep10ChallengeQuerySchema.safeParse({});
    expect(result.success).toBe(false);
  });
});

describe("sep10VerifyRequestSchema (POST /auth/verify body) — valid transactions", () => {
  it("accepts a well-formed base64 XDR transaction", () => {
    const transaction = validChallengeXdr();
    const result = sep10VerifyRequestSchema.safeParse({ transaction });

    expect(result.success).toBe(true);
    if (result.success) expect(result.data.transaction).toBe(transaction);
  });

  it("accepts a transaction with a matching network_passphrase", () => {
    const result = sep10VerifyRequestSchema.safeParse({
      transaction: validChallengeXdr(),
      network_passphrase: config.networkPassphrase,
    });

    expect(result.success).toBe(true);
  });

  it("accepts a transaction with a matching home_domain", () => {
    const result = sep10VerifyRequestSchema.safeParse({
      transaction: validChallengeXdr(),
      home_domain: config.SEP10_HOME_DOMAIN,
    });

    expect(result.success).toBe(true);
  });
});

describe("sep10VerifyRequestSchema — missing fields", () => {
  it("rejects a missing transaction", () => {
    const result = sep10VerifyRequestSchema.safeParse({});

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues.some((i) => i.path[0] === "transaction")).toBe(true);
    }
  });

  it("rejects an empty-string transaction", () => {
    const result = sep10VerifyRequestSchema.safeParse({ transaction: "" });

    expect(result.success).toBe(false);
  });

  it("rejects an unknown extra field via .strict()", () => {
    const result = sep10VerifyRequestSchema.safeParse({
      transaction: validChallengeXdr(),
      unexpectedField: true,
    });

    expect(result.success).toBe(false);
  });
});

describe("sep10VerifyRequestSchema — malformed base64 strings", () => {
  it("rejects a non-base64 string (invalid alphabet)", () => {
    const result = sep10VerifyRequestSchema.safeParse({
      transaction: "not valid base64!! ###",
    });

    expect(result.success).toBe(false);
  });

  it("rejects base64 with non-canonical padding", () => {
    // "AA" decodes to one byte; valid base64 for one byte is "AA==", not "AA".
    const result = sep10VerifyRequestSchema.safeParse({ transaction: "AA" });

    expect(result.success).toBe(false);
  });

  it("rejects a base64 string whose decoded length is not a multiple of 4 bytes", () => {
    // 5 raw bytes -> valid base64 "AQIDBAU=", not a whole number of XDR words.
    const fiveBytes = Buffer.from([1, 2, 3, 4, 5]).toString("base64");
    const result = sep10VerifyRequestSchema.safeParse({ transaction: fiveBytes });

    expect(result.success).toBe(false);
  });

  it("rejects base64url (- and _ instead of + and /)", () => {
    const base64url = Buffer.from([0xff, 0xef, 0xff, 0xef]).toString("base64url");
    const result = sep10VerifyRequestSchema.safeParse({ transaction: base64url });

    expect(result.success).toBe(false);
  });

  it("rejects a transaction string that exceeds the maximum envelope size", () => {
    // Over SEP10_TRANSACTION_XDR_MAX_LENGTH, still shaped like base64.
    const huge = "A".repeat(50004);
    const result = sep10VerifyRequestSchema.safeParse({ transaction: huge });

    expect(result.success).toBe(false);
  });

  it("assertSep10TransactionEnvelope throws for malformed XDR (header transport path)", () => {
    expect(() => assertSep10TransactionEnvelope("not valid base64!!")).toThrow();
  });

  it("assertSep10TransactionEnvelope does not throw for a well-formed envelope", () => {
    expect(() => assertSep10TransactionEnvelope(validChallengeXdr())).not.toThrow();
  });
});

describe("sep10VerifyRequestSchema — network_passphrase mismatch", () => {
  it("rejects a network_passphrase that does not match this server's configured network", () => {
    const result = sep10VerifyRequestSchema.safeParse({
      transaction: validChallengeXdr(),
      network_passphrase: "Some Other Network ; December 2026",
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(
        result.error.issues.some((i) => i.path[0] === "network_passphrase")
      ).toBe(true);
    }
  });
});

describe("validateSep10DomainClaims — invalid client domains", () => {
  it("throws for any client_domain, since this server does not support SEP-10 client_domain auth", () => {
    expect(() =>
      validateSep10DomainClaims({ client_domain: "wallet.example.com" })
    ).toThrow(/client_domain/);
  });

  it("throws for the legacy clientDomain spelling too", () => {
    expect(() =>
      validateSep10DomainClaims({ clientDomain: "wallet.example.com" })
    ).toThrow(/client_domain/);
  });

  it("throws when home_domain does not match the server's configured domain", () => {
    expect(() =>
      validateSep10DomainClaims({ home_domain: "not-this-servers-domain.example.com" })
    ).toThrow(/home_domain/);
  });

  it("does not throw when home_domain matches the server's configured domain", () => {
    expect(() =>
      validateSep10DomainClaims({ home_domain: config.SEP10_HOME_DOMAIN })
    ).not.toThrow();
  });

  it("does not throw when no domain claims are present at all", () => {
    expect(() => validateSep10DomainClaims({})).not.toThrow();
  });

  it("home_domain comparison is case-insensitive", () => {
    expect(() =>
      validateSep10DomainClaims({ home_domain: config.SEP10_HOME_DOMAIN.toUpperCase() })
    ).not.toThrow();
  });
});

describe("sep10VerifyRequestSchema — client_domain shape rejected by the schema itself", () => {
  it("rejects a malformed client_domain before domain-claim logic even runs", () => {
    const result = sep10VerifyRequestSchema.safeParse({
      transaction: validChallengeXdr(),
      client_domain: "not a domain at all!!",
    });

    expect(result.success).toBe(false);
  });

  it("accepts a well-formed client_domain at the schema layer (rejected later by validateSep10DomainClaims)", () => {
    const result = sep10VerifyRequestSchema.safeParse({
      transaction: validChallengeXdr(),
      client_domain: "wallet.example.com",
    });

    expect(result.success).toBe(true);
    if (result.success) {
      expect(() => validateSep10DomainClaims(result.data)).toThrow();
    }
  });
});
