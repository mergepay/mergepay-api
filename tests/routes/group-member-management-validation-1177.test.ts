/**
 * Standardized Zod validation and error formatting across group member
 * management endpoints (#1177).
 *
 * Before this change, `PATCH /groups/:id/members/:memberId` and
 * `POST /groups/:id/members/role` parsed their params/body by calling the
 * shared schemas from `src/schemas/groups.ts` directly inside the handler,
 * while `DELETE /groups/:id/members/:memberId` validated the same params
 * shape through the centralized `validateRequest` preHandler hook. Both
 * routes now go through `validateRequest` with the same schemas, so every
 * group member mutation route validates the same way.
 *
 * This suite is not re-testing authorization or audit logging — those are
 * covered by `tests/routes/group-member-role.test.ts`,
 * `tests/services/group-member-role-audit.test.ts`, and
 * `tests/group-member-removal.test.ts`. It asserts the one property #1177 is
 * actually about: every member-mutation route rejects a malformed request
 * with the identical `400 VALIDATION_ERROR` envelope, built from the same
 * centralized schemas, regardless of which route produced it.
 */
import { describe, it, expect, beforeEach, vi } from "vitest";

const h = vi.hoisted(() => {
  const model = () => ({
    create: vi.fn(),
    findUnique: vi.fn(),
    findMany: vi.fn(async () => []),
    update: vi.fn(),
    updateMany: vi.fn(),
    delete: vi.fn(),
    count: vi.fn(async () => 0),
  });
  const prisma: any = {
    user: model(),
    group: model(),
    groupMember: model(),
    auditLog: model(),
    $transaction: vi.fn(async (arg: any) =>
      typeof arg === "function" ? arg(prisma) : Promise.all(arg)
    ),
  };
  return { prisma };
});

vi.mock("../../src/db", () => ({ prisma: h.prisma }));

import { buildApp } from "../../src/app";
import { signToken } from "../../src/plugins/auth";

const prisma = h.prisma;
let app: Awaited<ReturnType<typeof buildApp>>;

const GROUP_ID = "group_1177";
const ADMIN_ID = "user_admin_1177";
const TARGET_ID = "user_target_1177";
const PUBLIC_KEY = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

function authHeader(userId = ADMIN_ID) {
  return {
    authorization: `Bearer ${signToken({ id: userId, stellarPublicKey: PUBLIC_KEY })}`,
  };
}

function membership(userId: string, role: string) {
  return { groupId: GROUP_ID, userId, role };
}

function arrangeAdminAndMember() {
  prisma.groupMember.findUnique.mockImplementation(async (args: any) => {
    const userId = args?.where?.groupId_userId?.userId;
    if (userId === ADMIN_ID) return membership(ADMIN_ID, "admin");
    if (userId === TARGET_ID) return membership(TARGET_ID, "member");
    return null;
  });
}

beforeEach(async () => {
  vi.clearAllMocks();
  app = await buildApp();
  const now = new Date();
  prisma.group.findUnique.mockResolvedValue({ id: GROUP_ID, name: "Trip" });
  prisma.groupMember.count.mockResolvedValue(2);
  prisma.groupMember.update.mockImplementation(async ({ where, data }: any) => ({
    id: `mem_${where.groupId_userId.userId}`,
    groupId: GROUP_ID,
    userId: where.groupId_userId.userId,
    role: data.role,
    joinedAt: now,
    user: {
      id: where.groupId_userId.userId,
      stellarPublicKey: PUBLIC_KEY,
      displayName: null,
      avatarUrl: null,
      createdAt: now,
    },
  }));
  prisma.groupMember.delete.mockResolvedValue({ groupId: GROUP_ID, userId: TARGET_ID, role: "member" });
  prisma.auditLog.create.mockResolvedValue({ id: "audit_1177" });
  arrangeAdminAndMember();
});

type Endpoint = {
  name: string;
  request: (body: unknown) => Promise<import("fastify").LightMyRequestResponse>;
};

const endpoints: Endpoint[] = [
  {
    name: "PATCH /groups/:id/members/:memberId",
    request: (body) =>
      app.inject({
        method: "PATCH",
        url: `/groups/${GROUP_ID}/members/${TARGET_ID}`,
        headers: authHeader(),
        payload: body,
      }),
  },
  {
    name: "POST /groups/:id/members/role",
    request: (body) =>
      app.inject({
        method: "POST",
        url: `/groups/${GROUP_ID}/members/role`,
        headers: authHeader(),
        payload:
          body && typeof body === "object" && !("userId" in (body as object))
            ? { userId: TARGET_ID, ...(body as object) }
            : body,
      }),
  },
];

describe("Group member management routes — standardized validation (#1177)", () => {
  for (const endpoint of endpoints) {
    describe(endpoint.name, () => {
      it("rejects an invalid role with a 400 VALIDATION_ERROR envelope", async () => {
        const res = await endpoint.request({ role: "superuser" });

        expect(res.statusCode).toBe(400);
        const body = res.json();
        expect(body.error.code).toBe("VALIDATION_ERROR");
        expect(Array.isArray(body.error.details)).toBe(true);
      });

      it("rejects an unexpected field instead of silently stripping it", async () => {
        const res = await endpoint.request({ role: "admin", secret: "S..." });

        expect(res.statusCode).toBe(400);
        expect(res.json().error.code).toBe("VALIDATION_ERROR");
      });
    });
  }

  it("DELETE /groups/:id/members/:memberId rejects an oversized memberId with the same envelope", async () => {
    const res = await app.inject({
      method: "DELETE",
      url: `/groups/${GROUP_ID}/members/${"x".repeat(100)}`,
      headers: authHeader(),
    });

    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe("VALIDATION_ERROR");
  });

  it("rejects a missing userId on POST /groups/:id/members/role with the same envelope", async () => {
    const res = await app.inject({
      method: "POST",
      url: `/groups/${GROUP_ID}/members/role`,
      headers: authHeader(),
      payload: { role: "admin" },
    });

    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe("VALIDATION_ERROR");
  });

  it("every member-mutation route accepts a valid request and records the same audit action", async () => {
    for (const endpoint of endpoints) {
      prisma.auditLog.create.mockClear();

      const res = await endpoint.request({ role: "admin" });

      expect(res.statusCode).toBe(200);
      expect(prisma.auditLog.create).toHaveBeenCalledTimes(1);
      expect(prisma.auditLog.create.mock.calls[0][0].data.action).toBe(
        "group.member_role_change"
      );
    }
  });
});
