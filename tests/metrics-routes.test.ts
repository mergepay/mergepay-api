import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Keypair } from "@stellar/stellar-sdk";

const h = vi.hoisted(() => {
  const model = () => ({
    create: vi.fn(),
    findUnique: vi.fn(),
    findFirst: vi.fn(async () => null),
    findMany: vi.fn(async () => []),
    update: vi.fn(),
    updateMany: vi.fn(),
    delete: vi.fn(),
    count: vi.fn(async () => 0),
    upsert: vi.fn(),
  });
  const prisma = {
    user: model(),
    group: model(),
    groupMember: model(),
    invite: model(),
    invitation: model(),
    expense: model(),
    expenseShare: model(),
    settlement: model(),
    treasuryTransaction: model(),
    anchorSession: model(),
    auditLog: model(),
    idempotencyKey: model(),
    refreshToken: model(),
    $transaction: vi.fn(async (arg: unknown) =>
      typeof arg === "function"
        ? (arg as (tx: unknown) => unknown)(prisma)
        : Promise.all(arg as Promise<unknown>[])
    ),
    $queryRaw: vi.fn(async () => [{ "?column?": 1 }]),
    $queryRawUnsafe: vi.fn(async () => [{ "?column?": 1 }]),
    $executeRaw: vi.fn(async () => 1),
  };
  return { prisma };
});

vi.mock("../src/db", () => ({ prisma: h.prisma }));

import { buildApp } from "../src/app";
import { config } from "../src/config";
import { signToken } from "../src/plugins/auth";
import {
  ApiMetricsCollector,
  apiMetrics,
  resetApiMetrics,
} from "../src/services/metrics";

describe("ApiMetricsCollector unit behavior", () => {
  it("tracks requests, rate-limit blocks, and validation errors with sorted snapshots", () => {
    const collector = new ApiMetricsCollector();
    collector.recordRequest();
    collector.recordRequest();
    collector.recordRateLimitBlock({
      policy: "authVerify",
      route: "/api/v1/auth/verify?foo=bar",
    });
    collector.recordRateLimitBlock({
      policy: "authVerify",
      route: "/api/v1/auth/verify",
    });
    collector.recordRateLimitBlock({
      policy: "global",
      route: "/api/v1/groups",
    });
    collector.recordValidationError({
      source: "zod",
      route: "/api/v1/groups",
      field: "name",
    });
    collector.recordValidationError({
      source: "json_syntax",
      route: "/api/v1/expenses",
    });

    const snap = collector.snapshot();
    expect(snap.requests.total).toBe(2);
    expect(snap.lastUpdatedAt).toBeTruthy();
    expect(snap.rateLimiting).toEqual({
      totalBlocked: 3,
      byPolicy: { authVerify: 2, global: 1 },
      byRoute: { "/api/v1/auth/verify": 2, "/api/v1/groups": 1 },
    });
    expect(snap.validationErrors).toEqual({
      total: 2,
      bySource: { zod: 1, fastify_schema: 0, json_syntax: 1, other: 0 },
      byRoute: { "/api/v1/expenses": 1, "/api/v1/groups": 1 },
      byField: { name: 1 },
    });
  });

  it("supports section filtering, topRoutesLimit, bounded cardinality, and reset", () => {
    const collector = new ApiMetricsCollector(2);
    collector.recordRateLimitBlock({ policy: "p1", route: "/r1" });
    collector.recordRateLimitBlock({ policy: "p2", route: "/r2" });
    collector.recordRateLimitBlock({ policy: "p3", route: "/r3" });

    const rlOnly = collector.snapshot({
      section: "rateLimiting",
      topRoutesLimit: 2,
    });
    expect(rlOnly.rateLimiting?.totalBlocked).toBe(3);
    expect(Object.keys(rlOnly.rateLimiting?.byRoute ?? {})).toHaveLength(2);
    expect(rlOnly.rateLimiting?.byPolicy.__other__).toBe(1);
    expect(rlOnly.validationErrors).toBeUndefined();

    const valOnly = collector.snapshot({ section: "validation" });
    expect(valOnly.rateLimiting).toBeUndefined();
    expect(valOnly.validationErrors?.total).toBe(0);

    collector.reset();
    const afterReset = collector.snapshot();
    expect(afterReset.requests.total).toBe(0);
    expect(afterReset.rateLimiting?.totalBlocked).toBe(0);
    expect(afterReset.lastUpdatedAt).toBeNull();
  });
});

