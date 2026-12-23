import { describe, expect, it } from "vitest";
import { AuditAction } from "../src/services/audit-actions";
import { retryDelayMs, SETTLEMENT_RETRY_POLICY } from "../src/services/job-retry";
import {
  treasuryHistoryQuerySchema,
  treasuryProposalRejectSchema,
} from "../src/validations/treasury";

describe("treasury history pagination and filtering (#1264)", () => {
  it("accepts pagination and direction/status/asset filters", () => {
    const parsed = treasuryHistoryQuerySchema.parse({
      limit: "20",
      direction: "deposit",
      status: "confirmed",
      assetCode: "XLM",
    });
    expect(parsed.limit).toBe(20);
    expect(parsed.direction).toBe("deposit");
    expect(parsed.status).toBe("confirmed");
  });

  it("rejects invalid status and out-of-range limits", () => {
    expect(treasuryHistoryQuerySchema.safeParse({ status: "unknown" }).success).toBe(false);
    expect(treasuryHistoryQuerySchema.safeParse({ limit: "500" }).success).toBe(false);
  });
});

describe("settlement worker retry logic (#1265)", () => {
  it("produces bounded exponential delays for transient failures", () => {
    const first = retryDelayMs(1, SETTLEMENT_RETRY_POLICY);
    const second = retryDelayMs(2, SETTLEMENT_RETRY_POLICY);
    expect(first).toBeGreaterThanOrEqual(0);
    expect(second).toBeGreaterThanOrEqual(first);
  });
});

describe("treasury proposal rejection validation (#1267)", () => {
  it("accepts a sanitized reason and rejects unknown fields", () => {
    expect(treasuryProposalRejectSchema.safeParse({ reason: "Duplicate proposal" }).success).toBe(true);
    expect(treasuryProposalRejectSchema.safeParse({ reason: "x".repeat(501) }).success).toBe(false);
    expect(treasuryProposalRejectSchema.safeParse({ reason: "ok", secret: "nope" }).success).toBe(false);
  });
});

describe("treasury proposal submission audit vocabulary (#1280)", () => {
  it("pins canonical multisig submission actions", () => {
    expect(AuditAction.TREASURY_PROPOSAL_SUBMITTED).toBe("treasury.proposal.submitted");
    expect(AuditAction.TREASURY_PROPOSAL_REJECTED).toBe("treasury.proposal.rejected");
  });
});
