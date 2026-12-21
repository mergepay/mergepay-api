import { describe, it, expect, beforeEach, vi } from "vitest";
import { Keypair } from "@stellar/stellar-sdk";

const h = vi.hoisted(() => {
  const model = () => ({
    create: vi.fn(async () => ({ id: "row_1" })),
    findUnique: vi.fn(async () => null),
    findFirst: vi.fn(async () => null),
    findMany: vi.fn(async () => []),
    update: vi.fn(),
    updateMany: vi.fn(async () => ({ count: 0 })),
    delete: vi.fn(),
    deleteMany: vi.fn(),
    count: vi.fn(async () => 0),
  });

  const prisma: any = {
    user: model(),
    group: model(),
    groupMember: model(),
    invite: model(),
    invitation: model(),
    expense: model(),
    expenseShare: model(),
    settlement: model(),
    treasuryTransaction: model(),
    treasuryProposal: model(),
    anchorSession: model(),
    withdrawal: model(),
    auditLog: model(),
    statusHistory: model(),
    idempotencyKey: model(),
    refreshToken: model(),
    rateLimitBucket: model(),
    $transaction: vi.fn(async (arg: any) =>
      typeof arg === "function" ? arg(prisma) : Promise.all(arg)
    ),
    $queryRaw: vi.fn(async () => [{ "?column?": 1 }]),
    $executeRaw: vi.fn(async () => 1),
    $disconnect: vi.fn(),
  };

  return { prisma, getToml: vi.fn(), getChallenge: vi.fn() };
});

vi.mock("../../src/db", () => ({ prisma: h.prisma }));

vi.mock("../../src/services/anchor", async (importActual) => {
  const actual = await importActual<typeof import("../../src/services/anchor")>();
  return {
    ...actual,
    anchorService: {
      ...actual.anchorService,
      getToml: h.getToml,
      getChallenge: h.getChallenge,
    },
  };
});

import { buildApp } from "../../src/app";
import { signToken } from "../../src/plugins/auth";
import {
  sep24DepositAssetParamsSchema,
  sep24DepositParamsSchema,
  sep24WithdrawAssetParamsSchema,
  sep24WithdrawParamsSchema,
} from "../../src/schemas/sep24";

const VALID_ISSUER = Keypair.random().publicKey();
const VALID_ACCOUNT = Keypair.random().publicKey();

