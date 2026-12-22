import { describe, it, expect, beforeEach, vi } from "vitest";
import { Keypair } from "@stellar/stellar-sdk";

const h = vi.hoisted(() => {
  const model = () => ({
    create: vi.fn(),
    findUnique: vi.fn(async () => null),
    findFirst: vi.fn(async () => null),
    findMany: vi.fn(async () => []),
    update: vi.fn(),
    updateMany: vi.fn(async () => ({ count: 1 })),
    delete: vi.fn(),
    deleteMany: vi.fn(),
    count: vi.fn(async () => 0),
    upsert: vi.fn(),
  });
  const prisma: any = {
    user: model(),
    group: model(),
    groupMember: model(),
    expense: model(),
    expenseShare: model(),
    settlement: model(),
    treasuryTransaction: model(),
    treasuryProposal: model(),
    anchorSession: model(),
    withdrawal: model(),
    auditLog: model(),
    idempotencyKey: model(),
    $transaction: vi.fn(async (arg: any) =>
      typeof arg === "function" ? arg(prisma) : Promise.all(arg)
    ),
    $disconnect: vi.fn(),
  };
  return { prisma };
});

vi.mock("../src/db", () => ({ prisma: h.prisma }));

vi.mock("../src/services/stellar", () => ({
  stellar: {
    loadAccount: vi.fn(),
    buildPayment: vi.fn(),
    submitPayment: vi.fn(),
    submitSigned: vi.fn(),
  },
  memoText: vi.fn((code: string) => `MP:${code}`),
  toAsset: vi.fn(),
}));

vi.mock("../src/services/anchor", () => ({
  anchorService: {
    getToml: vi.fn(),
    getChallenge: vi.fn(),
    getToken: vi.fn(),
    startInteractive: vi.fn(),
  },
  mapAnchorStatus: vi.fn((s: string) => s),
}));

import { buildApp } from "../src/app";
import { signToken } from "../src/plugins/auth";

const prisma = h.prisma;

const fakeUser = () => ({
  id: "user_sep24_withdraw",
  stellarPublicKey: Keypair.random().publicKey(),
  displayName: "SEP-24 Withdraw Tester",
  avatarUrl: null,
  createdAt: new Date("2026-01-01T00:00:00.000Z"),
});

function authHeader(user = fakeUser()) {
  const token = signToken({ id: user.id, stellarPublicKey: user.stellarPublicKey });
  return { authorization: `Bearer ${token}` };
}

let app: Awaited<ReturnType<typeof buildApp>>;

beforeEach(async () => {
  vi.clearAllMocks();
  if (!app) app = await buildApp({ rateLimit: "off" });
  prisma.anchorSession.create.mockImplementation(async ({ data }: any) => ({
    id: `session_${Math.random().toString(16).slice(2, 8)}`,
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
    updatedAt: new Date("2026-01-01T00:00:00.000Z"),
    interactiveUrl: null,
    externalTransactionId: null,
    ...data,
  }));
  prisma.auditLog.create.mockResolvedValue({ id: "audit_1" });
});

describe("SEP-24 withdraw initialization validation", () => {
  it("rejects an invalid asset code with 400", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/sep24/withdraw",
      headers: authHeader(),
      payload: { assetCode: "USDC$$", amount: "10" },
    });
    expect(res.statusCode).toBe(400);
  });

  it("rejects a missing amount with 400", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/sep24/withdraw",
      headers: authHeader(),
      payload: { assetCode: "USDC" },
    });
    expect(res.statusCode).toBe(400);
  });

  it("rejects a malformed account ID with 400", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/sep24/withdraw",
      headers: authHeader(),
      payload: { assetCode: "USDC", amount: "10", account: "not-a-stellar-key" },
    });
    expect(res.statusCode).toBe(400);
  });

});

describe("SEP-24 transaction status validation", () => {
  it("rejects a missing transaction id with 400", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/sep24/transaction",
      headers: authHeader(),
    });
    expect(res.statusCode).toBe(400);
  });

  it("rejects an invalid transaction id with 400", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/sep24/transaction?id=bad id with spaces",
      headers: authHeader(),
    });
    expect(res.statusCode).toBe(400);
  });
});
