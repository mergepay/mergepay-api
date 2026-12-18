/**
 * Group membership role authorization boundaries (#1084).
 *
 * Unit tests for the role checks behind admin-only group actions. The access
 * helpers in `src/services/access.ts` and the membership mutations in
 * `src/services/groups.ts` are exercised directly against an in-memory fake of
 * the Prisma client, so no database or network is needed.
 *
 * Roles: a membership row carries `admin` or `member`. The group "owner" is
 * the creator recorded in `Group.createdByUserId`; it grants no privilege by
 * itself, so an owner is only an admin while their membership row says so.
 */
import { describe, it, expect, beforeEach, vi } from "vitest";

const h = vi.hoisted(() => ({ prisma: null as any }));
vi.mock("../../src/db", () => ({
  get prisma() {
    return h.prisma;
  },
}));

import {
  requireMembership,
  requireAdmin,
  requireActiveMembership,
  requireActiveAdmin,
} from "../../src/services/access";
import {
  assertGroupAdmin,
  modifyGroupMemberRole,
  removeGroupMember,
} from "../../src/services/groups";
import { AppError } from "../../src/errors";

const GROUP_ID = "group_roles";
const OWNER = "user_owner";
const ADMIN = "user_admin";
const MEMBER = "user_member";
const OTHER_MEMBER = "user_other_member";
const OUTSIDER = "user_outsider";

type Role = "admin" | "member";

interface FakeState {
  group: { id: string; createdByUserId: string; archived: boolean } | null;
  members: Map<string, Role>;
}

/**
 * Minimal in-memory Prisma stand-in covering the calls made by the access and
 * group services. Every mutating method is a spy so tests can assert that a
 * rejected caller caused no write.
 */
function fakeDb(state: FakeState) {
  const db: any = {
    group: {
      findUnique: vi.fn(async ({ where }: any) =>
        state.group && where.id === state.group.id ? { ...state.group } : null
      ),
    },
    groupMember: {
      findUnique: vi.fn(async ({ where }: any) => {
        const { groupId, userId } = where.groupId_userId;
        if (!state.group || groupId !== state.group.id) return null;
        const role = state.members.get(userId);
        return role ? { id: `mem_${userId}`, groupId, userId, role } : null;
      }),
      count: vi.fn(async ({ where }: any) =>
        [...state.members.values()].filter((r) => r === where.role).length
      ),
      update: vi.fn(async ({ where, data }: any) => {
        const { groupId, userId } = where.groupId_userId;
        state.members.set(userId, data.role);
        return { groupId, userId, role: data.role };
      }),
      delete: vi.fn(async ({ where }: any) => {
        state.members.delete(where.groupId_userId.userId);
        return {};
      }),
    },
    auditLog: {
      create: vi.fn(async () => ({ id: "audit_1" })),
    },
  };
  db.$transaction = vi.fn(async (fn: any) => fn(db));
  return db;
}

/** Owner who is an admin, a second admin, two plain members. */
function defaultState(overrides: Partial<FakeState> = {}): FakeState {
  return {
    group: { id: GROUP_ID, createdByUserId: OWNER, archived: false },
    members: new Map<string, Role>([
      [OWNER, "admin"],
      [ADMIN, "admin"],
      [MEMBER, "member"],
      [OTHER_MEMBER, "member"],
    ]),
    ...overrides,
  };
}

/** Run `fn`, expect an AppError with the given status, and return it. */
async function expectAppError(fn: () => Promise<unknown>, status: number) {
  const err = await fn().then(
    () => {
      throw new Error(`expected a ${status} AppError, but the call succeeded`);
    },
    (e: unknown) => e
  );
  expect(err).toBeInstanceOf(AppError);
  expect((err as AppError).statusCode).toBe(status);
  return err as AppError;
}

function expectNoWrites(db: any) {
  expect(db.groupMember.update).not.toHaveBeenCalled();
  expect(db.groupMember.delete).not.toHaveBeenCalled();
  expect(db.auditLog.create).not.toHaveBeenCalled();
}

let state: FakeState;
let db: any;

beforeEach(() => {
  state = defaultState();
  db = fakeDb(state);
  h.prisma = db;
});

