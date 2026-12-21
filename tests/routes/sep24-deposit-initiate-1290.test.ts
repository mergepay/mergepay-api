import { describe, it, expect, beforeEach, vi } from "vitest";
import { Keypair } from "@stellar/stellar-sdk";

const h = vi.hoisted(() => {
  const model = () => ({
    create: vi.fn(async () => ({
      id: "sess_1290",
      userId: "user_1290",
      kind: "deposit",
      assetCode: "USDC",
      assetIssuer: null,
      amount: "25.00",
      status: "incomplete",
      interactiveUrl: null,
      externalTransactionId: null,
      failureReason: null,
      anchorDomain: "testanchor.stellar.org",
      createdAt: new Date("2026-12-20T00:00:00Z"),
      updatedAt: new Date("2026-12-20T00:00:00Z"),
    })),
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
import { config } from "../../src/config";
import { signToken } from "../../src/plugins/auth";
import { sep24DepositInitiateRateLimit } from "../../src/routes/sep24";
import { sep24DepositInitiateSchema } from "../../src/schemas/sep24";

const VALID_ACCOUNT = Keypair.random().publicKey();
const VALID_ISSUER = Keypair.random().publicKey();

describe("SEP-24 deposit initiate Zod validation & rate limiting (#1290)", () => {
  describe("sep24DepositInitiateSchema", () => {
    it("accepts valid deposit initiate payload with Stellar G-account, asset_code, amount, and paired memo", () => {
      const parsed = sep24DepositInitiateSchema.parse({
        asset_code: "usdc",
        account: VALID_ACCOUNT,
        asset_issuer: VALID_ISSUER,
        amount: "42.50",
        memo: "order-1290",
        memo_type: "text",
        lang: "en",
      });

      expect(parsed).toEqual({
        asset_code: "USDC",
        account: VALID_ACCOUNT,
        asset_issuer: VALID_ISSUER,
        amount: "42.50",
        memo: "order-1290",
        memo_type: "text",
        lang: "en",
      });
    });

    it("rejects missing account, non-G or malformed Stellar public key, invalid asset_code, negative amount, and invalid memo", () => {
      expect(sep24DepositInitiateSchema.safeParse({ asset_code: "USDC" }).success).toBe(false);

      expect(
        sep24DepositInitiateSchema.safeParse({
          asset_code: "USDC",
          account: "SAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
        }).success
      ).toBe(false);

      expect(
        sep24DepositInitiateSchema.safeParse({
          asset_code: "USDC",
          account: "GSHORT",
        }).success
      ).toBe(false);

      expect(
        sep24DepositInitiateSchema.safeParse({
          asset_code: "BAD_CODE!",
          account: VALID_ACCOUNT,
        }).success
      ).toBe(false);

      expect(
        sep24DepositInitiateSchema.safeParse({
          asset_code: "USDC",
          account: VALID_ACCOUNT,
          amount: "-10",
        }).success
      ).toBe(false);

      expect(
        sep24DepositInitiateSchema.safeParse({
          asset_code: "USDC",
          account: VALID_ACCOUNT,
          memo: "unpaired-memo",
        }).success
      ).toBe(false);

      expect(
        sep24DepositInitiateSchema.safeParse({
          asset_code: "USDC",
          account: VALID_ACCOUNT,
          memo: "not-a-uint64",
          memo_type: "id",
        }).success
      ).toBe(false);

      expect(
        sep24DepositInitiateSchema.safeParse({
          asset_code: "XLM",
          account: VALID_ACCOUNT,
          asset_issuer: VALID_ISSUER,
        }).success
      ).toBe(false);
    });
  });

  describe("Fastify deposit initiate validation & anchorInit rate limiting", () => {
    let app: Awaited<ReturnType<typeof buildApp>>;

    beforeEach(async () => {
      vi.clearAllMocks();
      h.getToml.mockResolvedValue({
        webAuthEndpoint: "https://testanchor.stellar.org/auth",
        transferServerSep24: "https://testanchor.stellar.org/sep24",
        signingKey: Keypair.random().publicKey(),
        assets: [{ code: "USDC", issuer: config.STABLE_ASSET_ISSUER }],
      });
      h.getChallenge.mockResolvedValue({
        transaction: "challenge-xdr-1290",
        networkPassphrase: "Test SDF Network ; September 2015",
      });
      app = await buildApp({ rateLimit: "enforced" });
    });

    function authHeaderForNewUser() {
      const actor = {
        id: `user_${Keypair.random().publicKey().slice(0, 12)}`,
        stellarPublicKey: Keypair.random().publicKey(),
      };
      return `Bearer ${signToken(actor)}`;
    }

    it("wires the anchorInit rate-limit policy onto SEP-24 deposit initiate", () => {
      expect(sep24DepositInitiateRateLimit.config.rateLimit).toBeDefined();
    });

    it("returns 400 VALIDATION_ERROR for malformed deposit initiate payloads without calling anchorService", async () => {
      const token = authHeaderForNewUser();

      const badAsset = await app.inject({
        method: "POST",
        url: "/api/sep24/deposit",
        headers: { authorization: token },
        payload: { assetCode: "BAD-ASSET!", amount: "10" },
      });
      expect(badAsset.statusCode).toBe(400);
      expect(badAsset.json().error?.code ?? badAsset.json().code).toBe("VALIDATION_ERROR");

      const negAmount = await app.inject({
        method: "POST",
        url: "/anchors/deposit",
        headers: { authorization: token },
        payload: { assetCode: "USDC", amount: "-5" },
      });
      expect(negAmount.statusCode).toBe(400);
      expect(negAmount.json().error?.code ?? negAmount.json().code).toBe("VALIDATION_ERROR");

      const badAccount = await app.inject({
        method: "POST",
        url: "/api/sep24/deposit",
        headers: { authorization: token },
        payload: { assetCode: "USDC", account: "NOT_A_STELLAR_KEY" },
      });
      expect(badAccount.statusCode).toBe(400);
      expect(badAccount.json().error?.code ?? badAccount.json().code).toBe("VALIDATION_ERROR");
      expect(h.getToml).not.toHaveBeenCalled();
    });

    it("enforces per-user anchorInit rate limits on POST /api/sep24/deposit and returns 429 once exceeded", async () => {
      const userOne = authHeaderForNewUser();
      const userTwo = authHeaderForNewUser();
      const maxRequests = config.RATE_LIMIT_ANCHOR_INIT_MAX;

      for (let i = 0; i < maxRequests; i++) {
        const res = await app.inject({
          method: "POST",
          url: "/api/sep24/deposit",
          headers: { authorization: userOne },
          payload: { assetCode: "USDC", amount: "10.00" },
        });
        expect(res.statusCode).toBe(200);
        expect(res.headers["x-ratelimit-limit"]).toBe(String(maxRequests));
      }

      const throttled = await app.inject({
        method: "POST",
        url: "/api/sep24/deposit",
        headers: { authorization: userOne },
        payload: { assetCode: "USDC", amount: "10.00" },
      });
      expect(throttled.statusCode).toBe(429);
      const body = throttled.json();
      expect(body.error?.code ?? body.code).toBe("RATE_LIMITED");
      expect(throttled.headers["retry-after"]).toBeDefined();

      // Another authenticated user keeps their own independent anchorInit budget.
      const otherUserRes = await app.inject({
        method: "POST",
        url: "/api/sep24/deposit",
        headers: { authorization: userTwo },
        payload: { assetCode: "USDC", amount: "10.00" },
      });
      expect(otherUserRes.statusCode).toBe(200);
    });
  });
});