describe("GET /api/v1/metrics admin monitoring endpoint", () => {
  const originalAdminToken = config.ADMIN_METRICS_TOKEN;
  const adminKeypair = Keypair.random();
  const memberKeypair = Keypair.random();

  beforeEach(() => {
    resetApiMetrics();
    vi.clearAllMocks();
    h.prisma.groupMember.findFirst.mockResolvedValue(null);
    (config as { ADMIN_METRICS_TOKEN?: string }).ADMIN_METRICS_TOKEN = undefined;
  });

  afterEach(() => {
    (config as { ADMIN_METRICS_TOKEN?: string }).ADMIN_METRICS_TOKEN =
      originalAdminToken;
  });

  it("rejects unauthenticated requests with 401", async () => {
    const app = await buildApp({ rateLimit: "off" });
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/metrics",
    });

    expect(res.statusCode).toBe(401);
    const body = res.json();
    expect(body.error.code).toBe("MISSING_TOKEN");
  });

  it("rejects invalid bearer tokens with 401", async () => {
    const app = await buildApp({ rateLimit: "off" });
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/metrics",
      headers: { authorization: "Bearer not-a-valid-jwt" },
    });

    expect(res.statusCode).toBe(401);
    const body = res.json();
    expect(body.error.code).toBe("MALFORMED_TOKEN");
  });

  it("rejects authenticated non-admin users with 403", async () => {
    const app = await buildApp({ rateLimit: "off" });
    const memberToken = signToken({
      id: "user_regular",
      stellarPublicKey: memberKeypair.publicKey(),
    });
    h.prisma.groupMember.findFirst.mockResolvedValueOnce(null);

    const res = await app.inject({
      method: "GET",
      url: "/api/v1/metrics",
      headers: { authorization: `Bearer ${memberToken}` },
    });

    expect(res.statusCode).toBe(403);
    const body = res.json();
    expect(body.error.code).toBe("FORBIDDEN");
    expect(h.prisma.groupMember.findFirst).toHaveBeenCalledWith({
      where: { userId: "user_regular", role: "admin" },
      select: { id: true },
    });
  });

  it("returns valid JSON metrics for an authenticated admin user", async () => {
    const app = await buildApp({ rateLimit: "off" });
    const adminToken = signToken({
      id: "user_admin",
      stellarPublicKey: adminKeypair.publicKey(),
    });
    h.prisma.groupMember.findFirst.mockResolvedValueOnce({ id: "gm_admin_1" });

    const res = await app.inject({
      method: "GET",
      url: "/api/v1/metrics",
      headers: { authorization: `Bearer ${adminToken}` },
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(typeof body.startedAt).toBe("string");
    expect(typeof body.uptimeSeconds).toBe("number");
    expect(body.requests.total).toBeGreaterThanOrEqual(1);
    expect(body.rateLimiting).toEqual({
      totalBlocked: 0,
      byPolicy: {},
      byRoute: {},
    });
    expect(body.validationErrors).toEqual({
      total: 0,
      bySource: { zod: 0, fastify_schema: 0, json_syntax: 0, other: 0 },
      byRoute: {},
      byField: {},
    });
  });

  it("authorizes internal callers with ADMIN_METRICS_TOKEN without database lookup", async () => {
    const internalToken = "internal-metrics-secret-token-2026";
    (config as { ADMIN_METRICS_TOKEN?: string }).ADMIN_METRICS_TOKEN =
      internalToken;

    const app = await buildApp({ rateLimit: "off" });
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/metrics?section=rateLimiting&topRoutesLimit=5",
      headers: { authorization: `Bearer ${internalToken}` },
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.rateLimiting).toBeDefined();
    expect(body.validationErrors).toBeUndefined();
    expect(h.prisma.groupMember.findFirst).not.toHaveBeenCalled();
  });

  it("validates query parameters and tallies Fastify schema, Zod, and JSON syntax validation errors", async () => {
    const internalToken = "internal-metrics-secret-token-2026";
    (config as { ADMIN_METRICS_TOKEN?: string }).ADMIN_METRICS_TOKEN =
      internalToken;

    const app = await buildApp({ rateLimit: "off" });

    // 1. Trigger a Fastify schema validation error (AJV enum mismatch)
    const badSectionRes = await app.inject({
      method: "GET",
      url: "/api/v1/metrics?section=invalid_section",
      headers: { authorization: `Bearer ${internalToken}` },
    });
    expect(badSectionRes.statusCode).toBe(400);
    expect(badSectionRes.json().error.code).toBe("VALIDATION_ERROR");

    // 2. Trigger a Zod validation error (out-of-range topRoutesLimit)
    const badLimitRes = await app.inject({
      method: "GET",
      url: "/api/v1/metrics?topRoutesLimit=999",
      headers: { authorization: `Bearer ${internalToken}` },
    });
    expect(badLimitRes.statusCode).toBe(400);
    expect(badLimitRes.json().error.code).toBe("VALIDATION_ERROR");

    // 3. Trigger a malformed JSON syntax validation error on a POST route
    const badJsonRes = await app.inject({
      method: "POST",
      url: "/api/v1/auth/verify",
      headers: { "content-type": "application/json" },
      payload: "{not-valid-json",
    });
    expect(badJsonRes.statusCode).toBe(400);
    expect(badJsonRes.json().error.code).toBe("VALIDATION_ERROR");

    // 4. Query metrics and verify all three validation sources were counted
    const metricsRes = await app.inject({
      method: "GET",
      url: "/api/v1/metrics?section=validation",
      headers: { authorization: `Bearer ${internalToken}` },
    });
    expect(metricsRes.statusCode).toBe(200);
    const body = metricsRes.json();
    expect(body.validationErrors.total).toBe(3);
    expect(body.validationErrors.bySource.fastify_schema).toBe(1);
    expect(body.validationErrors.bySource.zod).toBe(1);
    expect(body.validationErrors.bySource.json_syntax).toBe(1);
    expect(body.validationErrors.byRoute["/api/v1/metrics"]).toBe(2);
    expect(body.validationErrors.byRoute["/api/v1/auth/verify"]).toBe(1);
    expect(body.validationErrors.byField.section).toBe(1);
    expect(body.validationErrors.byField.topRoutesLimit).toBe(1);
  });

  it("tallies real @fastify/rate-limit 429 rejections by policy and route", async () => {
    const internalToken = "internal-metrics-secret-token-2026";
    (config as { ADMIN_METRICS_TOKEN?: string }).ADMIN_METRICS_TOKEN =
      internalToken;

    const app = await buildApp({ rateLimit: "enforced" });

    // Exhaust the authVerify per-route IP limit (default 5 per window)
    const maxAttempts = config.RATE_LIMIT_AUTH_VERIFY_MAX;
    const clientIp = "198.51.100.42";
    let blockedStatus = 0;

    for (let i = 0; i < maxAttempts + 1; i++) {
      const res = await app.inject({
        method: "POST",
        url: "/api/v1/auth/verify",
        remoteAddress: clientIp,
        payload: {},
      });
      if (res.statusCode === 429) {
        blockedStatus = res.statusCode;
      }
    }

    expect(blockedStatus).toBe(429);

    const metricsRes = await app.inject({
      method: "GET",
      url: "/api/v1/metrics",
      remoteAddress: "198.51.100.99",
      headers: { authorization: `Bearer ${internalToken}` },
    });
    expect(metricsRes.statusCode).toBe(200);
    const body = metricsRes.json();
    expect(body.rateLimiting.totalBlocked).toBeGreaterThanOrEqual(1);
    expect(body.rateLimiting.byPolicy.authVerify).toBeGreaterThanOrEqual(1);
    expect(body.rateLimiting.byRoute["/api/v1/auth/verify"]).toBeGreaterThanOrEqual(1);
    expect(apiMetrics.snapshot().requests.total).toBeGreaterThanOrEqual(maxAttempts + 2);
  });
});
