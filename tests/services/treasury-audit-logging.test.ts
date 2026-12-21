import { describe, it, expect, vi, beforeEach } from "vitest";
import { auditTx } from "../../src/services/audit";
import { AuditAction } from "../../src/services/audit-actions";
import { signTreasuryProposal, rejectTreasuryProposal } from "../../src/services/treasury";

vi.mock("../../src/services/audit", () => ({
  auditTx: vi.fn(),
}));

vi.mock("../../src/db", () => ({
  prisma: {
    treasuryProposal: {
      update: vi.fn().mockResolvedValue({}),
    },
    $transaction: vi.fn(async (cb) => cb({
      treasuryProposal: {
        update: vi.fn().mockResolvedValue({}),
      },
    })),
  },
}));

describe("Treasury Multisig Audit Logging", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("calls auditTx when signing a treasury proposal", async () => {
    await signTreasuryProposal({
      proposalId: "prop-123",
      userId: "user-1",
      actorPublicKey: "pubkey-abc",
      groupId: "group-1",
    });

    expect(auditTx).toHaveBeenCalledTimes(1);
    const callArg = vi.mocked(auditTx).mock.calls[0][1];
    expect(callArg.metadata).toMatchObject({
      proposalId: "prop-123",
      signerPublicKey: "pubkey-abc",
      outcome: "SUCCESS",
    });
    expect(callArg.metadata).not.toHaveProperty("envelope");
    expect(callArg.metadata).not.toHaveProperty("privateKey");
  });

  it("calls auditTx when rejecting a treasury proposal", async () => {
    await rejectTreasuryProposal({
      proposalId: "prop-456",
      userId: "user-2",
      actorPublicKey: "pubkey-xyz",
      groupId: "group-1",
      reason: "Invalid destination",
    });

    expect(auditTx).toHaveBeenCalledTimes(1);
    const callArg = vi.mocked(auditTx).mock.calls[0][1];
    expect(callArg.metadata).toMatchObject({
      proposalId: "prop-456",
      signerPublicKey: "pubkey-xyz",
      outcome: "REJECTED",
      reason: "Invalid destination",
    });
    expect(callArg.metadata).not.toHaveProperty("envelope");
    expect(callArg.metadata).not.toHaveProperty("privateKey");
  });
});