describe("access helpers: owner, admin and member boundaries", () => {
  it.each([
    ["owner (admin row)", OWNER, "admin"],
    ["admin", ADMIN, "admin"],
  ])("requireAdmin admits the %s", async (_label, userId, role) => {
    await expect(requireAdmin(GROUP_ID, userId, db)).resolves.toEqual({
      groupId: GROUP_ID,
      userId,
      role,
    });
  });

  it("requireAdmin rejects a regular member with 403 FORBIDDEN", async () => {
    const err = await expectAppError(() => requireAdmin(GROUP_ID, MEMBER, db), 403);
    expect(err.code).toBe("FORBIDDEN");
    expect(err.message).toMatch(/admin/i);
  });

  it("requireAdmin rejects a non-member of an existing group with 403", async () => {
    const err = await expectAppError(() => requireAdmin(GROUP_ID, OUTSIDER, db), 403);
    expect(err.message).toMatch(/not a member/i);
  });

  it("requireAdmin returns 404 when the group does not exist", async () => {
    await expectAppError(() => requireAdmin("group_missing", ADMIN, db), 404);
  });

  it("does not elevate the group creator whose membership row is 'member'", async () => {
    state.members.set(OWNER, "member");
    await expectAppError(() => requireAdmin(GROUP_ID, OWNER, db), 403);
    // Still a member, so read-level access remains.
    await expect(requireMembership(GROUP_ID, OWNER, db)).resolves.toMatchObject({
      role: "member",
    });
  });

  it.each(["Admin", "ADMIN", "owner", "admin ", ""])(
    "treats the stored role %j as not admin (exact match only)",
    async (role) => {
      state.members.set(MEMBER, role as Role);
      await expectAppError(() => requireAdmin(GROUP_ID, MEMBER, db), 403);
    }
  );

  it("requireMembership admits every current role", async () => {
    for (const userId of [OWNER, ADMIN, MEMBER]) {
      await expect(requireMembership(GROUP_ID, userId, db)).resolves.toMatchObject({
        groupId: GROUP_ID,
        userId,
      });
    }
  });

  describe("archived group", () => {
    beforeEach(() => {
      state.group!.archived = true;
    });

    it("requireActiveAdmin rejects even an admin with 403", async () => {
      const err = await expectAppError(() => requireActiveAdmin(GROUP_ID, ADMIN, db), 403);
      expect(err.message).toMatch(/archived/i);
    });

    it("requireActiveAdmin rejects a member on the role check first", async () => {
      const err = await expectAppError(() => requireActiveAdmin(GROUP_ID, MEMBER, db), 403);
      expect(err.message).toMatch(/admin/i);
    });

    it("requireActiveMembership rejects a member with 403", async () => {
      const err = await expectAppError(
        () => requireActiveMembership(GROUP_ID, MEMBER, db),
        403
      );
      expect(err.message).toMatch(/archived/i);
    });

    it("the passive checks still admit existing members for reads", async () => {
      await expect(requireAdmin(GROUP_ID, ADMIN, db)).resolves.toMatchObject({ role: "admin" });
      await expect(requireMembership(GROUP_ID, MEMBER, db)).resolves.toMatchObject({
        role: "member",
      });
    });
  });

  it("requireActiveAdmin admits an admin of a live group", async () => {
    await expect(requireActiveAdmin(GROUP_ID, ADMIN, db)).resolves.toMatchObject({
      role: "admin",
    });
  });
});

describe("assertGroupAdmin", () => {
  it("admits an admin", async () => {
    await expect(assertGroupAdmin(ADMIN, GROUP_ID)).resolves.toMatchObject({ role: "admin" });
  });

  it("rejects a regular member with 403", async () => {
    await expectAppError(() => assertGroupAdmin(MEMBER, GROUP_ID), 403);
  });

  it("rejects an admin of an archived group when active is required", async () => {
    state.group!.archived = true;
    await expectAppError(() => assertGroupAdmin(ADMIN, GROUP_ID, { active: true }), 403);
  });
});

