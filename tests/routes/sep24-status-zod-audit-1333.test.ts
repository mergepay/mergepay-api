import { beforeEach, describe, expect, it, vi } from "vitest";
import jwt from "jsonwebtoken";
import { Account, Keypair, Networks, Operation, TransactionBuilder } from "@stellar/stellar-sdk";

const h = vi.hoisted(() => {
  const prisma: any = {
    user: { findMany: vi.fn(async () => []) },
    anchorSession: {
      create: vi.fn(),
      findUnique: vi.fn(async () => null),
      findFirst: vi.fn(async () => null),
      findMany: vi.fn(async () => []),
      update: vi.fn(),
      updateMany: vi.fn(async () => ({ count: 1 })),
    },
    withdrawal: {
      findUnique: vi.fn(async () => null),
      update: vi.fn(),
      updateMany: vi.fn(async () => ({ count: 1 })),
    },
    auditLog: { create: vi.fn(async () => ({ id: "audit_1333" })) },
    statusHistory: { create: vi.fn(), findMany: vi.fn(async () => []) },
    $transaction: vi.fn(async (fn: any) => fn(prisma)),
    $disconnect: vi.fn(),
  };
  const getToml = vi.fn();
  const getToken = vi.fn();
  const startInteractive = vi.fn();
  return { prisma, getToml, getToken, startInteractive };
});

vi.mock("../../src/db", () => ({ prisma: h.prisma }));

vi.mock("../../src/services/anchor", async (importActual) => {
  const actual = await importActual<typeof import("../../src/services/anchor")>();
  return {
    ...actual,
    anchorService: {
      ...actual.anchorService,
      getToml: h.getToml,
      getToken: h.getToken,
      startInteractive: h.startInteractive,
    },
  };
});

import { buildApp } from "../../src/app";
import { config } from "../../src/config";
import { signToken } from "../../src/plugins/auth";
import { AuditAction } from "../../src/services/audit-actions";
import {
  SEP24_SIGNATURE_HEADER,
  signSep24Payload,
  trackSep24TransactionStatus,
} from "../../src/services/sep24";
import { parseSep24TransactionStatusQuery } from "../../src/schemas/sep24";

const prisma = h.prisma;
const SIGNING_KEY = "sep10-anchor-signing-key-1333";
const USER_KEYPAIR = Keypair.random();
const USER_PUB = USER_KEYPAIR.publicKey();

let app: Awaited<ReturnType<typeof buildApp>>;
let ipCounter = 1;
const T0 = new Date("2026-06-01T00:00:00.000Z");

function nextIp(): string {
  ipCounter += 1;
  return `10.88.${Math.floor(ipCounter / 256)}.${ipCounter % 256}`;
}

function authHeader(userId = "user_1333") {
  return {
    authorization: `Bearer ${signToken({ id: userId, stellarPublicKey: USER_PUB })}`,
  };
}

function sampleSignedXdr(): string {
  const account = new Account(USER_PUB, "1");
  const tx = new TransactionBuilder(account, {
    fee: "100",
    networkPassphrase: Networks.TESTNET,
  })
    .setTimeout(300)
    .addOperation(Operation.manageData({ name: "test auth", value: "nonce" }));
  return tx.build().toXDR();
}

beforeEach(async () => {
  vi.clearAllMocks();
  if (!app) app = await buildApp();
  h.getToml.mockResolvedValue({
    homeDomain: config.ANCHOR_HOME_DOMAIN,
    webAuthEndpoint: "https://anchor.test/auth",
    transferServerSep24: "https://anchor.test/sep24",
    signingKey: SIGNING_KEY,
    assets: [{ code: "USDC", issuer: USER_PUB }],
  });
  prisma.user.findMany.mockResolvedValue([
    { id: "user_1333", stellarPublicKey: USER_PUB },
  ]);
  prisma.anchorSession.updateMany.mockResolvedValue({ count: 1 });
  prisma.withdrawal.updateMany.mockResolvedValue({ count: 1 });
});

