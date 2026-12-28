/**
 * End-to-end integration test suite for SEP-24 anchor deposit and withdrawal
 * flow initializations against PostgreSQL (#1164).
 *
 * Anchor HTTP I/O (`anchorService`) is mocked at the network boundary so the
 * full Fastify route -> auth -> Zod validation -> service -> Prisma transaction
 * -> serializer stack runs deterministically without external anchor access.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Keypair } from "@stellar/stellar-sdk";

const anchor = vi.hoisted(() => ({
  getToml: vi.fn(),
  getChallenge: vi.fn(),
  getToken: vi.fn(),
  startInteractive: vi.fn(),
}));

vi.mock("../../src/services/anchor", async (importActual) => {
  const actual = await importActual<typeof import("../../src/services/anchor")>();
  return {
    ...actual,
    anchorService: { ...actual.anchorService, ...anchor },
  };
});

import { buildApp } from "../../src/app";
import { prisma } from "../../src/db";
import { signToken } from "../../src/plugins/auth";
import { AuditAction } from "../../src/services/audit-actions";

const USDC_ISSUER = "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN";
const MOCK_WEB_AUTH_ENDPOINT = "https://anchor.example.test/auth";
const MOCK_TRANSFER_SERVER = "https://anchor.example.test/sep24";
const MOCK_CHALLENGE_XDR = "AAAAAgAAAABsep24IntegrationChallengeXdr==";
const MOCK_NETWORK_PASSPHRASE = "Public Global Stellar Network ; September 2015";

let app: Awaited<ReturnType<typeof buildApp>>;
let primaryUserId: string;
let primaryPublicKey: string;
let primaryToken: string;
let otherUserId: string;
let otherPublicKey: string;
let otherToken: string;
let ipCounter = 0;

function nextRemoteAddress(): string {
  ipCounter += 1;
  return `10.84.${Math.floor(ipCounter / 250)}.${(ipCounter % 250) + 1}`;
}

async function injectJson(options: {
  method: "GET" | "POST";
  url: string;
  token?: string | null;
  payload?: Record<string, unknown>;
}) {
  const headers: Record<string, string> = {};
  if (options.token) {
    headers.authorization = `Bearer ${options.token}`;
  }
  return app.inject({
    method: options.method,
    url: options.url,
    remoteAddress: nextRemoteAddress(),
    headers,
    ...(options.payload !== undefined ? { payload: options.payload } : {}),
  });
}

beforeAll(async () => {
  app = await buildApp();

  primaryPublicKey = Keypair.random().publicKey();
  const primaryUser = await prisma.user.create({
    data: {
      stellarPublicKey: primaryPublicKey,
      displayName: "SEP-24 Integration Primary",
    },
    select: { id: true },
  });
  primaryUserId = primaryUser.id;
  primaryToken = signToken({ id: primaryUserId, stellarPublicKey: primaryPublicKey });

  otherPublicKey = Keypair.random().publicKey();
  const otherUser = await prisma.user.create({
    data: {
      stellarPublicKey: otherPublicKey,
      displayName: "SEP-24 Integration Secondary",
    },
    select: { id: true },
  });
  otherUserId = otherUser.id;
  otherToken = signToken({ id: otherUserId, stellarPublicKey: otherPublicKey });
});

beforeEach(() => {
  vi.clearAllMocks();
  anchor.getToml.mockResolvedValue({
    webAuthEndpoint: MOCK_WEB_AUTH_ENDPOINT,
    transferServerSep24: MOCK_TRANSFER_SERVER,
    assets: [],
  });
  anchor.getChallenge.mockResolvedValue({
    transaction: MOCK_CHALLENGE_XDR,
    networkPassphrase: MOCK_NETWORK_PASSPHRASE,
  });
});

afterAll(async () => {
  await app.close();
  await prisma.$disconnect();
});

describe("SEP-24 anchor deposit flow initialization", () => {
  it("initializes an XLM deposit with valid auth, persists session and audit log, and returns expected JSON shape", async () => {
    const res = await injectJson({
      method: "POST",
      url: "/api/v1/sep24/deposit",
      token: primaryToken,
      payload: { assetCode: "XLM" },
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();

    expect(body).toEqual({
      session: {
        id: expect.any(String),
        userId: primaryUserId,
        anchorName: "Test Anchor",
        kind: "deposit",
        assetCode: "XLM",
        interactiveUrl: null,
        externalTransactionId: null,
        status: "incomplete",
        failureReason: null,
        retryCount: 0,
        lastPolledAt: null,
        createdAt: expect.any(String),
      },
      challenge: {
        transaction: MOCK_CHALLENGE_XDR,
        networkPassphrase: MOCK_NETWORK_PASSPHRASE,
      },
    });
    expect(Number.isNaN(Date.parse(body.session.createdAt))).toBe(false);

    expect(anchor.getToml).toHaveBeenCalledTimes(1);
    expect(anchor.getChallenge).toHaveBeenCalledWith(
      MOCK_WEB_AUTH_ENDPOINT,
      primaryPublicKey
    );

    const persisted = await prisma.anchorSession.findUnique({
      where: { id: body.session.id },
    });
    expect(persisted).toMatchObject({
      id: body.session.id,
      userId: primaryUserId,
      anchorName: "Test Anchor",
      kind: "deposit",
      assetCode: "XLM",
      status: "incomplete",
    });

    const auditEntry = await prisma.auditLog.findFirst({
      where: {
        entityType: "anchor_session",
        entityId: body.session.id,
        action: AuditAction.ANCHOR_DEPOSIT_STARTED,
      },
    });
    expect(auditEntry).not.toBeNull();
    expect(auditEntry?.userId).toBe(primaryUserId);
  });

  it("initializes a USDC deposit with amount, assetIssuer, custom anchorName, and lang query param", async () => {
    const res = await injectJson({
      method: "POST",
      url: "/api/v1/sep24/deposit?lang=en",
      token: primaryToken,
      payload: {
        assetCode: "usdc",
        assetIssuer: USDC_ISSUER,
        amount: "25.50",
        anchorName: "Custom Stellar Anchor",
      },
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.session).toMatchObject({
      userId: primaryUserId,
      anchorName: "Custom Stellar Anchor",
      kind: "deposit",
      assetCode: "USDC",
      status: "incomplete",
    });
    expect(body.challenge).toEqual({
      transaction: MOCK_CHALLENGE_XDR,
      networkPassphrase: MOCK_NETWORK_PASSPHRASE,
    });
  });

  it("rejects unauthenticated and invalid-token deposit requests with 401", async () => {
    const missingAuth = await injectJson({
      method: "POST",
      url: "/api/v1/sep24/deposit",
      payload: { assetCode: "XLM" },
    });
    expect(missingAuth.statusCode).toBe(401);

    const badAuth = await injectJson({
      method: "POST",
      url: "/api/v1/sep24/deposit",
      token: "invalid.jwt.token",
      payload: { assetCode: "XLM" },
    });
    expect(badAuth.statusCode).toBe(401);

    expect(anchor.getToml).not.toHaveBeenCalled();
    expect(anchor.getChallenge).not.toHaveBeenCalled();
  });

  it("rejects invalid deposit parameters (unknown fields, unknown query keys, unsupported asset, out-of-range amount)", async () => {
    const extraBodyField = await injectJson({
      method: "POST",
      url: "/api/v1/sep24/deposit",
      token: primaryToken,
      payload: { assetCode: "XLM", unexpected: "value" },
    });
    expect(extraBodyField.statusCode).toBe(400);

    const unknownQuery = await injectJson({
      method: "POST",
      url: "/api/v1/sep24/deposit?asset_code=XLM",
      token: primaryToken,
      payload: { assetCode: "XLM" },
    });
    expect(unknownQuery.statusCode).toBe(400);

    const unsupportedAsset = await injectJson({
      method: "POST",
      url: "/api/v1/sep24/deposit",
      token: primaryToken,
      payload: { assetCode: "EUR" },
    });
    expect(unsupportedAsset.statusCode).toBe(400);

    const belowMinLimit = await injectJson({
      method: "POST",
      url: "/api/v1/sep24/deposit",
      token: primaryToken,
      payload: { assetCode: "USDC", amount: "0.5" },
    });
    expect(belowMinLimit.statusCode).toBe(400);

    const aboveMaxLimit = await injectJson({
      method: "POST",
      url: "/api/v1/sep24/deposit",
      token: primaryToken,
      payload: { assetCode: "USDC", amount: "999999" },
    });
    expect(aboveMaxLimit.statusCode).toBe(400);

    expect(anchor.getToml).not.toHaveBeenCalled();
  });
});

describe("SEP-24 anchor withdrawal flow initialization", () => {
  it("initializes a USDC withdrawal, verifies JSON response structure, and persists session and audit log", async () => {
    const res = await injectJson({
      method: "POST",
      url: "/api/v1/sep24/withdraw",
      token: primaryToken,
      payload: {
        assetCode: "USDC",
        assetIssuer: USDC_ISSUER,
        amount: "42.75",
      },
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();

    expect(body).toEqual({
      session: {
        id: expect.any(String),
        userId: primaryUserId,
        anchorName: "Test Anchor",
        kind: "withdrawal",
        assetCode: "USDC",
        interactiveUrl: null,
        externalTransactionId: null,
        status: "incomplete",
        failureReason: null,
        retryCount: 0,
        lastPolledAt: null,
        createdAt: expect.any(String),
      },
      challenge: {
        transaction: MOCK_CHALLENGE_XDR,
        networkPassphrase: MOCK_NETWORK_PASSPHRASE,
      },
    });
    expect(Number.isNaN(Date.parse(body.session.createdAt))).toBe(false);

    expect(anchor.getToml).toHaveBeenCalledTimes(1);
    expect(anchor.getChallenge).toHaveBeenCalledWith(
      MOCK_WEB_AUTH_ENDPOINT,
      primaryPublicKey
    );

    const persisted = await prisma.anchorSession.findUnique({
      where: { id: body.session.id },
    });
    expect(persisted).toMatchObject({
      id: body.session.id,
      userId: primaryUserId,
      kind: "withdrawal",
      assetCode: "USDC",
      status: "incomplete",
    });

    const auditEntry = await prisma.auditLog.findFirst({
      where: {
        entityType: "anchor_session",
        entityId: body.session.id,
        action: AuditAction.ANCHOR_WITHDRAWAL_STARTED,
      },
    });
    expect(auditEntry).not.toBeNull();
    expect(auditEntry?.userId).toBe(primaryUserId);
  });

  it("initializes an XLM withdrawal with custom anchorName and lang query param", async () => {
    const res = await injectJson({
      method: "POST",
      url: "/api/v1/sep24/withdraw?lang=ko",
      token: primaryToken,
      payload: {
        assetCode: "xlm",
        amount: "15",
        anchorName: "Korea Anchor",
      },
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.session).toMatchObject({
      userId: primaryUserId,
      anchorName: "Korea Anchor",
      kind: "withdrawal",
      assetCode: "XLM",
      status: "incomplete",
    });
    expect(body.challenge).toEqual({
      transaction: MOCK_CHALLENGE_XDR,
      networkPassphrase: MOCK_NETWORK_PASSPHRASE,
    });
  });

  it("rejects withdrawals missing amount, with non-positive amount, unsupported asset, or missing auth", async () => {
    const missingAuth = await injectJson({
      method: "POST",
      url: "/api/v1/sep24/withdraw",
      payload: { assetCode: "XLM", amount: "10" },
    });
    expect(missingAuth.statusCode).toBe(401);

    const missingAmount = await injectJson({
      method: "POST",
      url: "/api/v1/sep24/withdraw",
      token: primaryToken,
      payload: { assetCode: "XLM" },
    });
    expect(missingAmount.statusCode).toBe(400);

    const zeroAmount = await injectJson({
      method: "POST",
      url: "/api/v1/sep24/withdraw",
      token: primaryToken,
      payload: { assetCode: "XLM", amount: "0" },
    });
    expect(zeroAmount.statusCode).toBe(400);

    const negativeAmount = await injectJson({
      method: "POST",
      url: "/api/v1/sep24/withdraw",
      token: primaryToken,
      payload: { assetCode: "USDC", amount: "-5" },
    });
    expect(negativeAmount.statusCode).toBe(400);

    const unsupportedAsset = await injectJson({
      method: "POST",
      url: "/api/v1/sep24/withdraw",
      token: primaryToken,
      payload: { assetCode: "GBP", amount: "10" },
    });
    expect(unsupportedAsset.statusCode).toBe(400);

    expect(anchor.getToml).not.toHaveBeenCalled();
  });
});

describe("SEP-24 initialized session polling and user isolation", () => {
  it("allows the owner to poll and list initialized sessions while isolating other users", async () => {
    const depositRes = await injectJson({
      method: "POST",
      url: "/api/v1/sep24/deposit",
      token: primaryToken,
      payload: { assetCode: "XLM", amount: "10" },
    });
    expect(depositRes.statusCode).toBe(200);
    const depositSessionId = depositRes.json().session.id as string;

    const withdrawRes = await injectJson({
      method: "POST",
      url: "/api/v1/sep24/withdraw",
      token: primaryToken,
      payload: { assetCode: "USDC", amount: "20" },
    });
    expect(withdrawRes.statusCode).toBe(200);
    const withdrawSessionId = withdrawRes.json().session.id as string;

    const pollDeposit = await injectJson({
      method: "GET",
      url: `/api/v1/sep24/transaction?id=${depositSessionId}`,
      token: primaryToken,
    });
    expect(pollDeposit.statusCode).toBe(200);
    expect(pollDeposit.json()).toMatchObject({
      session_id: depositSessionId,
      kind: "deposit",
      status: "incomplete",
    });

    const pollWithdraw = await injectJson({
      method: "GET",
      url: `/api/v1/sep24/transaction?id=${withdrawSessionId}`,
      token: primaryToken,
    });
    expect(pollWithdraw.statusCode).toBe(200);
    expect(pollWithdraw.json()).toMatchObject({
      session_id: withdrawSessionId,
      kind: "withdrawal",
      status: "incomplete",
    });

    const crossUserPoll = await injectJson({
      method: "GET",
      url: `/api/v1/sep24/transaction?id=${depositSessionId}`,
      token: otherToken,
    });
    expect(crossUserPoll.statusCode).toBe(404);

    const listDeposits = await injectJson({
      method: "GET",
      url: "/api/v1/sep24/transactions?kind=deposit",
      token: primaryToken,
    });
    expect(listDeposits.statusCode).toBe(200);
    const depositIds = (listDeposits.json().transactions as Array<{ session_id: string }>).map(
      (t) => t.session_id
    );
    expect(depositIds).toContain(depositSessionId);
    expect(depositIds).not.toContain(withdrawSessionId);

    const otherUserList = await injectJson({
      method: "GET",
      url: "/api/v1/sep24/transactions",
      token: otherToken,
    });
    expect(otherUserList.statusCode).toBe(200);
    const otherIds = (otherUserList.json().transactions as Array<{ session_id: string }>).map(
      (t) => t.session_id
    );
    expect(otherIds).not.toContain(depositSessionId);
    expect(otherIds).not.toContain(withdrawSessionId);
  });
});
