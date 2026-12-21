import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  Account,
  BASE_FEE,
  Keypair,
  Operation,
  TransactionBuilder,
} from "@stellar/stellar-sdk";

const h = vi.hoisted(() => {
  const store = new Map<string, number>();
  const prisma: Record<string, unknown> = {
    user: {
      upsert: vi.fn(async (args: {
        where: { stellarPublicKey: string };
        create: { stellarPublicKey: string; displayName: string };
      }) => ({
        id: "user-ttl-1281",
        stellarPublicKey: args.where.stellarPublicKey,
        displayName: args.create.displayName,
        avatarUrl: null,
        createdAt: new Date(0),
      })),
    },
    auditLog: { create: vi.fn(async () => ({})) },
    refreshToken: {
      create: vi.fn(async () => ({
        token: "refresh-token-1281",
        expiresAt: new Date(Date.now() + 86_400_000),
      })),
    },
    $executeRaw: vi.fn(async (sql: { strings: string[]; values: unknown[] }) => {
      const text = sql.strings.join("?");
      if (text.includes("INSERT INTO")) {
        const [fingerprint, expiresAt] = sql.values as [string, Date];
        if (store.has(fingerprint)) return 0;
        store.set(fingerprint, expiresAt.getTime());
        return 1;
      }
      return 0;
    }),
    $queryRawUnsafe: vi.fn(async () => [{ "?column?": 1 }]),
    $transaction: vi.fn(async (arg: unknown) =>
      typeof arg === "function" ? arg(prisma) : Promise.resolve(arg)
    ),
    $disconnect: vi.fn(),
  };
  return { store, prisma };
});

vi.mock("../src/db", () => ({ prisma: h.prisma }));

vi.mock("../src/services/stellar", async (importActual) => {
  const actual = await importActual<typeof import("../src/services/stellar")>();
  return {
    ...actual,
    stellar: {
      ...actual.stellar,
      loadAccount: vi.fn(async () => ({
        exists: false,
        sequence: "0",
        balances: [],
        signers: [],
        thresholds: { low: 0, med: 0, high: 0 },
      })),
    },
  };
});

import { buildApp } from "../src/app";
import { config } from "../src/config";
import { CLOCK_SKEW_TOLERANCE_SECONDS } from "../src/lib/time-bounds";
import {
  CHALLENGE_VALIDITY_SECONDS,
  inspectChallengeTimeBounds,
  serverKeypair,
  validateChallengeTimeBounds,
} from "../src/services/sep10";

function buildSignedChallengeWithBounds(
  client: Keypair,
  bounds: { minTime: number; maxTime: number }
): string {
  const server = serverKeypair();
  const tx = new TransactionBuilder(new Account(server.publicKey(), "-1"), {
    fee: BASE_FEE,
    networkPassphrase: config.networkPassphrase,
    timebounds: bounds,
  })
    .addOperation(
      Operation.manageData({
        name: `${config.SEP10_HOME_DOMAIN} auth`,
        value: Buffer.alloc(48, 9).toString("base64"),
        source: client.publicKey(),
      })
    )
    .addOperation(
      Operation.manageData({
        name: "web_auth_domain",
        value: Buffer.from(config.WEB_AUTH_DOMAIN),
        source: server.publicKey(),
      })
    )
    .build();
  tx.sign(server, client);
  return tx.toXDR();
}

