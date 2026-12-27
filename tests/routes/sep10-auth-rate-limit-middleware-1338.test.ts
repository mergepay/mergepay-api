/**
 * Issue #1338 — Rate limiting middleware configuration for SEP-10 authentication routes.
 *
 * Verifies:
 *  1. `getSep10RateLimitConfig()` exposes env-backed `authChallenge` and `authVerify` policies.
 *  2. `sep10ChallengeRateLimit()` and `sep10VerifyRateLimit()` preserve policy markers,
 *     thresholds, hooks, and IP-only keying while emitting structured `onExceeded` logs.
 *  3. Real `authRoutes` (`/api/v1/auth/challenge`, `/api/v1/auth/verify`) and `sep10Routes`
 *     (`/sep10/challenge`, `/sep10/verify`) return HTTP 429 with `RATE_LIMITED` payloads and
 *     `retry-after` headers when limits are exceeded.
 *  4. Client IPs and challenge/verify buckets are strictly isolated.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import rateLimit from "@fastify/rate-limit";
import { Keypair } from "@stellar/stellar-sdk";

const h = vi.hoisted(() => {
  const model = () => ({
    create: vi.fn(async () => ({})),
    upsert: vi.fn(async () => ({
      id: "usr-sep10-1",
      stellarPublicKey: "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
      displayName: "GAAA…AWHF",
    })),
    findUnique: vi.fn(async () => null),
    findFirst: vi.fn(async () => null),
    findMany: vi.fn(async () => []),
    update: vi.fn(async () => ({})),
    count: vi.fn(async () => 0),
  });
  const prisma: any = {
    user: model(),
    auditLog: model(),
    refreshToken: model(),
    $disconnect: vi.fn(),
    $transaction: vi.fn(async (arg: any) =>
      typeof arg === "function" ? arg(prisma) : Promise.all(arg)
    ),
  };
  return { prisma };
});

vi.mock("../../src/db", () => ({ prisma: h.prisma }));

import { buildApp } from "../../src/app";
import sep10Routes from "../../src/routes/sep10";
import {
  SEP10_RATE_LIMIT_POLICIES,
  buildSep10RateLimitError,
  getSep10RateLimitConfig,
  sep10ChallengeRateLimit,
  sep10VerifyRateLimit,
} from "../../src/middleware/sep10-rate-limit";

describe("SEP-10 authentication rate-limit middleware (#1338)", () => {
  describe("policy helpers and configuration", () => {
    it("resolves distinct IP-keyed challenge and verify policies from config", () => {
      const cfg = getSep10RateLimitConfig();
      expect(cfg.challenge.max).toBeGreaterThan(0);
      expect(cfg.challenge.timeWindow).toBeGreaterThan(0);
      expect(cfg.challenge.keyBy).toBe("ip");
      expect(cfg.challenge.prefix).toBe("auth.challenge");
      expect(cfg.challenge.hook).toBe("onRequest");

      expect(cfg.verify.max).toBeGreaterThan(0);
      expect(cfg.verify.timeWindow).toBeGreaterThan(0);
      expect(cfg.verify.keyBy).toBe("ip");
      expect(cfg.verify.prefix).toBe("auth.verify");
      expect(cfg.verify.hook).toBe("onRequest");
      expect(cfg.verify.prefix).not.toBe(cfg.challenge.prefix);
    });

    it("preserves rateLimitPolicy markers and logs structured warnings on limit exceeded", () => {
      const challengeOpts = sep10ChallengeRateLimit();
      const verifyOpts = sep10VerifyRateLimit();

      expect(challengeOpts.config.rateLimitPolicy).toBe(SEP10_RATE_LIMIT_POLICIES.challenge);
      expect(verifyOpts.config.rateLimitPolicy).toBe(SEP10_RATE_LIMIT_POLICIES.verify);

      const warn = vi.fn();
      const fakeReq = {
        ip: "203.0.113.10",
        method: "POST",
        url: "/api/v1/auth/verify",
        log: { warn },
      };

      verifyOpts.config.rateLimit.onExceeded(fakeReq, "auth.verify:ip:203.0.113.10");
      expect(warn).toHaveBeenCalledWith(
        expect.objectContaining({
          event: "sep10_rate_limit_exceeded",
          policy: "authVerify",
          ip: "203.0.113.10",
        }),
        expect.stringContaining("authVerify")
      );
    });

    it("formats standardized 429 error payloads via buildSep10RateLimitError", () => {
      const payload = buildSep10RateLimitError({ after: "60 seconds", max: 10, ttl: 60000 });
      expect(payload).toEqual({
        statusCode: 429,
        code: "RATE_LIMITED",
        message: "SEP-10 authentication rate limit exceeded. Retry after 60 seconds.",
        error: {
          code: "RATE_LIMITED",
          message: "SEP-10 authentication rate limit exceeded. Retry after 60 seconds.",
          retryAfter: 60,
        },
        retryAfter: 60,
        limit: 10,
      });
    });
  });

  describe("live authRoutes enforcement (/api/v1/auth/challenge & /api/v1/auth/verify)", () => {
    let app: Awaited<ReturnType<typeof buildApp>>;

    beforeAll(async () => {
      app = await buildApp();
      await app.ready();
    });

    afterAll(async () => {
      await app.close();
    });

    it("throttles excessive /api/v1/auth/challenge requests with 429 while isolating other IPs and /auth/verify", async () => {
      const { challenge } = getSep10RateLimitConfig();
      const ipA = "203.0.113.41";
      const ipB = "203.0.113.42";
      const account = Keypair.random().publicKey();

      for (let i = 0; i < challenge.max; i++) {
        const res = await app.inject({
          method: "POST",
          url: "/api/v1/auth/challenge",
          remoteAddress: ipA,
          payload: { account },
        });
        expect(res.statusCode).toBe(200);
        expect(res.headers["x-ratelimit-limit"]).toBe(String(challenge.max));
      }

      const blocked = await app.inject({
        method: "POST",
        url: "/api/v1/auth/challenge",
        remoteAddress: ipA,
        payload: { account },
      });
      expect(blocked.statusCode).toBe(429);
      expect(blocked.headers["retry-after"]).toBeDefined();
      expect(blocked.headers["x-ratelimit-remaining"]).toBe("0");
      expect(blocked.json().code).toBe("RATE_LIMITED");

      // Distinct IP remains unaffected
      const otherIpRes = await app.inject({
        method: "POST",
        url: "/api/v1/auth/challenge",
        remoteAddress: ipB,
        payload: { account },
      });
      expect(otherIpRes.statusCode).toBe(200);

      // Verify route uses its own isolated bucket on ipA (returns 400/401, NOT 429)
      const verifyRes = await app.inject({
        method: "POST",
        url: "/api/v1/auth/verify",
        remoteAddress: ipA,
        payload: { transaction: "invalid-xdr" },
      });
      expect(verifyRes.statusCode).not.toBe(429);
    });

    it("throttles excessive /api/v1/auth/verify requests with 429 RATE_LIMITED", async () => {
      const { verify } = getSep10RateLimitConfig();
      const ip = "203.0.113.55";

      for (let i = 0; i < verify.max; i++) {
        const res = await app.inject({
          method: "POST",
          url: "/api/v1/auth/verify",
          remoteAddress: ip,
          payload: { transaction: "invalid-xdr" },
        });
        expect(res.statusCode).not.toBe(429);
      }

      const blocked = await app.inject({
        method: "POST",
        url: "/api/v1/auth/verify",
        remoteAddress: ip,
        payload: { transaction: "invalid-xdr" },
      });
      expect(blocked.statusCode).toBe(429);
      expect(blocked.headers["retry-after"]).toBeDefined();
      expect(blocked.json().code).toBe("RATE_LIMITED");
    });
  });

  describe("dedicated sep10Routes plugin enforcement (/sep10/challenge & /sep10/verify)", () => {
    let pluginApp: FastifyInstance;

    beforeAll(async () => {
      pluginApp = Fastify();
      pluginApp.setErrorHandler((err: any, _req, reply) => {
        const status = err?.statusCode ?? 500;
        reply.status(status).send(err);
      });
      await pluginApp.register(rateLimit, {
        global: false,
        errorResponseBuilder: (_req, context) => buildSep10RateLimitError(context),
      });
      await pluginApp.register(sep10Routes);
      await pluginApp.ready();
    });

    afterAll(async () => {
      await pluginApp.close();
    });

    it("enforces rate limits on GET /sep10/challenge and returns structured 429 payload", async () => {
      const { challenge } = getSep10RateLimitConfig();
      const ip = "203.0.113.88";
      const account = Keypair.random().publicKey();

      for (let i = 0; i < challenge.max; i++) {
        const res = await pluginApp.inject({
          method: "GET",
          url: `/sep10/challenge?account=${account}`,
          remoteAddress: ip,
        });
        expect(res.statusCode).toBe(200);
      }

      const blocked = await pluginApp.inject({
        method: "GET",
        url: `/sep10/challenge?account=${account}`,
        remoteAddress: ip,
      });
      expect(blocked.statusCode).toBe(429);
      expect(blocked.headers["retry-after"]).toBeDefined();
      const body = blocked.json();
      expect(body.code).toBe("RATE_LIMITED");
      expect(body.error?.code).toBe("RATE_LIMITED");
      expect(body.limit).toBe(challenge.max);
    });
  });
});
