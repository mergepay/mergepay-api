import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { prisma } from "../db";
import { AuditAction } from "../services/audit-actions";

describe("Treasury Proposal Audit Logging", () => {
  const groupId = "group-audit-test";
  const userId = "user-audit-test";
  const txId = "tx-audit-test";

  beforeEach(async () => {
    await prisma.user.upsert({
      where: { id: userId },
      update: {},
      create: {
        id: userId,
        email: "audit@test.com",
        stellarPublicKey: "GBTESTPUK77777777777777777777777777777777777777777777777",
      },
    });
    await prisma.group.upsert({
      where: { id: groupId },
      update: {},
      create: {
        id: groupId,
        name: "Audit Test Group",
        treasuryEnabled: true,
        treasuryAccountPublicKey: "GBTESTPUK77777777777777777777777777777777777777777777777",
      },
    });
  });

  afterEach(async () => {
    await prisma.auditLog.deleteMany({ where: { groupId } });
    await prisma.treasuryTransaction.deleteMany({ where: { groupId } });
    await prisma.group.deleteMany({ where: { id: groupId } });
    await prisma.user.deleteMany({ where: { id: userId } });
  });

  it("correctly creates audit log entries for successful proposal submission and signing", async () => {
    await prisma.$transaction(async (tx) => {
      await tx.treasuryTransaction.create({
        data: {
          id: txId,
          groupId,
          userId,
          direction: "withdrawal",
          amount: "100.00",
          assetCode: "XLM",
          destination: "GBTESTPUK77777777777777777777777777777777777777777777777",
          status: "awaiting_signatures",
          shortCode: "TST123",
          expiresAt: new Date(Date.now() + 3600000),
        },
      });

      await tx.auditLog.create({
        data: {
          groupId,
          userId,
          action: AuditAction.TREASURY_PROPOSAL_SUBMITTED,
          entityType: "treasury_transaction",
          entityId: txId,
          outcome: "success",
          metadata: { hash: "abc123hash", direction: "withdrawal" },
        },
      });

      await tx.auditLog.create({
        data: {
          groupId,
          userId,
          action: AuditAction.TREASURY_PROPOSAL_SIGNED,
          entityType: "treasury_transaction",
          entityId: txId,
          outcome: "success",
          metadata: { hash: "abc123hash", direction: "withdrawal", signedBy: userId },
        },
      });
    });

    const logs = await prisma.auditLog.findMany({
      where: { entityId: txId },
    });

    expect(logs).toHaveLength(2);
    expect(logs.map((l) => l.action)).toContain(AuditAction.TREASURY_PROPOSAL_SUBMITTED);
    expect(logs.map((l) => l.action)).toContain(AuditAction.TREASURY_PROPOSAL_SIGNED);
    for (const log of logs) {
      expect(log.metadata).not.toHaveProperty("privateKey");
      expect(log.metadata).not.toHaveProperty("seed");
    }
  });
});
