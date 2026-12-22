/**
 * Unit tests for SEP-24 transaction-list query schema — Issue #1139.
 *
 * Verifies that `sep24TransactionsQuerySchema` accepts the full range of valid
 * SEP-24 and pagination parameters, applies the correct defaults, and rejects
 * invalid inputs before they reach the database.
 */
import { describe, it, expect } from "vitest";
import { ZodError } from "zod";
import {
  sep24TransactionsQuerySchema,
  sep24DepositRequestSchema,
  sep24WithdrawRequestSchema,
  sep24TransactionQuerySchema,
} from "../sep24";

describe("sep24TransactionsQuerySchema — valid inputs", () => {
  it("accepts an empty query and applies pagination defaults", () => {
    const result = sep24TransactionsQuerySchema.safeParse({});

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.limit).toBe(50);
      expect(result.data.order).toBe("desc");
      expect(result.data.cursor).toBeUndefined();
    }
  });

  it("accepts kind=deposit", () => {
    const result = sep24TransactionsQuerySchema.safeParse({ kind: "deposit" });

    expect(result.success).toBe(true);
    if (result.success) expect(result.data.kind).toBe("deposit");
  });

  it("accepts kind=withdrawal", () => {
    const result = sep24TransactionsQuerySchema.safeParse({ kind: "withdrawal" });

    expect(result.success).toBe(true);
    if (result.success) expect(result.data.kind).toBe("withdrawal");
  });

  it("accepts a valid asset_code", () => {
    const result = sep24TransactionsQuerySchema.safeParse({ asset_code: "USDC" });

    expect(result.success).toBe(true);
    if (result.success) expect(result.data.asset_code).toBe("USDC");
  });

  it("accepts a valid SEP-24 status", () => {
    const result = sep24TransactionsQuerySchema.safeParse({ status: "completed" });

    expect(result.success).toBe(true);
    if (result.success) expect(result.data.status).toBe("completed");
  });

  it("accepts a pending_user_transfer_start status", () => {
    const result = sep24TransactionsQuerySchema.safeParse({
      status: "pending_user_transfer_start",
    });

    expect(result.success).toBe(true);
  });
});

describe("SEP-24 Deposit and Withdrawal Request Validation (#1291)", () => {
  it("validates valid deposit request parameters", () => {
    const validDeposit = {
      assetCode: "USDC",
      account: "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
      amount: "100.00",
    };
    const parsed = sep24DepositRequestSchema.safeParse(validDeposit);
    expect(parsed.success).toBe(true);
  });

  it("rejects deposit request with invalid asset code", () => {
    const invalid = {
      assetCode: "INVALIDTOOLONG",
      account: "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
    };
    const parsed = sep24DepositRequestSchema.safeParse(invalid);
    expect(parsed.success).toBe(false);
  });

  it("rejects deposit request with malformed Stellar account address", () => {
    const invalid = {
      assetCode: "USDC",
      account: "BADACCOUNT",
    };
    const parsed = sep24DepositRequestSchema.safeParse(invalid);
    expect(parsed.success).toBe(false);
  });

  it("validates valid withdrawal request parameters", () => {
    const validWithdraw = {
      assetCode: "XLM",
      amount: "50.5",
      account: "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
    };
    const parsed = sep24WithdrawRequestSchema.safeParse(validWithdraw);
    expect(parsed.success).toBe(true);
  });

  it("rejects withdrawal request missing required amount", () => {
    const invalid = {
      assetCode: "XLM",
      account: "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
    };
    const parsed = sep24WithdrawRequestSchema.safeParse(invalid);
    expect(parsed.success).toBe(false);
  });
});

describe("sep24TransactionsQuerySchema — limit and pagination", () => {
  it("accepts a string limit and coerces it to a number", () => {
    const result = sep24TransactionsQuerySchema.safeParse({ limit: "10" });

    expect(result.success).toBe(true);
    if (result.success) expect(result.data.limit).toBe(10);
  });

  it("accepts limit at the maximum boundary (100)", () => {
    const result = sep24TransactionsQuerySchema.safeParse({ limit: "100" });

    expect(result.success).toBe(true);
    if (result.success) expect(result.data.limit).toBe(100);
  });

  it("accepts order=asc", () => {
    const result = sep24TransactionsQuerySchema.safeParse({ order: "asc" });

    expect(result.success).toBe(true);
    if (result.success) expect(result.data.order).toBe("asc");
  });

  it("accepts a cursor string", () => {
    const result = sep24TransactionsQuerySchema.safeParse({
      cursor: "eyJpZCI6ImNsZXhhbXBsZSJ9",
    });

    expect(result.success).toBe(true);
    if (result.success) expect(result.data.cursor).toBeDefined();
  });

  it("accepts an ISO date range", () => {
    const result = sep24TransactionsQuerySchema.safeParse({
      startDate: "2024-01-01T00:00:00.000Z",
      endDate: "2024-12-31T23:59:59.999Z",
    });

    expect(result.success).toBe(true);
  });

  it("accepts a lang parameter", () => {
    const result = sep24TransactionsQuerySchema.safeParse({ lang: "en" });

    expect(result.success).toBe(true);
  });

  it("accepts all optional fields together", () => {
    const result = sep24TransactionsQuerySchema.safeParse({
      kind: "deposit",
      asset_code: "USDC",
      status: "completed",
      limit: "25",
      order: "asc",
      cursor: "abc123",
      startDate: "2024-01-01T00:00:00.000Z",
      endDate: "2024-06-30T00:00:00.000Z",
      lang: "pt",
    });

    expect(result.success).toBe(true);
  });
});

