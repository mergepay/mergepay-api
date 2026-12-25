/**
 * SEP-24 interactive deposit amount limits — Issue #1326.
 *
 * Verifies:
 *  - Zod schemas for per-asset deposit limits and deposit limit checks.
 *  - Exact BigInt stroop boundary checks (valid, exact min/max, 1 stroop below
 *    min, 1 stroop above max).
 *  - Route handler enforcement on both `POST /api/sep24/deposit` and
 *    `POST /anchors/deposit`, including descriptive 400 JSON error responses,
 *    zero upstream anchor calls on rejection, and transactional audit logging
 *    via `logActionTx`.
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import { Keypair } from "@stellar/stellar-sdk";

const h = vi.hoisted(() => {
  const model = () => ({
    create: vi.fn(),
    findUnique: vi.fn(),
    findFirst: vi.fn(),
    findMany: vi.fn(async () => []),
    update: vi.fn(),
    updateMany: vi.fn(),
    delete: vi.fn(),
    count: vi.fn(async () => 0),
  });
  const prisma: any = {
    user: model(),
    anchorSession: model(),
    auditLog: model(),
    $transaction: vi.fn(async (arg: any) =>
      typeof arg === "function" ? arg(prisma) : Promise.all(arg)
    ),
  };
  const anchorService = {
    getToml: vi.fn(),
    getChallenge: vi.fn(),
    getToken: vi.fn(),
    startInteractive: vi.fn(),
  };
  return { prisma, anchorService };
});

vi.mock("../src/db", () => ({ prisma: h.prisma }));
vi.mock("../src/services/anchor", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/services/anchor")>();
  return {
    ...actual,
    anchorService: h.anchorService,
  };
});

import { buildApp } from "../src/app";
import { signToken } from "../src/plugins/auth";
import { config } from "../src/config";
import { AuditAction } from "../src/services/audit-actions";
import {
  DEFAULT_SEP24_DEPOSIT_LIMITS,
  createSep24DepositLimitRequestSchema,
  parseSep24DepositLimitsConfig,
  sep24DepositAssetLimitsSchema,
  sep24DepositLimitCheckSchema,
} from "../src/validations/sep24";
import {
  checkSep24DepositAmountLimits,
  enforceSep24DepositLimits,
  getSep24DepositLimits,
} from "../src/services/sep24";

const USER_ID = "user_sep24_limits_1326";
const PUBLIC_KEY = Keypair.random().publicKey();

function authHeaders() {
  return {
    authorization: `Bearer ${signToken({ id: USER_ID, stellarPublicKey: PUBLIC_KEY })}`,
  };
}

describe("SEP-24 deposit limits Zod schemas (#1326)", () => {
  it("validates well-formed asset limit ranges and rejects minAmount > maxAmount", () => {
    expect(
      sep24DepositAssetLimitsSchema.parse({ minAmount: "1", maxAmount: "10000" })
    ).toEqual({ minAmount: "1", maxAmount: "10000" });

    expect(
      sep24DepositAssetLimitsSchema.parse({ minAmount: "50", maxAmount: "50" })
    ).toEqual({ minAmount: "50", maxAmount: "50" });

    const invalid = sep24DepositAssetLimitsSchema.safeParse({
      minAmount: "100.0000001",
      maxAmount: "100",
    });
    expect(invalid.success).toBe(false);
    if (!invalid.success) {
      expect(invalid.error.issues[0]?.path).toEqual(["maxAmount"]);
    }
  });

  it("validates deposit limit check payloads and normalizes assetCode", () => {
    expect(
      sep24DepositLimitCheckSchema.parse({ assetCode: "xlm", amount: "25.5" })
    ).toEqual({ assetCode: "XLM", amount: "25.5" });

    expect(
      sep24DepositLimitCheckSchema.safeParse({ assetCode: "XLM", amount: "-1" }).success
    ).toBe(false);

    expect(
      sep24DepositLimitCheckSchema.safeParse({ assetCode: "XLM", amount: "1.12345678" }).success
    ).toBe(false);

    expect(
      sep24DepositLimitCheckSchema.safeParse({
        assetCode: "XLM",
        amount: "10",
        unexpected: true,
      }).success
    ).toBe(false);
  });

  it("enforces min/max bounds via createSep24DepositLimitRequestSchema", () => {
    const schema = createSep24DepositLimitRequestSchema({
      XLM: { minAmount: "5", maxAmount: "500" },
    });

    expect(schema.safeParse({ assetCode: "xlm", amount: "5" }).success).toBe(true);
    expect(schema.safeParse({ assetCode: "XLM", amount: "250.1234567" }).success).toBe(true);
    expect(schema.safeParse({ assetCode: "XLM", amount: "500" }).success).toBe(true);

    const below = schema.safeParse({ assetCode: "XLM", amount: "4.9999999" });
    expect(below.success).toBe(false);
    if (!below.success) {
      expect(below.error.issues[0]?.message).toContain("below the minimum limit");
    }

    const above = schema.safeParse({ assetCode: "XLM", amount: "500.0000001" });
    expect(above.success).toBe(false);
    if (!above.success) {
      expect(above.error.issues[0]?.message).toContain("exceeds the maximum limit");
    }
  });

  it("parses valid entries from SEP24_DEPOSIT_LIMITS config strings and ignores malformed ones", () => {
    const parsed = parseSep24DepositLimitsConfig(
      "xlm:2:50000, USDC:10:25000, broken, BAD:100:10"
    );
    expect(parsed).toEqual({
      XLM: { minAmount: "2", maxAmount: "50000" },
      USDC: { minAmount: "10", maxAmount: "25000" },
    });
  });
});

describe("SEP-24 deposit limit service checks (#1326)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    config.SEP24_DEPOSIT_LIMITS = "";
    h.prisma.auditLog.create.mockResolvedValue({ id: "audit_limit_1326" });
  });

  it("resolves overrides, config limits, and defaults in precedence order", () => {
    expect(getSep24DepositLimits("XLM")).toEqual(DEFAULT_SEP24_DEPOSIT_LIMITS.XLM);

    config.SEP24_DEPOSIT_LIMITS = "XLM:10:2000";
    expect(getSep24DepositLimits("xlm")).toEqual({ minAmount: "10", maxAmount: "2000" });

    expect(
      getSep24DepositLimits("XLM", { XLM: { minAmount: "25", maxAmount: "500" } })
    ).toEqual({ minAmount: "25", maxAmount: "500" });

    expect(getSep24DepositLimits("UNCONFIGURED")).toBeNull();
  });

  it("checks exact 7-decimal stroop boundaries without floating-point drift", () => {
    const minOk = checkSep24DepositAmountLimits({ assetCode: "XLM", amount: "1.0000000" });
    expect(minOk.valid).toBe(true);

    const belowMin = checkSep24DepositAmountLimits({ assetCode: "XLM", amount: "0.9999999" });
    expect(belowMin.valid).toBe(false);
    if (!belowMin.valid) {
      expect(belowMin.reason).toBe("below_minimum");
      expect(belowMin.code).toBe("DEPOSIT_AMOUNT_BELOW_MINIMUM");
    }

    const maxOk = checkSep24DepositAmountLimits({ assetCode: "XLM", amount: "100000" });
    expect(maxOk.valid).toBe(true);

    const aboveMax = checkSep24DepositAmountLimits({
      assetCode: "XLM",
      amount: "100000.0000001",
    });
    expect(aboveMax.valid).toBe(false);
    if (!aboveMax.valid) {
      expect(aboveMax.reason).toBe("above_maximum");
      expect(aboveMax.code).toBe("DEPOSIT_AMOUNT_ABOVE_MAXIMUM");
    }
  });

  it("logs a transactional audit record via logActionTx when enforceSep24DepositLimits rejects", async () => {
    await expect(
      enforceSep24DepositLimits({
        assetCode: "XLM",
        amount: "0.5",
        actor: { id: USER_ID, stellarPublicKey: PUBLIC_KEY },
        correlationId: "req_limit_reject_1",
      })
    ).rejects.toMatchObject({
      status: 400,
      code: "DEPOSIT_AMOUNT_BELOW_MINIMUM",
      details: {
        assetCode: "XLM",
        amount: "0.5",
        minAmount: "1",
        maxAmount: "100000",
        limitType: "min",
      },
    });

    expect(h.prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(h.prisma.auditLog.create).toHaveBeenCalledTimes(1);
    const auditCall = h.prisma.auditLog.create.mock.calls[0]?.[0]?.data;
    expect(auditCall).toMatchObject({
      userId: USER_ID,
      action: AuditAction.ANCHOR_DEPOSIT_FAILED,
      entityType: "anchor_session",
      entityId: "deposit_limit:XLM",
      correlationId: "req_limit_reject_1",
    });
    expect(auditCall.metadata).toMatchObject({
      kind: "deposit",
      reason: "below_minimum",
      assetCode: "XLM",
      amount: "0.5",
      minAmount: "1",
      maxAmount: "100000",
      outcome: "failure",
    });
  });
});

describe("SEP-24 deposit route handler limit enforcement (#1326)", () => {
  let app: Awaited<ReturnType<typeof buildApp>>;

  beforeEach(async () => {
    vi.clearAllMocks();
    config.SEP24_DEPOSIT_LIMITS = "";
    app = await buildApp();

    h.anchorService.getToml.mockResolvedValue({
      webAuthEndpoint: "https://anchor.example.com/auth",
      transferServerSep24: "https://anchor.example.com/sep24",
      assets: [{ code: "XLM", issuer: null }],
    });
    h.anchorService.getChallenge.mockResolvedValue({
      transaction: "AAAA_MOCK_CHALLENGE_XDR",
      networkPassphrase: "Test SDF Network ; September 2015",
    });
    h.prisma.anchorSession.create.mockResolvedValue({
      id: "sess_1326",
      userId: USER_ID,
      anchorName: "Test Anchor",
      kind: "deposit",
      assetCode: "XLM",
      status: "incomplete",
      interactiveUrl: null,
      externalTransactionId: null,
      anchorToken: null,
      failureReason: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    h.prisma.auditLog.create.mockResolvedValue({ id: "audit_1326" });
  });

  for (const url of ["/api/sep24/deposit", "/anchors/deposit"]) {
    it(`${url} accepts valid deposit amounts within configured limits`, async () => {
      const res = await app.inject({
        method: "POST",
        url,
        headers: authHeaders(),
        payload: { assetCode: "XLM", amount: "50" },
      });

      expect(res.statusCode).toBe(200);
      expect(h.anchorService.getToml).toHaveBeenCalledTimes(1);
      expect(h.prisma.anchorSession.create).toHaveBeenCalledTimes(1);
    });

    it(`${url} accepts exact minimum and maximum boundary amounts`, async () => {
      const minRes = await app.inject({
        method: "POST",
        url,
        headers: authHeaders(),
        payload: { assetCode: "XLM", amount: "1" },
      });
      expect(minRes.statusCode).toBe(200);

      const maxRes = await app.inject({
        method: "POST",
        url,
        headers: authHeaders(),
        payload: { assetCode: "XLM", amount: "100000" },
      });
      expect(maxRes.statusCode).toBe(200);
    });

    it(`${url} allows interactive deposit requests without an explicit amount`, async () => {
      const res = await app.inject({
        method: "POST",
        url,
        headers: authHeaders(),
        payload: { assetCode: "XLM" },
      });

      expect(res.statusCode).toBe(200);
      expect(h.anchorService.getToml).toHaveBeenCalledTimes(1);
    });

    it(`${url} rejects below-minimum deposit amounts with 400 and writes audit log`, async () => {
      const res = await app.inject({
        method: "POST",
        url,
        headers: authHeaders(),
        payload: { assetCode: "XLM", amount: "0.25" },
      });

      expect(res.statusCode).toBe(400);
      const body = res.json();
      expect(body.error.code).toBe("DEPOSIT_AMOUNT_BELOW_MINIMUM");
      expect(body.error.message).toContain("below the minimum limit");
      expect(body.error.details).toMatchObject({
        assetCode: "XLM",
        amount: "0.25",
        minAmount: "1",
        maxAmount: "100000",
        limitType: "min",
      });
      expect(h.anchorService.getToml).not.toHaveBeenCalled();
      expect(h.prisma.anchorSession.create).not.toHaveBeenCalled();
      expect(h.prisma.auditLog.create).toHaveBeenCalledTimes(1);
      expect(h.prisma.auditLog.create.mock.calls[0]?.[0]?.data).toMatchObject({
        userId: USER_ID,
        action: AuditAction.ANCHOR_DEPOSIT_FAILED,
        entityId: "deposit_limit:XLM",
      });
    });

    it(`${url} rejects above-maximum deposit amounts with 400 and writes audit log`, async () => {
      const res = await app.inject({
        method: "POST",
        url,
        headers: authHeaders(),
        payload: { assetCode: "XLM", amount: "100000.01" },
      });

      expect(res.statusCode).toBe(400);
      const body = res.json();
      expect(body.error.code).toBe("DEPOSIT_AMOUNT_ABOVE_MAXIMUM");
      expect(body.error.message).toContain("exceeds the maximum limit");
      expect(body.error.details).toMatchObject({
        assetCode: "XLM",
        amount: "100000.01",
        minAmount: "1",
        maxAmount: "100000",
        limitType: "max",
      });
      expect(h.anchorService.getToml).not.toHaveBeenCalled();
      expect(h.prisma.anchorSession.create).not.toHaveBeenCalled();
      expect(h.prisma.auditLog.create).toHaveBeenCalledTimes(1);
    });
  }
});
