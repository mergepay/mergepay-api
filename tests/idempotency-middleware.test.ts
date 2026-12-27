import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { Prisma } from "@prisma/client";
import errorHandlerPlugin from "../src/plugins/error-handler";
import {
  InMemoryIdempotencyStore,
  PrismaIdempotencyStore,
  createIdempotencyMiddleware,
  computeIdempotencyRequestHash,
  extractIdempotencyKeyHeader,
  IDEMPOTENT_REPLAY_HEADER,
} from "../src/middleware/idempotency";
import { auditTrail } from "../src/middleware/audit";
import { stateMutationAudit } from "../src/middleware/state-mutation-audit";
import { groupExpenseAudit } from "../src/middleware/group-expense-audit";
import { groupAdminAudit } from "../src/middleware/group-admin-audit";
import * as auditService from "../src/services/audit";
import { prisma } from "../src/db";

async function buildTestApp(options: {
  store: InMemoryIdempotencyStore;
  required?: boolean;
  onExecute?: (body: unknown) => Promise<{ statusCode?: number; body: unknown; location?: string }>;
  withAuditHooks?: boolean;
}): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  await app.register(errorHandlerPlugin);

  app.addHook("preHandler", async (req) => {
    const userId = req.headers["x-test-user-id"];
    if (typeof userId === "string" && userId.length > 0) {
      req.user = {
        id: userId,
        stellarPublicKey: "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
      };
    }
  });

  const { preHandler, onSend } = createIdempotencyMiddleware({
    scope: "settlement.execute",
    store: options.store,
    required: options.required ?? true,
    resourceId: (req) => (req.params as { id?: string } | undefined)?.id,
    ttlMs: 60_000,
    inProgressTimeoutMs: 5_000,
  });

  const onResponseHooks = options.withAuditHooks
    ? [
        auditTrail({
          action: "settlement.execute",
          resourceType: "settlement",
          resourceId: (req) => (req.params as { id?: string } | undefined)?.id ?? "s1",
        }),
        stateMutationAudit({ actionPrefix: "settlement.mutation" }),
        groupExpenseAudit({
          action: "settlement.group_execute",
          entityType: "settlement",
          getGroupId: () => "grp-1",
          getEntityId: (req) => (req.params as { id?: string } | undefined)?.id ?? "s1",
        }),
        groupAdminAudit({
          action: "settlement.admin_execute",
          resourceType: "settlement",
          getGroupId: () => "grp-1",
          getResourceId: (req) => (req.params as { id?: string } | undefined)?.id ?? "s1",
        }),
      ]
    : undefined;

  app.post(
    "/api/v1/settlements/:id/execute",
    {
      preHandler: [preHandler],
      onSend: [onSend],
      ...(onResponseHooks ? { onResponse: onResponseHooks } : {}),
    },
    async (req, reply) => {
      const result = options.onExecute
        ? await options.onExecute(req.body)
        : { statusCode: 202, body: { settlementId: "s1", submitted: true } };
      if (result.location) {
        reply.header("location", result.location);
      }
      return reply.code(result.statusCode ?? 202).send(result.body);
    }
  );

  await app.ready();
  return app;
}

