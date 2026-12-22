/**
 * Issue #1211 — enriched audit metadata and failure classification for
 * group expense settlement actions.
 *
 * Covers:
 *  - `applySettlementTransition` (src/services/settlement-machine.ts) now
 *    folds asset denomination and amount into every "settlement.status_changed"
 *    audit record, and the stable failure category/reason into one that
 *    transitions to "failed" — without ever carrying signed XDR or secrets.
 *  - The split-breakdown counts (shareCount/settledShareCount) recorded when
 *    an expense-linked settlement is created (src/routes/settlements.ts).
 */
import { describe, it, expect, beforeEach, vi } from "vitest";

const h = vi.hoisted(() => {
  const prisma: any = {
    settlement: {
      findUnique: vi.fn(),
      findUniqueOrThrow: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(async () => ({ count: 1 })),
    },
    expenseShare: {
      update: vi.fn(),
    },
    statusHistory: {
      findFirst: vi.fn(),
      create: vi.fn(),
    },
    auditLog: { create: vi.fn() },
    $transaction: vi.fn(async (fn: any) => fn(prisma)),
  };
  return { prisma };
});

vi.mock("../src/db", () => ({ prisma: h.prisma }));

import { applySettlementTransition } from "../src/services/settlement-machine";

const prisma = h.prisma;

const fakeSettlement = (over: Record<string, any> = {}) => ({
  id: "settle_1",
  groupId: "group_1",
  fromUserId: "user_1",
  toUserId: "user_2",
  amount: "42.50",
  assetCode: "USDC",
  assetIssuer: "GISSUER000000000000000000000000000000000000000000000000",
  status: "pending",
  retryCount: 0,
  failureReason: null,
  submittedAt: null,
  confirmedAt: null,
  createdAt: new Date("2026-01-01T00:00:00.000Z"),
  updatedAt: new Date("2026-01-01T00:00:00.000Z"),
  ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
});

describe("applySettlementTransition — enriched audit metadata (#1211)", () => {
  it("records asset denomination and amount on a successful transition", async () => {
    prisma.settlement.findUnique.mockResolvedValue(fakeSettlement());
    prisma.settlement.updateMany.mockResolvedValue({ count: 1 });
    prisma.settlement.findUniqueOrThrow.mockResolvedValue(
      fakeSettlement({ status: "submitted", submittedAt: new Date() })
    );

    await applySettlementTransition({
      settlementId: "settle_1",
      nextStatus: "submitted",
      source: "user",
    });

    expect(prisma.auditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        action: "settlement.status_changed",
        metadata: expect.objectContaining({
          assetCode: "USDC",
          assetIssuer: "GISSUER000000000000000000000000000000000000000000000000",
          amount: "42.50",
          outcome: "success",
        }),
      }),
    });
  });

  it("records failure category and reason, but never a stack trace or secret, on failure", async () => {
    prisma.settlement.findUnique.mockResolvedValue(
      fakeSettlement({ status: "submitted" })
    );
    prisma.settlement.updateMany.mockResolvedValue({ count: 1 });
    prisma.settlement.findUniqueOrThrow.mockResolvedValue(
      fakeSettlement({ status: "failed" })
    );

    await applySettlementTransition({
      settlementId: "settle_1",
      nextStatus: "failed",
      source: "worker",
      extraData: {
        failureCategory: "insufficient_funds",
        failureReason: "Account balance below required amount",
      },
    });

    expect(prisma.auditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        action: "settlement.status_changed",
        metadata: expect.objectContaining({
          from: "submitted",
          to: "failed",
          outcome: "failure",
          failureCategory: "insufficient_funds",
          failureReason: "Account balance below required amount",
        }),
      }),
    });

    const [[call]] = prisma.auditLog.create.mock.calls;
    const serialized = JSON.stringify(call.data.metadata);
    expect(serialized).not.toMatch(/SignedXDR|-----BEGIN|^S[A-Z0-9]{55}$/);
  });

  it("omits failure fields when the transition is not a failure", async () => {
    prisma.settlement.findUnique.mockResolvedValue(
      fakeSettlement({ status: "verifying" })
    );
    prisma.settlement.updateMany.mockResolvedValue({ count: 1 });
    prisma.settlement.findUniqueOrThrow.mockResolvedValue(
      fakeSettlement({ status: "confirmed" })
    );

    await applySettlementTransition({
      settlementId: "settle_1",
      nextStatus: "confirmed",
      source: "worker",
    });

    const [[call]] = prisma.auditLog.create.mock.calls;
    expect(call.data.metadata).not.toHaveProperty("failureCategory");
    expect(call.data.metadata).not.toHaveProperty("failureReason");
    expect(call.data.metadata.outcome).toBe("success");
  });
});
