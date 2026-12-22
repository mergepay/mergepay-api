/**
 * Issue #1095 — Zod validation for group expense creation and settlement.
 *
 * Two layers:
 *
 *  1. The schemas exported from `src/schemas/expense.ts` — the one import
 *     point for expense creation, split allocation and the settlement request
 *     bodies. Valid payloads pass; negative amounts, malformed assets,
 *     mismatched split totals, and split shares that carry the wrong
 *     allocation field are rejected with an issue on the offending path.
 *  2. The settlement routes, which now attach those schemas as
 *     `validateRequest` preHandlers. A malformed body is a structured
 *     `400 VALIDATION_ERROR` before the handler reads a settlement, computes a
 *     balance, or opens a transaction — while the membership guard still runs
 *     first, so a non-member gets 403, never a hint about the body.
 *
 * The broader amount/asset rules are also pinned by
 * tests/expense-settlement-zod-validation.test.ts (#1103) and
 * tests/expense-validation-comprehensive.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ZodError } from "zod";

const h = vi.hoisted(() => {
  const model = () => ({
    create: vi.fn(async () => ({})),
    createMany: vi.fn(async () => ({})),
    findUnique: vi.fn(async (): Promise<unknown> => null),
    findFirst: vi.fn(async (): Promise<unknown> => null),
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
    auditLog: model(),
    statusHistory: model(),
    idempotencyKey: model(),
    $transaction: vi.fn(async (arg: any) =>
      typeof arg === "function" ? arg(prisma) : Promise.all(arg)
    ),
    $disconnect: vi.fn(),
  };
  return { prisma };
});

vi.mock("../src/db", () => ({ prisma: h.prisma }));

import { buildApp } from "../src/app";
import { signToken } from "../src/plugins/auth";
import {
  createExpenseSchema,
  freeformSettlementPayloadSchema,
  settleExpenseBodySchema,
  settleExpensePayloadSchema,
  settlementConfirmPayloadSchema,
  settlementExecutePayloadSchema,
} from "../src/schemas/expense";

const prisma = h.prisma;

const STABLE_ISSUER = "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN";
const OTHER_ISSUER = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";

const base = {
  title: "Groceries",
  amount: "90",
  assetCode: "XLM",
};

const equal = {
  ...base,
  splitType: "equal" as const,
  shares: [{ userId: "alice" }, { userId: "bob" }, { userId: "carol" }],
};

const custom = {
  ...base,
  splitType: "custom" as const,
  shares: [
    { userId: "alice", amount: "40" },
    { userId: "bob", amount: "30.5" },
    { userId: "carol", amount: "19.5" },
  ],
};

const percentage = {
  ...base,
  splitType: "percentage" as const,
  shares: [
    { userId: "alice", percent: 50 },
    { userId: "bob", percent: 25 },
    { userId: "carol", percent: 25 },
  ],
};

/** The issues of a failed parse, as `path → message` for readable asserts. */
function issues(result: { success: boolean; error?: ZodError }): Array<{ path: string; message: string }> {
  expect(result.success).toBe(false);
  return (result.error?.issues ?? []).map((issue) => ({
    path: issue.path.join("."),
    message: issue.message,
  }));
}

describe("createExpenseSchema — valid payloads pass (#1095)", () => {
  it.each([
    ["equal", equal],
    ["custom", custom],
    ["percentage", percentage],
  ])("accepts a well-formed %s split", (_label, payload) => {
    expect(createExpenseSchema.safeParse(payload).success).toBe(true);
  });

  it("accepts a custom split with 7-decimal shares that sum exactly", () => {
    const result = createExpenseSchema.safeParse({
      ...base,
      amount: "1",
      splitType: "custom",
      shares: [
        { userId: "alice", amount: "0.3333333" },
        { userId: "bob", amount: "0.3333333" },
        { userId: "carol", amount: "0.3333334" },
      ],
    });
    expect(result.success).toBe(true);
  });

  it("accepts the configured stablecoin with its issuer", () => {
    const result = createExpenseSchema.safeParse({
      ...equal,
      assetCode: "USDC",
      assetIssuer: STABLE_ISSUER,
    });
    expect(result.success).toBe(true);
  });
});

