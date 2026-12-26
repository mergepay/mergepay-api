/**
 * Zod validation schema and Fastify request handler tests for SEP-24
 * deposit and withdrawal query endpoints (#1330).
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import { Keypair } from "@stellar/stellar-sdk";

const h = vi.hoisted(() => {
  const prisma: any = {
    anchorSession: { findFirst: vi.fn(), findMany: vi.fn(), findUnique: vi.fn() },
    statusHistory: { findMany: vi.fn() },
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
    anchorService: { ...(actual as any).anchorService, ...anchor },
  };
});

import { buildApp } from "../src/app";
import { signToken } from "../src/plugins/auth";
import {
  anchorSessionListQuerySchema,
  parseSep24AnchorsListQuery,
  parseSep24TransactionHistoryQuery,
  parseSep24TransactionStatusQuery,
  sep24AnchorsListQuerySchema,
  sep24LangSchema,
  sep24TransactionHistoryQuerySchema,
  sep24TransactionStatusQuerySchema,
} from "../src/schemas/sep24";
import {
  validateSep24AnchorsListMiddleware,
  validateSep24TransactionQueryMiddleware,
  validateSep24TransactionsQueryMiddleware,
} from "../src/middleware/sep24-validation";

const prisma = h.prisma;

const USER_KEYPAIR = Keypair.random();
const OTHER_KEYPAIR = Keypair.random();
const T1 = new Date("2026-01-10T12:00:00.000Z");
const T2 = new Date("2026-01-10T12:05:00.000Z");

function authHeader(userId = "user_1", stellarPublicKey = USER_KEYPAIR.publicKey()) {
  const token = signToken({ id: userId, stellarPublicKey });
  return { authorization: `Bearer ${token}` };
}

function sessionRow(over: Record<string, any> = {}) {
  return {
    id: "session_q_1",
    userId: "user_1",
    anchorName: "Test Anchor",
    kind: "deposit",
    assetCode: "USDC",
    interactiveUrl: null,
    externalTransactionId: "anchor_tx:nonce_01",
    anchorToken: null,
    status: "pending_user_transfer_start",
    failureReason: null,
    createdAt: T1,
    updatedAt: T2,
    ...over,
  };
}

describe("SEP-24 query Zod schemas (#1330)", () => {
  it("validates single transaction status query parameters", () => {
    const parsed = parseSep24TransactionStatusQuery({
      id: "anchor_tx:nonce.01-abc",
      lang: "pt-BR",
    });
    expect(parsed).toEqual({ id: "anchor_tx:nonce.01-abc", lang: "pt-BR" });
  });

  it("rejects missing, malformed, or oversized transaction ids and unsupported locators", () => {
    expect(sep24TransactionStatusQuerySchema.safeParse({}).success).toBe(false);
    expect(sep24TransactionStatusQuerySchema.safeParse({ id: "" }).success).toBe(false);
    expect(sep24TransactionStatusQuerySchema.safeParse({ id: "../secret" }).success).toBe(false);
    expect(sep24TransactionStatusQuerySchema.safeParse({ id: "id with space" }).success).toBe(false);
    expect(sep24TransactionStatusQuerySchema.safeParse({ id: "a".repeat(121) }).success).toBe(false);

    const stellarLocator = sep24TransactionStatusQuerySchema.safeParse({
      id: "session_1",
      stellar_transaction_id: "a".repeat(64),
    });
    expect(stellarLocator.success).toBe(false);
    if (!stellarLocator.success) {
      expect(stellarLocator.error.issues[0].message).toContain("stellar_transaction_id");
    }

    const externalLocator = sep24TransactionStatusQuerySchema.safeParse({
      id: "session_1",
      external_transaction_id: "ext_123",
    });
    expect(externalLocator.success).toBe(false);
    if (!externalLocator.success) {
      expect(externalLocator.error.issues[0].message).toContain("external_transaction_id");
    }
  });

  it("validates and normalizes SEP-24 deposit/withdrawal transaction list query parameters", () => {
    const parsed = parseSep24TransactionHistoryQuery({
      kind: "withdrawal",
      asset_code: "usdc",
      account: USER_KEYPAIR.publicKey(),
      status: "completed",
      limit: "25",
      order: "asc",
      lang: "en-US",
      startDate: "2026-01-01T00:00:00.000Z",
      endDate: "2026-01-31T23:59:59.000Z",
    });

    expect(parsed.kind).toBe("withdrawal");
    expect(parsed.asset_code).toBe("USDC");
    expect(parsed.account).toBe(USER_KEYPAIR.publicKey());
    expect(parsed.limit).toBe(25);
    expect(parsed.order).toBe("asc");
    expect(parsed.lang).toBe("en-US");
  });

  it("rejects invalid Stellar accounts, asset codes, kinds, limits, and inverted date ranges", () => {
    expect(
      sep24TransactionHistoryQuerySchema.safeParse({ account: "GNOTAVALIDSTELLARKEY" }).success
    ).toBe(false);
    expect(
      sep24TransactionHistoryQuerySchema.safeParse({ account: USER_KEYPAIR.secret() }).success
    ).toBe(false);
    expect(
      sep24TransactionHistoryQuerySchema.safeParse({ asset_code: "BAD-ASSET!" }).success
    ).toBe(false);
    expect(
      sep24TransactionHistoryQuerySchema.safeParse({ asset_code: "TOOLONGASSETCODE" }).success
    ).toBe(false);
    expect(
      sep24TransactionHistoryQuerySchema.safeParse({ kind: "swap" }).success
    ).toBe(false);
    expect(
      sep24TransactionHistoryQuerySchema.safeParse({ limit: "0" }).success
    ).toBe(false);
    expect(
      sep24TransactionHistoryQuerySchema.safeParse({ limit: "101" }).success
    ).toBe(false);

    const invertedRange = sep24TransactionHistoryQuerySchema.safeParse({
      startDate: "2026-02-01T00:00:00.000Z",
      endDate: "2026-01-01T00:00:00.000Z",
    });
    expect(invertedRange.success).toBe(false);
    if (!invertedRange.success) {
      expect(invertedRange.error.issues[0].path).toEqual(["endDate"]);
    }
  });

  it("enforces BCP-47 format on sep24LangSchema", () => {
    expect(sep24LangSchema.safeParse("en").success).toBe(true);
    expect(sep24LangSchema.safeParse("pt-BR").success).toBe(true);
    expect(sep24LangSchema.safeParse("es-419").success).toBe(true);
    expect(sep24LangSchema.safeParse("en<script>").success).toBe(false);
    expect(sep24LangSchema.safeParse("12 34").success).toBe(false);
    expect(sep24LangSchema.safeParse("e").success).toBe(false);
  });

  it("normalizes assetCode and validates date bounds on anchorSessionListQuerySchema", () => {
    const valid = anchorSessionListQuerySchema.parse({
      kind: "deposit",
      assetCode: "xlm",
      startDate: "2026-01-01T00:00:00.000Z",
      endDate: "2026-01-02T00:00:00.000Z",
    });
    expect(valid.assetCode).toBe("XLM");

    const invalid = anchorSessionListQuerySchema.safeParse({
      startDate: "2026-03-01T00:00:00.000Z",
      endDate: "2026-02-01T00:00:00.000Z",
    });
    expect(invalid.success).toBe(false);
  });

  it("rejects unexpected query params on sep24AnchorsListQuerySchema", () => {
    expect(parseSep24AnchorsListQuery({})).toEqual({});
    expect(sep24AnchorsListQuerySchema.safeParse({ asset_code: "USDC" }).success).toBe(false);
  });

  it("exports Fastify query validation middleware hooks", () => {
    expect(typeof validateSep24TransactionQueryMiddleware).toBe("function");
    expect(typeof validateSep24TransactionsQueryMiddleware).toBe("function");
    expect(typeof validateSep24AnchorsListMiddleware).toBe("function");
  });
});

describe("SEP-24 query route handler validation (#1330)", () => {
  let app: Awaited<ReturnType<typeof buildApp>>;

  beforeEach(async () => {
    vi.clearAllMocks();
    prisma.anchorSession.findFirst.mockResolvedValue(null);
    prisma.anchorSession.findMany.mockResolvedValue([]);
    prisma.statusHistory.findMany.mockResolvedValue([]);
    anchor.getToml.mockResolvedValue({ assets: [{ code: "USDC", issuer: null }] });
    app = await buildApp();
  });

  it("GET /api/sep24/transaction accepts valid query and returns 200", async () => {
    prisma.anchorSession.findFirst.mockResolvedValueOnce(sessionRow());

    const res = await app.inject({
      method: "GET",
      url: "/api/sep24/transaction?id=anchor_tx:nonce_01&lang=en",
      headers: authHeader(),
    });

    expect(res.statusCode).toBe(200);
    expect(res.json().id).toBe("anchor_tx:nonce_01");
    expect(prisma.anchorSession.findFirst).toHaveBeenCalledTimes(1);
  });

  it("GET /api/sep24/transaction rejects missing/invalid query params with 400 before DB lookup", async () => {
    const cases = [
      "/api/sep24/transaction",
      "/api/sep24/transaction?id=../etc/passwd",
      "/api/sep24/transaction?id=session_1&stellar_transaction_id=" + "a".repeat(64),
      "/api/sep24/transaction?id=session_1&lang=en%3Cscript%3E",
      "/api/sep24/transaction?id=session_1&unknown=1",
    ];

    for (const url of cases) {
      const res = await app.inject({
        method: "GET",
        url,
        headers: authHeader(),
      });
      expect(res.statusCode, `expected 400 for ${url}`).toBe(400);
      expect(res.json().error.code).toBe("VALIDATION_ERROR");
    }

    expect(prisma.anchorSession.findFirst).not.toHaveBeenCalled();
  });

  it("GET /api/sep24/transactions accepts valid deposit/withdrawal query and normalizes asset_code", async () => {
    prisma.anchorSession.findMany.mockResolvedValueOnce([sessionRow({ kind: "withdrawal" })]);

    const res = await app.inject({
      method: "GET",
      url:
        `/api/sep24/transactions?kind=withdrawal&asset_code=usdc` +
        `&account=${USER_KEYPAIR.publicKey()}&limit=10&order=desc` +
        `&startDate=2026-01-01T00:00:00.000Z&endDate=2026-01-31T00:00:00.000Z`,
      headers: authHeader(),
    });

    expect(res.statusCode).toBe(200);
    expect(res.json().transactions).toHaveLength(1);
    const callWhere = prisma.anchorSession.findMany.mock.calls[0][0].where;
    expect(callWhere.assetCode).toBe("USDC");
    expect(callWhere.kind).toBe("withdrawal");
  });

  it("GET /api/sep24/transactions rejects invalid account, asset_code, kind, or date range with 400 before DB", async () => {
    const cases = [
      "/api/sep24/transactions?account=INVALID_KEY",
      `/api/sep24/transactions?account=${USER_KEYPAIR.secret()}`,
      "/api/sep24/transactions?asset_code=USDC!",
      "/api/sep24/transactions?kind=invalid",
      "/api/sep24/transactions?startDate=2026-05-01T00:00:00.000Z&endDate=2026-01-01T00:00:00.000Z",
      "/api/sep24/transactions?limit=500",
      "/api/sep24/transactions?extraParam=1",
    ];

    for (const url of cases) {
      const res = await app.inject({
        method: "GET",
        url,
        headers: authHeader(),
      });
      expect(res.statusCode, `expected 400 for ${url}`).toBe(400);
      expect(res.json().error.code).toBe("VALIDATION_ERROR");
    }

    expect(prisma.anchorSession.findMany).not.toHaveBeenCalled();
  });

  it("GET /api/sep24/transactions returns 403 when querying another user's Stellar account", async () => {
    const res = await app.inject({
      method: "GET",
      url: `/api/sep24/transactions?account=${OTHER_KEYPAIR.publicKey()}`,
      headers: authHeader(),
    });

    expect(res.statusCode).toBe(403);
    expect(prisma.anchorSession.findMany).not.toHaveBeenCalled();
  });

  it("GET /anchors rejects unexpected query params in preHandler before calling anchorService", async () => {
    const badRes = await app.inject({
      method: "GET",
      url: "/anchors?asset_code=USDC",
      headers: authHeader(),
    });

    expect(badRes.statusCode).toBe(400);
    expect(badRes.json().error.code).toBe("VALIDATION_ERROR");
    expect(anchor.getToml).not.toHaveBeenCalled();

    const okRes = await app.inject({
      method: "GET",
      url: "/anchors",
      headers: authHeader(),
    });
    expect(okRes.statusCode).toBe(200);
    expect(anchor.getToml).toHaveBeenCalledTimes(1);
  });

  it("GET /anchors/sessions normalizes lowercase assetCode and rejects inverted date range with 400", async () => {
    prisma.anchorSession.findMany.mockResolvedValueOnce([sessionRow()]);

    const okRes = await app.inject({
      method: "GET",
      url: "/anchors/sessions?kind=deposit&assetCode=usdc",
      headers: authHeader(),
    });
    expect(okRes.statusCode).toBe(200);
    expect(prisma.anchorSession.findMany.mock.calls[0][0].where.assetCode).toBe("USDC");

    const badRes = await app.inject({
      method: "GET",
      url: "/anchors/sessions?startDate=2026-06-01T00:00:00.000Z&endDate=2026-01-01T00:00:00.000Z",
      headers: authHeader(),
    });
    expect(badRes.statusCode).toBe(400);
    expect(badRes.json().error.code).toBe("VALIDATION_ERROR");
    expect(prisma.anchorSession.findMany).toHaveBeenCalledTimes(1);
  });
});