describe("SEP-10 challenge TTL validation and structured error payload (#1281)", () => {
  describe("inspectChallengeTimeBounds and custom clock-drift tolerance", () => {
    const fixedNow = new Date("2026-12-20T12:00:00.000Z");
    const nowSec = Math.floor(fixedNow.getTime() / 1000);

    it("accepts a valid window and reports remainingSeconds", () => {
      const res = inspectChallengeTimeBounds(
        { minTime: nowSec - 10, maxTime: nowSec + 120 },
        { now: fixedNow, clockSkewToleranceSeconds: 5 }
      );

      expect(res).toEqual({
        valid: true,
        serverTime: nowSec,
        minTime: nowSec - 10,
        maxTime: nowSec + 120,
        remainingSeconds: 120,
        clockSkewToleranceSeconds: 5,
        challengeValiditySeconds: CHALLENGE_VALIDITY_SECONDS,
      });
    });

    it("enforces custom 5-second clock-drift tolerance for expired challenges", () => {
      const withinDrift = inspectChallengeTimeBounds(
        { minTime: nowSec - 100, maxTime: nowSec - 4 },
        { now: fixedNow, clockSkewToleranceSeconds: 5 }
      );
      expect(withinDrift.valid).toBe(true);

      const pastDrift = inspectChallengeTimeBounds(
        { minTime: nowSec - 100, maxTime: nowSec - 5 },
        { now: fixedNow, clockSkewToleranceSeconds: 5 }
      );
      expect(pastDrift).toMatchObject({
        valid: false,
        reason: "expired",
        serverTime: nowSec,
        clockSkewToleranceSeconds: 5,
      });

      expect(() =>
        validateChallengeTimeBounds(
          { minTime: nowSec - 100, maxTime: nowSec - 5 },
          fixedNow,
          undefined,
          { clockSkewToleranceSeconds: 5 }
        )
      ).toThrow(
        expect.objectContaining({
          code: "CHALLENGE_EXPIRED",
          details: { challengeValiditySeconds: CHALLENGE_VALIDITY_SECONDS },
        })
      );
    });

    it("enforces custom 5-second clock-drift tolerance for future (not-yet-valid) challenges", () => {
      const withinDrift = inspectChallengeTimeBounds(
        { minTime: nowSec + 5, maxTime: nowSec + 120 },
        { now: fixedNow, clockSkewToleranceSeconds: 5 }
      );
      expect(withinDrift.valid).toBe(true);

      expect(() =>
        validateChallengeTimeBounds(
          { minTime: nowSec + 6, maxTime: nowSec + 120 },
          fixedNow,
          undefined,
          { clockSkewToleranceSeconds: 5 }
        )
      ).toThrow(
        expect.objectContaining({
          code: "CHALLENGE_NOT_YET_VALID",
          details: expect.objectContaining({
            challengeValiditySeconds: CHALLENGE_VALIDITY_SECONDS,
            clockSkewToleranceSeconds: 5,
            serverTime: nowSec,
            minTime: nowSec + 6,
            maxTime: nowSec + 120,
          }),
        })
      );
    });

    it("rejects inverted or unbounded time bounds with INVALID_CHALLENGE", () => {
      expect(() =>
        validateChallengeTimeBounds({ minTime: nowSec + 10, maxTime: nowSec }, fixedNow)
      ).toThrow(expect.objectContaining({ code: "INVALID_CHALLENGE" }));

      expect(() =>
        validateChallengeTimeBounds({ minTime: nowSec, maxTime: 0 }, fixedNow)
      ).toThrow(expect.objectContaining({ code: "INVALID_CHALLENGE" }));
    });
  });

  describe("Fastify HTTP structured error responses on POST /auth/verify", () => {
    let app: Awaited<ReturnType<typeof buildApp>>;

    beforeEach(async () => {
      vi.clearAllMocks();
      h.store.clear();
      if (!app) app = await buildApp();
    });

    it("returns structured error payload for an expired challenge without leaking XDR or secrets", async () => {
      const client = Keypair.random();
      const nowSec = Math.floor(Date.now() / 1000);
      const minTime = nowSec - CHALLENGE_VALIDITY_SECONDS - CLOCK_SKEW_TOLERANCE_SECONDS - 60;
      const maxTime = nowSec - CLOCK_SKEW_TOLERANCE_SECONDS - 10;
      const signedXdr = buildSignedChallengeWithBounds(client, { minTime, maxTime });

      const res = await app.inject({
        method: "POST",
        url: "/auth/verify",
        payload: { transaction: signedXdr },
      });

      expect(res.statusCode).toBe(401);
      const body = res.json();
      expect(body.code ?? body.error?.code).toBe("CHALLENGE_EXPIRED");
      const details = body.details ?? body.error?.details;
      expect(details).toEqual({
        challengeValiditySeconds: CHALLENGE_VALIDITY_SECONDS,
      });
      expect(res.body).not.toContain(signedXdr);
      expect(res.body).not.toContain(client.secret());
    });

    it("returns structured TTL diagnostics for a future challenge on POST /auth/verify", async () => {
      const client = Keypair.random();
      const nowSec = Math.floor(Date.now() / 1000);
      const minTime = nowSec + CLOCK_SKEW_TOLERANCE_SECONDS + 120;
      const maxTime = minTime + CHALLENGE_VALIDITY_SECONDS;
      const signedXdr = buildSignedChallengeWithBounds(client, { minTime, maxTime });

      const res = await app.inject({
        method: "POST",
        url: "/auth/verify",
        payload: { transaction: signedXdr },
      });

      expect(res.statusCode).toBe(401);
      const body = res.json();
      expect(body.code ?? body.error?.code).toBe("CHALLENGE_NOT_YET_VALID");
      const details = body.details ?? body.error?.details;
      expect(details).toMatchObject({
        challengeValiditySeconds: CHALLENGE_VALIDITY_SECONDS,
        clockSkewToleranceSeconds: CLOCK_SKEW_TOLERANCE_SECONDS,
        minTime,
        maxTime,
      });
      expect(typeof details.serverTime).toBe("number");
    });

    it("returns structured TTL diagnostics for an over-long challenge window", async () => {
      const client = Keypair.random();
      const nowSec = Math.floor(Date.now() / 1000);
      const minTime = nowSec - 5;
      const maxTime = minTime + CHALLENGE_VALIDITY_SECONDS + CLOCK_SKEW_TOLERANCE_SECONDS + 120;
      const signedXdr = buildSignedChallengeWithBounds(client, { minTime, maxTime });

      const res = await app.inject({
        method: "POST",
        url: "/auth/verify",
        payload: { transaction: signedXdr },
      });

      expect(res.statusCode).toBe(401);
      const body = res.json();
      expect(body.code ?? body.error?.code).toBe("CHALLENGE_WINDOW_TOO_LONG");
      const details = body.details ?? body.error?.details;
      expect(details).toMatchObject({
        challengeValiditySeconds: CHALLENGE_VALIDITY_SECONDS,
        clockSkewToleranceSeconds: CLOCK_SKEW_TOLERANCE_SECONDS,
        minTime,
        maxTime,
      });
    });
  });
});
