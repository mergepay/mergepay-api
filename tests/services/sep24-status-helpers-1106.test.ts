/**
 * Issue #1106 — modular SEP-24 deposit/withdrawal status helpers.
 *
 * The status lookup helpers live in src/services/sep24-status.ts so the routes
 * only parse input, authorize, and return the standardized SEP-24 transaction
 * object. These tests verify pending, completed, and failed anchor
 * transactions without touching Horizon or a database.
 */
import { describe, it, expect, beforeEach, vi } from "vitest";

const h = vi.hoisted(() => ({
  getStatusHistory: vi.fn(),
}));

vi.mock("../../src/services/status-history", () => ({
  getStatusHistory: h.getStatusHistory,
}));

import {
  getSep24TransactionView,
  toSep24TransactionViews,
} from "../../src/services/sep24-status-lookup";
import type { Sep24StatusSession } from "../../src/services/sep24-status";

function session(overrides: Partial<Sep24StatusSession> = {}): Sep24StatusSession {
  return {
    id: "sess_1",
    kind: "deposit",
    status: "pending_anchor",
    externalTransactionId: null,
    interactiveUrl: null,
    failureReason: null,
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
    updatedAt: new Date("2026-01-01T00:05:00.000Z"),
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("SEP-24 status helpers (#1106)", () => {
  it("renders a pending deposit without inventing completion fields", async () => {
    h.getStatusHistory.mockResolvedValueOnce([
      {
        status: "pending_anchor",
        reason: null,
        source: "poll",
        createdAt: new Date("2026-01-01T00:05:00.000Z"),
      },
    ]);

    const view = await getSep24TransactionView(session());

    expect(h.getStatusHistory).toHaveBeenCalledWith({
      entityType: "anchor_session",
      entityId: "sess_1",
    });
    expect(view).toMatchObject({
      id: "sess_1",
      kind: "deposit",
      status: "pending_anchor",
      session_id: "sess_1",
      started_at: "2026-01-01T00:00:00.000Z",
      updated_at: "2026-01-01T00:05:00.000Z",
    });
    expect(view.completed_at).toBeUndefined();
  });

  it("renders a completed withdrawal with its oldest-first timeline", async () => {
    h.getStatusHistory.mockResolvedValueOnce([
      {
        status: "completed",
        reason: "funds delivered",
        source: "callback",
        createdAt: new Date("2026-01-01T00:10:00.000Z"),
      },
      {
        status: "pending_receiver",
        reason: null,
        source: "poll",
        createdAt: new Date("2026-01-01T00:02:00.000Z"),
      },
    ]);

    const view = await getSep24TransactionView(
      session({
        id: "sess_2",
        kind: "withdrawal",
        status: "completed",
        externalTransactionId: "anchor_tx_2",
      })
    );

    expect(view).toMatchObject({
      id: "anchor_tx_2",
      kind: "withdrawal",
      status: "completed",
      session_id: "sess_2",
      completed_at: "2026-01-01T00:10:00.000Z",
      message: "funds delivered",
    });
    expect(view.status_history.map((entry) => entry.status)).toEqual([
      "pending_receiver",
      "completed",
    ]);
  });

  it("renders a failed anchor transaction with a sanitized failure message", async () => {
    h.getStatusHistory.mockResolvedValueOnce([
      {
        status: "error",
        reason: "anchor rejected request",
        source: "poll",
        createdAt: new Date("2026-01-01T00:07:00.000Z"),
      },
    ]);

    const view = await getSep24TransactionView(
      session({
        id: "sess_3",
        status: "error",
        failureReason: "anchor rejected request Authorization: Bearer secret-token",
      })
    );

    expect(view.status).toBe("error");
    expect(view.completed_at).toBe("2026-01-01T00:07:00.000Z");
    expect(view.message).not.toContain("secret-token");
    expect(view.status_history).toHaveLength(1);
    expect(view.status_history[0]).toMatchObject({
      status: "error",
      reason: "anchor rejected request",
      source: "poll",
    });
  });

  it("loads histories per session and preserves row order", async () => {
    h.getStatusHistory
      .mockResolvedValueOnce([
        {
          status: "pending_sender",
          reason: null,
          source: "poll",
          createdAt: new Date("2026-01-01T00:01:00.000Z"),
        },
      ])
      .mockResolvedValueOnce([
        {
          status: "completed",
          reason: null,
          source: "poll",
          createdAt: new Date("2026-01-01T00:03:00.000Z"),
        },
      ]);

    const views = await toSep24TransactionViews([
      session({ id: "sess_a", kind: "deposit" }),
      session({ id: "sess_b", kind: "withdrawal", status: "completed" }),
    ]);

    expect(views.map((view) => view.kind)).toEqual(["deposit", "withdrawal"]);
    expect(views.map((view) => view.session_id)).toEqual(["sess_a", "sess_b"]);
    expect(h.getStatusHistory).toHaveBeenNthCalledWith(1, {
      entityType: "anchor_session",
      entityId: "sess_a",
    });
    expect(h.getStatusHistory).toHaveBeenNthCalledWith(2, {
      entityType: "anchor_session",
      entityId: "sess_b",
    });
  });
});
