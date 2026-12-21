import { describe, expect, it } from "vitest";
import {
  depositLimitsSchema,
  EXPENSE_RATE_LIMIT,
  expireProposals,
  MIGRATION_EXIT,
  migrationHealth,
} from "./operationalHelpers";

describe("operational helpers", () => {
  it("reports migration drift with explicit exit codes (#1248)", () => {
    expect(migrationHealth([]).exitCode).toBe(MIGRATION_EXIT.ok);
    const drift = migrationHealth(["missing migration"]);
    expect(drift.exitCode).toBe(MIGRATION_EXIT.drift);
    expect(drift.details[0]).toContain("missing migration");
  });

  it("validates SEP-24 deposit limit inputs (#1249)", () => {
    const address = "G" + "A".repeat(55);
    expect(depositLimitsSchema.safeParse({ asset_code: "USDC", account: address }).success).toBe(true);
    expect(depositLimitsSchema.safeParse({ asset_code: "bad!", account: address }).success).toBe(false);
    expect(depositLimitsSchema.safeParse({ asset_code: "USDC", account: "bad" }).success).toBe(false);
  });

  it("expires only pending proposals past expiry (#1250)", () => {
    const proposals = [
      { id: "a", expiresAt: 10, status: "PENDING" },
      { id: "b", expiresAt: 10, status: "SIGNED" },
      { id: "c", expiresAt: 100, status: "PENDING" },
    ];
    expect(expireProposals(proposals, 50).map((p) => p.id)).toEqual(["a"]);
  });

  it("scopes expense rate limits per identity (#1251)", () => {
    expect(EXPENSE_RATE_LIMIT.keyGenerator("u1", "1.2.3.4")).toBe("u1:1.2.3.4");
  });
});
