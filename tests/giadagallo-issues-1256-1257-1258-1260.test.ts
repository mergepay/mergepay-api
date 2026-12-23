import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { AuditAction } from "../src/services/audit-actions";
import { freeformSettlementPayloadSchema } from "../src/validations/settlement";

describe("migration health CLI wrapper (#1256, #1260)", () => {
  const source = readFileSync(
    path.resolve(__dirname, "../scripts/check-migration-health.ts"),
    "utf-8"
  );

  it("loads local environment configuration and re-exports the CLI runner", () => {
    expect(source).toContain('import dotenv from "dotenv"');
    expect(source).toContain("dotenv.config()");
    expect(source).toContain('export * from "../src/lib/migration-health"');
    expect(source).toContain("runMigrationHealthCli(process.argv)");
  });
});

describe("settlement creation payload validation (#1257)", () => {
  it("accepts a valid strict settlement payload", () => {
    const parsed = freeformSettlementPayloadSchema.safeParse({
      toUserId: "user_123",
      amount: "12.5000000",
      assetCode: "XLM",
      assetIssuer: null,
      validitySeconds: 300,
    });
    expect(parsed.success).toBe(true);
  });

  it("rejects negative amounts and unknown fields", () => {
    expect(
      freeformSettlementPayloadSchema.safeParse({
        toUserId: "user_123",
        amount: "-1",
        assetCode: "XLM",
        assetIssuer: null,
      }).success
    ).toBe(false);
    expect(
      freeformSettlementPayloadSchema.safeParse({
        toUserId: "user_123",
        amount: "1",
        assetCode: "XLM",
        assetIssuer: null,
        unexpected: true,
      }).success
    ).toBe(false);
  });
});

describe("member removal and role change audit actions (#1258)", () => {
  it("uses canonical audit action names", () => {
    expect(AuditAction.GROUP_MEMBER_REMOVE).toBe("group.member_remove");
    expect(AuditAction.GROUP_MEMBER_ROLE_CHANGE).toBe("group.member_role_change");
  });
});
