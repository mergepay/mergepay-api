/**
 * Issue #1228 verification: expense settlement endpoints already validate
 * every request with Zod (`settleExpensePayloadSchema`,
 * `freeformSettlementPayloadSchema`, `settlementConfirmPayloadSchema`,
 * `settlementExecutePayloadSchema` — all `.parse()`d in
 * src/routes/settlements.ts) and check group membership before executing
 * settlement logic (`requireGroupRole`/`requireActiveMembership`/
 * `requireMembership` from src/services/access.ts, called on every mutating
 * route). State-changing settlement actions write audit rows via
 * `auditTx`/`logActionTx`/`audit` (src/services/audit.ts) inside the same
 * transaction as the mutation. Full route-level coverage, including
 * non-member rejection, already exists across tests/*settlement*.test.ts and
 * tests/group-access.test.ts; this file pins the membership-check contract
 * itself, in one small, dependency-free place.
 */
import { describe, it, expect, vi } from "vitest";
import { requireMembership, requireAdmin } from "../src/services/access";
import {
  settleExpensePayloadSchema,
  freeformSettlementPayloadSchema,
} from "../src/validations/settlement";

function fakeDb(member: { role: string } | null, group: { id: string; archived: boolean } | null) {
  return {
    groupMember: { findUnique: vi.fn(async () => member) },
    group: { findUnique: vi.fn(async () => group) },
  } as any;
}

describe("expense settlement membership verification (#1228)", () => {
  it("rejects a non-member of an existing group with 403 (never a database row leak)", async () => {
    const db = fakeDb(null, { id: "group_1", archived: false });
    await expect(requireMembership("group_1", "user_outsider", db)).rejects.toMatchObject({
      statusCode: 403,
    });
  });

  it("reports a non-existent group as 404, distinct from 403 for an existing one", async () => {
    const db = fakeDb(null, null);
    await expect(requireMembership("group_ghost", "user_outsider", db)).rejects.toMatchObject({
      statusCode: 404,
    });
  });

  it("rejects a plain member attempting an admin-only settlement action", async () => {
    const db = fakeDb({ role: "member" }, { id: "group_1", archived: false });
    await expect(requireAdmin("group_1", "user_member", db)).rejects.toMatchObject({
      statusCode: 403,
    });
  });

  it("allows an admin member through requireAdmin", async () => {
    const db = fakeDb({ role: "admin" }, { id: "group_1", archived: false });
    await expect(requireAdmin("group_1", "user_admin", db)).resolves.toMatchObject({
      role: "admin",
    });
  });
});

describe("expense settlement request validation (#1228)", () => {
  it("rejects a settle-expense payload with an assetIssuer but no assetCode", () => {
    const result = settleExpensePayloadSchema.safeParse({
      assetIssuer: "GDOGUGOR3JGMBZIR3S66ULKNO4XKP22XYG22SLUSQLYS6OKLZKYWZRHJ",
    });
    expect(result.success).toBe(false);
  });

  it("rejects a freeform settlement with a missing amount", () => {
    const result = freeformSettlementPayloadSchema.safeParse({
      toUserId: "user_1",
      assetCode: "XLM",
      assetIssuer: null,
    });
    expect(result.success).toBe(false);
  });

  it("rejects a freeform settlement body with an unknown field", () => {
    const result = freeformSettlementPayloadSchema.safeParse({
      toUserId: "user_1",
      amount: "10",
      assetCode: "XLM",
      assetIssuer: null,
      secretKey: "SDOESNOTBELONGHERE",
    });
    expect(result.success).toBe(false);
  });
});
