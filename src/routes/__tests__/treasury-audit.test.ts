import { describe, expect, it, vi } from "vitest";
import { auditMultisigActionTx } from "../../services/audit";
import { AuditAction } from "../../services/audit-actions";

type Tx = Parameters<typeof auditMultisigActionTx>[0];

describe("treasury audit writes", () => {
  it.each([
    AuditAction.TREASURY_PROPOSAL_CREATED,
    AuditAction.TREASURY_PROPOSAL_SIGNED,
    AuditAction.TREASURY_PROPOSAL_SUBMITTED,
  ])("records %s on the caller's transaction", async (action) => {
    const create = vi.fn().mockResolvedValue({});
    const tx = { auditLog: { create } } as unknown as Tx;
    const params = { userId: "actor", groupId: "group", proposalId: "proposal", action };
    await auditMultisigActionTx(tx, params);
    expect(create).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        userId: "actor", groupId: "group", action,
        entityType: "treasury_proposal", entityId: "proposal",
      }),
    });
    create.mockRejectedValueOnce(new Error("audit unavailable"));
    await expect(auditMultisigActionTx(tx, params)).rejects.toThrow("audit unavailable");
  });
});
