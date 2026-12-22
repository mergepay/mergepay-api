/**
 * Authorization boundaries on the real app (#1122): role promotion and
 * demotion, admin-only actions, missing tokens, lapsed memberships and
 * cross-group access. Prisma is mocked, so no database is needed.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import type { FastifyInstance } from "fastify";

const h = vi.hoisted(() => {
  const roles = new Map<string, string>();
  const archived = new Set<string>();
  const groupMember = {
    findUnique: vi.fn(),
    count: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
  };
  const prisma: any = {
    groupMember,
    group: { findUnique: vi.fn() },
    auditLog: { create: vi.fn(async () => ({})) },
    $transaction: vi.fn(),
    $queryRaw: vi.fn(async () => []),
    $disconnect: vi.fn(),
  };
  return { prisma, roles, archived };
});

vi.mock("../../src/db", () => ({ prisma: h.prisma }));

import { buildApp } from "../../src/app";
import { signToken } from "../../src/plugins/auth";

const PUBLIC_KEY = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
let app: FastifyInstance;

const bearer = (id: string) => ({
  authorization: `Bearer ${signToken({ id, stellarPublicKey: PUBLIC_KEY })}`,
});

const key = (args: any) => `${args.where.groupId_userId.groupId}:${args.where.groupId_userId.userId}`;
const row = (args: any, role: string) => ({
  ...args.where.groupId_userId,
  role,
  joinedAt: new Date("2026-01-01T00:00:00Z"),
});

beforeAll(async () => {
  app = await buildApp();
  await app.ready();
});

afterAll(async () => {
  await app.close();
});

beforeEach(() => {
  vi.clearAllMocks();
  h.roles.clear();
  h.archived.clear();
  h.roles.set("group_a:alice", "admin");
  h.roles.set("group_a:bob", "member");
  h.roles.set("group_b:carol", "admin");

  h.prisma.$transaction.mockImplementation(async (run: any) => run(h.prisma));
  h.prisma.group.findUnique.mockImplementation(async (args: any) =>
    ["group_a", "group_b"].includes(args.where.id)
      ? { id: args.where.id, archived: h.archived.has(args.where.id) }
      : null
  );
  h.prisma.groupMember.findUnique.mockImplementation(async (args: any) => {
    const role = h.roles.get(key(args));
    return role ? row(args, role) : null;
  });
  h.prisma.groupMember.count.mockImplementation(async (args: any) =>
    [...h.roles].filter(([k, role]) => k.startsWith(`${args.where.groupId}:`) && role === args.where.role).length
  );
  h.prisma.groupMember.update.mockImplementation(async (args: any) => {
    h.roles.set(key(args), args.data.role);
    return {
      ...row(args, args.data.role),
      user: {
        id: args.where.groupId_userId.userId,
        stellarPublicKey: PUBLIC_KEY,
        displayName: null,
        createdAt: new Date("2026-01-01T00:00:00Z"),
      },
    };
  });
  h.prisma.groupMember.delete.mockImplementation(async (args: any) => {
    h.roles.delete(key(args));
    return {};
  });
});

const changeRole = (actor: string | null, group: string, member: string, role: string) =>
  app.inject({
    method: "PATCH",
    url: `/groups/${group}/members/${member}`,
    headers: actor ? bearer(actor) : {},
    payload: { role },
  });

const removeMember = (actor: string | null, group: string, member: string) =>
  app.inject({
    method: "DELETE",
    url: `/groups/${group}/members/${member}`,
    headers: actor ? bearer(actor) : {},
  });

function expectNoWrites() {
  expect(h.prisma.groupMember.update).not.toHaveBeenCalled();
  expect(h.prisma.groupMember.delete).not.toHaveBeenCalled();
}

describe("role promotion and demotion guards", () => {
  it("lets an admin promote a member", async () => {
    const res = await changeRole("alice", "group_a", "bob", "admin");

    expect(res.statusCode).toBe(200);
    expect(h.roles.get("group_a:bob")).toBe("admin");
  });

  it("refuses to demote the only admin", async () => {
    const res = await changeRole("alice", "group_a", "alice", "member");

    expect(res.statusCode).toBe(409);
    expect(h.roles.get("group_a:alice")).toBe("admin");
    expectNoWrites();
  });

  it("allows an admin to step down once another admin exists", async () => {
    h.roles.set("group_a:bob", "admin");

    const res = await changeRole("alice", "group_a", "alice", "member");

    expect(res.statusCode).toBe(200);
    expect(h.roles.get("group_a:alice")).toBe("member");
  });

  it("does not let a member promote themselves", async () => {
    const res = await changeRole("bob", "group_a", "bob", "admin");

    expect(res.statusCode).toBe(403);
    expectNoWrites();
  });
});

describe("admin-only actions", () => {
  it.each([
    ["a member", "bob"],
    ["a non-member", "mallory"],
  ])("rejects %s removing someone", async (_label, actor) => {
    const res = await removeMember(actor, "group_a", "alice");

    expect(res.statusCode).toBe(403);
    expectNoWrites();
  });

  it("rejects requests without a token before any lookup", async () => {
    for (const res of [
      await changeRole(null, "group_a", "bob", "admin"),
      await removeMember(null, "group_a", "bob"),
    ]) {
      expect(res.statusCode).toBe(401);
    }
    expect(h.prisma.groupMember.findUnique).not.toHaveBeenCalled();
    expectNoWrites();
  });
});

describe("inactive memberships", () => {
  it("rejects an admin whose membership has been removed", async () => {
    h.roles.delete("group_a:alice");

    const res = await removeMember("alice", "group_a", "bob");

    expect(res.statusCode).toBe(403);
    expectNoWrites();
  });

  it("rejects changes to an archived group, even by its admin", async () => {
    h.archived.add("group_a");

    const res = await changeRole("alice", "group_a", "bob", "admin");

    expect(res.statusCode).toBe(403);
    expectNoWrites();
  });
});

describe("cross-group permission leaks", () => {
  it("does not carry admin rights into another group", async () => {
    const res = await changeRole("carol", "group_a", "bob", "admin");

    expect(res.statusCode).toBe(403);
    expectNoWrites();
  });

  it("cannot reach another group's member through your own group", async () => {
    const res = await removeMember("alice", "group_a", "carol");

    expect(res.statusCode).toBe(404);
    expect(h.roles.get("group_b:carol")).toBe("admin");
    expectNoWrites();
  });
});
