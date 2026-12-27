/**
 * Unit and route integration tests for Zod request validation middleware on
 * group member role mutation endpoints (#1328).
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
import {
  isRequestValidationHook,
  validateMemberRolePatchMiddleware,
  validateMemberRoleChangeMiddleware,
  createGroupMemberRoleValidationMiddleware,
} from "../src/middleware";
import {
  GROUP_ROLES,
  memberRoleSchema,
  changeMemberRoleSchema,
  strictGroupRoleParamsSchema,
  parseMemberRoleUpdateBody,
  safeParseMemberRoleUpdateBody,
  parseChangeMemberRoleBody,
  safeParseChangeMemberRoleBody,
} from "../src/validations/group-member-role";

const GROUP_ID = "grp_role_1328";
const ADMIN = { id: "usr_admin_1328", pk: Keypair.random().publicKey() };
const MEMBER = { id: "usr_member_1328", pk: Keypair.random().publicKey() };
const OUTSIDER = { id: "usr_outsider_1328", pk: Keypair.random().publicKey() };

function bearer(user: { id: string; pk: string }): string {
  return `Bearer ${signToken({ id: user.id, stellarPublicKey: user.pk })}`;
}

describe("Group member role validation schemas & middleware (#1328)", () => {
  describe("Zod schema unit tests", () => {
    it("accepts only the closed GROUP_ROLES enum values", () => {
      expect(GROUP_ROLES).toEqual(["admin", "member"]);
      expect(parseMemberRoleUpdateBody({ role: "admin" })).toEqual({ role: "admin" });
      expect(parseMemberRoleUpdateBody({ role: "member" })).toEqual({ role: "member" });
      expect(
        parseChangeMemberRoleBody({ userId: MEMBER.id, role: "admin" })
      ).toEqual({ userId: MEMBER.id, role: "admin" });
    });

    it("rejects invalid role values, missing fields, and unknown keys", () => {
      for (const invalid of [
        {},
        { role: "" },
        { role: "owner" },
        { role: "superadmin" },
        { role: "ADMIN" },
        { role: 123 },
        { role: null },
        { role: "admin", extraField: true },
      ]) {
        expect(safeParseMemberRoleUpdateBody(invalid).success).toBe(false);
      }

      for (const invalid of [
        {},
        { role: "admin" },
        { userId: MEMBER.id },
        { userId: "", role: "admin" },
        { userId: "bad;user", role: "admin" },
        { userId: "a".repeat(65), role: "admin" },
        { userId: MEMBER.id, role: "owner" },
        { userId: MEMBER.id, role: "member", isAdmin: true },
      ]) {
        expect(safeParseChangeMemberRoleBody(invalid).success).toBe(false);
      }
    });

    it("enforces strict path params for group role endpoints", () => {
      expect(strictGroupRoleParamsSchema.safeParse({ id: GROUP_ID }).success).toBe(true);
      expect(strictGroupRoleParamsSchema.safeParse({ id: "bad;id" }).success).toBe(false);
      expect(
        strictGroupRoleParamsSchema.safeParse({ id: GROUP_ID, extra: "1" }).success
      ).toBe(false);
    });

    it("exposes marked Fastify validation middleware hooks via factory", () => {
      expect(createGroupMemberRoleValidationMiddleware("patch")).toBe(
        validateMemberRolePatchMiddleware
      );
      expect(createGroupMemberRoleValidationMiddleware("change")).toBe(
        validateMemberRoleChangeMiddleware
      );
      expect(isRequestValidationHook(validateMemberRolePatchMiddleware)).toBe(true);
      expect(isRequestValidationHook(validateMemberRoleChangeMiddleware)).toBe(true);
    });
  });

  describe("Route integration tests", () => {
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
      h.prisma.groupMember.findUnique.mockImplementation(async ({ where }: any) => {
        const uid = where?.groupId_userId?.userId;
        if (uid === ADMIN.id) {
          return {
            groupId: GROUP_ID,
            userId: ADMIN.id,
            role: "admin",
            user: { id: ADMIN.id, stellarPublicKey: ADMIN.pk },
          };
        }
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
    });

    it("returns 400 Bad Request on invalid PATCH /groups/:id/members/:memberId payloads without mutating state", async () => {
      const app = await buildApp();
      try {
        for (const payload of [
          {},
          { role: "owner" },
          { role: "ADMIN" },
          { role: "admin", unexpected: true },
        ]) {
          const res = await app.inject({
            method: "PATCH",
            url: `/api/v1/groups/${GROUP_ID}/members/${MEMBER.id}`,
            headers: { authorization: bearer(ADMIN) },
            payload,
          });
          expect(res.statusCode).toBe(400);
          const body = res.json();
          expect(body.error?.code ?? body.code).toBe("VALIDATION_ERROR");
        }
        expect(h.prisma.groupMember.update).not.toHaveBeenCalled();
        expect(h.prisma.auditLog.create).not.toHaveBeenCalled();
      } finally {
        await app.close();
      }
    });

    it("returns 400 Bad Request on invalid POST /groups/:id/members/role payloads without mutating state", async () => {
      const app = await buildApp();
      try {
        for (const payload of [
          {},
          { role: "admin" },
          { userId: MEMBER.id },
          { userId: "invalid;id", role: "admin" },
          { userId: MEMBER.id, role: "superadmin" },
          { userId: MEMBER.id, role: "admin", extraKey: 1 },
        ]) {
          const res = await app.inject({
            method: "POST",
            url: `/api/v1/groups/${GROUP_ID}/members/role`,
            headers: { authorization: bearer(ADMIN) },
            payload,
          });
          expect(res.statusCode).toBe(400);
          const body = res.json();
          expect(body.error?.code ?? body.code).toBe("VALIDATION_ERROR");
        }
        expect(h.prisma.groupMember.update).not.toHaveBeenCalled();
        expect(h.prisma.auditLog.create).not.toHaveBeenCalled();
      } finally {
        await app.close();
      }
    });

    it("returns 400 Bad Request when PATCH memberId path parameter is malformed", async () => {
      const app = await buildApp();
      try {
        for (const badMemberId of ["bad!member", "a".repeat(65)]) {
          const res = await app.inject({
            method: "PATCH",
            url: `/api/v1/groups/${GROUP_ID}/members/${badMemberId}`,
            headers: { authorization: bearer(ADMIN) },
            payload: { role: "admin" },
          });
          expect(res.statusCode).toBe(400);
        }
        expect(h.prisma.groupMember.update).not.toHaveBeenCalled();
      } finally {
        await app.close();
      }
    });

    it("returns 401 Unauthorized when unauthenticated caller attempts role mutation", async () => {
      const app = await buildApp();
      try {
        const patchRes = await app.inject({
          method: "PATCH",
          url: `/api/v1/groups/${GROUP_ID}/members/${MEMBER.id}`,
          payload: { role: "admin" },
        });
        expect(patchRes.statusCode).toBe(401);

        const postRes = await app.inject({
          method: "POST",
          url: `/api/v1/groups/${GROUP_ID}/members/role`,
          payload: { userId: MEMBER.id, role: "admin" },
        });
        expect(postRes.statusCode).toBe(401);
      } finally {
        await app.close();
      }
    });

    it("returns 403 Forbidden for non-admin members and outsiders on role mutation endpoints", async () => {
      const app = await buildApp();
      try {
        for (const caller of [MEMBER, OUTSIDER]) {
          const patchRes = await app.inject({
            method: "PATCH",
            url: `/api/v1/groups/${GROUP_ID}/members/${ADMIN.id}`,
            headers: { authorization: bearer(caller) },
            payload: { role: "member" },
          });
          expect(patchRes.statusCode).toBe(403);

          const postRes = await app.inject({
            method: "POST",
            url: `/api/v1/groups/${GROUP_ID}/members/role`,
            headers: { authorization: bearer(caller) },
            payload: { userId: ADMIN.id, role: "member" },
          });
          expect(postRes.statusCode).toBe(403);
        }
        expect(h.prisma.groupMember.update).not.toHaveBeenCalled();
      } finally {
        await app.close();
      }
    });

    it("updates role and logs group.member_role_change via logActionTx for valid admin PATCH and POST", async () => {
      h.prisma.groupMember.update.mockResolvedValue({
        id: "gm_member_1328",
        groupId: GROUP_ID,
        userId: MEMBER.id,
        role: "admin",
        joinedAt: new Date("2026-12-26T00:00:00.000Z"),
        user: {
          id: MEMBER.id,
          stellarPublicKey: MEMBER.pk,
          displayName: "Member",
          createdAt: new Date("2026-12-26T00:00:00.000Z"),
        },
      });

      const app = await buildApp();
      try {
        const patchRes = await app.inject({
          method: "PATCH",
          url: `/api/v1/groups/${GROUP_ID}/members/${MEMBER.id}`,
          headers: { authorization: bearer(ADMIN) },
          payload: { role: "admin" },
        });
        expect(patchRes.statusCode).toBe(200);
        expect(patchRes.json().member.role).toBe("admin");

        const postRes = await app.inject({
          method: "POST",
          url: `/api/v1/groups/${GROUP_ID}/members/role`,
          headers: { authorization: bearer(ADMIN) },
          payload: { userId: MEMBER.id, role: "admin" },
        });
        expect(postRes.statusCode).toBe(200);
        expect(postRes.json().member).toEqual({
          userId: MEMBER.id,
          role: "admin",
        });

        expect(h.prisma.auditLog.create).toHaveBeenCalledTimes(2);
        expect(h.prisma.auditLog.create).toHaveBeenCalledWith(
          expect.objectContaining({
            data: expect.objectContaining({
              action: AuditAction.GROUP_MEMBER_ROLE_CHANGE,
              groupId: GROUP_ID,
              entityType: "group_member",
              entityId: MEMBER.id,
              metadata: expect.objectContaining({
                targetUserId: MEMBER.id,
                previousRole: "member",
                newRole: "admin",
              }),
            }),
          })
        );
      } finally {
        await app.close();
      }
    });

    it("returns 409 Conflict when demoting the last admin", async () => {
      h.prisma.groupMember.count.mockResolvedValue(1);

      const app = await buildApp();
      try {
        const res = await app.inject({
          method: "PATCH",
          url: `/api/v1/groups/${GROUP_ID}/members/${ADMIN.id}`,
          headers: { authorization: bearer(ADMIN) },
          payload: { role: "member" },
        });
        expect(res.statusCode).toBe(409);
        expect(h.prisma.groupMember.update).not.toHaveBeenCalled();
      } finally {
        await app.close();
      }
    });
  });
});