describe("createExpenseSchema — amounts (#1095)", () => {
  it.each(["-90", "-0.0000001", "0", "abc", "1e3", "90.12345678"])(
    "rejects a total of %s",
    (amount) => {
      expect(createExpenseSchema.safeParse({ ...equal, amount }).success).toBe(false);
    }
  );

  it("rejects a negative custom share, on that share's path", () => {
    const result = createExpenseSchema.safeParse({
      ...custom,
      shares: [
        { userId: "alice", amount: "100" },
        { userId: "bob", amount: "-10" },
      ],
    });
    expect(issues(result).map((i) => i.path)).toContain("shares.1.amount");
  });

  it("rejects a zero custom share", () => {
    const result = createExpenseSchema.safeParse({
      ...custom,
      shares: [
        { userId: "alice", amount: "90" },
        { userId: "bob", amount: "0" },
      ],
    });
    expect(issues(result)).toContainEqual({
      path: "shares.1.amount",
      message: "Amount must be greater than zero",
    });
  });
});

describe("createExpenseSchema — split totals (#1095)", () => {
  it("rejects custom shares that sum to less than the total", () => {
    const result = createExpenseSchema.safeParse({
      ...custom,
      shares: [
        { userId: "alice", amount: "40" },
        { userId: "bob", amount: "30" },
      ],
    });
    expect(issues(result)).toContainEqual({
      path: "shares",
      message: "Custom split amounts must sum to the total expense amount (90), but got 70",
    });
  });

  it("rejects custom shares that are off by a single stroop", () => {
    const result = createExpenseSchema.safeParse({
      ...base,
      amount: "1",
      splitType: "custom",
      shares: [
        { userId: "alice", amount: "0.5" },
        { userId: "bob", amount: "0.4999999" },
      ],
    });
    expect(issues(result).map((i) => i.path)).toContain("shares");
  });

  it("rejects percentages that do not sum to 100", () => {
    const result = createExpenseSchema.safeParse({
      ...percentage,
      shares: [
        { userId: "alice", percent: 50 },
        { userId: "bob", percent: 40 },
      ],
    });
    expect(issues(result)).toContainEqual({
      path: "shares",
      message: "Percentage shares must sum to 100%, but got 90%",
    });
  });

  it("rejects a custom share without an amount", () => {
    const result = createExpenseSchema.safeParse({
      ...custom,
      shares: [{ userId: "alice", amount: "90" }, { userId: "bob" }],
    });
    expect(issues(result).map((i) => i.message)).toContain(
      "Every share in a custom split must include an amount"
    );
  });

  it("rejects a participant listed twice", () => {
    const result = createExpenseSchema.safeParse({
      ...equal,
      shares: [{ userId: "alice" }, { userId: "alice" }],
    });
    expect(issues(result).map((i) => i.message)).toContain(
      "A user may appear only once in an expense split"
    );
  });
});

