import { describe, expect, it } from "vitest";
import { Keypair } from "@stellar/stellar-sdk";
import { config } from "../src/config";
import { rateLimitPolicies } from "../src/lib/rate-limit";
import {
  sep10ChallengeRequestSchema,
  sep10QuerySchema,
  sep10VerifyRequestSchema,
  validateSep10DomainClaims,
} from "../src/validations/sep10";

describe("SEP-10 request validation and auth rate limit contracts (#1247)", () => {
  it("requires a valid Stellar account for challenge requests", () => {
    const account = Keypair.random().publicKey();

    expect(sep10ChallengeRequestSchema.safeParse({ account }).success).toBe(true);
    expect(sep10ChallengeRequestSchema.safeParse({}).success).toBe(false);
    expect(sep10ChallengeRequestSchema.safeParse({ account: "not-a-key" }).success).toBe(false);
    expect(sep10ChallengeRequestSchema.safeParse({ account, extra: true }).success).toBe(false);
  });

  it("rejects query strings and malformed verification envelopes", () => {
    expect(sep10QuerySchema.safeParse({ account: Keypair.random().publicKey() }).success).toBe(false);
    expect(sep10VerifyRequestSchema.safeParse({}).success).toBe(false);
    expect(sep10VerifyRequestSchema.safeParse({ transaction: "AAAA" }).success).toBe(false);
    expect(
      sep10VerifyRequestSchema.safeParse({
        transaction: "AAAA",
        home_domain: config.SEP10_HOME_DOMAIN,
        unexpected: true,
      }).success
    ).toBe(false);
  });

  it("rejects unsupported client domains and mismatched home domains", () => {
    expect(() => validateSep10DomainClaims({ client_domain: "wallet.example" })).toThrow();
    expect(() =>
      validateSep10DomainClaims({ home_domain: "not-the-server.example" })
    ).toThrow();
    expect(() =>
      validateSep10DomainClaims({ home_domain: config.SEP10_HOME_DOMAIN })
    ).not.toThrow();
  });

  it("configures distinct IP-keyed limits for challenge and verify", () => {
    const policies = rateLimitPolicies();

    expect(policies.authChallenge.max).toBeGreaterThan(0);
    expect(policies.authVerify.max).toBeGreaterThan(0);
    expect(policies.authChallenge.keyBy).toBe("ip");
    expect(policies.authVerify.keyBy).toBe("ip");
    expect(policies.authChallenge.prefix).not.toBe(policies.authVerify.prefix);
    expect(policies.authChallenge.hook).toBe("onRequest");
    expect(policies.authVerify.hook).toBe("onRequest");
  });
});
