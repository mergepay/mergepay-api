/**
 * Issue #1096 — resilient, non-blocking audit writes.
 *
 * The best-effort audit helpers (`audit`, `logAction`, `logAuditTrail` and the
 * `audit*` wrappers called without a transaction) must never fail, stall, or
 * crash the request or worker that called them when the audit store is in
 * trouble. Instead the record is mirrored to the structured Pino audit stream
 * at `error` level, so the event is not lost.
 *
 * Covered here, with the database mocked:
 *
 *  1. Connection drops, pool timeouts and other Prisma failures resolve
 *     cleanly and emit one error-level fallback line carrying the record.
 *  2. A hung write is cut off by the timeout instead of holding the caller.
 *  3. Synchronous throws and unserializable metadata are caught too.
 *  4. `logAuditTrail` never produces an unhandled rejection.
 *  5. A telemetry fault after a successful write is not reported as a loss.
 *  6. Transactional writes (`auditTx` / `logActionTx`) still propagate, so the
 *     caller's transaction rolls back with them.
 *  7. `classifyAuditWriteError` labels failures for operator filtering.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import pino from "pino";
import type pinoTypes from "pino";

const h = vi.hoisted(() => {
  const prisma: any = {
    auditLog: { create: vi.fn() },
    $disconnect: vi.fn(),
  };
  return { prisma };
});

vi.mock("../src/db", () => ({ prisma: h.prisma }));

import {
  AUDIT_WRITE_TIMEOUT_MS,
  AuditWriteTimeoutError,
  audit,
  auditSettlementFinalized,
  auditTx,
  classifyAuditWriteError,
  logAction,
  logActionTx,
  logAuditTrail,
  safeAuditWrite,
} from "../src/services/audit";
import { AUDIT_REDACTED, setAuditEventLogger } from "../src/lib/audit-logger";

const prisma = h.prisma;

/** Pino's numeric levels. */
const INFO = 30;
const ERROR = 50;

function captureLogger(): { logger: pinoTypes.Logger; lines: () => any[] } {
  const lines: any[] = [];
  const logger = pino(
    { level: "info" },
    {
      write(chunk: string) {
        try {
          lines.push(JSON.parse(chunk));
        } catch {
          // ignore non-JSON chunks
        }
      },
    } as any
  );
  return { logger, lines: () => lines };
}

/** A Prisma-shaped known request error (no Prisma runtime needed). */
function prismaError(code: string, message: string, name = "PrismaClientKnownRequestError") {
  const err = new Error(message) as Error & { code: string };
  err.name = name;
  err.code = code;
  return err;
}

const record = {
  userId: "user_1",
  groupId: "group_1",
  action: "expense.create",
  entityType: "expense",
  entityId: "expense_1",
  correlationId: "req-42",
  outcome: "success" as const,
  actorType: "user" as const,
  metadata: { amount: "12.50", privateKey: "SSECRET", nested: { token: "t0k3n" } },
};

let captured: ReturnType<typeof captureLogger>;

function failureLines(): any[] {
  return captured
    .lines()
    .filter((line) => line.event === "audit" && line.metadata?.audit_write_failed === true);
}

beforeEach(() => {
  vi.clearAllMocks();
  prisma.auditLog.create.mockResolvedValue({ id: "audit_1" });
  captured = captureLogger();
  setAuditEventLogger(captured.logger);
});

afterEach(() => {
  vi.useRealTimers();
  setAuditEventLogger(null);
});

