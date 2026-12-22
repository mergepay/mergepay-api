import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

let currentSettlementState: Record<string, any> | null = null;
let currentAnchorState: Record<string, any> | null = null;

const h = vi.hoisted(() => {
  let updateManyCount = 1;
  const settlement = {
    findMany: vi.fn(),
    findUnique: vi.fn(() => currentSettlementState),
    findUniqueOrThrow: vi.fn(() => currentSettlementState),
    update: vi.fn(async ({ data }: any) => {
      if (currentSettlementState) {
        currentSettlementState = { ...currentSettlementState, ...data };
      }
      return currentSettlementState;
    }),
    updateMany: vi.fn(async ({ where, data }: any) => {
      // Simulate a conditional update against the live row: the where clause
      // must actually match, so lease claims in these tests are only won when
      // status, retryCount, and the lease columns line up. This is what lets
      // the concurrency test mean something — a stale claim (a second worker
      // claiming on an old retryCount, or a row with a live lease) loses.
      const row = currentSettlementState;
      if (!row) {
        updateManyCount = 0;
        return { count: 0 };
      }
      if (where.status?.in && !where.status.in.includes(row.status)) {
        updateManyCount = 0;
        return { count: 0 };
      }
      if (where.retryCount !== undefined && where.retryCount !== row.retryCount) {
        updateManyCount = 0;
        return { count: 0 };
      }
      if (where.AND && !where.AND.every((clause: any) => clauseMatches(row, clause))) {
        updateManyCount = 0;
        return { count: 0 };
      }
      updateManyCount = 1;
      currentSettlementState = { ...row, ...data };
      return { count: 1 };
    }),
    getUpdateManyCount: () => updateManyCount,
  };
  const anchorSession = {
    findMany: vi.fn(),
    findUnique: vi.fn(),
    update: vi.fn(async () => undefined),
    updateMany: vi.fn(async () => ({ count: 1 })),
  };
  const expenseShare = {
    update: vi.fn(),
  };
  const auditLog = { create: vi.fn() };
  const statusHistory = {
    findFirst: vi.fn(),
    create: vi.fn(),
  };
  // Only findMany is needed: startWorker runs a full cycle, which now also
  // includes processPendingTreasuryMultisig (#1176); an empty result keeps
  // that task a no-op for tests that otherwise have nothing to do with it.
  const treasuryProposal = { findMany: vi.fn(async () => []) };
  const prisma: any = {
    settlement,
    anchorSession,
    expenseShare,
    auditLog,
    statusHistory,
    treasuryProposal,
    $executeRaw: vi.fn(async () => 1),
    $transaction: vi.fn(async (arg: any) =>
      typeof arg === "function" ? arg(prisma) : Promise.all(arg)
    ),
    $disconnect: vi.fn(),
  };

  return {
    prisma,
    submitPayment: vi.fn(),
    getTransaction: vi.fn(),
    hashOf: vi.fn(),
    reconcileSingleSettlement: vi.fn(),
    verifyTransactionMemo: vi.fn(),
    getTransactionPayments: vi.fn(),
    verifyPaymentOperation: vi.fn(),
    audit: vi.fn(),
    logger: (() => {
      const logger: any = {
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
        debug: vi.fn(),
      };
      logger.child = vi.fn(() => logger);
      return logger;
    })(),
  };
});

// Capture pino output so batch summary logs can be asserted on; every module
// that constructs a logger at load time shares this instance.
vi.mock("pino", () => ({ default: vi.fn(() => h.logger) }));

vi.mock("../src/db", () => ({ prisma: h.prisma }));
vi.mock("../src/services/stellar", () => ({
  stellar: {
    loadAccount: vi.fn(),
    buildPayment: vi.fn(),
    submitPayment: h.submitPayment,
    getTransaction: h.getTransaction,
    hashOf: h.hashOf,
  },
}));
vi.mock("../src/services/audit", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/services/audit")>();
  return { ...actual, audit: h.audit };
});
vi.mock("../src/services/horizonService", () => ({
  verifyTransactionMemo: h.verifyTransactionMemo,
  getTransactionPayments: h.getTransactionPayments,
  verifyPaymentOperation: h.verifyPaymentOperation,
}));
// The real reconciliation service runs so the worker's outcome aggregation and
// lease flow are exercised end to end; only the Horizon boundary it owns is
// mocked here (getTransaction etc. are already mocked above).
vi.mock("../src/services/settlement-reconciliation", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/services/settlement-reconciliation")>();
  return { ...actual, reconcileSingleSettlement: h.reconcileSingleSettlement };
});
vi.mock("../src/worker/reconciliation", () => ({
  runReconciliation: vi.fn(),
  startReconciliation: vi.fn(() => () => {}),
}));
vi.mock("../src/services/anchor", () => ({
  anchorService: {
    getToml: vi.fn(),
    getTransactionStatus: vi.fn(),
    pollTransaction: vi.fn(),
  },
  mapAnchorStatus: vi.fn((status: string) => status),
  TERMINAL_ANCHOR_STATUSES: new Set([
    "completed",
    "error",
    "refunded",
    "expired",
    "no_market",
    "too_small",
    "too_large",
  ]),
  AUDITABLE_ANCHOR_STATUSES: new Set([
    "completed",
    "error",
    "refunded",
    "expired",
    "no_market",
    "too_small",
    "too_large",
  ]),
}));

import {
  processSubmittedSettlements,
  reconcileAnchors,
  reconcilePendingSettlements,
  recoverStaleSettlements,
  setDelayFn,
  SETTLEMENT_MAX_RETRIES,
  startWorker,
} from "../src/worker/index";
import { startReconciliation } from "../src/worker/reconciliation";
import { RECONCILIATION_MAX_RETRIES } from "../src/services/settlement-reconciliation";
import { anchorService } from "../src/services/anchor";
import { TimeoutError } from "../src/services/timeout";
import { AppError } from "../src/errors";

/**
 * Evaluate one Prisma `AND` clause ({ OR: [...] } shape used by the lease
 * claim/recovery queries) against the simulated row state.
 */
