/**
 * Issue #1050 — strict SEP-24 initiation validation follow-ups.
 *
 * Covers the gaps left by the earlier route schemas:
 *  - SEP-24 wire aliases (`asset_code`, `memo_type`, `asset_issuer`, ...) are
 *    accepted in the body, normalised to camelCase, and remain strict about
 *    unknown keys;
 *  - conflicting alias/camelCase pairs are rejected instead of silently
 *    choosing one spelling;
 *  - memo values are checked against their `memo_type` (text/id/hash) both on
 *    the route contract and on the parameter wire helpers.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { Keypair } from "@stellar/stellar-sdk";
import errorHandler from "../../src/plugins/error-handler";
import {
  sep24DepositValidationMiddleware,
  sep24WithdrawValidationMiddleware,
  validateSep24DepositParams,
  validateSep24WithdrawParams,
  sep24DepositRequestSchema,
  sep24WithdrawRequestSchema,
} from "../../src/schemas/sep24";

describe("SEP-24 strict alias and memo validation (#1050)", () => {
  const account = Keypair.random().publicKey();
  const issuer = Keypair.random().publicKey();
  const hashMemo = Buffer.alloc(32, 7).toString("base64");

  let app: FastifyInstance;

  beforeAll(async () => {
    app = Fastify();
    await app.register(errorHandler);

    app.post(
      "/api/v1/sep24/deposit",
      { preHandler: [sep24DepositValidationMiddleware] },
      async (req) => ({ body: req.body })
    );

    app.post(
      "/api/v1/sep24/withdraw",
      { preHandler: [sep24WithdrawValidationMiddleware] },
      async (req) => ({ body: req.body })
    );

    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  describe("route contract — wire aliases", () => {
    it("accepts snake_case aliases on deposit and normalises them to camelCase", async () => {
      const res = await app.inject({
        method: "POST",
        url: "/api/v1/sep24/deposit?lang=en",
        payload: {
          asset_code: "usdc",
          asset_issuer: issuer,
          account,
          amount: "25.50",
          memo: "invoice-123",
          memo_type: "text",
          wallet_name: "stellar-wallet",
          refund_address: account,
          refund_memo: "123456",
          refund_memo_type: "id",
        },
      });

      expect(res.statusCode).toBe(200);
      expect(res.json().body).toMatchObject({
        assetCode: "USDC",
        assetIssuer: issuer,
        account,
        amount: "25.50",
        memo: "invoice-123",
        memoType: "text",
        walletName: "stellar-wallet",
        refundAddress: account,
        refundMemo: "123456",
        refundMemoType: "id",
      });
      expect(res.json().body.asset_code).toBeUndefined();
      expect(res.json().body.memo_type).toBeUndefined();
    });

    it("accepts snake_case aliases on withdrawal", async () => {
      const res = await app.inject({
        method: "POST",
        url: "/api/v1/sep24/withdraw",
        payload: {
          asset_code: "xlm",
          account,
          amount: "10.00",
          memo: hashMemo,
          memo_type: "hash",
        },
      });

      expect(res.statusCode).toBe(200);
      expect(res.json().body).toMatchObject({
        assetCode: "XLM",
        account,
        amount: "10.00",
        memo: hashMemo,
        memoType: "hash",
      });
    });

    it("accepts matching alias and camelCase spellings", async () => {
      const res = await app.inject({
        method: "POST",
        url: "/api/v1/sep24/deposit",
        payload: {
          asset_code: "usdc",
          assetCode: "USDC",
          account,
          memo_type: "text",
          memoType: "text",
          memo: "hello",
        },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().body.assetCode).toBe("USDC");
    });

    it("rejects conflicting asset_code and assetCode with 400", async () => {
      const res = await app.inject({
        method: "POST",
        url: "/api/v1/sep24/deposit",
        payload: {
          asset_code: "USDC",
          assetCode: "XLM",
          account,
        },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe("VALIDATION_ERROR");
      expect(
        res.json().error.issues.some((issue: any) => issue.path.includes("assetCode"))
      ).toBe(true);
    });

    it("rejects conflicting memo_type and memoType with 400", async () => {
      const res = await app.inject({
        method: "POST",
        url: "/api/v1/sep24/deposit",
        payload: {
          assetCode: "USDC",
          account,
          memo: "12345",
          memo_type: "id",
          memoType: "text",
        },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe("VALIDATION_ERROR");
    });

    it("still rejects unknown body fields", async () => {
      const res = await app.inject({
        method: "POST",
        url: "/api/v1/sep24/deposit",
        payload: {
          assetCode: "USDC",
          account,
          unexpected_field: "x",
        },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe("VALIDATION_ERROR");
    });

    it("still rejects unknown query parameters", async () => {
      const res = await app.inject({
        method: "POST",
        url: "/api/v1/sep24/deposit?asset_code=USDC",
        payload: { assetCode: "USDC", account },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe("VALIDATION_ERROR");
    });
  });

  describe("route contract — memo value rules", () => {
    it.each([
      ["text longer than 28 UTF-8 bytes", { memo: "é".repeat(15), memoType: "text" }],
      ["text with a control character", { memo: "abc\u0007def", memoType: "text" }],
      ["id that is not an integer", { memo: "12ab", memoType: "id" }],
      ["id above uint64 max", { memo: "18446744073709551616", memoType: "id" }],
      ["hash that is not 32 bytes", { memo: Buffer.alloc(16).toString("base64"), memoType: "hash" }],
    ])("rejects a %s memo with 400", async (_label, memoFields) => {
      const res = await app.inject({
        method: "POST",
        url: "/api/v1/sep24/deposit",
        payload: { assetCode: "USDC", account, ...memoFields },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe("VALIDATION_ERROR");
      expect(
        res.json().error.issues.some((issue: any) => issue.path.includes("memo"))
      ).toBe(true);
    });

    it("rejects a bad memo value supplied through snake_case aliases", async () => {
      const res = await app.inject({
        method: "POST",
        url: "/api/v1/sep24/deposit",
        payload: {
          asset_code: "USDC",
          account,
          memo: "not-a-number",
          memo_type: "id",
        },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe("VALIDATION_ERROR");
    });

    it("rejects refund memo values that do not match their type", async () => {
      expect(() =>
        sep24DepositRequestSchema.parse({
          assetCode: "USDC",
          account,
          refundMemo: Buffer.alloc(8).toString("base64"),
          refundMemoType: "hash",
        })
      ).toThrow(/refundMemo must be a base64-encoded 32-byte value/);
    });
  });

  describe("direct request schemas", () => {
    it("accepts snake_case fields and normalises them", () => {
      const parsed = sep24WithdrawRequestSchema.parse({
        asset_code: "usdc",
        account,
        amount: "12.0000000",
        memo: "order-42",
        memo_type: "text",
      });
      expect(parsed.assetCode).toBe("USDC");
      expect(parsed.memoType).toBe("text");
    });
  });

  describe("wire parameter helpers stay strict", () => {
    it("rejects unknown fields on deposit parameters", () => {
      expect(() =>
        validateSep24DepositParams({
          asset_code: "USDC",
          account,
          injected: true,
        })
      ).toThrow(/Unrecognized key/);
    });

    it("rejects unknown fields on withdrawal parameters", () => {
      expect(() =>
        validateSep24WithdrawParams({
          asset_code: "USDC",
          amount: "10.00",
          injected: true,
        })
      ).toThrow(/Unrecognized key/);
    });

    it("rejects conflicting alias pairs on the wire schema", () => {
      expect(() =>
        validateSep24DepositParams({
          asset_code: "USDC",
          assetCode: "XLM",
          account,
        })
      ).toThrow(/must not disagree/);
    });

    it("rejects an invalid memo value on the wire schema", () => {
      expect(() =>
        validateSep24DepositParams({
          asset_code: "USDC",
          account,
          memo: "abc",
          memo_type: "id",
        })
      ).toThrow(/unsigned 64-bit integer/);
    });

    it("still accepts a valid snake_case deposit without an account", () => {
      const parsed = validateSep24DepositParams({
        asset_code: "usdc",
        amount: "10.00",
        memo: hashMemo,
        memo_type: "hash",
      });
      expect(parsed.assetCode).toBe("USDC");
      expect(parsed.memoType).toBe("hash");
    });
  });
});
