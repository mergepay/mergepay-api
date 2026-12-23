import { describe, expect, it } from "vitest";
import { AuditAction } from "../src/services/audit-actions";
import { isTransientHorizonError } from "../src/utils/retry";

describe("Horizon retry and member audit (#1269, #1270)", () => {
  it("classifies transient failures and pins audit actions", () => {
    expect(isTransientHorizonError({ response: { status: 503 } })).toBe(true);
    expect(AuditAction.GROUP_MEMBER_REMOVE).toBe("group.member_remove");
    expect(AuditAction.GROUP_MEMBER_ROLE_CHANGE).toBe("group.member_role_change");
  });
});

describe("SEP-24 deposit audit action (#1271)", () => {
  it("pins the canonical deposit action", () => {
    expect(AuditAction.ANCHOR_DEPOSIT_STARTED).toBe("anchor.deposit.started");
  });
});