describe("SEP-24 status endpoints — strict Zod request validation (#1333)", () => {
  it("validates GET /api/sep24/transaction query parameters and rejects unsupported locators", async () => {
    expect(parseSep24TransactionStatusQuery({ id: "ext_tx_1", lang: "en" })).toEqual({
      id: "ext_tx_1",
      lang: "en",
    });
    expect(() => parseSep24TransactionStatusQuery({})).toThrow();

    for (const bad of [
      "id=tx_1&stellar_transaction_id=abc",
      "id=tx_1&external_transaction_id=abc",
      "id=tx_1&extra=1",
      "id=tx_1&lang=x",
    ]) {
      const res = await app.inject({
        method: "GET",
        url: `/api/sep24/transaction?${bad}`,
        headers: authHeader(),
        remoteAddress: nextIp(),
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().code).toBe("VALIDATION_ERROR");
      expect(prisma.anchorSession.findFirst).not.toHaveBeenCalled();
    }
  });

  it("rejects malformed paging_id, session query params, and withdrawal status query params", async () => {
    const badList = await app.inject({
      method: "GET",
      url: "/api/sep24/transactions?paging_id=bad%20id%2Fslash",
      headers: authHeader(),
      remoteAddress: nextIp(),
    });
    expect(badList.statusCode).toBe(400);
    expect(badList.json().code).toBe("VALIDATION_ERROR");

    for (const url of [
      "/anchors/sessions/sess_1?unexpected=1",
      "/anchors/sessions?unknownFilter=1",
      "/withdraw/wth_1?unexpected=1",
      "/withdraw/bad%20id",
    ]) {
      const res = await app.inject({
        method: "GET",
        url,
        headers: authHeader(),
        remoteAddress: nextIp(),
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().code).toBe("VALIDATION_ERROR");
    }
  });
});

describe("SEP-24 state transitions — transactional audit logging (#1333)", () => {
  it("audits interactive session completion with actorPublicKey and correlationId without leaking tokens", async () => {
    const baseSession = {
      id: "sess_1333",
      userId: "user_1333",
      anchorName: "Test Anchor",
      kind: "deposit",
      assetCode: "USDC",
      status: "incomplete",
      interactiveUrl: null,
      externalTransactionId: null,
      failureReason: null,
      createdAt: T0,
      updatedAt: T0,
    };
    prisma.anchorSession.findUnique
      .mockResolvedValueOnce(baseSession)
      .mockResolvedValueOnce(baseSession)
      .mockResolvedValueOnce({
        ...baseSession,
        status: "pending_user_transfer_start",
        interactiveUrl: "https://anchor.test/interactive/1",
        externalTransactionId: "ext_1333",
      });
    h.getToken.mockResolvedValue("secret-anchor-jwt-must-never-be-audited");
    h.startInteractive.mockResolvedValue({
      url: "https://anchor.test/interactive/1",
      id: "ext_1333",
    });

    const res = await app.inject({
      method: "POST",
      url: "/anchors/sessions/sess_1333/complete",
      headers: authHeader(),
      payload: { signedXdr: sampleSignedXdr() },
      remoteAddress: nextIp(),
    });
    expect(res.statusCode).toBe(200);
    expect(prisma.auditLog.create).toHaveBeenCalledTimes(1);
    const auditRow = prisma.auditLog.create.mock.calls[0][0].data;
    expect(auditRow).toMatchObject({
      userId: "user_1333",
      action: AuditAction.ANCHOR_SESSION_STATUS_CHANGED,
      entityType: "anchor_session",
      entityId: "sess_1333",
      metadata: expect.objectContaining({
        from: "incomplete",
        to: "pending_user_transfer_start",
        actorPublicKey: USER_PUB,
        externalTransactionId: "ext_1333",
      }),
    });
    expect(auditRow.correlationId).toBeTruthy();
    expect(JSON.stringify(auditRow)).not.toContain("secret-anchor-jwt-must-never-be-audited");
  });

  it("audits withdrawal status transitions on JWT callback, HMAC webhook, and trackSep24TransactionStatus", async () => {
    const wRow = {
      id: "wth_1333",
      userId: "user_1333",
      status: "processing",
      assetCode: "USDC",
      amount: "25.0000000",
      anchorTxId: "ext_w_1",
      createdAt: T0,
      updatedAt: T0,
    };
    prisma.anchorSession.findMany.mockResolvedValue([]);
    prisma.withdrawal.findUnique.mockResolvedValue(wRow);

    const token = jwt.sign(
      { sub: "ext_w_1", iss: config.ANCHOR_HOME_DOMAIN },
      SIGNING_KEY,
      { algorithm: "HS256", expiresIn: "5m" }
    );
    const jwtRes = await app.inject({
      method: "POST",
      url: "/api/sep24/callback",
      headers: { authorization: `Bearer ${token}` },
      payload: { transaction: { id: "ext_w_1", status: "completed", kind: "withdrawal" } },
      remoteAddress: nextIp(),
    });
    expect(jwtRes.statusCode).toBe(200);
    expect(
      prisma.auditLog.create.mock.calls.map(([c]: any[]) => c.data.action)
    ).toContain(AuditAction.ANCHOR_WITHDRAWAL_COMPLETED);

    vi.clearAllMocks();
    prisma.user.findMany.mockResolvedValue([{ id: "user_1333", stellarPublicKey: USER_PUB }]);
    prisma.withdrawal.findUnique.mockResolvedValue(wRow);
    prisma.withdrawal.updateMany.mockResolvedValue({ count: 1 });
    const rawBody = JSON.stringify({ id: "ext_w_1", status: "expired" });
    const hmacRes = await app.inject({
      method: "POST",
      url: "/api/webhooks/sep24",
      headers: {
        "content-type": "application/json",
        [SEP24_SIGNATURE_HEADER]: signSep24Payload(rawBody, config.ANCHOR_WEBHOOK_SECRET),
      },
      payload: rawBody,
      remoteAddress: nextIp(),
    });
    expect(hmacRes.statusCode).toBe(200);
    expect(
      prisma.auditLog.create.mock.calls.map(([c]: any[]) => c.data.action)
    ).toContain(AuditAction.ANCHOR_WITHDRAWAL_FAILED);

    vi.clearAllMocks();
    const wSession = {
      id: "sess_w_1",
      userId: "user_1333",
      kind: "withdrawal",
      assetCode: "USDC",
      status: "pending_anchor",
      externalTransactionId: "ext_w_2",
    };
    prisma.user.findMany.mockResolvedValue([{ id: "user_1333", stellarPublicKey: USER_PUB }]);
    prisma.anchorSession.findFirst.mockResolvedValue(wSession);
    prisma.anchorSession.findUnique.mockResolvedValue(wSession);
    prisma.anchorSession.updateMany.mockResolvedValue({ count: 1 });

    const tracked = await trackSep24TransactionStatus({
      externalTransactionId: "ext_w_2",
      rawStatus: "expired",
      correlationId: "job_poll_1333",
    });
    expect(tracked.changed).toBe(true);
    expect(prisma.auditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        action: AuditAction.ANCHOR_WITHDRAWAL_FAILED,
        correlationId: "job_poll_1333",
        metadata: expect.objectContaining({ actorPublicKey: USER_PUB }),
      }),
    });
  });
});