function clauseMatches(row: Record<string, any>, clause: any): boolean {
  if (!clause?.OR) return true;
  return clause.OR.some((branch: any) => {
    for (const [key, condition] of Object.entries(branch)) {
      const value = row[key];
      if (condition !== null && typeof condition === "object" && condition !== null) {
        const op = condition as Record<string, any>;
        if ("lte" in op && !(value !== null && value !== undefined && value <= op.lte)) return false;
        if ("lt" in op && !(value !== null && value !== undefined && value < op.lt)) return false;
      } else if ((value ?? null) !== (condition ?? null)) {
        // `?? null`: fixtures omit NULL-able columns (leaseExpiresAt,
        // nextAttemptAt, ...) that a real Prisma row reports as null. A claim
        // requiring `leaseExpiresAt: null` must match such a row — that is the
        // normal first-claim path — while a live lease (a real Date) still
        // blocks it.
        return false;
      }
    }
    return true;
  });
}

function mockAnchorService() {
  const anchorServiceMock = vi.mocked(anchorService);
  anchorServiceMock.getToml.mockResolvedValue({
    homeDomain: "anchor.test",
    webAuthEndpoint: "https://anchor.test/auth",
    transferServerSep24: "https://anchor.test/sep24",
    signingKey: "GSIGN",
    assets: [{ code: "USDC", issuer: null }],
  });
  return { anchorServiceMock };
}

function makePollResult(rawStatus: string): ReturnType<typeof import("../src/services/anchor").anchorService.pollTransaction> {
  const terminal = new Set([
    "completed", "error", "refunded", "expired",
    "no_market", "too_small", "too_large",
  ]);
  const status = terminal.has(rawStatus)
    ? rawStatus
    : rawStatus === "incomplete"
      ? "incomplete"
      : rawStatus.startsWith("pending_")
        ? rawStatus
        : "pending_anchor";

  return Promise.resolve({
    rawStatus,
    status,
    message: `SEP-24 status: ${rawStatus} → ${status}`,
    isError: false,
    transaction: { id: "ext_1", status: rawStatus },
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  currentSettlementState = null;
  currentAnchorState = null;
});

// ---------------------------------------------------------------------------
// reconcileAnchors — SEP-24 anchor reconciliation
// ---------------------------------------------------------------------------

describe("reconcileAnchors", () => {
  const baseSession = {
    id: "as_1",
    userId: "user_1",
    anchorName: "Test Anchor",
    kind: "deposit",
    assetCode: "USDC",
    interactiveUrl: "https://anchor.test/interactive",
    externalTransactionId: "ext_1",
    anchorToken: "tok_abc",
    status: "pending_anchor",
    retryCount: 0,
    failureReason: null,
    nextRetryAt: null,
    lastPolledAt: null,
    createdAt: new Date("2026-07-25T00:00:00.000Z"),
    updatedAt: new Date("2026-07-25T00:00:00.000Z"),
  };

  beforeEach(() => {
    h.prisma.anchorSession.update.mockReset();
    h.prisma.anchorSession.updateMany.mockReset();
    h.prisma.anchorSession.findUnique.mockReset();
    h.prisma.anchorSession.update.mockResolvedValue({});
    h.prisma.anchorSession.updateMany.mockResolvedValue({ count: 1 });
    h.prisma.anchorSession.findUnique.mockResolvedValue(baseSession);
  });

  it("discovers pending sessions and polls them", async () => {
    h.prisma.anchorSession.findMany.mockResolvedValue([baseSession]);
    const { anchorServiceMock } = mockAnchorService();
    anchorServiceMock.pollTransaction.mockResolvedValue(makePollResult("completed"));

    await reconcileAnchors();

    // Status advancement uses a conditional updateMany guarded on the status
    // this worker observed, so a stale writer can never land a regression.
    expect(h.prisma.anchorSession.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "as_1", status: "pending_anchor" },
        data: expect.objectContaining({
          status: "completed",
          lastPolledAt: expect.any(Date),
          failureReason: null,
          retryCount: 0,
          errorCategory: null,
          nextAttemptAt: null,
        }),
      })
    );
    expect(h.audit).toHaveBeenCalledWith(
      expect.objectContaining({ action: "anchor.session.completed", entityId: "as_1" })
    );
  });

  it("handles empty session list gracefully", async () => {
    h.prisma.anchorSession.findMany.mockResolvedValue([]);
    const { anchorServiceMock } = mockAnchorService();

    await reconcileAnchors();

    expect(anchorServiceMock.getToml).not.toHaveBeenCalled();
    expect(anchorServiceMock.pollTransaction).not.toHaveBeenCalled();
  });
});

