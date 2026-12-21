/**
 * Issue #1050 — hardening follow-ups for the SEP-24 parameter schemas.
 *
 * The route-facing contract is intentionally camelCase in the JSON body; the
 * wire parameter helpers in src/schemas/sep24.ts accept both snake_case and
 * camelCase. This suite locks in the gaps the earlier helpers left:
 *  - the wire helpers are strict about unknown keys instead of passing them
 *    through;
 *  - conflicting alias/camelCase pairs are rejected instead of silently
 *    choosing one spelling;
 *  - memo values are checked against their `memo_type` (text/id/hash);
 *  - the route body still rejects SEP-24 wire spellings (existing contract).
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { Keypair } from "@stellar/stellar-sdk";
import errorHandler from "../../src/plugins/error-handler";
import {
  sep24DepositValidationMiddleware,
  validateSep24DepositParams,
  validateSep24WithdrawParams,
  sep24DepositParametersSchema,
  sep24WithdrawParametersSchema,
} from "../../src/schemas/sep24";

describe("SEP-24 parameter schema hardening (#1050)", () => {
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
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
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

    it("rejects conflicting asset_code and assetCode values", () => {
      expect(() =>
        validateSep24DepositParams({
          asset_code: "USDC",
          assetCode: "XLM",
          account,
        })
      ).toThrow(/must not disagree/);
    });

    it("rejects conflicting memo_type and memoType values", () => {
      expect(() =>
        validateSep24DepositParams({
          asset_code: "USDC",
          account,
          memo: "12345",
          memo_type: "id",
          memoType: "text",
        })
      ).toThrow(/must not disagree/);
    });

    it("accepts matching alias and camelCase spellings", () => {
      const parsed = sep24DepositParametersSchema.parse({
        asset_code: "usdc",
        assetCode: "USDC",
        account,
        memo: "hello",
        memo_type: "text",
        memoType: "text",
      });
      expect(parsed.assetCode).toBe("USDC");
      expect(parsed.memoType).toBe("text");
    });
  });

  describe("wire parameter memo value rules", () => {
    it.each([
      ["text longer than 28 UTF-8 bytes", { memo: "é".repeat(15), memo_type: "text" }],
      ["text with a control character", { memo: "abc\u0007def", memo_type: "text" }],
      ["id that is not an integer", { memo: "12ab", memo_type: "id" }],
      ["id above uint64 max", { memo: "18446744073709551616", memo_type: "id" }],
      ["hash that is not 32 bytes", { memo: Buffer.alloc(16).toString("base64"), memo_type: "hash" }],
    ])("rejects a %s memo", (_label, memoFields) => {
      expect(() =>
        validateSep24DepositParams({
          asset_code: "USDC",
          account,
          ...memoFields,
        })
      ).toThrow(/memo/);
    });

    it("rejects an invalid memo value on withdrawal parameters", () => {
      expect(() =>
        validateSep24WithdrawParams({
          asset_code: "USDC",
          amount: "10.00",
          memo: "not-a-number",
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
      expect(parsed.assetIssuer).toBeUndefined();
    });

    it("accepts valid matching fields on withdrawal parameters", () => {
      const parsed = sep24WithdrawParametersSchema.parse({
        asset_code: "usdc",
        account,
        amount: "75.25",
        dest: account,
        memo: "withdraw-memo",
        memo_type: "text",
        asset_issuer: issuer,
      });
      expect(parsed.assetCode).toBe("USDC");
      expect(parsed.dest).toBe(account);
      expect(parsed.assetIssuer).toBe(issuer);
    });
  });

  describe("route contract stays camelCase and strict", () => {
    it("rejects a SEP-24 wire spelling in the body as an unknown field", async () => {
      const res = await app.inject({
        method: "POST",
        url: "/api/v1/sep24/deposit",
        payload: { asset_code: "XLM", account },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe("VALIDATION_ERROR");
      expect(res.json().error.details.map((d: any) => d.field)).toContain("asset_code");
    });

    it("still validates memo values on the route body", async () => {
      const res = await app.inject({
        method: "POST",
        url: "/api/v1/sep24/deposit",
        payload: { assetCode: "USDC", account, memo: "abc", memoType: "id" },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe("VALIDATION_ERROR");
      expect(res.json().error.issues.some((i: any) => i.path.includes("memo"))).toBe(true);
    });
  });
});
