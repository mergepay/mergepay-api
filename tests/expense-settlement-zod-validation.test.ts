/**
 * Issue #1103 — robust Zod validation schemas for group expense creation and
 * settlement endpoints.
 *
 * Verifies the strict schemas in `src/validations/expense.ts` and
 * `src/validations/settlement.ts` at both the schema and HTTP layers:
 *  - negative or zero expense amounts are rejected
 *  - invalid currency codes/issuers are rejected
 *  - empty participant lists are rejected
 *  - valid payloads parse successfully
 *  - malformed requests receive a 400 VALIDATION_ERROR
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  groupFindUnique: vi.fn(),
  memberFindUnique: vi.fn(),
  idempotencyFindUnique: vi.fn(),
  idempotencyCreate: vi.fn(),
  idempotencyUpdate: vi.fn(),
}));

vi.mock("../src/db", () => ({
  prisma: {
    group: { findUnique: h.groupFindUnique },
    groupMember: { findUnique: h.memberFindUnique },
    idempotencyKey: {
      findUnique: h.idempotencyFindUnique,
      create: h.idempotencyCreate,
      update: h.idempotencyUpdate,
    },
    $transaction: vi.fn(async (arg: unknown) =>
      typeof arg === "function"
        ? (arg as (tx: unknown) => unknown)({})
        : Promise.all(arg as Promise<unknown>[])
    ),
  },
}));

import { buildApp } from "../src/app";
import { signToken } from "../src/plugins/auth";
import { createExpenseSchema } from "../src/validations/expense";
import {
  freeformSettlementPayloadSchema,
  settleExpensePayloadSchema,
  settlementConfirmPayloadSchema,
  settlementExecutePayloadSchema,
} from "../src/validations/settlement";

const STABLE_ISSUER = "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN";

const validExpense = {
  title: "Dinner",
  amount: "30",
  assetCode: "XLM",
  splitType: "equal" as const,
  shares: [{ userId: "user_1" }, { userId: "user_2" }],
};

describe("issue #1103 — expense Zod validation", () => {
  it("accepts a valid expense payload", () => {
    const result = createExpenseSchema.safeParse(validExpense);
    expect(result.success).toBe(true);
  });

  it("normalizes a lowercase/whitespace asset code", () => {
    const result = createExpenseSchema.safeParse({
      ...validExpense,
      assetCode: " xlm ",
    });
    expect(result.success).toBe(true);
    if (result.success) expect(result.data.assetCode).toBe("XLM");
  });

  it.each(["-1", "-0.01", "0", "0.0000000"])(
    "rejects an expense amount of %s",
    (amount) => {
      const result = createExpenseSchema.safeParse({ ...validExpense, amount });
      expect(result.success).toBe(false);
    }
  );

  it("rejects an invalid currency code", () => {
    for (const assetCode of ["", "BTC", "x".repeat(13), "US D"]) {
      const result = createExpenseSchema.safeParse({
        ...validExpense,
        assetCode,
      });
      expect(result.success).toBe(false);
    }
  });

  it("rejects an empty participant list", () => {
    const result = createExpenseSchema.safeParse({
      ...validExpense,
      shares: [],
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues.some((issue) => issue.path.includes("shares"))).toBe(
        true
      );
    }
  });

  it("rejects a settlement asset that does not match the configured issuer", () => {
    const result = createExpenseSchema.safeParse({
      ...validExpense,
      assetCode: "USDC",
      assetIssuer: "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5",
    });
    expect(result.success).toBe(false);
  });

  it("accepts the configured stablecoin with its issuer", () => {
    const result = createExpenseSchema.safeParse({
      ...validExpense,
      assetCode: "USDC",
      assetIssuer: STABLE_ISSUER,
    });
    expect(result.success).toBe(true);
  });
});

describe("issue #1103 — settlement Zod validation", () => {
  it("accepts a valid freeform settlement payload", () => {
    const result = freeformSettlementPayloadSchema.safeParse({
      toUserId: "user_2",
      amount: "25.50",
      assetCode: "XLM",
    });
    expect(result.success).toBe(true);
  });

  it.each(["-5", "0", "not-a-number"])(
    "rejects a freeform settlement amount of %s",
    (amount) => {
      const result = freeformSettlementPayloadSchema.safeParse({
        toUserId: "user_2",
        amount,
        assetCode: "XLM",
      });
      expect(result.success).toBe(false);
    }
  );

  it("rejects an invalid currency on a freeform settlement", () => {
    const result = freeformSettlementPayloadSchema.safeParse({
      toUserId: "user_2",
      amount: "10",
      assetCode: "BTC",
    });
    expect(result.success).toBe(false);
  });

  it("rejects an invalid participant identifier", () => {
    const result = freeformSettlementPayloadSchema.safeParse({
      toUserId: "../escape",
      amount: "10",
      assetCode: "XLM",
    });
    expect(result.success).toBe(false);
  });

  it("rejects an issuer supplied without an asset code on settle-expense", () => {
    const result = settleExpensePayloadSchema.safeParse({
      assetIssuer: STABLE_ISSUER,
    });
    expect(result.success).toBe(false);
  });

  it("accepts a settle-expense request with a supported asset", () => {
    const result = settleExpensePayloadSchema.safeParse({
      assetCode: "USDC",
      assetIssuer: STABLE_ISSUER,
      validitySeconds: 120,
    });
    expect(result.success).toBe(true);
  });

  it("rejects an empty or whitespace-only signed XDR", () => {
    expect(settlementConfirmPayloadSchema.safeParse({ signedXdr: "" }).success).toBe(
      false
    );
    expect(
      settlementConfirmPayloadSchema.safeParse({ signedXdr: "AAAA AAAA" }).success
    ).toBe(false);
    expect(
      settlementConfirmPayloadSchema.safeParse({ signedXdr: "AAAA" }).success
    ).toBe(true);
  });

  it("requires a settlement id and signed XDR on execute", () => {
    const valid = settlementExecutePayloadSchema.safeParse({
      settlementId: "settlement_1",
      signedXdr: "AAAA",
    });
    expect(valid.success).toBe(true);
    expect(
      settlementExecutePayloadSchema.safeParse({ signedXdr: "AAAA" }).success
    ).toBe(false);
  });
});

describe("issue #1103 — HTTP routes return 400 for malformed expense payloads", () => {
  let app: Awaited<ReturnType<typeof buildApp>>;

  beforeEach(async () => {
    vi.clearAllMocks();
    h.groupFindUnique.mockResolvedValue({
      id: "g1",
      currency: "USD",
      status: "active",
    });
    h.memberFindUnique.mockResolvedValue({
      groupId: "g1",
      userId: "u1",
      role: "member",
    });
    h.idempotencyFindUnique.mockResolvedValue(null);
    h.idempotencyCreate.mockResolvedValue({});
    app = await buildApp({ rateLimit: "off" });
  });

  const token = () =>
    signToken({
      id: "u1",
      stellarPublicKey:
        "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
    } as never);

  async function createExpense(payload: unknown, key: string) {
    return app.inject({
      method: "POST",
      url: "/groups/g1/expenses",
      headers: {
        authorization: `Bearer ${token()}`,
        "x-idempotency-key": key,
      },
      payload: payload as never,
    });
  }

  it.each([
    ["zero amount", { ...validExpense, amount: "0" }],
    ["negative amount", { ...validExpense, amount: "-10" }],
    ["empty participant list", { ...validExpense, shares: [] }],
    ["invalid currency", { ...validExpense, assetCode: "BTC" }],
  ])("rejects %s with a 400 validation error envelope", async (label, payload) => {
    const res = await createExpense(payload, `issue-1103-${label}`);

    expect(res.statusCode).toBe(400);
    const body = res.json();
    expect(body.error.code).toBe("VALIDATION_ERROR");
    expect(body.code).toBe("VALIDATION_ERROR");
    expect(Array.isArray(body.error.details)).toBe(true);
    expect(body.error.details.length).toBeGreaterThan(0);
  });
});