describe("processSubmittedSettlements", () => {
  const baseSettlement = {
    id: "settle_1",
    shortCode: "ABC123",
    fromUserId: "user_1",
    toUserId: "user_2",
    amount: "10.00",
    assetCode: "USDC",
    assetIssuer: null,
    transactionXdr: "signed-xdr",
    expenseShareId: null,
    retryCount: 0,
    status: "submitted",
    failureReason: null,
    submittedAt: null,
    confirmedAt: null,
    createdAt: new Date(),
    from: { stellarPublicKey: "GFROM" },
    to: { stellarPublicKey: "GTO" },
  };

  function setupSettlement(over: Record<string, any> = {}) {
    const s = { ...baseSettlement, ...over };
    currentSettlementState = { ...s };
    h.prisma.settlement.findMany.mockResolvedValue([s]);
    // Default mocks for horizon verification
    h.verifyTransactionMemo.mockReturnValue(null);
    h.getTransactionPayments.mockResolvedValue([
      {
        id: "op_1",
        type: "payment",
        to: "GTO",
        asset_type: "credit_alphanum4",
        asset_code: "USDC",
        asset_issuer: null,
        amount: "10.00",
      },
    ]);
    h.verifyPaymentOperation.mockReturnValue(null);
    return s;
  }

  it("confirms a submitted settlement via submit + Horizon verification", async () => {
    setupSettlement({ status: "submitted" });
    h.submitPayment.mockResolvedValue("hash_123");
    h.getTransaction.mockResolvedValue({ successful: true });

    const promise = processSubmittedSettlements();
    await vi.runAllTimersAsync();
    await promise;

    // The full intent (not just the bare XDR) is passed through so
    // submitPayment's own validatePaymentTx call re-validates it before
    // submission — see "passes the settlement's own recorded intent..." below.
    expect(h.submitPayment).toHaveBeenCalledWith(
      "signed-xdr",
      expect.objectContaining({ sourcePublicKey: "GFROM", destination: "GTO" })
    );
    expect(h.getTransaction).toHaveBeenCalledWith("hash_123");

    expect(currentSettlementState?.status).toBe("confirmed");
    expect(currentSettlementState?.stellarTxHash).toBe("hash_123");
    expect(currentSettlementState?.confirmedAt).toBeInstanceOf(Date);

    // applySettlementTransition writes its audit record via auditTx
    // (atomic with the status change), not the fire-and-forget audit()
    // helper, so the real auditLog.create call is what to assert on.
    expect(h.prisma.auditLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          action: "settlement.status_changed",
          entityId: "settle_1",
          metadata: expect.objectContaining({ to: "confirmed" }),
        }),
      })
    );
  });

  it("transitions through verifying state before confirming", async () => {
    setupSettlement({ status: "submitted" });
    h.submitPayment.mockResolvedValue("hash_123");
    h.getTransaction.mockResolvedValue({ successful: true });

    const promise = processSubmittedSettlements();
    await vi.runAllTimersAsync();
    await promise;

    expect(currentSettlementState?.status).toBe("confirmed");
    const updateManyCalls = h.prisma.settlement.updateMany.mock.calls;
    const statuses = updateManyCalls.map((c: any[]) => c[0].data?.status);
    expect(statuses).toContain("verifying");
    expect(statuses).toContain("confirmed");
    expect(statuses.indexOf("verifying")).toBeLessThan(statuses.indexOf("confirmed"));
  });

  it("marks as failed when Horizon reports unsuccessful transaction", async () => {
    setupSettlement({ status: "submitted" });
    h.submitPayment.mockResolvedValue("hash_bad");
    h.getTransaction.mockResolvedValue({ successful: false });

    const promise = processSubmittedSettlements();
    await vi.runAllTimersAsync();
    await promise;

    expect(currentSettlementState?.status).toBe("failed");
    expect(currentSettlementState?.failureReason).toBeTruthy();
    // A transaction the network applied and that failed there is a ledger
    // rejection, not a validation or funding problem.
    expect(currentSettlementState?.failureCategory).toBe("ledger_rejected");
  });

  it("records an expired signing window as its own failure category", async () => {
    setupSettlement({
      status: "submitted",
      expiresAt: new Date(Date.now() - 60_000),
    });

    const promise = processSubmittedSettlements();
    await vi.runAllTimersAsync();
    await promise;

    expect(currentSettlementState?.status).toBe("failed");
    expect(currentSettlementState?.failureCategory).toBe("expired");
    // An expired envelope must never reach Horizon.
    expect(h.submitPayment).not.toHaveBeenCalled();
  });

  it("records a settlement with no signed envelope as a validation failure", async () => {
    setupSettlement({ status: "submitted", transactionXdr: null });

    const promise = processSubmittedSettlements();
    await vi.runAllTimersAsync();
    await promise;

    expect(currentSettlementState?.status).toBe("failed");
    expect(currentSettlementState?.failureCategory).toBe("validation");
  });

  it("classifies a permanent submission error from the error itself", async () => {
    setupSettlement({ status: "submitted" });
    h.submitPayment.mockRejectedValue(
      new Error("Stellar rejected the transaction: op_underfunded")
    );

    const promise = processSubmittedSettlements();
    await vi.runAllTimersAsync();
    await promise;

    expect(currentSettlementState?.status).toBe("failed");
    // op_underfunded is a funding problem even though the message also reads
    // as a rejection — the payer's remedy is to add funds.
    expect(currentSettlementState?.failureCategory).toBe("insufficient_funds");
  });

  it("keeps a failed settlement failed across a worker restart", async () => {
    // A terminal failure is durable state, not process memory: a restarted
    // worker must not pick the row back up and report it as pending.
    setupSettlement({ status: "submitted" });
    h.submitPayment.mockRejectedValue(
      new Error("Stellar rejected the transaction: tx_bad_seq")
    );

    const first = processSubmittedSettlements();
    await vi.runAllTimersAsync();
    await first;

    expect(currentSettlementState?.status).toBe("failed");
    const recordedCategory = currentSettlementState?.failureCategory;
    expect(recordedCategory).toBe("ledger_rejected");

    // Restart: the worker queries only submittable statuses, so a failed row
    // is not returned at all and its recorded failure stands.
    h.prisma.settlement.findMany.mockResolvedValue([]);
    h.submitPayment.mockClear();

    const second = processSubmittedSettlements();
    await vi.runAllTimersAsync();
    await second;

    expect(h.submitPayment).not.toHaveBeenCalled();
    expect(currentSettlementState?.status).toBe("failed");
    expect(currentSettlementState?.failureCategory).toBe(recordedCategory);
  });

  it("marks as needs_review when Horizon verification times out", async () => {
    setupSettlement({ status: "submitted" });
    h.submitPayment.mockResolvedValue("hash_orphan");
    h.getTransaction.mockResolvedValue(null);

    const promise = processSubmittedSettlements();
    await vi.runAllTimersAsync();
    await promise;

    expect(currentSettlementState?.status).toBe("needs_review");
  });

  it("recovers a verifying settlement on worker restart", async () => {
    // A settlement left in "verifying" (e.g. the worker process was killed
    // after submission but before Horizon confirmation completed) must be
    // picked up again on the next cycle rather than sitting stuck forever.
    setupSettlement({ status: "verifying", retryCount: 1 });
    h.submitPayment.mockResolvedValue("hash_recovered");
    // The envelope itself is not on the ledger (the restart pre-check finds
    // nothing), but the hash the resubmission returns verifies as applied.
    h.hashOf.mockReturnValue("hash_envelope");
    h.getTransaction.mockImplementation(async (hash: string) =>
      hash === "hash_envelope" ? null : { successful: true }
    );

    const promise = processSubmittedSettlements();
    await vi.runAllTimersAsync();
    await promise;

    expect(h.submitPayment).toHaveBeenCalledWith(
      "signed-xdr",
      expect.objectContaining({
        sourcePublicKey: "GFROM",
        destination: "GTO",
        asset: { code: "USDC", issuer: null },
        amount: "10.00",
        memoCode: "ABC123",
      })
    );
    expect(currentSettlementState?.status).toBe("confirmed");
    expect(currentSettlementState?.stellarTxHash).toBe("hash_recovered");
    expect(h.prisma.auditLog.create).toHaveBeenCalled();
  });

  it("retries transient failures before confirming", async () => {
    setupSettlement({ status: "submitted" });
    h.submitPayment
      .mockRejectedValueOnce(new Error("timeout"))
      .mockRejectedValueOnce(new Error("connection reset"))
      .mockResolvedValueOnce("hash_456");
    // Both failed attempts lost their response, so the worker checks the
    // ledger by envelope hash; nothing is there, so they retry as transient.
    h.hashOf.mockReturnValue("hash_retry");
    h.getTransaction
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null)
      .mockResolvedValue({ successful: true });

    // Use fake timers to control delay
    const delays: number[] = [];
    setDelayFn((ms: number) => {
      delays.push(ms);
      return Promise.resolve();
    });

    const promise = processSubmittedSettlements();
    await vi.runAllTimersAsync();
    await promise;

    expect(h.submitPayment).toHaveBeenCalledTimes(3);
    // Verify exponential backoff (should increase)
    expect(delays[1]).toBeGreaterThan(delays[0]);
    expect(currentSettlementState?.status).toBe("confirmed");
    expect(currentSettlementState?.stellarTxHash).toBe("hash_456");
  });

  it("marks as failed when all retries are exhausted", async () => {
    setupSettlement({ status: "submitted" });
    h.submitPayment.mockRejectedValue(new Error("timeout"));
    h.hashOf.mockReturnValue("hash_exhausted");
    h.getTransaction.mockResolvedValue(null);

    setDelayFn(() => Promise.resolve());

    const promise = processSubmittedSettlements();
    await vi.runAllTimersAsync();
    await promise;

    expect(h.submitPayment).toHaveBeenCalledTimes(SETTLEMENT_MAX_RETRIES);
    // The final update should mark it as failed with permanent category (retries exhausted)
    expect(h.prisma.settlement.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: "settle_1" }),
        data: expect.objectContaining({
          status: "failed",
          failureReason: expect.any(String),
          errorCategory: "permanent", // Retries exhausted = permanent failure
          nextAttemptAt: null,
          // Exhaustion is a dead letter, persisted rather than only logged.
          deadLetteredAt: expect.any(Date),
        }),
      })
    );
    expect(currentSettlementState?.deadLetteredAt).toBeInstanceOf(Date);
  });

  it("dead-letters a job whose retry budget was already spent before pickup", async () => {
    // A crash can land between recording the final attempt and learning its
    // outcome. The row is still "submitted" with retryCount === maxAttempts;
    // the worker must pick it up and dead-letter it rather than leave a job
    // that no future cycle will ever select.
    setupSettlement({
      status: "submitted",
      retryCount: SETTLEMENT_MAX_RETRIES,
      failureReason: "Horizon submit timed out",
    });

    await processSubmittedSettlements();

    expect(h.submitPayment).not.toHaveBeenCalled();
    expect(currentSettlementState?.status).toBe("failed");
    expect(currentSettlementState?.errorCategory).toBe("permanent");
    expect(currentSettlementState?.nextAttemptAt).toBeNull();
    expect(currentSettlementState?.deadLetteredAt).toBeInstanceOf(Date);
    // The last observed failure is preserved in the dead-letter reason.
    expect(currentSettlementState?.failureReason).toContain("Retry budget exhausted");
    expect(currentSettlementState?.failureReason).toContain("timed out");
    expect(currentSettlementState?.failureCategory).toBe("upstream");
  });

  it("persists each transient retry before dead-lettering at the cap", async () => {
    // End-to-end scheduling: every transient network failure records the
    // attempt, its category, and the next eligible time, then the final attempt
    // leaves a durable dead-letter marker.
    setupSettlement({ status: "submitted" });
    h.submitPayment.mockRejectedValue(new Error("Horizon connection reset"));
    h.hashOf.mockReturnValue("hash_dead");
    h.getTransaction.mockResolvedValue(null);

    const delays: number[] = [];
    setDelayFn((ms: number) => {
      delays.push(ms);
      return Promise.resolve();
    });

    await processSubmittedSettlements();

    const retryUpdates = h.prisma.settlement.update.mock.calls
      .map((call: any[]) => call[0].data)
      .filter(
        (data: any) =>
          data?.retryCount !== undefined &&
          data?.nextAttemptAt instanceof Date
      );
    expect(retryUpdates).toHaveLength(SETTLEMENT_MAX_RETRIES - 1);
    for (const data of retryUpdates) {
      expect(data.errorCategory).toBe("transient");
      expect(data.nextAttemptAt.getTime()).toBeGreaterThan(Date.now() - 1000);
    }
    // Exponential backoff with jitter means each delay is positive and the
    // second is larger than the first; the final attempt is not rescheduled.
    expect(delays).toHaveLength(SETTLEMENT_MAX_RETRIES - 1);
    expect(delays[0]).toBeGreaterThan(0);
    expect(delays[1]).toBeGreaterThan(delays[0]);

    expect(currentSettlementState?.status).toBe("failed");
    expect(currentSettlementState?.deadLetteredAt).toBeInstanceOf(Date);
    expect(currentSettlementState?.failureReason).toContain("retries exhausted");
  });

  it("marks as failed immediately on non-transient error without retrying", async () => {
    setupSettlement({ status: "submitted" });
    h.submitPayment.mockRejectedValue(new Error("invalid signature"));

    setDelayFn(() => Promise.resolve());

    await processSubmittedSettlements();

    expect(h.submitPayment).toHaveBeenCalledTimes(1);
    expect(currentSettlementState?.status).toBe("failed");
  });

  it("does not resubmit when the submission response was lost but the transaction already applied", async () => {
    // A timeout means we never learned the outcome. The worker must check
    // Horizon by the envelope's deterministic hash and find the payment
    // already on the ledger — resubmitting would be a double payment.
    setupSettlement({ status: "submitted" });
    h.submitPayment.mockRejectedValue(new TimeoutError("Horizon.submit", 30000));
    h.hashOf.mockReturnValue("hash_lost");
    h.getTransaction.mockResolvedValue({ successful: true });

    await processSubmittedSettlements();

    expect(h.submitPayment).toHaveBeenCalledTimes(1);
    expect(h.getTransaction).toHaveBeenCalledWith("hash_lost");
    expect(currentSettlementState?.status).toBe("confirmed");
    expect(currentSettlementState?.stellarTxHash).toBe("hash_lost");
  });

  it("fails permanently when a lost submission's transaction failed on the ledger", async () => {
    setupSettlement({ status: "submitted" });
    h.submitPayment.mockRejectedValue(new TimeoutError("Horizon.submit", 30000));
    h.hashOf.mockReturnValue("hash_failed");
    h.getTransaction.mockResolvedValue({ successful: false });

    await processSubmittedSettlements();

    expect(h.submitPayment).toHaveBeenCalledTimes(1);
    expect(currentSettlementState?.status).toBe("failed");
    expect(currentSettlementState?.failureReason).toContain("hash_failed");
  });

  it("retries as transient when the ledger has no record of a lost submission", async () => {
    // Horizon has no record of the envelope, so nothing applied and the
    // failure is safe to retry rather than handed to a human.
    setupSettlement({ status: "submitted" });
    h.submitPayment
      .mockRejectedValueOnce(new TimeoutError("Horizon.submit", 30000))
      .mockResolvedValueOnce("hash_retried");
    h.hashOf.mockReturnValue("hash_unknown");
    h.getTransaction
      .mockResolvedValueOnce(null) // alreadyApplied: not on the ledger
      .mockResolvedValueOnce({ successful: true }); // confirmation poll
    setDelayFn(() => Promise.resolve());

    const promise = processSubmittedSettlements();
    await vi.runAllTimersAsync();
    await promise;

    expect(h.submitPayment).toHaveBeenCalledTimes(2);
    expect(currentSettlementState?.status).toBe("confirmed");
    expect(currentSettlementState?.stellarTxHash).toBe("hash_retried");
  });

  it("persists nextAttemptAt, retryCount, and errorCategory when scheduling a retry", async () => {
    setupSettlement({ status: "submitted" });
    h.submitPayment
      .mockRejectedValueOnce(new TimeoutError("Horizon.submit", 30000))
      .mockResolvedValueOnce("hash_ok");
    h.hashOf.mockReturnValue("hash_none");
    h.getTransaction
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ successful: true });
    setDelayFn(() => Promise.resolve());

    const promise = processSubmittedSettlements();
    await vi.runAllTimersAsync();
    await promise;

    const retryUpdate = h.prisma.settlement.update.mock.calls.find(
      (call: any[]) =>
        call[0].data?.nextAttemptAt && call[0].data?.retryCount === 1
    );
    expect(retryUpdate).toBeTruthy();
    expect(retryUpdate![0].data.errorCategory).toBe("transient");
    expect(retryUpdate![0].data.nextAttemptAt).toBeInstanceOf(Date);
    expect((retryUpdate![0].data.nextAttemptAt as Date).getTime()).toBeGreaterThan(
      Date.now() - 1000
    );
    expect(currentSettlementState?.status).toBe("confirmed");
  });

  it("does not resubmit a restarted job whose envelope already applied (#1082)", async () => {
    // The previous worker crashed after Horizon accepted the envelope but
    // before the outcome was recorded; the pre-submit hash lookup finds it.
    setupSettlement({ status: "submitted", retryCount: 1 });
    h.hashOf.mockReturnValue("hash_envelope");
    h.getTransaction.mockResolvedValue({ successful: true });

    const promise = processSubmittedSettlements();
    await vi.runAllTimersAsync();
    await promise;

    expect(h.submitPayment).not.toHaveBeenCalled();
    expect(currentSettlementState?.status).toBe("confirmed");
    expect(currentSettlementState?.stellarTxHash).toBe("hash_envelope");
  });

  it("fails a restarted job whose envelope already failed on the ledger (#1082)", async () => {
    setupSettlement({ status: "submitted", retryCount: 1 });
    h.hashOf.mockReturnValue("hash_envelope");
    h.getTransaction.mockResolvedValue({ successful: false });

    const promise = processSubmittedSettlements();
    await vi.runAllTimersAsync();
    await promise;

    expect(h.submitPayment).not.toHaveBeenCalled();
    expect(currentSettlementState?.status).toBe("failed");
  });

  it("resumes from the persisted retry count after a restart", async () => {
    // A worker restarted after one failed attempt must continue at attempt 2
    // from the persisted retryCount, not reset the budget to 1.
    setupSettlement({ status: "submitted", retryCount: 1 });
    h.submitPayment.mockResolvedValue("hash_after_restart");
    // The envelope itself is not on the ledger (the restart pre-check finds
    // nothing), but the hash the resubmission returns verifies as applied.
    h.hashOf.mockReturnValue("hash_envelope");
    h.getTransaction.mockImplementation(async (hash: string) =>
      hash === "hash_envelope" ? null : { successful: true }
    );

    const promise = processSubmittedSettlements();
    await vi.runAllTimersAsync();
    await promise;

    expect(h.submitPayment).toHaveBeenCalledTimes(1);
    expect(currentSettlementState?.status).toBe("confirmed");
    const attemptUpdate = h.prisma.settlement.update.mock.calls.find(
      (call: any[]) => call[0].data?.retryCount === 2
    );
    expect(attemptUpdate).toBeTruthy();
  });

  it("stores a sanitized failure reason on terminal failure", async () => {
    setupSettlement({ status: "submitted" });
    h.submitPayment.mockRejectedValue(
      new Error("op_underfunded: secret=hunter2 xdr=AAAAAgAAAABlongenvelope")
    );
    setDelayFn(() => Promise.resolve());

    await processSubmittedSettlements();

    expect(currentSettlementState?.status).toBe("failed");
    expect(currentSettlementState?.failureReason).not.toMatch(/hunter2/);
    expect(currentSettlementState?.failureReason).not.toMatch(/AAAAAgAAAAB/);
    expect(currentSettlementState?.failureReason).toContain("[redacted]");
  });

  it("leaves no dangling timers after retry scheduling completes", async () => {
    // Retry delays are awaited inline and the only worker timer is the single
    // cycle timer in startWorker; a fully processed job must leave nothing
    // scheduled behind it.
    setupSettlement({ status: "submitted" });
    h.submitPayment.mockRejectedValue(new Error("service unavailable"));
    setDelayFn(() => Promise.resolve());

    await processSubmittedSettlements();

    expect(h.submitPayment).toHaveBeenCalledTimes(SETTLEMENT_MAX_RETRIES);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("passes the settlement's own recorded intent to submitPayment so it is re-validated before submission", async () => {
    const settlement = {
      id: "settle_5",
      shortCode: "INTENT1",
      fromUserId: "user_1",
      toUserId: "user_2",
      amount: "42.5000000",
      assetCode: "USDC",
      assetIssuer: "GISSUERAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
      transactionXdr: "signed-xdr-5",
      expenseShareId: null,
      retryCount: 0,
      status: "submitted",
      createdAt: new Date(),
      from: { stellarPublicKey: "GFROMAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" },
      to: { stellarPublicKey: "GTOAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" },
    };

    currentSettlementState = { ...settlement };
    h.prisma.settlement.findMany.mockResolvedValue([settlement]);
    h.submitPayment.mockResolvedValue("hash_intent");
    h.getTransaction.mockResolvedValue({ successful: true });

    const promise = processSubmittedSettlements();
    await vi.runAllTimersAsync();
    await promise;

    // Every field a malicious or buggy client-signed XDR could diverge on —
    // asset issuer included — is passed through so submitPayment's own
    // validatePaymentTx call actually catches a mismatch, rather than
    // blindly relaying whatever was persisted at confirm time.
    expect(h.submitPayment).toHaveBeenCalledWith("signed-xdr-5", {
      sourcePublicKey: "GFROMAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
      destination: "GTOAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
      asset: { code: "USDC", issuer: "GISSUERAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" },
      amount: "42.5000000",
      memoCode: "INTENT1",
      expiresAt: null,
      resource: "settlement",
    });
  });

  it("treats an XDR intent mismatch as permanent and does not retry", async () => {
    const settlement = {
      id: "settle_6",
      shortCode: "MISMATCH1",
      fromUserId: "user_1",
      toUserId: "user_2",
      amount: "5.00",
      assetCode: "USDC",
      assetIssuer: null,
      transactionXdr: "signed-xdr-6",
      expenseShareId: null,
      retryCount: 0,
      status: "submitted",
      createdAt: new Date(),
      from: { stellarPublicKey: "GFROMAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" },
      to: { stellarPublicKey: "GTOAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" },
    };

    currentSettlementState = { ...settlement };
    h.prisma.settlement.findMany.mockResolvedValue([settlement]);
    // Simulate validatePaymentTx rejecting the stored XDR — a controlled
    // AppError, exactly like the real service throws.
    h.submitPayment.mockRejectedValue(new AppError(400, "XDR_MISMATCH", "Payment destination does not match"));

    const promise = processSubmittedSettlements();
    await vi.runAllTimersAsync();
    await promise;

    // A rejected AppError (4xx, not 429) is classified as permanent by
    // classifySettlementError, so the worker must not burn retries on an
    // XDR that will never become valid.
    expect(h.submitPayment).toHaveBeenCalledTimes(1);
    expect(h.prisma.settlement.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: "settle_6" }),
        data: expect.objectContaining({ status: "failed" }),
      })
    );
  });

  // Note: the "ambiguous submission outcome" cases (a submitPayment call that
  // errors, e.g. on our own connection timeout, but whose transaction was
  // actually applied to Stellar anyway) are covered above under "does not
  // resubmit when the submission response was lost..." etc., now that the
  // worker's alreadyApplied path (stellar.hashOf + getTransaction) exists.
});