describe("Idempotency Key Middleware (#1323)", () => {
  let store: InMemoryIdempotencyStore;
  let app: FastifyInstance | null = null;

  beforeEach(() => {
    store = new InMemoryIdempotencyStore({ cleanupIntervalMs: 0 });
  });

  afterEach(async () => {
    if (app) {
      await app.close();
      app = null;
    }
    store.dispose();
    vi.restoreAllMocks();
  });

  describe("Header validation and request hashing", () => {
    it("accepts valid Idempotency-Key and falls back to X-Idempotency-Key", () => {
      expect(extractIdempotencyKeyHeader({ "idempotency-key": "pay-2026:01_a.b" })).toBe(
        "pay-2026:01_a.b"
      );
      expect(extractIdempotencyKeyHeader({ "x-idempotency-key": "legacy-key-1" })).toBe(
        "legacy-key-1"
      );
      expect(extractIdempotencyKeyHeader({})).toBeNull();
    });

    it("rejects malformed idempotency keys with 400", () => {
      expect(() =>
        extractIdempotencyKeyHeader({ "idempotency-key": "bad key with spaces!" })
      ).toThrow(/idempotency-key must be/i);
    });

    it("hashes JSON objects deterministically regardless of key order", () => {
      const h1 = computeIdempotencyRequestHash("settlement.execute", { b: 2, a: 1 }, "s1");
      const h2 = computeIdempotencyRequestHash("settlement.execute", { a: 1, b: 2 }, "s1");
      const h3 = computeIdempotencyRequestHash("settlement.execute", { a: 1, b: 3 }, "s1");
      expect(h1).toBe(h2);
      expect(h1).not.toBe(h3);
    });
  });

  describe("Replay, conflict, and error retry semantics", () => {
    it("rejects missing required Idempotency-Key with 400", async () => {
      app = await buildTestApp({ store, required: true });

      const res = await app.inject({
        method: "POST",
        url: "/api/v1/settlements/stl-1/execute",
        headers: { "x-test-user-id": "user-1" },
        payload: { amount: "50.00", asset: "USDC" },
      });

      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe("MISSING_IDEMPOTENCY_KEY");
    });

    it("executes settlement handler once and replays cached status, headers, and body", async () => {
      let dbWrites = 0;
      let horizonSubmissions = 0;

      app = await buildTestApp({
        store,
        onExecute: async (body) => {
          dbWrites += 1;
          horizonSubmissions += 1;
          return {
            statusCode: 202,
            location: "/api/v1/settlements/stl-1",
            body: { settlementId: "stl-1", txHash: "abc123", input: body },
          };
        },
      });

      const first = await app.inject({
        method: "POST",
        url: "/api/v1/settlements/stl-1/execute",
        headers: {
          "x-test-user-id": "user-1",
          "idempotency-key": "settle-key-001",
        },
        payload: { amount: "100.00", asset: "USDC" },
      });

      expect(first.statusCode).toBe(202);
      expect(first.headers[IDEMPOTENT_REPLAY_HEADER]).toBeUndefined();
      expect(first.headers.location).toBe("/api/v1/settlements/stl-1");
      expect(dbWrites).toBe(1);
      expect(horizonSubmissions).toBe(1);

      const second = await app.inject({
        method: "POST",
        url: "/api/v1/settlements/stl-1/execute",
        headers: {
          "x-test-user-id": "user-1",
          "idempotency-key": "settle-key-001",
        },
        payload: { asset: "USDC", amount: "100.00" }, // reordered keys, same payload
      });

      expect(second.statusCode).toBe(202);
      expect(second.headers[IDEMPOTENT_REPLAY_HEADER]).toBe("true");
      expect(second.headers.location).toBe("/api/v1/settlements/stl-1");
      expect(second.json()).toEqual(first.json());
      expect(dbWrites).toBe(1);
      expect(horizonSubmissions).toBe(1);
    });

    it("returns 409 conflict when reusing the same key with a different payload", async () => {
      let executions = 0;
      app = await buildTestApp({
        store,
        onExecute: async () => {
          executions += 1;
          return { statusCode: 201, body: { ok: true } };
        },
      });

      const first = await app.inject({
        method: "POST",
        url: "/api/v1/settlements/stl-2/execute",
        headers: {
          "x-test-user-id": "user-1",
          "idempotency-key": "settle-key-002",
        },
        payload: { amount: "25.00" },
      });
      expect(first.statusCode).toBe(201);

      const conflict = await app.inject({
        method: "POST",
        url: "/api/v1/settlements/stl-2/execute",
        headers: {
          "x-test-user-id": "user-1",
          "idempotency-key": "settle-key-002",
        },
        payload: { amount: "99.00" },
      });

      expect(conflict.statusCode).toBe(409);
      expect(conflict.json().error.code).toBe("IDEMPOTENCY_CONFLICT");
      expect(executions).toBe(1);
    });

    it("allows retry with the same key when the initial attempt returns a 5xx error", async () => {
      let attempts = 0;
      app = await buildTestApp({
        store,
        onExecute: async () => {
          attempts += 1;
          if (attempts === 1) {
            return { statusCode: 503, body: { error: "horizon_unavailable" } };
          }
          return { statusCode: 202, body: { settlementId: "stl-retry", attempt: attempts } };
        },
      });

      const first = await app.inject({
        method: "POST",
        url: "/api/v1/settlements/stl-retry/execute",
        headers: {
          "x-test-user-id": "user-1",
          "idempotency-key": "retry-key-001",
        },
        payload: { amount: "10.00" },
      });
      expect(first.statusCode).toBe(503);

      const second = await app.inject({
        method: "POST",
        url: "/api/v1/settlements/stl-retry/execute",
        headers: {
          "x-test-user-id": "user-1",
          "idempotency-key": "retry-key-001",
        },
        payload: { amount: "10.00" },
      });
      expect(second.statusCode).toBe(202);
      expect(second.json()).toEqual({ settlementId: "stl-retry", attempt: 2 });

      const third = await app.inject({
        method: "POST",
        url: "/api/v1/settlements/stl-retry/execute",
        headers: {
          "x-test-user-id": "user-1",
          "idempotency-key": "retry-key-001",
        },
        payload: { amount: "10.00" },
      });
      expect(third.statusCode).toBe(202);
      expect(third.headers[IDEMPOTENT_REPLAY_HEADER]).toBe("true");
      expect(attempts).toBe(2);
    });
  });

  describe("Concurrent request simulation", () => {
    it("executes business logic once under concurrent duplicate requests and returns 409 to in-flight losers", async () => {
      let executions = 0;
      let releaseFirst!: () => void;
      const gate = new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });

      app = await buildTestApp({
        store,
        onExecute: async () => {
          executions += 1;
          await gate;
          return { statusCode: 202, body: { settlementId: "stl-concurrent", txHash: "tx-1" } };
        },
      });

      const reqPayload = {
        method: "POST" as const,
        url: "/api/v1/settlements/stl-concurrent/execute",
        headers: {
          "x-test-user-id": "user-1",
          "idempotency-key": "concurrent-key-1",
        },
        payload: { amount: "250.00" },
      };

      const p1 = app.inject(reqPayload);
      const p2 = app.inject(reqPayload);
      const p3 = app.inject(reqPayload);

      // Give all three requests a tick to hit the preHandler before releasing the winner
      await new Promise((r) => setTimeout(r, 25));
      releaseFirst();

      const results = await Promise.all([p1, p2, p3]);
      const statuses = results.map((r) => r.statusCode).sort((a, b) => a - b);

      expect(executions).toBe(1);
      expect(statuses).toEqual([202, 409, 409]);

      const losers = results.filter((r) => r.statusCode === 409);
      for (const loser of losers) {
        expect(loser.json().error.code).toBe("IDEMPOTENCY_IN_PROGRESS");
      }

      // Subsequent retry after completion receives the cached 202 replay
      const replayRes = await app.inject(reqPayload);
      expect(replayRes.statusCode).toBe(202);
      expect(replayRes.headers[IDEMPOTENT_REPLAY_HEADER]).toBe("true");
      expect(replayRes.json()).toEqual({ settlementId: "stl-concurrent", txHash: "tx-1" });
      expect(executions).toBe(1);
    });
  });

  describe("TTL expiration and cleanup", () => {
    it("purges expired entries and allows key reuse past the retention window", async () => {
      let fakeNow = 1_700_000_000_000;
      const timedStore = new InMemoryIdempotencyStore({
        cleanupIntervalMs: 0,
        now: () => fakeNow,
      });

      let executions = 0;
      app = await buildTestApp({
        store: timedStore,
        onExecute: async () => {
          executions += 1;
          return { statusCode: 201, body: { execution: executions } };
        },
      });

      const first = await app.inject({
        method: "POST",
        url: "/api/v1/settlements/stl-ttl/execute",
        headers: {
          "x-test-user-id": "user-1",
          "idempotency-key": "ttl-key-1",
        },
        payload: { amount: "5.00" },
      });
      expect(first.statusCode).toBe(201);
      expect(timedStore.size()).toBe(1);

      // Advance clock past the 60s TTL
      fakeNow += 61_000;
      const purged = await timedStore.purgeExpired();
      expect(purged).toBe(1);
      expect(timedStore.size()).toBe(0);

      const afterExpiry = await app.inject({
        method: "POST",
        url: "/api/v1/settlements/stl-ttl/execute",
        headers: {
          "x-test-user-id": "user-1",
          "idempotency-key": "ttl-key-1",
        },
        payload: { amount: "5.00" },
      });
      expect(afterExpiry.statusCode).toBe(201);
      expect(afterExpiry.headers[IDEMPOTENT_REPLAY_HEADER]).toBeUndefined();
      expect(afterExpiry.json()).toEqual({ execution: 2 });
      expect(executions).toBe(2);

      timedStore.dispose();
    });
  });

  describe("Audit logging deduplication on cached replays", () => {
    it("does not emit duplicate audit records on idempotent replay hits", async () => {
      const logAuditSpy = vi
        .spyOn(auditService, "logAuditTrail")
        .mockResolvedValue(undefined as never);
      const groupExpenseAuditSpy = vi
        .spyOn(auditService, "auditGroupExpenseMutation")
        .mockResolvedValue(undefined as never);
      const groupAdminAuditSpy = vi
        .spyOn(auditService, "auditGroupAdminAction")
        .mockResolvedValue(undefined as never);
      const prismaAuditCreateSpy = vi
        .spyOn(prisma.auditLog, "create")
        .mockResolvedValue({} as never);

      app = await buildTestApp({
        store,
        withAuditHooks: true,
        onExecute: async () => ({
          statusCode: 202,
          body: { settlementId: "stl-audit", status: "submitted" },
        }),
      });

      const reqOpts = {
        method: "POST" as const,
        url: "/api/v1/settlements/stl-audit/execute",
        headers: {
          "x-test-user-id": "user-audit",
          "idempotency-key": "audit-key-1",
        },
        payload: { amount: "42.00" },
      };

      const first = await app.inject(reqOpts);
      expect(first.statusCode).toBe(202);
      expect(logAuditSpy).toHaveBeenCalledTimes(1);
      expect(groupExpenseAuditSpy).toHaveBeenCalledTimes(1);
      expect(groupAdminAuditSpy).toHaveBeenCalledTimes(1);
      expect(prismaAuditCreateSpy).toHaveBeenCalledTimes(1);

      // Replay must NOT trigger any of the four audit middlewares again
      const replay = await app.inject(reqOpts);
      expect(replay.statusCode).toBe(202);
      expect(replay.headers[IDEMPOTENT_REPLAY_HEADER]).toBe("true");
      expect(logAuditSpy).toHaveBeenCalledTimes(1);
      expect(groupExpenseAuditSpy).toHaveBeenCalledTimes(1);
      expect(groupAdminAuditSpy).toHaveBeenCalledTimes(1);
      expect(prismaAuditCreateSpy).toHaveBeenCalledTimes(1);
    });
  });

  describe("PrismaIdempotencyStore adapter", () => {
    it("reserves, completes, replays, handles P2002 races, and purges expired rows via Prisma", async () => {
      const nowMs = 1_700_000_000_000;
      const prismaStore = new PrismaIdempotencyStore({ now: () => nowMs });

      const findUniqueSpy = vi.spyOn(prisma.idempotencyKey, "findUnique");
      const createSpy = vi.spyOn(prisma.idempotencyKey, "create");
      const updateSpy = vi.spyOn(prisma.idempotencyKey, "update");
      const deleteManySpy = vi.spyOn(prisma.idempotencyKey, "deleteMany");

      // 1. Fresh reservation
      findUniqueSpy.mockResolvedValueOnce(null);
      createSpy.mockResolvedValueOnce({} as never);
      const r1 = await prismaStore.reserve({
        userId: "u1",
        scope: "settlement.execute",
        key: "k1",
        requestHash: "hash-a",
        ttlMs: 60_000,
        inProgressTimeoutMs: 10_000,
      });
      expect(r1).toEqual({ kind: "acquired" });
      expect(createSpy).toHaveBeenCalledTimes(1);

      // 2. Complete with cached response envelope
      updateSpy.mockResolvedValueOnce({} as never);
      await prismaStore.complete({
        userId: "u1",
        scope: "settlement.execute",
        key: "k1",
        ttlMs: 60_000,
        response: {
          statusCode: 202,
          headers: { "content-type": "application/json; charset=utf-8" },
          body: { ok: true },
        },
      });
      expect(updateSpy).toHaveBeenCalledTimes(1);
      const persistedJson = (updateSpy.mock.calls[0][0].data as { responseJson: string })
        .responseJson;

      // 3. Replay from completed row
      findUniqueSpy.mockResolvedValueOnce({
        requestHash: "hash-a",
        status: "completed",
        statusCode: 202,
        responseJson: persistedJson,
        expiresAt: new Date(nowMs + 30_000),
      } as never);
      const r2 = await prismaStore.reserve({
        userId: "u1",
        scope: "settlement.execute",
        key: "k1",
        requestHash: "hash-a",
        ttlMs: 60_000,
        inProgressTimeoutMs: 10_000,
      });
      expect(r2).toEqual({
        kind: "replay",
        response: {
          statusCode: 202,
          headers: { "content-type": "application/json; charset=utf-8" },
          body: { ok: true },
        },
      });

      // 4. P2002 unique constraint race resolves to in_progress
      findUniqueSpy.mockResolvedValueOnce(null);
      createSpy.mockRejectedValueOnce(
        new Prisma.PrismaClientKnownRequestError("Unique constraint failed", {
          code: "P2002",
          clientVersion: "5.18.0",
        })
      );
      findUniqueSpy.mockResolvedValueOnce({
        requestHash: "hash-b",
        status: "in_progress",
        statusCode: null,
        responseJson: null,
        expiresAt: new Date(nowMs + 30_000),
      } as never);
      const r3 = await prismaStore.reserve({
        userId: "u1",
        scope: "settlement.execute",
        key: "k-race",
        requestHash: "hash-b",
        ttlMs: 60_000,
        inProgressTimeoutMs: 10_000,
      });
      expect(r3).toEqual({ kind: "in_progress" });

      // 5. Purge expired rows
      deleteManySpy.mockResolvedValueOnce({ count: 3 });
      const deleted = await prismaStore.purgeExpired();
      expect(deleted).toBe(3);
    });
  });
});
