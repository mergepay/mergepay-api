import { describe, expect, it } from "vitest";
import {
  calculateBackoffDelay,
  extractRetryAfterMs,
  isTransientHorizonError,
  retryWithBackoff,
} from "../src/utils/retry";
import { expenseListQuerySchema } from "../src/services/expenses";
import { AuditAction } from "../src/services/audit-actions";
import { sep24DepositInitiationSchema } from "../src/schemas/sep24";

describe("Horizon retry policy (#1269)", () => {
  it("retries transient status codes and fails fast on 4xx client errors", async () => {
    const transient = { response: { status: 503 } };
    const permanent = { response: { status: 400 } };

    expect(isTransientHorizonError(transient)).toBe(true);
    expect(isTransientHorizonError(permanent)).toBe(false);

    let calls = 0;
    const result = await retryWithBackoff(
      async () => {
        calls += 1;
        if (calls < 3) throw transient;
        return "ok";
      },
      { sleep: async () => undefined, jitter: false, initialDelayMs: 10 }
    );
    expect(result).toBe("ok");
    expect(calls).toBe(3);
  });

  it("respects Retry-After from Horizon rate-limit responses", async () => {
    const err = { response: { status: 429, headers: { "retry-after": "3" } } };
    expect(extractRetryAfterMs(err)).toBe(3000);
    expect(extractRetryAfterMs(err, Date.parse("2026-12-23T00:00:00Z"))).toBe(3000);
  });

  it("caps exponential backoff delay", () => {
    expect(calculateBackoffDelay(1, { initialDelayMs: 100 })).toBe(0);
    expect(calculateBackoffDelay(6, { initialDelayMs: 100, maxDelayMs: 500, jitter: false })).toBe(500);
  });
});

describe("group expense list pagination and filtering (#1268)", () => {
  it("accepts cursor, limit, page, status, asset and date filters", () => {
    const parsed = expenseListQuerySchema.parse({
      limit: "25",
      page: "2",
      status: "SETTLED",
      startDate: "2026-12-01T00:00:00.000Z",
      endDate: "2026-12-23T00:00:00.000Z",
    });
    expect(parsed.limit).toBe(25);
    expect(parsed.page).toBe(2);
    expect(parsed.status).toBe("SETTLED");
  });

  it("rejects out-of-range limits and invalid dates", () => {
    expect(expenseListQuerySchema.safeParse({ limit: "0" }).success).toBe(false);
    expect(expenseListQuerySchema.safeParse({ limit: "500" }).success).toBe(false);
    expect(expenseListQuerySchema.safeParse({ startDate: "not-a-date" }).success).toBe(false);
  });
});

describe("member management audit vocabulary (#1270)", () => {
  it("uses the canonical group member audit actions", () => {
    expect(AuditAction.GROUP_MEMBER_REMOVE).toBe("group.member_remove");
    expect(AuditAction.GROUP_MEMBER_ROLE_CHANGE).toBe("group.member_role_change");
  });
});

describe("SEP-24 deposit request validation and audit action (#1271)", () => {
  it("accepts valid deposit payloads and rejects invalid ones", () => {
    expect(sep24DepositInitiationSchema.safeParse({ body: { assetCode: "USDC" } }).success).toBe(true);
    expect(sep24DepositInitiationSchema.safeParse({ body: { assetCode: "USDC", amount: "-1" } }).success).toBe(false);
    expect(sep24DepositInitiationSchema.safeParse({ body: { assetCode: "USDC", unexpected: true } }).success).toBe(false);
  });

  it("uses the canonical deposit audit action", () => {
    expect(AuditAction.ANCHOR_DEPOSIT_STARTED).toBe("anchor.deposit.started");
  });
});
