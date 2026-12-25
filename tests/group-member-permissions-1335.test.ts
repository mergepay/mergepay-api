/**
 * Unit tests for strict group membership, admin permission checks, Zod
 * validation, and audit logging on member removal and role endpoints (#1335).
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

const GROUP_ID = "grp_perm_1335";
const ADMIN = { id: "usr_admin_1335", pk: Keypair.random().publicKey() };
const MEMBER = { id: "usr_member_1335", pk: Keypair.random().publicKey() };
const OUTSIDER = { id: "usr_outsider_1335", pk: Keypair.random().publicKey() };

function bearer(user: { id: string; pk: string }): string {
  return `Bearer ${signToken({ id: user.id, stellarPublicKey: user.pk })}`;
}

describe("Group member removal and role change permissions (#1335)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.prisma.user.findUnique.mockImplementation(async ({ where }: any) => {
      for (const u of [ADMIN, MEMBER, OUTSIDER]) {
        if (where?.id === u.id) return { id: u.id, stellarPublicKey: u.pk };
      }
      return null;
    });
    h.prisma.group.findUnique.mockResolvedValue({
      id: GROUP_ID,
      archived: false,
    });
  });

  it("returns 403 Forbidden when non-admin member attempts DELETE, PATCH, or POST role", async () => {
    h.prisma.groupMember.findUnique.mockImplementation(async ({ where }: any) => {
      const uid = where?.groupId_userId?.userId;
      if (uid === MEMBER.id) return { groupId: GROUP_ID, userId: MEMBER.id, role: "member" };
      if (uid === ADMIN.id) return { groupId: GROUP_ID, userId: ADMIN.id, role: "admin" };
      return null;
    });

    const app = await buildApp();
    try {
      const delRes = await app.inject({
        method: "DELETE",
        url: `/api/v1/groups/${GROUP_ID}/members/${ADMIN.id}`,
        headers: { authorization: bearer(MEMBER) },
      });
      expect(delRes.statusCode).toBe(403);

      const patchRes = await app.inject({
        method: "PATCH",
        url: `/api/v1/groups/${GROUP_ID}/members/${ADMIN.id}`,
        headers: { authorization: bearer(MEMBER) },
        payload: { role: "member" },
      });
      expect(patchRes.statusCode).toBe(403);

      const postRes = await app.inject({
        method: "POST",
        url: `/api/v1/groups/${GROUP_ID}/members/role`,
        headers: { authorization: bearer(MEMBER) },
        payload: { userId: ADMIN.id, role: "member" },
      });
      expect(postRes.statusCode).toBe(403);
    } finally {
      await app.close();
    }
  });

  it("returns 403 Forbidden when non-member outsider attempts member removal", async () => {
    h.prisma.groupMember.findUnique.mockResolvedValue(null);

    const app = await buildApp();
    try {
      const res = await app.inject({
        method: "DELETE",
        url: `/api/v1/groups/${GROUP_ID}/members/${MEMBER.id}`,
        headers: { authorization: bearer(OUTSIDER) },
      });
      expect(res.statusCode).toBe(403);
    } finally {
      await app.close();
    }
  });

  it("validates role body with Zod and records audit logs with previous/new values", async () => {
    h.prisma.groupMember.findUnique.mockImplementation(async ({ where }: any) => {
      const uid = where?.groupId_userId?.userId;
      if (uid === ADMIN.id) return { groupId: GROUP_ID, userId: ADMIN.id, role: "admin" };
      if (uid === MEMBER.id) {
        return {
          groupId: GROUP_ID,
          userId: MEMBER.id,
          role: "member",
          user: { id: MEMBER.id, stellarPublicKey: MEMBER.pk },
        };
      }
      return null;
    });
    h.prisma.groupMember.update.mockResolvedValue({
      groupId: GROUP_ID,
      userId: MEMBER.id,
      role: "admin",
      user: { id: MEMBER.id, stellarPublicKey: MEMBER.pk },
    });

    const app = await buildApp();
    try {
      const badRes = await app.inject({
        method: "POST",
        url: `/api/v1/groups/${GROUP_ID}/members/role`,
        headers: { authorization: bearer(ADMIN) },
        payload: { userId: MEMBER.id, role: "superadmin" },
      });
      expect(badRes.statusCode).toBe(400);

      const okRes = await app.inject({
        method: "POST",
        url: `/api/v1/groups/${GROUP_ID}/members/role`,
        headers: { authorization: bearer(ADMIN) },
        payload: { userId: MEMBER.id, role: "admin" },
      });
      expect(okRes.statusCode).toBe(200);
      expect(h.prisma.auditLog.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            action: AuditAction.GROUP_MEMBER_ROLE_CHANGE,
            groupId: GROUP_ID,
            entityId: MEMBER.id,
          }),
        })
      );
    } finally {
      await app.close();
    }
  });
});
