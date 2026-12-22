/**
 * Issue #1208 — integration coverage for the SEP-24 anchor callback flow
 * against a real database, with only anchor/Horizon I/O mocked.
 *
 * `tests/integration/sep24-flows.integration.test.ts` already covers deposit
 * and withdrawal *initiation* (including the unsupported-asset and
 * unauthorized-caller rejections) against this same database. This file
 * closes the remaining gap named by the issue: `POST /sep24/callback`, the
 * anchor-authenticated push endpoint that advances a session's status, was
 * previously exercised only by unit tests with a fully mocked Prisma client
 * (tests/routes/sep24.test.ts) — never against a real, persisted session.
 *
 * Covers: a verified callback advancing a real session's status, a missing
 * bearer token, a token signed with the wrong key, and an anchor status this
 * server does not recognise (mapped to the safe "pending_anchor" fallback
 * rather than rejected) — all offline, with no live network call.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import jwt from "jsonwebtoken";
import { Keypair } from "@stellar/stellar-sdk";

/** The anchor's SEP-10 signing key, as published in its stellar.toml. */
const SIGNING_KEY = "integration-anchor-signing-key";

const anchor = vi.hoisted(() => ({ getToml: vi.fn() }));

vi.mock("../../src/services/anchor", async (importActual) => {
  const actual = await importActual<typeof import("../../src/services/anchor")>();
  return {
    ...actual,
    anchorService: { ...(actual as any).anchorService, ...anchor },
  };
});

import { buildApp } from "../../src/app";
import { prisma } from "../../src/db";
import { config } from "../../src/config";

let app: Awaited<ReturnType<typeof buildApp>>;
let userId: string;
let requestNumber = 0;

function remoteAddress(): string {
  requestNumber += 1;
  return `10.83.${Math.floor(requestNumber / 250)}.${(requestNumber % 250) + 1}`;
}

function anchorToken(
  over: Record<string, unknown> = {},
  key: string = SIGNING_KEY
): string {
  return jwt.sign(
    { sub: "anchor-tx", iss: config.ANCHOR_HOME_DOMAIN, ...over },
    key,
    { algorithm: "HS256", expiresIn: "5m" }
  );
}

function postCallback(payload: unknown, token: string | null) {
  return app.inject({
    method: "POST",
    url: "/api/v1/sep24/callback",
    remoteAddress: remoteAddress(),
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    payload: payload as any,
  });
}

async function createSession(externalTransactionId: string) {
  const session = await prisma.anchorSession.create({
    data: {
      userId,
      anchorName: "Integration Test Anchor",
      kind: "deposit",
      assetCode: "USDC",
      externalTransactionId,
      status: "incomplete",
    },
  });
  return session;
}

beforeAll(async () => {
  app = await buildApp();
  const user = await prisma.user.create({
    data: {
      stellarPublicKey: Keypair.random().publicKey(),
      displayName: "SEP-24 callback integration",
    },
    select: { id: true },
  });
  userId = user.id;
});

beforeEach(() => {
  anchor.getToml.mockResolvedValue({
    homeDomain: config.ANCHOR_HOME_DOMAIN,
    webAuthEndpoint: "https://anchor.example.test/auth",
    transferServerSep24: "https://anchor.example.test/sep24",
    signingKey: SIGNING_KEY,
    assets: [],
  });
});

afterAll(async () => {
  await app.close();
  await prisma.$disconnect();
});

describe("POST /sep24/callback against PostgreSQL (#1208)", () => {
  it("applies a verified callback and advances the real session's status", async () => {
    const session = await createSession("cb_tx_applied");

    const response = await postCallback(
      {
        transaction: {
          id: "cb_tx_applied",
          status: "pending_anchor",
          message: "Awaiting Stellar confirmation",
        },
      },
      anchorToken()
    );

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      received: true,
      status: "pending_anchor",
      matched: 1,
      updated: 1,
    });

    const persisted = await prisma.anchorSession.findUnique({
      where: { id: session.id },
    });
    expect(persisted?.status).toBe("pending_anchor");
  });

  it("rejects a callback with no bearer token and leaves the session untouched", async () => {
    const session = await createSession("cb_tx_no_token");

    const response = await postCallback(
      { transaction: { id: "cb_tx_no_token", status: "pending_anchor" } },
      null
    );

    expect(response.statusCode).toBe(401);
    const persisted = await prisma.anchorSession.findUnique({
      where: { id: session.id },
    });
    expect(persisted?.status).toBe("incomplete");
  });

  it("rejects a callback signed with the wrong key and leaves the session untouched", async () => {
    const session = await createSession("cb_tx_wrong_key");

    const response = await postCallback(
      { transaction: { id: "cb_tx_wrong_key", status: "pending_anchor" } },
      anchorToken({}, "not-the-anchors-key")
    );

    expect(response.statusCode).toBe(401);
    const persisted = await prisma.anchorSession.findUnique({
      where: { id: session.id },
    });
    expect(persisted?.status).toBe("incomplete");
  });

  it("maps an unsupported/unrecognised anchor status to the safe pending_anchor fallback instead of erroring", async () => {
    const session = await createSession("cb_tx_unsupported_status");

    const response = await postCallback(
      {
        transaction: {
          id: "cb_tx_unsupported_status",
          status: "some_future_sep24_status_this_server_has_never_seen",
        },
      },
      anchorToken()
    );

    expect(response.statusCode).toBe(200);
    expect(response.json().status).toBe("pending_anchor");

    const persisted = await prisma.anchorSession.findUnique({
      where: { id: session.id },
    });
    expect(persisted?.status).toBe("pending_anchor");
  });

  it("accepts (200, no-op) a callback for a transaction id no session tracks", async () => {
    const response = await postCallback(
      { transaction: { id: "cb_tx_unknown_to_mergepay", status: "completed" } },
      anchorToken()
    );

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ matched: 0, updated: 0 });
  });

  it("rejects a malformed callback payload missing both id and status", async () => {
    const response = await postCallback({ transaction: {} }, anchorToken());

    expect(response.statusCode).toBe(400);
  });
});