describe("sep24TransactionsQuerySchema — invalid inputs", () => {
  it("rejects an invalid kind value", () => {
    const result = sep24TransactionsQuerySchema.safeParse({
      kind: "transfer",
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues.some((i) => i.path.includes("kind"))).toBe(true);
    }
  });

  it("rejects a non-numeric limit string", () => {
    const result = sep24TransactionsQuerySchema.safeParse({
      limit: "ten",
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues.some((i) => i.path.includes("limit"))).toBe(true);
    }
  });

  it("rejects limit=0 (below minimum)", () => {
    const result = sep24TransactionsQuerySchema.safeParse({ limit: "0" });

    expect(result.success).toBe(false);
  });

  it("rejects limit exceeding maximum (101)", () => {
    const result = sep24TransactionsQuerySchema.safeParse({ limit: "101" });

    expect(result.success).toBe(false);
  });

  it("rejects an invalid status value", () => {
    const result = sep24TransactionsQuerySchema.safeParse({
      status: "not_a_real_status",
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues.some((i) => i.path.includes("status"))).toBe(true);
    }
  });

  it("rejects an invalid order value", () => {
    const result = sep24TransactionsQuerySchema.safeParse({ order: "newest" });

    expect(result.success).toBe(false);
  });

  it("rejects an asset_code that is too long (over 12 chars)", () => {
    const result = sep24TransactionsQuerySchema.safeParse({
      asset_code: "TOOLONGASSETCODE",
    });

    expect(result.success).toBe(false);
  });
});

/**
 * Unit tests for `sep24TransactionQuerySchema` — the single-transaction
 * status poll (`GET /api/sep24/transaction`) — Issue #1226.
 *
 * `id` here is either Mergepay's own session id or the anchor's own
 * `stellar_transaction_id`, both opaque identifiers of the same shape; the
 * route does not accept a separate `asset_code`/`asst_code` filter for a
 * single-transaction lookup (that belongs to the list endpoint's
 * `sep24TransactionsQuerySchema` above), so these tests pin what this schema
 * does validate: a required, bounded, pattern-checked `id`, an optional
 * `lang`, and rejection of any other field via `.strict()`. The route calls
 * `sep24TransactionQuerySchema.parse(req.query)` directly (see
 * `src/routes/sep24.ts`), and a thrown `ZodError` is mapped to an HTTP 400 by
 * the global error handler (`src/plugins/error-handler.ts`), so a
 * `ZodError` thrown by `.parse()` here is exactly the condition under which a
 * real request to that route receives a 400 Bad Request.
 */
describe("sep24TransactionQuerySchema — valid inputs", () => {
  it("accepts a bare id", () => {
    const result = sep24TransactionQuerySchema.safeParse({ id: "session_abc123" });

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.id).toBe("session_abc123");
      expect(result.data.lang).toBeUndefined();
    }
  });

  it("accepts an anchor-shaped stellar_transaction_id value passed as id", () => {
    const stellarTxId = "a1b2c3d4e5f60718293a4b5c6d7e8f9011223344556677889900aabbccddee";
    const result = sep24TransactionQuerySchema.safeParse({ id: stellarTxId });

    expect(result.success).toBe(true);
    if (result.success) expect(result.data.id).toBe(stellarTxId);
  });

  it("accepts id with a valid lang", () => {
    const result = sep24TransactionQuerySchema.safeParse({
      id: "session_abc123",
      lang: "en",
    });

    expect(result.success).toBe(true);
    if (result.success) expect(result.data.lang).toBe("en");
  });

  it(".parse() returns the same valid data", () => {
    const parsed = sep24TransactionQuerySchema.parse({ id: "session_abc123" });
    expect(parsed).toEqual({ id: "session_abc123" });
  });
});

describe("sep24TransactionQuerySchema — invalid inputs (would 400 at the route)", () => {
  it("rejects a missing id", () => {
    const result = sep24TransactionQuerySchema.safeParse({});

    expect(result.success).toBe(false);
  });

  it("rejects an empty-string id", () => {
    const result = sep24TransactionQuerySchema.safeParse({ id: "" });

    expect(result.success).toBe(false);
  });

  it("rejects an id over 120 characters", () => {
    const result = sep24TransactionQuerySchema.safeParse({ id: "a".repeat(121) });

    expect(result.success).toBe(false);
  });

  it("rejects an id containing characters outside the opaque-identifier pattern", () => {
    const result = sep24TransactionQuerySchema.safeParse({
      id: "session_abc123; DROP TABLE anchor_sessions;",
    });

    expect(result.success).toBe(false);
  });

  it("rejects an unknown query parameter via .strict()", () => {
    const result = sep24TransactionQuerySchema.safeParse({
      id: "session_abc123",
      asset_code: "USDC",
    });

    expect(result.success).toBe(false);
  });

  it("rejects an invalid lang value", () => {
    const result = sep24TransactionQuerySchema.safeParse({
      id: "session_abc123",
      lang: "not-a-real-lang-tag!!",
    });

    expect(result.success).toBe(false);
  });

  it(".parse() throws a ZodError — the exact condition the route's error handler maps to HTTP 400", () => {
    expect(() => sep24TransactionQuerySchema.parse({})).toThrow(ZodError);
  });
});
