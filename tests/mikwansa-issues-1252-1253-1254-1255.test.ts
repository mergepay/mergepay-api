import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { Keypair } from "@stellar/stellar-sdk";
import { sep10ChallengeRequestSchema } from "../src/validations/sep10";
import { treasuryProposalRejectSchema } from "../src/validations/treasury";
import { isTransientHorizonError, retryWithBackoff } from "../src/utils/retry";

describe("migration health CLI enhancements (#1252)", () => {
  it("loads dotenv and exports the CLI runner", () => {
    const src = readFileSync(
      path.resolve(__dirname, "../scripts/check-migration-health.ts"),
      "utf-8"
    );
    expect(src).toContain("dotenv.config()");
    expect(src).toContain("runMigrationHealthCli(process.argv)");
  });
});

describe("treasury multisig rejection validation (#1253)", () => {
  it("accepts bounded reasons and rejects unknown fields", () => {
    expect(treasuryProposalRejectSchema.safeParse({ reason: "Duplicate" }).success).toBe(true);
    expect(treasuryProposalRejectSchema.safeParse({ reason: "x".repeat(501) }).success).toBe(false);
    expect(treasuryProposalRejectSchema.safeParse({ reason: "ok", secret: 1 }).success).toBe(false);
  });
});

describe("SEP-10 challenge validation and error handling (#1254)", () => {
  it("requires a valid Stellar account", () => {
    expect(sep10ChallengeRequestSchema.safeParse({ account: Keypair.random().publicKey() }).success).toBe(true);
    expect(sep10ChallengeRequestSchema.safeParse({}).success).toBe(false);
  });
});

describe("settlement batch verification retry policy (#1255)", () => {
  it("retries transient failures and fails fast on permanent ones", async () => {
    expect(isTransientHorizonError({ response: { status: 503 } })).toBe(true);
    expect(isTransientHorizonError({ response: { status: 400 } })).toBe(false);
    let calls = 0;
    const result = await retryWithBackoff(
      async () => {
        calls += 1;
        if (calls === 1) throw { response: { status: 503 } };
        return "ok";
      },
      { sleep: async () => undefined, jitter: false }
    );
    expect(result).toBe("ok");
    expect(calls).toBe(2);
  });
});
