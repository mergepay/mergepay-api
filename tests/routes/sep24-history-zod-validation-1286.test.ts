/**
 * Unit and route-level tests for SEP-24 transaction history Zod validation
 * and structured query parsing (#1286).
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import { Keypair } from "@stellar/stellar-sdk";

const h = vi.hoisted(() => {
  const prisma = {
    anchorSession: { findFirst: vi.fn(), findMany: vi.fn() },
    statusHistory: { findMany: vi.fn() },
    $disconnect: vi.fn(),
  };
  return { prisma };
});

vi.mock("../../src/db", () => ({ prisma: h.prisma }));

import { buildApp } from "../../src/app";
import { signToken } from "../../src/plugins/auth";
import {
  parseSep24TransactionHistoryQuery,
  sep24TransactionHistoryQuerySchema,
} from "../../src/schemas/sep24";

const VALID_ACCOUNT = Keypair.random().publicKey();
const OTHER_ACCOUNT = Keypair.random().publicKey();
const T1 = new Date("2026-01-02T00:00:00.000Z");
const T2 = new Date("2026-01-03T00:00:00.000Z");

describe("SEP-24 transaction history Zod schema & query parsing (#1286)", () => {
  describe("sep24TransactionHistoryQuerySchema", () => {
    it("applies default pagination bounds when query is empty", () => {
      const parsed = parseSep24TransactionHistoryQuery({});
      expect(parsed).toEqual({
        limit: 50,
        order: "desc",
      });
    });

    it("parses and normalizes valid asset_code, account, limit, cursor, and kind parameters", () => {
      const cursor = Buffer.from(`${T1.getTime()}_sess_1`).toString("base64url");
      const parsed = sep24TransactionHistoryQuerySchema.parse({
        asset_code: " usdc ",
        account: VALID_ACCOUNT,
        limit: "25",
        cursor,
        kind: "deposit",
        order: "asc",
        status: "completed",
        lang: "en",
      });

      expect(parsed).toEqual({
        asset_code: "USDC",
        account: VALID_ACCOUNT,
        limit: 25,
        cursor,
        kind: "deposit",
        order: "asc",
        status: "completed",
        lang: "en",
      });
    });

    it("accepts withdrawal kind", () => {
      const parsed = sep24TransactionHistoryQuerySchema.parse({
        kind: "withdrawal",
        limit: "1",
      });
      expect(parsed.kind).toBe("withdrawal");
      expect(parsed.limit).toBe(1);
    });

    it.each([
      [{ asset_code: "" }, "empty asset_code"],
      [{ asset_code: "USD-C!" }, "non-alphanumeric asset_code"],
      [{ asset_code: "TOOLONGASSETCODE" }, "asset_code exceeding 12 chars"],
      [{ account: "" }, "empty account"],
      [{ account: "GSHORT" }, "short Stellar public key"],
      [{ account: Keypair.random().secret() }, "Stellar secret key instead of public key"],
      [{ account: "GNOTAVALIDSTELLARPUBLICKEY000000000000000000000000000000" }, "invalid checksum account"],
      [{ limit: "0" }, "limit below minimum"],
      [{ limit: "-5" }, "negative limit"],
      [{ limit: "101" }, "limit above maximum"],
      [{ limit: "2.5" }, "non-integer limit"],
      [{ limit: "abc" }, "non-numeric limit"],
      [{ cursor: "" }, "empty cursor"],
      [{ cursor: "a".repeat(513) }, "cursor exceeding max length"],
      [{ kind: "transfer" }, "unsupported kind"],
      [{ kind: "DEPOSIT" }, "uppercase kind"],
      [{ kind: "" }, "empty kind"],
      [{ page: "2" }, "unknown page parameter"],
      [{ offset: "10" }, "unknown offset parameter"],
      [{ unknownParam: "1" }, "arbitrary unknown parameter"],
    ])("rejects invalid query %j (%s)", (input) => {
      const result = sep24TransactionHistoryQuerySchema.safeParse(input);
      expect(result.success).toBe(false);
    });
  });

  describe("GET /api/sep24/transactions route integration", () => {
    let app: Awaited<ReturnType<typeof buildApp>>;

    beforeEach(async () => {
      vi.clearAllMocks();
      h.prisma.anchorSession.findMany.mockResolvedValue([]);
      h.prisma.statusHistory.findMany.mockResolvedValue([]);
      if (!app) app = await buildApp({ rateLimit: "off" });
    });

    function authHeader(stellarPublicKey = VALID_ACCOUNT, userId = "user_1286") {
      return {
        authorization: `Bearer ${signToken({ id: userId, stellarPublicKey })}`,
      };
    }

    it.each([
      ["asset_code=BAD-CODE!", "invalid asset_code"],
      ["asset_code=TOOLONGASSETCODE", "oversized asset_code"],
      ["account=NOT_A_STELLAR_KEY", "malformed account"],
      [`account=${Keypair.random().secret()}`, "secret key passed as account"],
      ["limit=0", "limit below 1"],
      ["limit=101", "limit above 100"],
      ["limit=notanumber", "non-numeric limit"],
      ["limit=3.14", "fractional limit"],
      ["cursor=", "empty cursor"],
      [`cursor=${"x".repeat(513)}`, "oversized cursor"],
      ["kind=invalid", "invalid kind"],
      ["kind=WITHDRAWAL", "wrong-case kind"],
      ["page=1", "unknown query param"],
    ])("returns 400 VALIDATION_ERROR for ?%s (%s) without querying Prisma", async (query) => {
      const res = await app.inject({
        method: "GET",
        url: `/api/sep24/transactions?${query}`,
        headers: authHeader(),
      });

      expect(res.statusCode).toBe(400);
      const body = res.json();
      expect(body.code).toBe("VALIDATION_ERROR");
      expect(Array.isArray(body.error?.issues)).toBe(true);
      expect(h.prisma.anchorSession.findMany).not.toHaveBeenCalled();
    });

    it("returns 400 INVALID_CURSOR for a syntactically malformed cursor", async () => {
      const res = await app.inject({
        method: "GET",
        url: "/api/sep24/transactions?cursor=not_valid_cursor_payload",
        headers: authHeader(),
      });

      expect(res.statusCode).toBe(400);
      expect(res.json().code).toBe("INVALID_CURSOR");
      expect(h.prisma.anchorSession.findMany).not.toHaveBeenCalled();
    });

    it("normalizes lowercase asset_code and accepts matching account in query", async () => {
      h.prisma.anchorSession.findMany.mockResolvedValue([
        {
          id: "sess_1",
          userId: "user_1286",
          anchorName: "Test Anchor",
          kind: "withdrawal",
          assetCode: "USDC",
          interactiveUrl: null,
          externalTransactionId: "ext_1",
          anchorToken: null,
          status: "completed",
          failureReason: null,
          createdAt: T1,
          updatedAt: T2,
        },
      ]);

      const res = await app.inject({
        method: "GET",
        url: `/api/sep24/transactions?asset_code=usdc&account=${VALID_ACCOUNT}&kind=withdrawal&limit=10`,
        headers: authHeader(VALID_ACCOUNT),
      });

      expect(res.statusCode).toBe(200);
      expect(h.prisma.anchorSession.findMany).toHaveBeenCalledTimes(1);
      const queryArg = h.prisma.anchorSession.findMany.mock.calls[0][0];
      expect(queryArg.where).toMatchObject({
        userId: "user_1286",
        assetCode: "USDC",
        kind: "withdrawal",
      });
      expect(queryArg.take).toBe(11);
      expect(res.json().transactions).toHaveLength(1);
      expect(res.json().meta).toMatchObject({ limit: 10, order: "desc", hasMore: false });
    });

    it("returns 403 FORBIDDEN when account does not match the authenticated user", async () => {
      const res = await app.inject({
        method: "GET",
        url: `/api/sep24/transactions?account=${OTHER_ACCOUNT}`,
        headers: authHeader(VALID_ACCOUNT),
      });

      expect(res.statusCode).toBe(403);
      expect(res.json().code).toBe("FORBIDDEN");
      expect(h.prisma.anchorSession.findMany).not.toHaveBeenCalled();
    });

    it("returns 401 before query validation when unauthenticated", async () => {
      const res = await app.inject({
        method: "GET",
        url: "/api/sep24/transactions?limit=999&kind=bogus",
      });

      expect(res.statusCode).toBe(401);
      expect(h.prisma.anchorSession.findMany).not.toHaveBeenCalled();
    });
  });
});