describe("reconcilePendingSettlements", () => {
  function pendingRow(over: Record<string, any> = {}) {
    return {
      id: "pc_1",
      shortCode: "PC0001",
      expenseId: "exp_1",
      groupId: "group_1",
      fromUserId: "user_1",
      toUserId: "user_2",
      amount: "12.5000000",
      assetCode: "XLM",
      assetIssuer: null,
      transactionXdr: "AAAA...",
      stellarTxHash: "pchash0001",
      status: "pending_confirmation",
      retryCount: 0,
      failureReason: null,
      leaseExpiresAt: null,
      nextAttemptAt: null,
      claimedBy: null,
      createdAt: new Date("2026-01-01T00:00:00.000Z"),
      submittedAt: new Date("2026-01-01T00:00:00.000Z"),
      updatedAt: new Date("2026-01-01T00:00:00.000Z"),
      to: { stellarPublicKey: "GTO" },
      ...over,
    };
  }

  beforeEach(() => {
    h.reconcileSingleSettlement.mockReset();
    h.prisma.settlement.updateMany.mockResolvedValue({ count: 1 });
  });

  it("claims, reconciles, and releases each pending_confirmation row", async () => {
    const row = pendingRow({ id: "pc_a", stellarTxHash: "hash_a" });
    currentSettlementState = { ...row };
    h.prisma.settlement.findMany.mockResolvedValue([row]);
    h.reconcileSingleSettlement.mockResolvedValue("confirmed");

    await reconcilePendingSettlements();

    // Claim first: the row is taken with a lease before any Horizon work.
    expect(h.prisma.settlement.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: "pc_a",
          status: { in: ["pending_confirmation", "needs_review"] },
        }),
        data: expect.objectContaining({ leaseExpiresAt: expect.any(Date) }),
      })
    );
    expect(h.reconcileSingleSettlement).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "pc_a",
        stellarTxHash: "hash_a",
        expenseId: "exp_1",
        pendingSince: row.submittedAt,
      }),
      RECONCILIATION_MAX_RETRIES,
      expect.objectContaining({ jobId: "pc_a" })
    );
    // Release last: the lease is dropped so the next cycle can pick it up.
    expect(h.prisma.settlement.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "pc_a", claimedBy: expect.any(String) },
        data: { claimedBy: null, claimedAt: null, leaseExpiresAt: null },
      })
    );
  });

  it("never reconciles a row it could not claim", async () => {
    // The row's lease is held live by another worker — updateMany (the
    // conditional claim) returns count 0, so Horizon must never be asked.
    const row = pendingRow({ id: "pc_b", leaseExpiresAt: new Date(Date.now() + 60_000) });
    currentSettlementState = { ...row };
    h.prisma.settlement.findMany.mockResolvedValue([row]);
    h.prisma.settlement.updateMany.mockResolvedValue({ count: 0 });

    await reconcilePendingSettlements();

    expect(h.reconcileSingleSettlement).not.toHaveBeenCalled();
  });

  it("leaves not-found rows pending for the next cycle rather than failing them", async () => {
    const row = pendingRow({ id: "pc_c", retryCount: 0 });
    currentSettlementState = { ...row };
    h.prisma.settlement.findMany.mockResolvedValue([row]);
    h.reconcileSingleSettlement.mockResolvedValue("pending");

    await reconcilePendingSettlements();

    // The "pending" outcome is echoed back by the service; the worker must
    // not escalate it — the row keeps its status and the retry budget lives
    // in reconcileSingleSettlement (handleTransactionNotFound).
    expect(h.prisma.settlement.updateMany).not.toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: "failed" }),
      })
    );
    expect(currentSettlementState?.status).toBe("pending_confirmation");
  });

  it("logs a per-batch summary of the three outcomes", async () => {
    h.prisma.settlement.findMany.mockResolvedValue([
      pendingRow({ id: "pc_ok", stellarTxHash: "h1" }),
      pendingRow({ id: "pc_fail", stellarTxHash: "h2" }),
      pendingRow({ id: "pc_wait", stellarTxHash: "h3" }),
      pendingRow({ id: "pc_expired", stellarTxHash: "h4" }),
    ]);
    currentSettlementState = pendingRow();
    h.reconcileSingleSettlement
      .mockResolvedValueOnce("confirmed")
      .mockResolvedValueOnce("failed")
      .mockResolvedValueOnce("pending")
      .mockResolvedValueOnce("expired");

    await reconcilePendingSettlements();

    const batchLog = h.logger.info.mock.calls.find(
      ([, msg]: unknown[]) => msg === "reconciled pending_confirmation and needs_review settlements against Horizon"
    );
    expect(batchLog).toBeDefined();
    const [fields] = batchLog as [Record<string, unknown>, string];
    expect(fields).toMatchObject({
      jobType: "reconciliation",
      outcome: "batch_reconciled",
      checked: 4,
      confirmed: 1,
      failed: 1,
      stillPending: 1,
      expired: 1,
    });
  });

  it("picks up needs_review settlements whose submission response was lost", async () => {
    // Issue #541: a settlement submitted to Horizon whose confirmation went
    // unanswered lands in needs_review with a recorded hash. The reconciliation
    // job must treat it as the same open question as pending_confirmation and
    // resolve it from the ledger.
    const row = pendingRow({
      id: "nr_1",
      status: "needs_review",
      stellarTxHash: "nrhash0001",
      failureReason: "Awaiting on-chain confirmation for nrhash0001",
    });
    currentSettlementState = { ...row };
    h.prisma.settlement.findMany.mockResolvedValue([row]);
    h.reconcileSingleSettlement.mockResolvedValue("confirmed");

    await reconcilePendingSettlements();

    // The candidate query includes needs_review alongside pending_confirmation.
    expect(h.prisma.settlement.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          status: { in: ["pending_confirmation", "needs_review"] },
          stellarTxHash: { not: null },
        }),
      })
    );
    // The row is claimed under the same lease regime and reconciled by hash.
    expect(h.prisma.settlement.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: "nr_1",
          status: { in: ["pending_confirmation", "needs_review"] },
        }),
      })
    );
    expect(h.reconcileSingleSettlement).toHaveBeenCalledWith(
      expect.objectContaining({ id: "nr_1", stellarTxHash: "nrhash0001" }),
      RECONCILIATION_MAX_RETRIES,
      expect.objectContaining({ jobId: "nr_1" })
    );
  });

  it("echoes a confirmed outcome for a needs_review row and releases the lease", async () => {
    // The worker's contract: whatever reconcileSingleSettlement resolves for a
    // needs_review row (the Horizon lookup and the needs_review → confirmed/
    // failed transitions inside it are the reconciliation service's job, and
    // the state machine already allows both hops) is echoed into the batch
    // summary, and the lease is dropped so later cycles can revisit the row.
    const row = pendingRow({
      id: "nr_2",
      status: "needs_review",
      stellarTxHash: "nrhash0002",
    });
    currentSettlementState = { ...row };
    h.prisma.settlement.findMany.mockResolvedValue([row]);
    h.reconcileSingleSettlement.mockResolvedValue("confirmed");

    await reconcilePendingSettlements();

    expect(h.reconcileSingleSettlement).toHaveBeenCalledWith(
      expect.objectContaining({ id: "nr_2", stellarTxHash: "nrhash0002" }),
      RECONCILIATION_MAX_RETRIES,
      expect.anything()
    );
    const batchLog = h.logger.info.mock.calls.find(
      ([, msg]: unknown[]) =>
        msg === "reconciled pending_confirmation and needs_review settlements against Horizon"
    );
    expect((batchLog as unknown as [Record<string, unknown>, string])[0]).toMatchObject({
      confirmed: 1,
      failed: 0,
      stillPending: 0,
    });
    expect(h.prisma.settlement.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "nr_2", claimedBy: expect.any(String) },
        data: { claimedBy: null, claimedAt: null, leaseExpiresAt: null },
      })
    );
  });

  it("echoes a failed outcome for a needs_review row whose transaction failed on-chain", async () => {
    const row = pendingRow({
      id: "nr_3",
      status: "needs_review",
      stellarTxHash: "nrhash0003",
    });
    currentSettlementState = { ...row };
    h.prisma.settlement.findMany.mockResolvedValue([row]);
    h.reconcileSingleSettlement.mockResolvedValue("failed");

    await reconcilePendingSettlements();

    const batchLog = h.logger.info.mock.calls.find(
      ([, msg]: unknown[]) =>
        msg === "reconciled pending_confirmation and needs_review settlements against Horizon"
    );
    expect((batchLog as unknown as [Record<string, unknown>, string])[0]).toMatchObject({
      confirmed: 0,
      failed: 1,
      stillPending: 0,
    });
  });
  it("keeps the batch alive when Horizon blows up for one row", async () => {
    // A bad Horizon response (or any throw) for one row is logged and skipped;
    // the rest of the batch is still reconciled and the cycle completes, so
    // the failed row is simply retried next cycle under the same budget.
    h.prisma.settlement.findMany.mockResolvedValue([
      pendingRow({ id: "pc_boom", stellarTxHash: "boom" }),
      pendingRow({ id: "pc_next", stellarTxHash: "next" }),
    ]);
    h.reconcileSingleSettlement
      .mockRejectedValueOnce(new Error("Horizon request failed: 502"))
      .mockResolvedValueOnce("confirmed");

    await reconcilePendingSettlements();

    expect(h.reconcileSingleSettlement).toHaveBeenCalledTimes(2);
    const errorLog = h.logger.error.mock.calls.find(
      ([, msg]: unknown[]) => msg === "unexpected error reconciling pending settlement"
    );
    expect(errorLog).toBeDefined();
    const [fields] = errorLog as [Record<string, unknown>, string];
    expect(fields).toMatchObject({ jobId: "pc_boom", outcome: "error" });
  });

  it("reconciles nothing when there are no pending_confirmation rows", async () => {
    h.prisma.settlement.findMany.mockResolvedValue([]);

    await reconcilePendingSettlements();

    // The candidate query only surfaces rows that were actually submitted
    // (a hash exists) and are not currently leased by another worker.
    expect(h.prisma.settlement.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          status: { in: ["pending_confirmation", "needs_review"] },
          stellarTxHash: { not: null },
          AND: [{ OR: [{ leaseExpiresAt: null }, { leaseExpiresAt: { lte: expect.any(Date) } }] }],
        },
      })
    );
    expect(h.prisma.settlement.updateMany).not.toHaveBeenCalled();
    expect(h.reconcileSingleSettlement).not.toHaveBeenCalled();
  });

  it("processes rows one at a time — a second claim cannot win mid-flight", async () => {
    // The concurrency property: reconciliation runs sequentially under a
    // claim, so within one process two ticks can never interleave on the
    // same row. While worker 1 is inside its Horizon call, worker 2 runs the
    // same batch and attempts the real claim shape — it must lose because
    // worker 1's lease is live (the row carries a future leaseExpiresAt).
    const row = pendingRow({ id: "pc_seq", retryCount: 0 });
    let firstInside = false;
    currentSettlementState = { ...row };
    h.prisma.settlement.findMany.mockResolvedValue([row]);
    h.reconcileSingleSettlement.mockImplementation(async () => {
      firstInside = true;
      // Same where-shape claimPendingConfirmation issues.
      const { count } = await h.prisma.settlement.updateMany({
        where: {
          id: row.id,
          status: { in: ["pending_confirmation"] },
          retryCount: row.retryCount,
          AND: [
            { OR: [{ leaseExpiresAt: null }, { leaseExpiresAt: { lte: new Date() } }] },
          ],
        },
        data: { claimedBy: "second-worker", leaseExpiresAt: new Date() },
      });
      expect(count).toBe(0); // claim lost to the live lease
      return "confirmed";
    });

    await reconcilePendingSettlements();

    expect(firstInside).toBe(true);
  });

  // -- needs_review rows ------------------------------------------------------------------
  // A submission whose on-chain outcome could not be observed lands in
  // needs_review with its hash recorded. Reconciliation must keep watching
  // that hash — otherwise the row waits forever with nobody checking it.

  it("reconciles needs_review rows that hold a hash", async () => {
    const row = pendingRow({ id: "nr_1", status: "needs_review" });
    currentSettlementState = { ...row };
    h.prisma.settlement.findMany.mockResolvedValue([row]);
    h.reconcileSingleSettlement.mockResolvedValue("confirmed");

    await reconcilePendingSettlements();

    expect(h.reconcileSingleSettlement).toHaveBeenCalledWith(
      expect.objectContaining({ id: "nr_1", status: "needs_review" }),
      RECONCILIATION_MAX_RETRIES,
      expect.objectContaining({ jobId: "nr_1" })
    );
  });

  it("ignores needs_review rows without a hash — there is nothing to check", async () => {
    const row = pendingRow({ id: "nr_2", status: "needs_review", stellarTxHash: null });
    h.prisma.settlement.findMany.mockResolvedValue([row]);

    await reconcilePendingSettlements();

    // The candidate query itself filters on a recorded hash: a needs_review
    // row without one has nothing to reconcile against Horizon, and the
    // loop skips it even if the query shape and the guard ever drift.
    expect(h.prisma.settlement.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          status: { in: ["pending_confirmation", "needs_review"] },
          stellarTxHash: { not: null },
        }),
      })
    );
    expect(h.reconcileSingleSettlement).not.toHaveBeenCalled();
  });

  it("excludes needs_review rows from recovery only when their lease is still live", async () => {
    currentSettlementState = {
      id: "nr_stale",
      status: "needs_review",
      claimedBy: "dead-worker",
      leaseExpiresAt: new Date(Date.now() - 1000),
    };

    await recoverStaleSettlements();

    expect(h.prisma.settlement.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          status: { in: expect.arrayContaining(["needs_review"]) },
          leaseExpiresAt: { lt: expect.any(Date) },
        }),
        data: { claimedBy: null, claimedAt: null, leaseExpiresAt: null },
      })
    );
  });
});