describe("modifyGroupMemberRole: unauthorized role mutations", () => {
  it("rejects a regular member promoting another member, with no write", async () => {
    await expectAppError(
      () =>
        modifyGroupMemberRole({
          actorUserId: MEMBER,
          groupId: GROUP_ID,
          targetUserId: OTHER_MEMBER,
          newRole: "admin",
          tx: db,
        }),
      403
    );
    expectNoWrites(db);
    expect(state.members.get(OTHER_MEMBER)).toBe("member");
  });

  it("rejects a regular member promoting themselves, with no write", async () => {
    await expectAppError(
      () =>
        modifyGroupMemberRole({
          actorUserId: MEMBER,
          groupId: GROUP_ID,
          targetUserId: MEMBER,
          newRole: "admin",
          tx: db,
        }),
      403
    );
    expectNoWrites(db);
    expect(state.members.get(MEMBER)).toBe("member");
  });

  it("rejects a regular member demoting an admin, with no write", async () => {
    await expectAppError(
      () =>
        modifyGroupMemberRole({
          actorUserId: MEMBER,
          groupId: GROUP_ID,
          targetUserId: ADMIN,
          newRole: "member",
          tx: db,
        }),
      403
    );
    expectNoWrites(db);
    expect(state.members.get(ADMIN)).toBe("admin");
  });

  it("rejects a non-member, with no write", async () => {
    await expectAppError(
      () =>
        modifyGroupMemberRole({
          actorUserId: OUTSIDER,
          groupId: GROUP_ID,
          targetUserId: MEMBER,
          newRole: "admin",
          tx: db,
        }),
      403
    );
    expectNoWrites(db);
  });

  it("checks authorization before looking up the target", async () => {
    await expectAppError(
      () =>
        modifyGroupMemberRole({
          actorUserId: MEMBER,
          groupId: GROUP_ID,
          targetUserId: "user_does_not_exist",
          newRole: "admin",
          tx: db,
        }),
      403
    );
    // Only the actor's own membership was read; a 404 here would leak whether
    // the target belongs to the group.
    expect(db.groupMember.findUnique).toHaveBeenCalledTimes(1);
  });

  it("rejects a creator whose membership row is 'member'", async () => {
    state.members.set(OWNER, "member");
    await expectAppError(
      () =>
        modifyGroupMemberRole({
          actorUserId: OWNER,
          groupId: GROUP_ID,
          targetUserId: MEMBER,
          newRole: "admin",
          tx: db,
        }),
      403
    );
    expectNoWrites(db);
  });

  it("returns 404 for a group that does not exist", async () => {
    await expectAppError(
      () =>
        modifyGroupMemberRole({
          actorUserId: ADMIN,
          groupId: "group_missing",
          targetUserId: MEMBER,
          newRole: "admin",
          tx: db,
        }),
      404
    );
    expectNoWrites(db);
  });

  it("lets an admin promote a member (positive control)", async () => {
    const result = await modifyGroupMemberRole({
      actorUserId: ADMIN,
      groupId: GROUP_ID,
      targetUserId: MEMBER,
      newRole: "admin",
      tx: db,
    });
    expect(result).toMatchObject({ previousRole: "member", newRole: "admin", changed: true });
    expect(db.groupMember.update).toHaveBeenCalledTimes(1);
    expect(db.auditLog.create).toHaveBeenCalledTimes(1);
  });

  it("uses its own transaction when none is passed", async () => {
    await expectAppError(
      () =>
        modifyGroupMemberRole({
          actorUserId: MEMBER,
          groupId: GROUP_ID,
          targetUserId: OTHER_MEMBER,
          newRole: "admin",
        }),
      403
    );
    expect(db.$transaction).toHaveBeenCalledTimes(1);
    expectNoWrites(db);
  });
});

describe("removeGroupMember: unauthorized member removals", () => {
  it("rejects a regular member removing another member, with no write", async () => {
    await expectAppError(
      () =>
        removeGroupMember({
          actorUserId: MEMBER,
          groupId: GROUP_ID,
          targetUserId: OTHER_MEMBER,
          tx: db,
        }),
      403
    );
    expectNoWrites(db);
    expect(state.members.has(OTHER_MEMBER)).toBe(true);
  });

  it("rejects a regular member removing an admin, with no write", async () => {
    await expectAppError(
      () =>
        removeGroupMember({
          actorUserId: MEMBER,
          groupId: GROUP_ID,
          targetUserId: ADMIN,
          tx: db,
        }),
      403
    );
    expectNoWrites(db);
    expect(state.members.get(ADMIN)).toBe("admin");
  });

  it("rejects a regular member removing the group owner, with no write", async () => {
    await expectAppError(
      () =>
        removeGroupMember({
          actorUserId: MEMBER,
          groupId: GROUP_ID,
          targetUserId: OWNER,
          tx: db,
        }),
      403
    );
    expectNoWrites(db);
    expect(state.members.has(OWNER)).toBe(true);
  });

  it("rejects a non-member, with no write", async () => {
    await expectAppError(
      () =>
        removeGroupMember({
          actorUserId: OUTSIDER,
          groupId: GROUP_ID,
          targetUserId: MEMBER,
          tx: db,
        }),
      403
    );
    expectNoWrites(db);
  });

  it("rejects a member removing a non-existent user with 403, not 404", async () => {
    await expectAppError(
      () =>
        removeGroupMember({
          actorUserId: MEMBER,
          groupId: GROUP_ID,
          targetUserId: "user_does_not_exist",
          tx: db,
        }),
      403
    );
    expect(db.groupMember.findUnique).toHaveBeenCalledTimes(1);
  });

  it("returns 404 for a group that does not exist", async () => {
    await expectAppError(
      () =>
        removeGroupMember({
          actorUserId: ADMIN,
          groupId: "group_missing",
          targetUserId: MEMBER,
          tx: db,
        }),
      404
    );
    expectNoWrites(db);
  });

  it("lets an admin remove a regular member (positive control)", async () => {
    const result = await removeGroupMember({
      actorUserId: ADMIN,
      groupId: GROUP_ID,
      targetUserId: MEMBER,
      tx: db,
    });
    expect(result).toEqual({ userId: MEMBER, groupId: GROUP_ID, removedRole: "member" });
    expect(state.members.has(MEMBER)).toBe(false);
    expect(db.auditLog.create).toHaveBeenCalledTimes(1);
  });
});