describe("database failures degrade to the Pino fallback (#1096)", () => {
  it("resolves when the database is unreachable, and mirrors the record at error level", async () => {
    prisma.auditLog.create.mockRejectedValueOnce(
      prismaError(
        "P1001",
        "Can't reach database server at `db:5432`\nPlease make sure your database server is running.",
        "PrismaClientInitializationError"
      )
    );

    await expect(audit(record)).resolves.toBeUndefined();

    const lines = failureLines();
    expect(lines).toHaveLength(1);
    const [line] = lines;
    expect(line.level).toBe(ERROR);
    expect(line.outcome).toBe("failure");
    expect(line.action).toBe("expense.create");
    expect(line.actor).toEqual({ type: "user", id: "user_1" });
    expect(line.target).toEqual({ type: "expense", id: "expense_1" });
    expect(line.groupId).toBe("group_1");
    expect(line.correlationId).toBe("req-42");
    expect(line.metadata).toMatchObject({
      audit_write_failed: true,
      failureKind: "connection",
      errorCode: "P1001",
      // Only the first line of a multi-line Prisma message is kept.
      reason: "Can't reach database server at `db:5432`",
      auditedOutcome: "success",
    });
  });

  it("keeps the record's metadata in the fallback line, with secrets redacted", async () => {
    prisma.auditLog.create.mockRejectedValueOnce(new Error("connection reset"));

    await audit(record);

    const [line] = failureLines();
    expect(line.metadata.auditMetadata).toEqual({
      amount: "12.50",
      privateKey: AUDIT_REDACTED,
      nested: { token: AUDIT_REDACTED },
    });
    const raw = JSON.stringify(captured.lines());
    expect(raw).not.toContain("SSECRET");
    expect(raw).not.toContain("t0k3n");
  });

  it("labels a connection-pool timeout as a connection failure", async () => {
    prisma.auditLog.create.mockRejectedValueOnce(
      prismaError("P2024", "Timed out fetching a new connection from the connection pool.")
    );

    await logAction({
      actorId: "user_1",
      action: "group.join",
      resourceType: "group",
      resourceId: "group_1",
    });

    const [line] = failureLines();
    expect(line.metadata).toMatchObject({ failureKind: "connection", errorCode: "P2024" });
  });

  it("labels a rejected row (not a connectivity problem) as a plain error", async () => {
    prisma.auditLog.create.mockRejectedValueOnce(
      prismaError("P2003", "Foreign key constraint failed on the field: `userId`")
    );

    await audit(record);

    const [line] = failureLines();
    expect(line.metadata).toMatchObject({ failureKind: "error", errorCode: "P2003" });
  });

  it("does not crash a worker-style caller that awaits a helper without a transaction", async () => {
    prisma.auditLog.create.mockRejectedValueOnce(new Error("server closed the connection unexpectedly"));

    await expect(
      auditSettlementFinalized({
        userId: "user_1",
        groupId: "group_1",
        settlementId: "settlement_1",
        status: "failed",
      })
    ).resolves.toBeUndefined();

    expect(failureLines()).toHaveLength(1);
  });
});

describe("a hung audit write is bounded by the timeout (#1096)", () => {
  it("resolves after AUDIT_WRITE_TIMEOUT_MS instead of waiting on the database", async () => {
    vi.useFakeTimers();
    prisma.auditLog.create.mockImplementationOnce(() => new Promise(() => undefined));

    let settled = false;
    const pending = logAction({
      actorId: "user_1",
      action: "group.create",
      resourceType: "group",
      resourceId: "group_1",
    }).then(() => {
      settled = true;
    });

    await vi.advanceTimersByTimeAsync(AUDIT_WRITE_TIMEOUT_MS - 1);
    expect(settled).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    await pending;
    expect(settled).toBe(true);

    const [line] = failureLines();
    expect(line.level).toBe(ERROR);
    expect(line.metadata).toMatchObject({
      audit_write_failed: true,
      failureKind: "timeout",
      reason: `audit write timed out after ${AUDIT_WRITE_TIMEOUT_MS}ms`,
    });
  });

  it("honours a per-call timeout override", async () => {
    prisma.auditLog.create.mockImplementationOnce(() => new Promise(() => undefined));

    await expect(audit(record, { timeoutMs: 10 })).resolves.toBeUndefined();

    expect(failureLines()[0].metadata.failureKind).toBe("timeout");
  });

  it("clears the timer once the write finishes, so nothing fires later", async () => {
    vi.useFakeTimers();

    await audit(record);

    expect(vi.getTimerCount()).toBe(0);
    expect(failureLines()).toHaveLength(0);
  });
});

describe("safeAuditWrite — the error-handling wrapper (#1096)", () => {
  it("returns true and mirrors a success line when the write lands", async () => {
    const write = vi.fn(async () => ({ id: "row_1" }));

    await expect(safeAuditWrite(record, write)).resolves.toBe(true);

    expect(write).toHaveBeenCalledTimes(1);
    expect(write.mock.calls[0][0]).toMatchObject({
      action: "expense.create",
      entityId: "expense_1",
      metadata: expect.objectContaining({ privateKey: AUDIT_REDACTED }),
    });
    const lines = captured.lines().filter((line) => line.event === "audit");
    expect(lines).toHaveLength(1);
    expect(lines[0].level).toBe(INFO);
    expect(lines[0].outcome).toBe("success");
  });

  it("catches a writer that throws synchronously", async () => {
    const write = vi.fn((): Promise<unknown> => {
      throw new TypeError("prisma.auditLog is undefined");
    });

    await expect(safeAuditWrite(record, write)).resolves.toBe(false);

    expect(failureLines()[0].metadata).toMatchObject({
      failureKind: "error",
      reason: "prisma.auditLog is undefined",
    });
  });

  it("catches metadata that cannot be serialized, without calling the writer", async () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    const write = vi.fn(async () => ({}));

    await expect(
      safeAuditWrite({ ...record, metadata: circular }, write)
    ).resolves.toBe(false);

    expect(write).not.toHaveBeenCalled();
    const lines = failureLines();
    expect(lines).toHaveLength(1);
    expect(lines[0].action).toBe("expense.create");
    expect(lines[0].metadata.auditMetadata).toEqual({ unserializable: true });
  });

  it("never reports a lost write when only the telemetry line fails", async () => {
    const error = vi.fn();
    const throwingLogger = {
      info: () => {
        throw new Error("log transport down");
      },
      error,
    } as unknown as pinoTypes.Logger;
    setAuditEventLogger(throwingLogger);

    await expect(safeAuditWrite(record, async () => ({}))).resolves.toBe(true);

    expect(error).not.toHaveBeenCalled();
  });

  it("still resolves when the fallback logger itself is broken", async () => {
    const broken = {
      info: () => {
        throw new Error("log transport down");
      },
      error: () => {
        throw new Error("log transport down");
      },
    } as unknown as pinoTypes.Logger;
    setAuditEventLogger(broken);
    prisma.auditLog.create.mockRejectedValueOnce(new Error("db down"));

    await expect(audit(record)).resolves.toBeUndefined();
  });
});

