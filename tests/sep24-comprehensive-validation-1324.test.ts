/**
 * Comprehensive Zod validation schema and Fastify route tests for SEP-24
 * anchor deposit and withdrawal flows (#1324).
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import { Keypair } from "@stellar/stellar-sdk";

const h = vi.hoisted(() => {
  const prisma: Record<string, unknown> = {
    anchorSession: {
      findFirst: vi.fn(),
      findMany: vi.fn(),
      findUnique: vi.fn(),
      create: vi.fn(),
    },
    withdrawal: {
      findUnique: vi.fn(),
      create: vi.fn(),
    },
    statusHistory: { findMany: vi.fn() },
    $transaction: vi.fn(),
    $disconnect: vi.fn(),
  };
  return { prisma };
});

vi.mock("../src/db", () => ({ prisma: h.prisma }));

const anchor = vi.hoisted(() => ({
  getToml: vi.fn(),
  getChallenge: vi.fn(),
  getToken: vi.fn(),
  startInteractive: vi.fn(),
}));

vi.mock("../src/services/anchor", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    anchorService: { ...(actual.anchorService as Record<string, unknown>), ...anchor },
  };
});

import { buildApp } from "../src/app";
import { signToken } from "../src/plugins/auth";
import {
  createSep24SupportedAssetSchema,
  sep24DepositInitiateSchema,
  sep24DepositParamsSchema,
  sep24DepositRequestSchema,
  sep24HttpUrlSchema,
  sep24SafeTextSchema,
  sep24TransactionStatusQuerySchema,
  sep24WithdrawalConfirmParamsSchema,
  sep24WithdrawalConfirmQuerySchema,
  sep24WithdrawalCreateQuerySchema,
  sep24WithdrawParamsSchema,
  sep24WithdrawRequestSchema,
  type Sep24DepositRequest,
  type Sep24WithdrawalConfirmQuery,
  type Sep24WithdrawalCreateQuery,
  type Sep24WithdrawRequest,
} from "../src/schemas/sep24";

const USER_KEYPAIR = Keypair.random();
const ISSUER_KEYPAIR = Keypair.random();

function authHeader(userId = "user_1324", stellarPublicKey = USER_KEYPAIR.publicKey()) {
  const token = signToken({ id: userId, stellarPublicKey });
  return { authorization: `Bearer ${token}` };
}

describe("SEP-24 comprehensive Zod schemas (#1324)", () => {
  it("accepts valid deposit and withdrawal payloads and preserves inferred TS types", () => {
    const deposit: Sep24DepositRequest = sep24DepositRequestSchema.parse({
      assetCode: "usdc",
      assetIssuer: ISSUER_KEYPAIR.publicKey(),
      amount: "125.50",
      account: USER_KEYPAIR.publicKey(),
      walletName: "Mergepay Web",
      anchorName: "TestAnchor",
      memo: "order-42",
      memoType: "text",
    });
    expect(deposit.assetCode).toBe("USDC");
    expect(deposit.walletName).toBe("Mergepay Web");

    const withdraw: Sep24WithdrawRequest = sep24WithdrawRequestSchema.parse({
      assetCode: "xlm",
      amount: "42.1234567",
      account: USER_KEYPAIR.publicKey(),
      memo: "123456",
      memoType: "id",
    });
    expect(withdraw.assetCode).toBe("XLM");
    expect(withdraw.amount).toBe("42.1234567");

    const createQuery: Sep24WithdrawalCreateQuery = sep24WithdrawalCreateQuerySchema.parse({
      lang: "en-US",
    });
    expect(createQuery.lang).toBe("en-US");

    const confirmQuery: Sep24WithdrawalConfirmQuery = sep24WithdrawalConfirmQuerySchema.parse({
      lang: "ko",
    });
    expect(confirmQuery.lang).toBe("ko");

    expect(sep24WithdrawalConfirmParamsSchema.parse({ id: "wd_01" }).id).toBe("wd_01");
  });

  it("rejects negative, zero, NaN, scientific-notation, and >7-decimal amounts", () => {
    const invalidAmounts = ["-10", "-0.01", "0", "0.0000000", "1e5", "NaN", "Infinity", "1.12345678", ""];
    for (const amount of invalidAmounts) {
      expect(
        sep24DepositRequestSchema.safeParse({ assetCode: "USDC", amount }).success
      ).toBe(false);
      expect(
        sep24WithdrawRequestSchema.safeParse({ assetCode: "USDC", amount }).success
      ).toBe(false);
    }
  });

  it("rejects unsupported assets with createSep24SupportedAssetSchema", () => {
    const schema = createSep24SupportedAssetSchema(["XLM", "USDC", "SRT"]);

    expect(schema.parse("usdc")).toBe("USDC");
    expect(schema.parse("XLM")).toBe("XLM");

    const unsupported = schema.safeParse("DOGE");
    expect(unsupported.success).toBe(false);
    if (!unsupported.success) {
      expect(unsupported.error.issues[0].message).toContain("Unsupported asset code");
    }

    expect(schema.safeParse("USD-C").success).toBe(false);
    expect(schema.safeParse("TOOLONGASSETCODE").success).toBe(false);
  });

  it("rejects injection attempts in URLs, metadata text fields, and initiate text memos", () => {
    const maliciousUrls = [
      "javascript:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "file:///etc/passwd",
      "ftp://anchor.example.com/wallet",
      "https://wallet.example.com/\r\nX-Injected: true",
    ];
    for (const url of maliciousUrls) {
      expect(sep24HttpUrlSchema.safeParse(url).success).toBe(false);
      expect(
        sep24DepositParamsSchema.safeParse({
          asset_code: "USDC",
          wallet_url: url,
        }).success
      ).toBe(false);
      expect(
        sep24WithdrawParamsSchema.safeParse({
          asset_code: "USDC",
          amount: "25",
          walletUrl: url,
        }).success
      ).toBe(false);
    }

    expect(sep24HttpUrlSchema.parse("https://wallet.mergepay.io")).toBe(
      "https://wallet.mergepay.io"
    );

    expect(sep24SafeTextSchema("walletName", 120).safeParse("Good Wallet").success).toBe(true);
    expect(sep24SafeTextSchema("walletName", 120).safeParse("   ").success).toBe(false);
    expect(sep24SafeTextSchema("walletName", 120).safeParse("Bad\r\nHeader").success).toBe(false);
    expect(sep24SafeTextSchema("walletName", 120).safeParse("Bad\x00Null").success).toBe(false);

    expect(
      sep24DepositRequestSchema.safeParse({
        assetCode: "USDC",
        walletName: "Injected\r\nWallet",
      }).success
    ).toBe(false);

    expect(
      sep24DepositRequestSchema.safeParse({
        assetCode: "USDC",
        anchorName: "   ",
      }).success
    ).toBe(false);

    expect(
      sep24WithdrawParamsSchema.safeParse({
        asset_code: "USDC",
        amount: "10",
        dest_extra: "bad\x00extra",
      }).success
    ).toBe(false);

    expect(
      sep24DepositInitiateSchema.safeParse({
        asset_code: "USDC",
        account: USER_KEYPAIR.publicKey(),
        memo: "bad\nline",
        memo_type: "text",
      }).success
    ).toBe(false);
  });

  it("rejects missing required query parameters and unknown keys on status polling", () => {
    const missingId = sep24TransactionStatusQuerySchema.safeParse({});
    expect(missingId.success).toBe(false);

    const unknownKey = sep24TransactionStatusQuerySchema.safeParse({
      id: "session_1",
      injected: "1",
    });
    expect(unknownKey.success).toBe(false);
  });
});

describe("SEP-24 Fastify route handler validation integration (#1324)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("rejects negative amounts and unknown fields on POST /api/sep24/deposit and /withdraw with 400 before anchor I/O", async () => {
    const app = await buildApp();
    try {
      const negDeposit = await app.inject({
        method: "POST",
        url: "/api/sep24/deposit",
        headers: authHeader(),
        payload: { assetCode: "USDC", amount: "-5" },
      });
      expect(negDeposit.statusCode).toBe(400);
      expect(negDeposit.json().error.code).toBe("VALIDATION_ERROR");

      const negWithdraw = await app.inject({
        method: "POST",
        url: "/api/sep24/withdraw",
        headers: authHeader(),
        payload: { assetCode: "USDC", amount: "-10" },
      });
      expect(negWithdraw.statusCode).toBe(400);
      expect(negWithdraw.json().error.code).toBe("VALIDATION_ERROR");

      const injectedQuery = await app.inject({
        method: "POST",
        url: "/api/sep24/deposit?asset_code=XLM",
        headers: authHeader(),
        payload: { assetCode: "USDC" },
      });
      expect(injectedQuery.statusCode).toBe(400);
      expect(injectedQuery.json().error.code).toBe("VALIDATION_ERROR");

      expect(anchor.getToml).not.toHaveBeenCalled();
      expect(anchor.getChallenge).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it("rejects unexpected query parameters on POST /withdraw and POST /withdraw/:id/confirm with 400 VALIDATION_ERROR", async () => {
    const app = await buildApp();
    try {
      const badCreateQuery = await app.inject({
        method: "POST",
        url: "/withdraw?unexpected=1",
        headers: authHeader(),
        payload: { amount: "10", assetCode: "USDC" },
      });
      expect(badCreateQuery.statusCode).toBe(400);
      expect(badCreateQuery.json().error.code).toBe("VALIDATION_ERROR");

      const badConfirmQuery = await app.inject({
        method: "POST",
        url: "/withdraw/wd_123/confirm?injected=true",
        headers: authHeader(),
        payload: { signedXdr: "AAAA" },
      });
      expect(badConfirmQuery.statusCode).toBe(400);
      expect(badConfirmQuery.json().error.code).toBe("VALIDATION_ERROR");

      expect(anchor.getToml).not.toHaveBeenCalled();
      expect(anchor.getToken).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it("rejects missing required id query parameter on GET /api/sep24/transaction with 400 VALIDATION_ERROR", async () => {
    const app = await buildApp();
    try {
      const res = await app.inject({
        method: "GET",
        url: "/api/sep24/transaction",
        headers: authHeader(),
      });
      expect(res.statusCode).toBe(400);
      const body = res.json();
      expect(body.error.code).toBe("VALIDATION_ERROR");
      expect(
        body.error.issues.some((i: { path: string | string[] }) =>
          Array.isArray(i.path) ? i.path.includes("id") : String(i.path).includes("id")
        )
      ).toBe(true);
    } finally {
      await app.close();
    }
  });
});