describe("createExpenseSchema — a share carries only its split type's field (#1095)", () => {
  it("rejects an amount on an equal split", () => {
    const result = createExpenseSchema.safeParse({
      ...equal,
      shares: [{ userId: "alice", amount: "60" }, { userId: "bob" }],
    });
    expect(issues(result)).toContainEqual({
      path: "shares.0.amount",
      message:
        'An equal split divides the amount evenly; share for "alice" must not include an amount',
    });
  });

  it("rejects a percent on an equal split", () => {
    const result = createExpenseSchema.safeParse({
      ...equal,
      shares: [{ userId: "alice" }, { userId: "bob", percent: 80 }],
    });
    expect(issues(result)).toContainEqual({
      path: "shares.1.percent",
      message:
        'An equal split divides the amount evenly; share for "bob" must not include a percent',
    });
  });

  it("rejects a percent on a custom split even when the amounts add up", () => {
    const result = createExpenseSchema.safeParse({
      ...custom,
      shares: [
        { userId: "alice", amount: "45", percent: 50 },
        { userId: "bob", amount: "45" },
      ],
    });
    expect(issues(result)).toContainEqual({
      path: "shares.0.percent",
      message: 'A custom split uses "amount"; share for "alice" must not include "percent"',
    });
  });

  it("rejects an amount on a percentage split even when the percents add up", () => {
    const result = createExpenseSchema.safeParse({
      ...percentage,
      shares: [
        { userId: "alice", percent: 50, amount: "1" },
        { userId: "bob", percent: 50 },
      ],
    });
    expect(issues(result)).toContainEqual({
      path: "shares.0.amount",
      message: 'A percentage split uses "percent"; share for "alice" must not include "amount"',
    });
  });

  it("rejects unknown keys on a share", () => {
    const result = createExpenseSchema.safeParse({
      ...equal,
      shares: [{ userId: "alice", weight: 2 }, { userId: "bob" }],
    });
    expect(result.success).toBe(false);
  });
});

describe("createExpenseSchema — assets (#1095)", () => {
  it.each([
    ["an unsupported code", { assetCode: "BTC" }],
    ["an over-long code", { assetCode: "ABCDEFGHIJKLM" }],
    ["an empty code", { assetCode: "" }],
    ["the native asset with an issuer", { assetCode: "XLM", assetIssuer: STABLE_ISSUER }],
    ["a stablecoin with the wrong issuer", { assetCode: "USDC", assetIssuer: OTHER_ISSUER }],
    ["a malformed issuer", { assetCode: "USDC", assetIssuer: "GNOTAKEY" }],
  ])("rejects %s", (_label, asset) => {
    expect(createExpenseSchema.safeParse({ ...equal, ...asset }).success).toBe(false);
  });
});

describe("settlement request schemas (#1095)", () => {
  it("settleExpenseBodySchema reads a missing body as the defaults", () => {
    expect(settleExpenseBodySchema.parse(undefined)).toEqual({});
    expect(settleExpenseBodySchema.parse(null)).toEqual({});
    expect(settleExpenseBodySchema.parse({ validitySeconds: 120 })).toEqual({
      validitySeconds: 120,
    });
  });

  it("settleExpenseBodySchema keeps every rule of the payload schema", () => {
    for (const body of [
      { assetIssuer: STABLE_ISSUER },
      { assetCode: "BTC" },
      { assetCode: "USDC", assetIssuer: OTHER_ISSUER },
      { assetCode: "XLM", extra: true },
    ]) {
      expect(settleExpenseBodySchema.safeParse(body).success).toBe(false);
      expect(settleExpensePayloadSchema.safeParse(body).success).toBe(false);
    }
  });

  it.each([
    ["a negative amount", { toUserId: "bob", amount: "-1", assetCode: "XLM" }],
    ["a zero amount", { toUserId: "bob", amount: "0", assetCode: "XLM" }],
    ["too many decimals", { toUserId: "bob", amount: "1.12345678", assetCode: "XLM" }],
    ["a malformed asset", { toUserId: "bob", amount: "1", assetCode: "US D" }],
    ["a path-shaped recipient", { toUserId: "../bob", amount: "1", assetCode: "XLM" }],
    ["a misspelled key", { toUserId: "bob", ammount: "1", assetCode: "XLM" }],
  ])("freeform settlement rejects %s", (_label, body) => {
    expect(freeformSettlementPayloadSchema.safeParse(body).success).toBe(false);
  });

  it("confirm and execute reject an envelope with internal whitespace", () => {
    expect(settlementConfirmPayloadSchema.safeParse({ signedXdr: "AA AA" }).success).toBe(false);
    expect(
      settlementExecutePayloadSchema.safeParse({ settlementId: "s_1", signedXdr: "AA\nAA" })
        .success
    ).toBe(false);
  });
});