describe("logAuditTrail never becomes an unhandled rejection (#1096)", () => {
  it("swallows a failing store in a fire-and-forget call", async () => {
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      prisma.auditLog.create.mockRejectedValueOnce(new Error("ECONNRESET"));

      expect(() =>
        logAuditTrail({
          actorId: "user_1",
          action: "upload.create",
          resourceType: "upload",
          resourceId: "upload_1",
        })
      ).not.toThrow();

      // Let the rejected write and its fallback run to completion.
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));

      expect(unhandled).not.toHaveBeenCalled();
      expect(failureLines()).toHaveLength(1);
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });
});

describe("transactional writes still fail with their transaction (#1096)", () => {
  function fakeTx(create: ReturnType<typeof vi.fn>) {
    return { auditLog: { create } } as any;
  }

  it("auditTx propagates a database failure so the caller rolls back", async () => {
    const create = vi.fn(async () => {
      throw prismaError("P1017", "Server has closed the connection.");
    });

    await expect(auditTx(fakeTx(create), record)).rejects.toThrow(
      "Server has closed the connection."
    );
    expect(failureLines()).toHaveLength(0);
  });

  it("logActionTx propagates a database failure as well", async () => {
    const create = vi.fn(async () => {
      throw new Error("deadlock detected");
    });

    await expect(
      logActionTx(fakeTx(create), {
        actorId: "user_1",
        action: "group.member_remove",
        resourceType: "group_member",
        resourceId: "member_1",
      })
    ).rejects.toThrow("deadlock detected");
  });

  it("auditTx keeps the row when only its telemetry line fails", async () => {
    setAuditEventLogger({
      info: () => {
        throw new Error("log transport down");
      },
    } as unknown as pinoTypes.Logger);
    const create = vi.fn(async () => ({ id: "audit_1" }));

    await expect(auditTx(fakeTx(create), record)).resolves.toBeUndefined();
    expect(create).toHaveBeenCalledTimes(1);
  });
});

describe("classifyAuditWriteError (#1096)", () => {
  it.each([
    ["P1001", "connection"],
    ["P1002", "connection"],
    ["P1008", "connection"],
    ["P1017", "connection"],
    ["P2024", "connection"],
    ["ECONNREFUSED", "connection"],
    ["ECONNRESET", "connection"],
    ["ETIMEDOUT", "connection"],
    ["P2002", "error"],
    ["P2003", "error"],
  ])("classifies code %s as %s", (code, kind) => {
    expect(classifyAuditWriteError(prismaError(code, "boom")).kind).toBe(kind);
  });

  it("classifies the Prisma initialization error as a connection failure", () => {
    const err = new Error("Can't reach database server");
    err.name = "PrismaClientInitializationError";
    expect(classifyAuditWriteError(err)).toEqual({
      kind: "connection",
      reason: "Can't reach database server",
    });
  });

  it("classifies the timeout error as a timeout", () => {
    expect(classifyAuditWriteError(new AuditWriteTimeoutError(250))).toEqual({
      kind: "timeout",
      reason: "audit write timed out after 250ms",
    });
  });

  it("handles thrown values that are not errors", () => {
    expect(classifyAuditWriteError("db down")).toEqual({ kind: "error", reason: "db down" });
    expect(classifyAuditWriteError(undefined)).toEqual({ kind: "error", reason: "unknown error" });
    expect(classifyAuditWriteError({ code: 42 })).toEqual({ kind: "error", reason: "unknown error" });
  });

  it("bounds the reason to one short line", () => {
    const long = `${"x".repeat(1_000)}\nsecond line`;
    const { reason } = classifyAuditWriteError(new Error(long));
    expect(reason).toHaveLength(300);
    expect(reason).not.toContain("second line");
  });
});
