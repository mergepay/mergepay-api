import { describe, it, expect, vi, beforeEach } from "vitest";
import { logActionTx } from "../../src/services/audit";
import { AuditAction } from "../../src/services/audit-actions";
import { signTreasuryProposal, rejectTreasuryProposal } from "../../src/services/treasury";
import { prisma } from "../../src/db";

vi.mock("../../src/services/audit", () => ({
  logActionTx: vi.fn(),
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

  it("calls logActionTx when signing a treasury proposal", async () => {
    await signTreasuryProposal({
      proposalId: "prop-123",
      userId: "user-1",
      actorPublicKey: "pubkey-abc",
      groupId: "group-1",
    });

    expect(logActionTx).toHaveBeenCalledTimes(1);
    const callArg = vi.mocked(logActionTx).mock.calls[0][0];
    expect(callArg.metadata).toMatchObject({
      proposalId: "prop-123",
      signerPublicKey: "pubkey-abc",
      outcome: "SUCCESS",
    });
    expect(callArg.metadata).not.toHaveProperty("envelope");
    expect(callArg.metadata).not.toHaveProperty("privateKey");
  });

  it("calls logActionTx when rejecting a treasury proposal", async () => {
    await rejectTreasuryProposal({
      proposalId: "prop-456",
      userId: "user-2",
      actorPublicKey: "pubkey-xyz",
      groupId: "group-1",
      reason: "Invalid destination",
    });

    expect(logActionTx).toHaveBeenCalledTimes(1);
    const callArg = vi.mocked(logActionTx).mock.calls[0][0];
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
