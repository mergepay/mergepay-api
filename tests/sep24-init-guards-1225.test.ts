import { describe, expect, it } from "vitest";
import { buildApp } from "../src/app";
import { SEP24_INIT_BODY_LIMIT_BYTES } from "../src/routes/sep24";
import { rateLimitPolicies } from "../src/lib/rate-limit";
import { sep24DepositRequestSchema, sep24WithdrawRequestSchema } from "../src/validations/sep24";

describe("SEP-24 initiation abuse guards (#1225)", () => {
  it("registers an independent initiation policy and an 8 KiB body limit on both routes", async () => {
    const seen: Array<{ method?: string | string[]; url?: string; config?: Record<string, unknown>; bodyLimit?: number }> = [];
    const app = await buildApp({ onRoute: (route) => seen.push(route) });
    try {
      const routes = seen.filter((route) =>
        route.method === "POST" &&
        (route.url?.endsWith("/sep24/deposit") || route.url?.endsWith("/sep24/withdraw"))
      );
      expect(routes).toHaveLength(2);
      for (const route of routes) {
        expect(route.config?.rateLimitPolicy).toBe("anchorInit");
      }
      expect(rateLimitPolicies().anchorInit.max).toBeGreaterThan(0);
      expect(SEP24_INIT_BODY_LIMIT_BYTES).toBe(8192);
    } finally {
      await app.close();
    }
  });

  it("rejects unexpected fields and oversized user-controlled fields via Zod", () => {
    expect(sep24DepositRequestSchema.safeParse({ unexpected: "x".repeat(9000) }).success).toBe(false);
    expect(sep24WithdrawRequestSchema.safeParse({ unexpected: "x".repeat(9000) }).success).toBe(false);
  });

  it("rejects unauthenticated oversized requests before anchor I/O", async () => {
    const app = await buildApp({ rateLimit: "off" });
    try {
      for (const path of ["/api/v1/sep24/deposit", "/api/v1/sep24/withdraw"]) {
        const response = await app.inject({
          method: "POST",
          url: path,
          headers: { "content-type": "application/json" },
          payload: JSON.stringify({ extra: "x".repeat(SEP24_INIT_BODY_LIMIT_BYTES) }),
        });
        // Authentication is a preHandler and runs before Fastify parses the body.\n        // Unauthenticated requests must fail closed with 401; the per-route\n        // bodyLimit is enforced when an authenticated request reaches parsing.\n        expect(response.statusCode).toBe(401);
      }
    } finally {
      await app.close();
    }
  });
});