describe("settlement routes validate the body before the handler runs (#1095)", () => {
  let app: Awaited<ReturnType<typeof buildApp>>;

  const token = () =>
    signToken({
      id: "u1",
      stellarPublicKey: "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
    } as never);

  function post(url: string, payload: unknown, headers: Record<string, string> = {}) {
    return app.inject({
      method: "POST",
      url,
      headers: { authorization: `Bearer ${token()}`, ...headers },
      payload: payload as never,
    });
  }

  function expectValidationError(res: Awaited<ReturnType<typeof post>>, field: string) {
    expect(res.statusCode).toBe(400);
    const body = res.json();
    expect(body.error.code).toBe("VALIDATION_ERROR");
    expect(Array.isArray(body.error.details)).toBe(true);
    expect(JSON.stringify(body.error.details)).toContain(field);
  }

  beforeEach(async () => {
    vi.clearAllMocks();
    prisma.group.findUnique.mockResolvedValue({ id: "g1", archived: false, status: "active" });
    prisma.groupMember.findUnique.mockResolvedValue({
      groupId: "g1",
      userId: "u1",
      role: "member",
      status: "active",
    });
    prisma.expense.findUnique.mockResolvedValue({ id: "e1", groupId: "g1" });
    prisma.idempotencyKey.findUnique.mockResolvedValue(null);
    app = await buildApp({ rateLimit: "off" });
  });

  it("POST /groups/:id/settlements rejects a negative amount before any balance is read", async () => {
    const res = await post("/groups/g1/settlements", {
      toUserId: "u2",
      amount: "-5",
      assetCode: "XLM",
    });

    expectValidationError(res, "amount");
    expect(prisma.expense.findMany).not.toHaveBeenCalled();
    expect(prisma.settlement.findMany).not.toHaveBeenCalled();
    expect(prisma.settlement.create).not.toHaveBeenCalled();
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it("POST /groups/:id/settlements rejects a malformed asset", async () => {
    const res = await post("/groups/g1/settlements", {
      toUserId: "u2",
      amount: "5",
      assetCode: "USDC",
      assetIssuer: "GNOTAKEY",
    });

    expectValidationError(res, "assetIssuer");
    expect(prisma.settlement.create).not.toHaveBeenCalled();
  });

  it("POST /expenses/:id/settle rejects an issuer without a code before loading the expense's shares", async () => {
    const res = await post("/expenses/e1/settle", { assetIssuer: STABLE_ISSUER });

    expectValidationError(res, "assetIssuer");
    // Only the membership guard's `select: { groupId }` lookup ran; the
    // handler's own read (with shares and payer) never did.
    for (const [args] of prisma.expense.findUnique.mock.calls) {
      expect(args).not.toHaveProperty("include");
    }
    expect(prisma.settlement.create).not.toHaveBeenCalled();
  });

  it("POST /settlements/:id/confirm rejects an empty envelope without reading the settlement", async () => {
    const res = await post("/settlements/s1/confirm", { signedXdr: "" });

    expectValidationError(res, "signedXdr");
    expect(prisma.settlement.findUnique).not.toHaveBeenCalled();
    expect(prisma.settlement.findFirst).not.toHaveBeenCalled();
  });

  it("POST /settlements/:id/confirm rejects an unexpected key", async () => {
    const res = await post("/settlements/s1/confirm", { signedXdr: "AAAA", submit: true });

    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe("VALIDATION_ERROR");
    expect(prisma.settlement.findUnique).not.toHaveBeenCalled();
  });

  it("POST /settlements/execute rejects a missing settlement id without reading the settlement", async () => {
    const res = await post(
      "/settlements/execute",
      { signedXdr: "AAAA" },
      { "x-idempotency-key": "issue-1095-execute" }
    );

    expectValidationError(res, "settlementId");
    expect(prisma.settlement.findUnique).not.toHaveBeenCalled();
  });

  it("keeps the membership guard ahead of validation: a non-member gets 403, not 400", async () => {
    prisma.groupMember.findUnique.mockResolvedValue(null);

    const res = await post("/groups/g1/settlements", { amount: "-5" });

    expect(res.statusCode).toBe(403);
  });
});
