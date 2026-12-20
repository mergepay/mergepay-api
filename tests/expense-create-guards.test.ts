/**
 * Rate limiting & request payload size guards for group expense creation
 * endpoints (issue #1293).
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
import { config } from "../src/config";
import { signToken } from "../src/services/jwt";
import { createExpenseSchema } from "../src/validations/expense";

const GROUP_ID = "grp_expense_guard_1";
const USER_A = { id: "user_a", pk: Keypair.random().publicKey() };
const USER_B = { id: "user_b", pk: Keypair.random().publicKey() };

function bearerFor(user: { id: string; pk: string }): string {
  const token = signToken({ id: user.id, stellarPublicKey: user.pk });
  return `Bearer ${token}`;
}

describe("POST /groups/:id/expenses — rate limiting & payload size guards (#1293)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.prisma.user.findUnique.mockImplementation(async ({ where }: any) => {
      if (where?.id === USER_A.id) {
        return { id: USER_A.id, stellarPublicKey: USER_A.pk };
      }
      if (where?.id === USER_B.id) {
        return { id: USER_B.id, stellarPublicKey: USER_B.pk };
      }
      return null;
    });
  });

  it("wires dedicated bodyLimit and expenseCreate rate limit on POST /groups/:id/expenses", async () => {
    const routes: Array<{ method?: string | string[]; url?: string; bodyLimit?: number; config?: Record<string, unknown> }> = [];
    const app = await buildApp({
      onRoute: (r: any) => routes.push({ method: r.method, url: r.url, bodyLimit: r.bodyLimit, config: r.config }),
    });
    await app.ready();

    const createRoute = routes.find(
      (r) =>
        r.url === "/api/v1/groups/:id/expenses" &&
        (r.method === "POST" || (Array.isArray(r.method) && r.method.includes("POST")))
    );
    expect(createRoute).toBeDefined();
    expect(createRoute?.bodyLimit).toBe(config.EXPENSE_BODY_LIMIT_BYTES);
    expect(createRoute?.config?.rateLimit).toBeDefined();
    await app.close();
  });

  it("rejects oversized expense creation payloads with 413 REQUEST_TOO_LARGE naming the expense limit", async () => {
    const app = await buildApp({ rateLimit: "off" });
    await app.ready();

    const oversizedPayload = JSON.stringify({
      title: "Team dinner",
      description: "x".repeat(config.EXPENSE_BODY_LIMIT_BYTES + 2048),
      amount: "100.00",
      assetCode: "XLM",
      splitType: "equal",
      shares: [{ userId: USER_A.id }],
    });

    const res = await app.inject({
      method: "POST",
      url: `/api/v1/groups/${GROUP_ID}/expenses`,
      headers: {
        authorization: bearerFor(USER_A),
        "content-type": "application/json",
        "x-idempotency-key": "idem-oversize-1",
      },
      payload: oversizedPayload,
    });

    expect(res.statusCode).toBe(413);
    const body = res.json();
    expect(body.code).toBe("REQUEST_TOO_LARGE");
    expect(body.message).toContain("64 KB");
    expect(h.prisma.expense.create).not.toHaveBeenCalled();
    await app.close();
  });

  it("enforces expenseCreate rate limit with 429 RATE_LIMITED and isolates budgets per user", async () => {
    const originalMax = config.RATE_LIMIT_EXPENSE_CREATE_MAX;
    (config as { RATE_LIMIT_EXPENSE_CREATE_MAX: number }).RATE_LIMIT_EXPENSE_CREATE_MAX = 2;

    const app = await buildApp();
    await app.ready();

    try {
      const send = (user: { id: string; pk: string }, idx: number) =>
        app.inject({
          method: "POST",
          url: `/api/v1/groups/${GROUP_ID}/expenses`,
          headers: {
            authorization: bearerFor(user),
            "content-type": "application/json",
            "x-idempotency-key": `idem-${user.id}-${idx}`,
          },
          payload: {
            title: "Dinner",
            amount: "10.00",
            assetCode: "XLM",
            splitType: "equal",
            shares: [{ userId: user.id }],
          },
        });

      const r1 = await send(USER_A, 1);
      const r2 = await send(USER_A, 2);
      const r3 = await send(USER_A, 3);

      expect(r1.statusCode).not.toBe(429);
      expect(r2.statusCode).not.toBe(429);
      expect(r3.statusCode).toBe(429);
      expect(r3.headers["retry-after"]).toBeDefined();
      expect(r3.headers["x-ratelimit-limit"]).toBe("2");
      expect(r3.headers["x-ratelimit-remaining"]).toBe("0");
      expect(r3.json()).toMatchObject({
        code: "RATE_LIMITED",
      });

      // Another authenticated user keeps their own independent bucket.
      const otherUserRes = await send(USER_B, 1);
      expect(otherUserRes.statusCode).not.toBe(429);
    } finally {
      (config as { RATE_LIMIT_EXPENSE_CREATE_MAX: number }).RATE_LIMIT_EXPENSE_CREATE_MAX =
        originalMax;
      await app.close();
    }
  });

  it("rejects excessively long receiptUrl fields via Zod validation", () => {
    const result = createExpenseSchema.safeParse({
      title: "Lunch",
      amount: "25.00",
      assetCode: "XLM",
      splitType: "equal",
      shares: [{ userId: USER_A.id }],
      receiptUrl: `https://example.com/${"a".repeat(2050)}`,
    });
    expect(result.success).toBe(false);
  });
});
