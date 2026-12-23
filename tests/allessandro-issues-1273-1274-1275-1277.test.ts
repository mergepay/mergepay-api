import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { Keypair } from "@stellar/stellar-sdk";
import { sep10ChallengeRequestSchema, sep10VerifyRequestSchema } from "../src/validations/sep10";
import { memberRoleSchema } from "../src/schemas/groups";

describe("SEP-10 authentication hardening (#1273, #1275)", () => {
  it("requires a valid Stellar account for challenge requests", () => {
    expect(sep10ChallengeRequestSchema.safeParse({ account: Keypair.random().publicKey() }).success).toBe(true);
    expect(sep10ChallengeRequestSchema.safeParse({ account: "invalid" }).success).toBe(false);
  });

  it("rejects malformed verification envelopes and wrong network passphrases", () => {
    expect(sep10VerifyRequestSchema.safeParse({ transaction: "AAAA" }).success).toBe(false);
    expect(
      sep10VerifyRequestSchema.safeParse({
        transaction: "AAAA",
        network_passphrase: "not the configured network",
      }).success
    ).toBe(false);
  });
});

describe("migration drift check workflow (#1274)", () => {
  it("keeps drift validation scripts wired", () => {
    const pkg = JSON.parse(readFileSync(path.resolve(__dirname, "../package.json"), "utf-8"));
    expect(pkg.scripts["prisma:validate"]).toBeTruthy();
    expect(pkg.scripts["prisma:check-drift"]).toBeTruthy();
    const cli = readFileSync(path.resolve(__dirname, "../scripts/check-migration-health.ts"), "utf-8");
    expect(cli).toContain("runMigrationHealthCli(process.argv)");
  });
});

describe("group member role update validation (#1277)", () => {
  it("accepts admin/member roles and rejects unknown fields", () => {
    expect(memberRoleSchema.safeParse({ role: "admin" }).success).toBe(true);
    expect(memberRoleSchema.safeParse({ role: "owner" }).success).toBe(false);
    expect(memberRoleSchema.safeParse({ role: "admin", extra: true }).success).toBe(false);
  });
});
