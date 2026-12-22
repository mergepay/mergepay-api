/**
 * Group balance recalculation endpoint & service tests (issue #1276).
 *
 * Covers Zod validation of query/body/params, admin-only authorization,
 * empty groups, inactive member filtering, exact BigInt stroop zero-sum
 * verification, and transactional `group.balance_recalc` audit logging.
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import { Keypair } from "@stellar/stellar-sdk";

const h = vi.hoisted(() => {
  const model = () => ({
    create: vi.fn(async () => ({})),
    createMany: vi.fn(async () => ({})),
    findUnique: vi.fn(async () => null),
    findFirst: vi.fn(async () => null),
    findMany: vi.fn(async () => []),
    update: vi.fn(async () => ({})),
    updateMany: vi.fn(async () => ({ count: 0 })),
    upsert: vi.fn(async () => ({})),
    delete: vi.fn(async () => ({})),
    deleteMany: vi.fn(async () => ({ count: 0 })),
    count: vi.fn(async () => 0),
  });
  const prisma: any = {
    user: model(),
    group: model(),
    groupMember: model(),
    expense: model(),
    expenseShare: model(),
    settlement: model(),
    treasuryTransaction: model(),
    invite: model(),
    invitation: model(),
    anchorSession: model(),
    auditLog: model(),
    idempotencyKey: model(),
    refreshToken: model(),
    withdrawal: model(),
    $queryRawUnsafe: vi.fn(async () => [{ "?column?": 1 }]),
    $transaction: vi.fn(async (arg: any) =>
      typeof arg === "function" ? arg(prisma) : Promise.all(arg)
    ),
    $queryRaw: vi.fn(),
    $executeRaw: vi.fn(async () => 1),
    $disconnect: vi.fn(),
  };
  return { prisma };
});

vi.mock("../src/db", () => ({ prisma: h.prisma }));

import { buildApp } from "../src/app";
import { signToken } from "../src/services/jwt";
import { AuditAction } from "../src/services/audit-actions";

const GROUP_ID = "grp_recalc_1";
const ADMIN = { id: "usr_admin", pk: Keypair.random().publicKey() };
const MEMBER = { id: "usr_member", pk: Keypair.random().publicKey() };
const FORMER = { id: "usr_former", pk: Keypair.random().publicKey() };

function bearer(user: { id: string; pk: string }): string {
  return `Bearer ${signToken({ id: user.id, stellarPublicKey: user.pk })}`;
}

describe("POST /api/v1/groups/:id/balance/recalculate (#1276)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.prisma.user.findUnique.mockImplementation(async ({ where }: any) => {
      for (const u of [ADMIN, MEMBER, FORMER]) {
        if (where?.id === u.id) return { id: u.id, stellarPublicKey: u.pk };
      }
      return null;
    });
    h.prisma.group.findUnique.mockResolvedValue({
      id: GROUP_ID,
      archived: false,
    });
    h.prisma.groupMember.findUnique.mockImplementation(async ({ where }: any) => {
      const uid = where?.groupId_userId?.userId;
      if (uid === ADMIN.id) return { groupId: GROUP_ID, userId: ADMIN.id, role: "admin" };
      if (uid === MEMBER.id) return { groupId: GROUP_ID, userId: MEMBER.id, role: "member" };
      return null;
    });
    h.prisma.groupMember.findMany.mockResolvedValue([
      { userId: ADMIN.id },
      { userId: MEMBER.id },
    ]);
  });

  it("recalculates exact multi-currency balances with zero-sum verification and records group.balance_recalc audit log", async () => {
    h.prisma.expense.findMany.mockResolvedValue([
      {
        id: "exp_1",
        groupId: GROUP_ID,
        payerUserId: ADMIN.id,
        assetCode: "XLM",
        assetIssuer: null,
        shares: [
          { userId: ADMIN.id, shareAmount: "33.3333334", status: "settled" },
          { userId: MEMBER.id, shareAmount: "33.3333333", status: "pending" },
          { userId: FORMER.id, shareAmount: "33.3333333", status: "pending" },
        ],
      },
    ]);
    h.prisma.settlement.findMany.mockResolvedValue([
      {
        id: "set_1",
        groupId: GROUP_ID,
        fromUserId: MEMBER.id,
        toUserId: ADMIN.id,
        amount: "10.0000000",
        status: "confirmed",
        assetCode: "XLM",
        assetIssuer: null,
      },
    ]);

    const app = await buildApp({ rateLimit: "off" });
    await app.ready();

    const res = await app.inject({
      method: "POST",
      url: `/api/v1/groups/${GROUP_ID}/balance/recalculate?includeInactiveMembers=true`,
      headers: {
        authorization: bearer(ADMIN),
        "content-type": "application/json",
      },
      payload: { reason: "post-settlement audit check" },
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body).toMatchObject({
      groupId: GROUP_ID,
      asset: "ALL",
      includeInactiveMembers: true,
      memberCount: 2,
      expenseCount: 1,
      settlementCount: 1,
      zeroSumVerified: true,
    });
    expect(body.assetBalances).toHaveLength(1);
    expect(body.assetBalances[0].zeroSumVerified).toBe(true);
    expect(body.assetBalances[0].discrepancyStroops).toBe("0");
    // Includes former member because includeInactiveMembers=true.
    expect(
      body.assetBalances[0].balances.some((b: any) => b.userId === FORMER.id)
    ).toBe(true);

    expect(h.prisma.auditLog.create).toHaveBeenCalledTimes(1);
    expect(h.prisma.auditLog.create.mock.calls[0][0].data).toMatchObject({
      userId: ADMIN.id,
      groupId: GROUP_ID,
      action: AuditAction.GROUP_BALANCE_RECALC,
      entityType: "group",
      entityId: GROUP_ID,
      metadata: expect.objectContaining({
        asset: "ALL",
        zeroSumVerified: true,
        reason: "post-settlement audit check",
      }),
    });
    await app.close();
  });

  it("handles empty groups cleanly and excludes inactive members by default", async () => {
    h.prisma.expense.findMany.mockResolvedValue([]);
    h.prisma.settlement.findMany.mockResolvedValue([]);

    const app = await buildApp({ rateLimit: "off" });
    await app.ready();

    const emptyRes = await app.inject({
      method: "POST",
      url: `/api/v1/groups/${GROUP_ID}/balance/recalculate`,
      headers: { authorization: bearer(ADMIN) },
    });

    expect(emptyRes.statusCode).toBe(200);
    expect(emptyRes.json()).toMatchObject({
      groupId: GROUP_ID,
      expenseCount: 0,
      settlementCount: 0,
      zeroSumVerified: true,
      assetBalances: [],
    });

    // With an expense involving a former member, default includeInactiveMembers=false hides the former member.
    h.prisma.expense.findMany.mockResolvedValue([
      {
        id: "exp_2",
        groupId: GROUP_ID,
        payerUserId: ADMIN.id,
        assetCode: "USDC",
        assetIssuer: null,
        shares: [
          { userId: ADMIN.id, shareAmount: "25.00", status: "settled" },
          { userId: FORMER.id, shareAmount: "25.00", status: "pending" },
        ],
      },
    ]);
    const filteredRes = await app.inject({
      method: "POST",
      url: `/api/v1/groups/${GROUP_ID}/balance/recalculate?asset=USDC`,
      headers: { authorization: bearer(ADMIN) },
    });
    expect(filteredRes.statusCode).toBe(200);
    const filteredBody = filteredRes.json();
    expect(filteredBody.zeroSumVerified).toBe(true);
    expect(
      filteredBody.assetBalances[0].balances.some((b: any) => b.userId === FORMER.id)
    ).toBe(false);
    await app.close();
  });

  it("rejects unauthorized callers (401/403) and invalid Zod query/body inputs (400)", async () => {
    const app = await buildApp({ rateLimit: "off" });
    await app.ready();

    const unauth = await app.inject({
      method: "POST",
      url: `/api/v1/groups/${GROUP_ID}/balance/recalculate`,
    });
    expect(unauth.statusCode).toBe(401);

    const nonAdmin = await app.inject({
      method: "POST",
      url: `/api/v1/groups/${GROUP_ID}/balance/recalculate`,
      headers: { authorization: bearer(MEMBER) },
    });
    expect(nonAdmin.statusCode).toBe(403);

    const badAsset = await app.inject({
      method: "POST",
      url: `/api/v1/groups/${GROUP_ID}/balance/recalculate?asset=DOGE`,
      headers: { authorization: bearer(ADMIN) },
    });
    expect(badAsset.statusCode).toBe(400);
    expect(badAsset.json().code).toBe("VALIDATION_ERROR");

    const unknownField = await app.inject({
      method: "POST",
      url: `/api/v1/groups/${GROUP_ID}/balance/recalculate`,
      headers: {
        authorization: bearer(ADMIN),
        "content-type": "application/json",
      },
      payload: { unexpectedKey: true },
    });
    expect(unknownField.statusCode).toBe(400);
    expect(unknownField.json().code).toBe("VALIDATION_ERROR");
    expect(h.prisma.auditLog.create).not.toHaveBeenCalled();
    await app.close();
  });
});