describe("SEP-24 deposit & withdrawal asset parameter Zod guard (#1291)", () => {
  describe("sep24DepositAssetParamsSchema and sep24WithdrawAssetParamsSchema", () => {
    it("accepts valid native XLM and issued USDC deposit payloads", () => {
      expect(
        sep24DepositAssetParamsSchema.parse({
          asset_code: "xlm",
          amount: "25.50",
          account: VALID_ACCOUNT,
        })
      ).toEqual({
        asset_code: "XLM",
        amount: "25.50",
        account: VALID_ACCOUNT,
      });

      expect(
        sep24DepositAssetParamsSchema.parse({
          asset_code: "usdc",
          asset_issuer: VALID_ISSUER,
          amount: "100.1234567",
          account: VALID_ACCOUNT,
        })
      ).toEqual({
        asset_code: "USDC",
        asset_issuer: VALID_ISSUER,
        amount: "100.1234567",
        account: VALID_ACCOUNT,
      });
    });

    it("rejects invalid asset codes, issuers on native XLM/native, bad StrKey accounts, and invalid amounts", () => {
      expect(
        sep24DepositAssetParamsSchema.safeParse({ asset_code: "USD-C!" }).success
      ).toBe(false);

      expect(
        sep24DepositAssetParamsSchema.safeParse({ asset_code: "TOOLONGASSETCODE" }).success
      ).toBe(false);

      const xlmWithIssuer = sep24DepositAssetParamsSchema.safeParse({
        asset_code: "XLM",
        asset_issuer: VALID_ISSUER,
      });
      expect(xlmWithIssuer.success).toBe(false);

      const nativeWithIssuer = sep24DepositAssetParamsSchema.safeParse({
        asset_code: "native",
        asset_issuer: VALID_ISSUER,
      });
      expect(nativeWithIssuer.success).toBe(false);

      expect(
        sep24DepositAssetParamsSchema.safeParse({
          asset_code: "USDC",
          asset_issuer: "GNOTAVALIDSTELLARPUBLICKEY",
        }).success
      ).toBe(false);

      expect(
        sep24DepositAssetParamsSchema.safeParse({
          asset_code: "USDC",
          amount: "-10",
        }).success
      ).toBe(false);

      expect(
        sep24DepositAssetParamsSchema.safeParse({
          asset_code: "USDC",
          amount: "1.12345678",
        }).success
      ).toBe(false);
    });

    it("requires amount on sep24WithdrawAssetParamsSchema", () => {
      expect(
        sep24WithdrawAssetParamsSchema.safeParse({ asset_code: "USDC" }).success
      ).toBe(false);

      expect(
        sep24WithdrawAssetParamsSchema.safeParse({
          asset_code: "USDC",
          asset_issuer: VALID_ISSUER,
          amount: "50",
        }).success
      ).toBe(true);
    });

    it("rejects conflicting snake_case and camelCase asset fields in wire schemas", () => {
      expect(
        sep24DepositParamsSchema.safeParse({
          asset_code: "USDC",
          assetCode: "XLM",
        }).success
      ).toBe(false);

      expect(
        sep24WithdrawParamsSchema.safeParse({
          asset_code: "USDC",
          asset_issuer: VALID_ISSUER,
          assetIssuer: Keypair.random().publicKey(),
          amount: "10",
        }).success
      ).toBe(false);
    });
  });

  describe("Fastify route handler guard on POST /api/sep24/deposit and /api/sep24/withdraw", () => {
    let app: Awaited<ReturnType<typeof buildApp>>;

    beforeEach(async () => {
      vi.clearAllMocks();
      if (!app) app = await buildApp();
    });

    function authHeader() {
      const actor = {
        id: `user_${Keypair.random().publicKey().slice(0, 12)}`,
        stellarPublicKey: Keypair.random().publicKey(),
      };
      return `Bearer ${signToken(actor)}`;
    }

    it("returns 400 VALIDATION_ERROR with Zod issues for invalid deposit assetCode without calling anchorService", async () => {
      const res = await app.inject({
        method: "POST",
        url: "/api/sep24/deposit",
        headers: { authorization: authHeader() },
        payload: { assetCode: "BAD_ASSET!", amount: "10" },
      });

      expect(res.statusCode).toBe(400);
      const body = res.json();
      expect(body.error?.code ?? body.code).toBe("VALIDATION_ERROR");
      expect(Array.isArray(body.error?.issues ?? body.issues)).toBe(true);
      expect(h.getToml).not.toHaveBeenCalled();
      expect(h.getChallenge).not.toHaveBeenCalled();
    });

    it("returns 400 VALIDATION_ERROR when assetIssuer is supplied for native XLM or NATIVE deposit", async () => {
      for (const assetCode of ["XLM", "native"]) {
        const res = await app.inject({
          method: "POST",
          url: "/api/sep24/deposit",
          headers: { authorization: authHeader() },
          payload: { assetCode, assetIssuer: VALID_ISSUER },
        });

        expect(res.statusCode).toBe(400);
        const body = res.json();
        expect(body.error?.code ?? body.code).toBe("VALIDATION_ERROR");
        expect(h.getToml).not.toHaveBeenCalled();
      }
    });

    it("returns 400 VALIDATION_ERROR on POST /api/sep24/withdraw when amount is missing or negative", async () => {
      const missingRes = await app.inject({
        method: "POST",
        url: "/api/sep24/withdraw",
        headers: { authorization: authHeader() },
        payload: { assetCode: "USDC" },
      });
      expect(missingRes.statusCode).toBe(400);
      expect(missingRes.json().error?.code ?? missingRes.json().code).toBe("VALIDATION_ERROR");

      const negRes = await app.inject({
        method: "POST",
        url: "/api/sep24/withdraw",
        headers: { authorization: authHeader() },
        payload: { assetCode: "USDC", amount: "-5.00" },
      });
      expect(negRes.statusCode).toBe(400);
      expect(negRes.json().error?.code ?? negRes.json().code).toBe("VALIDATION_ERROR");
      expect(h.getToml).not.toHaveBeenCalled();
    });
  });
});