describe("recoverStaleSettlements", () => {
  it("recovers pending_confirmation rows whose lease has lapsed", async () => {
    currentSettlementState = {
      id: "pc_stale",
      status: "pending_confirmation",
      claimedBy: "dead-worker",
      leaseExpiresAt: new Date(Date.now() - 1000),
    };

    await recoverStaleSettlements();

    expect(h.prisma.settlement.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          status: { in: expect.arrayContaining(["pending_confirmation"]) },
          leaseExpiresAt: { lt: expect.any(Date) },
        }),
        data: { claimedBy: null, claimedAt: null, leaseExpiresAt: null },
      })
    );
  });
});

describe("startWorker shutdown", () => {
  let exitSpy: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    exitSpy = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
  });
  afterEach(() => {
    exitSpy.mockRestore();
  });

  it("releases its claims and stops the loop on shutdown", async () => {
    h.prisma.settlement.findMany.mockResolvedValue([]);
    h.prisma.anchorSession.findMany.mockResolvedValue([]);
    const stop = vi.fn();
    vi.mocked(startReconciliation).mockReturnValue(stop);

    const shutdown = await startWorker();
    // Let the first cycle finish and the loop reach its wait point.
    await vi.advanceTimersByTimeAsync(0);
    await shutdown();

    expect(stop).toHaveBeenCalled();
    // Both job families' claims are released so the next worker can pick the
    // work up immediately instead of waiting for the leases to lapse.
    expect(h.prisma.settlement.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { claimedBy: expect.any(String) } })
    );
    expect(h.prisma.anchorSession.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { claimedBy: expect.any(String) } })
    );
    // No cycle timer is left behind to keep the process alive.
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not claim new jobs once shutdown has begun", async () => {
    h.prisma.settlement.findMany.mockResolvedValue([]);
    const shutdown = await startWorker();
    await vi.advanceTimersByTimeAsync(0);
    await shutdown();

    // A job that becomes eligible after shutdown must not be claimed or
    // submitted — an in-flight shutdown must not start new work.
    const settlement = {
      id: "settle_shutdown",
      shortCode: "SDWN1",
      fromUserId: "user_1",
      toUserId: "user_2",
      amount: "10.00",
      assetCode: "USDC",
      assetIssuer: null,
      transactionXdr: "signed-xdr",
      expenseShareId: null,
      retryCount: 0,
      status: "submitted",
      createdAt: new Date(),
      from: { stellarPublicKey: "GFROM" },
      to: { stellarPublicKey: "GTO" },
    };
    currentSettlementState = { ...settlement };
    h.prisma.settlement.findMany.mockResolvedValue([settlement]);
    h.submitPayment.mockResolvedValue("hash_x");
    h.getTransaction.mockResolvedValue({ successful: true });

    await processSubmittedSettlements();

    expect(h.submitPayment).not.toHaveBeenCalled();
  });
});
