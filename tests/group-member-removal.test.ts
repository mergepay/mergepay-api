/**
 * Zod request validation, admin authorization, archived-group protection,
 * last-admin invariant, and transactional audit logging for group member
 * removal (issue #1288).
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
import { removeGroupMember } from "../src/services/groups";
import { AuditAction } from "../src/services/audit-actions";

const GROUP_ID = "grp_remove_test_1";
const ADMIN = { id: "usr_admin_1", pk: Keypair.random().publicKey() };
const MEMBER = { id: "usr_member_2", pk: Keypair.random().publicKey() };
const OUTSIDER = { id: "usr_outsider_3", pk: Keypair.random().publicKey() };

function bearer(user: { id: string; pk: string }): string {
  return `Bearer ${signToken({ id: user.id, stellarPublicKey: user.pk })}`;
}

describe("DELETE /api/v1/groups/:id/members/:memberId (#1288)", () => {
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

  it("rejects unauthenticated requests with 401", async () => {
    const app = await buildApp({ rateLimit: "off" });
    await app.ready();

    const res = await app.inject({
      method: "DELETE",
      url: `/api/v1/groups/${GROUP_ID}/members/${MEMBER.id}`,
    });

    expect(res.statusCode).toBe(401);
    expect(h.prisma.groupMember.delete).not.toHaveBeenCalled();
    await app.close();
  });

  it("rejects non-admin members and non-members with 403 Forbidden", async () => {
    h.prisma.groupMember.findUnique.mockImplementation(async ({ where }: any) => {
      const uid = where?.groupId_userId?.userId;
      if (uid === MEMBER.id) return { groupId: GROUP_ID, userId: MEMBER.id, role: "member" };
      return null;
    });

    const app = await buildApp({ rateLimit: "off" });
    await app.ready();

    const memberRes = await app.inject({
      method: "DELETE",
      url: `/api/v1/groups/${GROUP_ID}/members/${ADMIN.id}`,
      headers: { authorization: bearer(MEMBER) },
    });
    expect(memberRes.statusCode).toBe(403);

    const outsiderRes = await app.inject({
      method: "DELETE",
      url: `/api/v1/groups/${GROUP_ID}/members/${MEMBER.id}`,
      headers: { authorization: bearer(OUTSIDER) },
    });
    expect(outsiderRes.statusCode).toBe(403);
    expect(h.prisma.groupMember.delete).not.toHaveBeenCalled();
    await app.close();
  });

  it("rejects malformed memberId with 400 VALIDATION_ERROR before deleting", async () => {
    h.prisma.groupMember.findUnique.mockImplementation(async ({ where }: any) => {
      if (where?.groupId_userId?.userId === ADMIN.id) {
        return { groupId: GROUP_ID, userId: ADMIN.id, role: "admin" };
      }
      return null;
    });

    const app = await buildApp({ rateLimit: "off" });
    await app.ready();

    const res = await app.inject({
      method: "DELETE",
      url: `/api/v1/groups/${GROUP_ID}/members/bad!id$`,
      headers: { authorization: bearer(ADMIN) },
    });

    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe("VALIDATION_ERROR");
    expect(h.prisma.groupMember.delete).not.toHaveBeenCalled();
    await app.close();
  });

  it("returns 404 when the target member does not exist in the group", async () => {
    h.prisma.groupMember.findUnique.mockImplementation(async ({ where }: any) => {
      if (where?.groupId_userId?.userId === ADMIN.id) {
        return { groupId: GROUP_ID, userId: ADMIN.id, role: "admin" };
      }
      return null;
    });

    const app = await buildApp({ rateLimit: "off" });
    await app.ready();

    const res = await app.inject({
      method: "DELETE",
      url: `/api/v1/groups/${GROUP_ID}/members/usr_missing_99`,
      headers: { authorization: bearer(ADMIN) },
    });

    expect(res.statusCode).toBe(404);
    expect(h.prisma.groupMember.delete).not.toHaveBeenCalled();
    await app.close();
  });

  it("removes a target member and records a transactional GROUP_MEMBER_REMOVE audit log", async () => {
    h.prisma.groupMember.findUnique.mockImplementation(async ({ where }: any) => {
      const uid = where?.groupId_userId?.userId;
      if (uid === ADMIN.id) return { groupId: GROUP_ID, userId: ADMIN.id, role: "admin" };
      if (uid === MEMBER.id) return { groupId: GROUP_ID, userId: MEMBER.id, role: "member" };
      return null;
    });

    const app = await buildApp({ rateLimit: "off" });
    await app.ready();

    const res = await app.inject({
      method: "DELETE",
      url: `/api/v1/groups/${GROUP_ID}/members/${MEMBER.id}`,
      headers: { authorization: bearer(ADMIN) },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true });
    expect(h.prisma.groupMember.delete).toHaveBeenCalledWith({
      where: { groupId_userId: { groupId: GROUP_ID, userId: MEMBER.id } },
    });
    expect(h.prisma.auditLog.create).toHaveBeenCalledTimes(1);
    expect(h.prisma.auditLog.create.mock.calls[0][0].data).toMatchObject({
      userId: ADMIN.id,
      groupId: GROUP_ID,
      action: AuditAction.GROUP_MEMBER_REMOVE,
      entityId: MEMBER.id,
      metadata: expect.objectContaining({
        targetUserId: MEMBER.id,
        removedRole: "member",
      }),
    });
    await app.close();
  });

  it("blocks removeGroupMember on an archived group even when called directly", async () => {
    h.prisma.group.findUnique.mockResolvedValue({
      id: GROUP_ID,
      archived: true,
    });
    h.prisma.groupMember.findUnique.mockResolvedValue({
      groupId: GROUP_ID,
      userId: ADMIN.id,
      role: "admin",
    });

    await expect(
      removeGroupMember({
        actorUserId: ADMIN.id,
        groupId: GROUP_ID,
        targetUserId: MEMBER.id,
      })
    ).rejects.toMatchObject({ status: 403 });
    expect(h.prisma.groupMember.delete).not.toHaveBeenCalled();
  });

  it("rejects malformed ids at the service boundary before any DB call", async () => {
    await expect(
      removeGroupMember({
        actorUserId: ADMIN.id,
        groupId: "invalid/group!",
        targetUserId: MEMBER.id,
      })
    ).rejects.toThrow();
    expect(h.prisma.groupMember.findUnique).not.toHaveBeenCalled();
  });
});
