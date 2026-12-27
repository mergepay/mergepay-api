/**
 * Reusable HTTP-level idempotency key middleware for payment and expense
 * settlement endpoints — Issue #1323.
 *
 * Guarantees that duplicate state-changing requests sharing an
 * `Idempotency-Key` (or `X-Idempotency-Key`) within a retention window return
 * the original status code, response headers, and payload without re-executing
 * business logic, database writes, or Stellar Horizon submissions.
 *
 * Supports pluggable storage backends:
 *  - {@link InMemoryIdempotencyStore}: TTL-bounded in-memory cache with
 *    automatic expired-key sweeping and bounded capacity.
 *  - {@link PrismaIdempotencyStore}: durable PostgreSQL/Prisma adapter backed
 *    by the existing `IdempotencyKey` model, serializing concurrent requests
 *    via the `(userId, scope, key)` unique constraint.
 */
import crypto from "node:crypto";
import type {
  FastifyInstance,
  FastifyReply,
  FastifyRequest,
  onSendHookHandler,
  preHandlerHookHandler,
} from "fastify";
import { Prisma } from "@prisma/client";
import { z } from "zod";
import { config } from "../config";
import { prisma } from "../db";
import { Errors } from "../errors";
import {
  IDEMPOTENCY_KEY_MAX_LENGTH,
  IDEMPOTENCY_KEY_MIN_LENGTH,
  IDEMPOTENCY_KEY_PATTERN,
} from "../services/idempotency";

/** Standard HTTP idempotency header read by this middleware. */
export const STANDARD_IDEMPOTENCY_HEADER = "idempotency-key";

/** Legacy/execution HTTP idempotency header accepted as a fallback. */
export const LEGACY_IDEMPOTENCY_HEADER = "x-idempotency-key";

/** Response header attached to every replayed response. */
export const IDEMPOTENT_REPLAY_HEADER = "idempotent-replay";

/** Default response headers captured and replayed alongside status and body. */
export const DEFAULT_CACHED_RESPONSE_HEADERS: readonly string[] = [
  "content-type",
  "location",
];

export const idempotencyMiddlewareKeySchema = z
  .string()
  .min(IDEMPOTENCY_KEY_MIN_LENGTH)
  .max(IDEMPOTENCY_KEY_MAX_LENGTH)
  .regex(
    IDEMPOTENCY_KEY_PATTERN,
    "Idempotency-Key must be alphanumeric with -_.: separators"
  );

export type IdempotencyRecordStatus = "in_progress" | "completed" | "failed";

export interface CachedIdempotencyResponse {
  statusCode: number;
  headers: Record<string, string>;
  body: unknown;
}

export interface IdempotencyRecord {
  userId: string;
  scope: string;
  key: string;
  requestHash: string;
  status: IdempotencyRecordStatus;
  response: CachedIdempotencyResponse | null;
  createdAt: Date;
  updatedAt: Date;
  expiresAt: Date;
}

export type ReserveOutcome =
  | { kind: "acquired" }
  | { kind: "replay"; response: CachedIdempotencyResponse }
  | { kind: "conflict" }
  | { kind: "in_progress" };

export interface IdempotencyStore {
  reserve(params: {
    userId: string;
    scope: string;
    key: string;
    requestHash: string;
    ttlMs: number;
    inProgressTimeoutMs: number;
  }): Promise<ReserveOutcome>;

  complete(params: {
    userId: string;
    scope: string;
    key: string;
    response: CachedIdempotencyResponse;
    ttlMs: number;
  }): Promise<void>;

  fail(params: {
    userId: string;
    scope: string;
    key: string;
  }): Promise<void>;

  purgeExpired(now?: Date): Promise<number>;
}

interface RequestIdempotencyState {
  store: IdempotencyStore;
  userId: string;
  scope: string;
  key: string;
  ttlMs: number;
  cachedHeaders: readonly string[];
  recording: boolean;
}

declare module "fastify" {
  interface FastifyRequest {
    idempotencyMiddleware?: RequestIdempotencyState;
  }
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return Object.keys(record)
      .sort()
      .reduce<Record<string, unknown>>((acc, key) => {
        acc[key] = canonicalize(record[key]);
        return acc;
      }, {});
  }
  return value;
}

/** Deterministic SHA-256 hash binding an idempotency key to scope, resource, and body. */
export function computeIdempotencyRequestHash(
  scope: string,
  body: unknown,
  resourceId?: string
): string {
  const payload =
    resourceId === undefined ? { scope, body } : { scope, resourceId, body };
  const serialized = JSON.stringify(canonicalize(payload)) ?? "";
  return crypto.createHash("sha256").update(serialized).digest("hex");
}

/**
 * Returns `true` when the outgoing Fastify reply was served from an
 * idempotency cache replay rather than a fresh handler execution.
 *
 * Used by audit hooks (`auditTrail`, `stateMutationAudit`, etc.) to avoid
 * emitting duplicate audit log entries on cached replay hits.
 */
export function isIdempotentReplay(reply: FastifyReply): boolean {
  const header = reply.getHeader(IDEMPOTENT_REPLAY_HEADER);
  if (header === undefined) return false;
  return String(header).toLowerCase() === "true";
}

/**
 * Extract and validate the idempotency key header from incoming request headers.
 * Checks `Idempotency-Key` first, with optional fallback to `X-Idempotency-Key`.
 */
export function extractIdempotencyKeyHeader(
  headers: Record<string, unknown>,
  options: { headerName?: string; acceptLegacyHeader?: boolean } = {}
): string | null {
  const primaryName = (
    options.headerName ?? STANDARD_IDEMPOTENCY_HEADER
  ).toLowerCase();
  const acceptLegacy = options.acceptLegacyHeader ?? true;

  let raw = headers[primaryName];
  let matchedHeader = primaryName;
  if (
    (raw === undefined || raw === null) &&
    acceptLegacy &&
    primaryName !== LEGACY_IDEMPOTENCY_HEADER
  ) {
    raw = headers[LEGACY_IDEMPOTENCY_HEADER];
    matchedHeader = LEGACY_IDEMPOTENCY_HEADER;
  }

  if (raw === undefined || raw === null) return null;

  const value = Array.isArray(raw) ? raw[0] : raw;
  const parsed = idempotencyMiddlewareKeySchema.safeParse(value);
  if (!parsed.success) {
    throw Errors.badRequest(
      "invalid_idempotency_key",
      `${matchedHeader} must be ${IDEMPOTENCY_KEY_MIN_LENGTH}-${IDEMPOTENCY_KEY_MAX_LENGTH} characters of letters, numbers, '-', '_', '.', or ':'`
    );
  }
  return parsed.data;
}

function serializeCachedEnvelope(response: CachedIdempotencyResponse): string {
  return JSON.stringify({
    __idempotencyEnvelope: 1,
    headers: response.headers,
    body: response.body,
  });
}

function deserializeCachedEnvelope(
  statusCode: number | null,
  responseJson: string | null
): CachedIdempotencyResponse {
  const parsed: unknown = responseJson ? JSON.parse(responseJson) : null;
  if (
    parsed !== null &&
    typeof parsed === "object" &&
    "__idempotencyEnvelope" in parsed &&
    (parsed as Record<string, unknown>).__idempotencyEnvelope === 1
  ) {
    const envelope = parsed as {
      headers?: Record<string, string>;
      body?: unknown;
    };
    return {
      statusCode: statusCode ?? 200,
      headers: envelope.headers ?? {},
      body: envelope.body ?? null,
    };
  }
  return {
    statusCode: statusCode ?? 200,
    headers: {},
    body: parsed,
  };
}

function isUniqueConstraintError(error: unknown): boolean {
  return (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    error.code === "P2002"
  );
}

export interface InMemoryIdempotencyStoreOptions {
  /** Maximum number of entries retained in memory before evicting oldest keys. */
  maxEntries?: number;
  /** Interval in ms for automatic background expiry sweeps. Set `0` to disable timer. */
  cleanupIntervalMs?: number;
  /** Injectable clock for deterministic testing. */
  now?: () => number;
}

/**
 * In-memory TTL-bounded {@link IdempotencyStore} with atomic synchronous
 * reservation (safe against concurrent async handlers in a single process) and
 * automatic expired-key cleanup.
 */
export class InMemoryIdempotencyStore implements IdempotencyStore {
  private readonly entries = new Map<string, IdempotencyRecord>();
  private readonly maxEntries: number;
  private readonly nowFn: () => number;
  private cleanupTimer: ReturnType<typeof setInterval> | null = null;

  constructor(options: InMemoryIdempotencyStoreOptions = {}) {
    this.maxEntries = Math.max(1, options.maxEntries ?? 10_000);
    this.nowFn = options.now ?? (() => Date.now());

    const intervalMs = options.cleanupIntervalMs ?? 60_000;
    if (intervalMs > 0) {
      this.cleanupTimer = setInterval(() => {
        void this.purgeExpired();
      }, intervalMs);
      this.cleanupTimer.unref?.();
    }
  }

  private compositeKey(userId: string, scope: string, key: string): string {
    return `${userId}\0${scope}\0${key}`;
  }

  private evictIfFull(): void {
    while (this.entries.size >= this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      this.entries.delete(oldestKey);
    }
  }

  async reserve(params: {
    userId: string;
    scope: string;
    key: string;
    requestHash: string;
    ttlMs: number;
    inProgressTimeoutMs: number;
  }): Promise<ReserveOutcome> {
    const nowMs = this.nowFn();
    const now = new Date(nowMs);
    const mapKey = this.compositeKey(params.userId, params.scope, params.key);
    const existing = this.entries.get(mapKey);

    if (existing) {
      if (existing.expiresAt.getTime() <= nowMs) {
        this.entries.delete(mapKey);
      } else {
        if (existing.requestHash !== params.requestHash) {
          return { kind: "conflict" };
        }
        if (existing.status === "completed" && existing.response) {
          return { kind: "replay", response: existing.response };
        }
        if (
          existing.status === "in_progress" &&
          nowMs - existing.updatedAt.getTime() <= params.inProgressTimeoutMs
        ) {
          return { kind: "in_progress" };
        }
        // Failed or abandoned in_progress reservation: reclaim atomically.
        existing.status = "in_progress";
        existing.response = null;
        existing.updatedAt = now;
        existing.expiresAt = new Date(nowMs + params.ttlMs);
        return { kind: "acquired" };
      }
    }

    this.evictIfFull();
    this.entries.set(mapKey, {
      userId: params.userId,
      scope: params.scope,
      key: params.key,
      requestHash: params.requestHash,
      status: "in_progress",
      response: null,
      createdAt: now,
      updatedAt: now,
      expiresAt: new Date(nowMs + params.ttlMs),
    });

    return { kind: "acquired" };
  }

  async complete(params: {
    userId: string;
    scope: string;
    key: string;
    response: CachedIdempotencyResponse;
    ttlMs: number;
  }): Promise<void> {
    const nowMs = this.nowFn();
    const mapKey = this.compositeKey(params.userId, params.scope, params.key);
    const existing = this.entries.get(mapKey);
    if (!existing) return;

    existing.status = "completed";
    existing.response = params.response;
    existing.updatedAt = new Date(nowMs);
    existing.expiresAt = new Date(nowMs + params.ttlMs);
  }

  async fail(params: {
    userId: string;
    scope: string;
    key: string;
  }): Promise<void> {
    const nowMs = this.nowFn();
    const mapKey = this.compositeKey(params.userId, params.scope, params.key);
    const existing = this.entries.get(mapKey);
    if (!existing) return;

    existing.status = "failed";
    existing.response = null;
    existing.updatedAt = new Date(nowMs);
  }

  async purgeExpired(now?: Date): Promise<number> {
    const cutoff = (now ?? new Date(this.nowFn())).getTime();
    let removed = 0;
    for (const [k, record] of this.entries.entries()) {
      if (record.expiresAt.getTime() <= cutoff) {
        this.entries.delete(k);
        removed += 1;
      }
    }
    return removed;
  }

  size(): number {
    return this.entries.size;
  }

  clear(): void {
    this.entries.clear();
  }

  dispose(): void {
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = null;
    }
    this.entries.clear();
  }
}

interface PrismaStoredRow {
  requestHash: string;
  status: string;
  statusCode: number | null;
  responseJson: string | null;
  createdAt?: Date | null;
  updatedAt?: Date | null;
  expiresAt?: Date | null;
}

/**
 * Durable Prisma-backed {@link IdempotencyStore} compatible with the existing
 * `IdempotencyKey` database model.
 */
export class PrismaIdempotencyStore implements IdempotencyStore {
  private readonly nowFn: () => number;

  constructor(options: { now?: () => number } = {}) {
    this.nowFn = options.now ?? (() => Date.now());
  }

  async reserve(params: {
    userId: string;
    scope: string;
    key: string;
    requestHash: string;
    ttlMs: number;
    inProgressTimeoutMs: number;
  }): Promise<ReserveOutcome> {
    const { userId, scope, key, requestHash, ttlMs, inProgressTimeoutMs } =
      params;
    const where = { userId_scope_key: { userId, scope, key } };
    const nowMs = this.nowFn();

    const existing = (await prisma.idempotencyKey.findUnique({
      where,
    })) as PrismaStoredRow | null;

    if (existing) {
      const isExpired =
        existing.expiresAt !== undefined &&
        existing.expiresAt !== null &&
        existing.expiresAt.getTime() <= nowMs;

      if (!isExpired) {
        if (existing.requestHash !== requestHash) {
          return { kind: "conflict" };
        }
        if (existing.status === "completed") {
          return {
            kind: "replay",
            response: deserializeCachedEnvelope(
              existing.statusCode,
              existing.responseJson
            ),
          };
        }
        const started = (existing.updatedAt ?? existing.createdAt)?.getTime();
        if (
          existing.status === "in_progress" &&
          started !== undefined &&
          nowMs - started <= inProgressTimeoutMs
        ) {
          return { kind: "in_progress" };
        }
      }

      const { count } = await prisma.idempotencyKey.updateMany({
        where: {
          userId,
          scope,
          key,
          OR: [
            { expiresAt: { lte: new Date(nowMs) } },
            { status: "failed", requestHash },
            {
              status: "in_progress",
              requestHash,
              updatedAt: { lt: new Date(nowMs - inProgressTimeoutMs) },
            },
          ],
        } as never,
        data: {
          requestHash,
          status: "in_progress",
          statusCode: null,
          responseJson: null,
          expiresAt: new Date(nowMs + ttlMs),
        } as never,
      });

      if (count !== 1) {
        const winner = (await prisma.idempotencyKey.findUnique({
          where,
        })) as PrismaStoredRow | null;
        if (!winner) return { kind: "in_progress" };
        if (winner.requestHash !== requestHash) return { kind: "conflict" };
        if (winner.status === "completed") {
          return {
            kind: "replay",
            response: deserializeCachedEnvelope(
              winner.statusCode,
              winner.responseJson
            ),
          };
        }
        return { kind: "in_progress" };
      }

      return { kind: "acquired" };
    }

    try {
      await prisma.idempotencyKey.create({
        data: {
          userId,
          scope,
          key,
          requestHash,
          status: "in_progress",
          statusCode: null,
          responseJson: null,
          expiresAt: new Date(nowMs + ttlMs),
        } as never,
      });
      return { kind: "acquired" };
    } catch (error) {
      if (!isUniqueConstraintError(error)) throw error;

      const winner = (await prisma.idempotencyKey.findUnique({
        where,
      })) as PrismaStoredRow | null;
      if (!winner) throw error;
      if (winner.requestHash !== requestHash) return { kind: "conflict" };
      if (winner.status === "completed") {
        return {
          kind: "replay",
          response: deserializeCachedEnvelope(
            winner.statusCode,
            winner.responseJson
          ),
        };
      }
      return { kind: "in_progress" };
    }
  }

  async complete(params: {
    userId: string;
    scope: string;
    key: string;
    response: CachedIdempotencyResponse;
    ttlMs: number;
  }): Promise<void> {
    const nowMs = this.nowFn();
    await prisma.idempotencyKey.update({
      where: {
        userId_scope_key: {
          userId: params.userId,
          scope: params.scope,
          key: params.key,
        },
      },
      data: {
        status: "completed",
        statusCode: params.response.statusCode,
        responseJson: serializeCachedEnvelope(params.response),
        expiresAt: new Date(nowMs + params.ttlMs),
      } as never,
    });
  }

  async fail(params: {
    userId: string;
    scope: string;
    key: string;
  }): Promise<void> {
    await prisma.idempotencyKey.update({
      where: {
        userId_scope_key: {
          userId: params.userId,
          scope: params.scope,
          key: params.key,
        },
      },
      data: {
        status: "failed",
        statusCode: null,
        responseJson: null,
      } as never,
    });
  }

  async purgeExpired(now?: Date): Promise<number> {
    const cutoff = now ?? new Date(this.nowFn());
    const result = await prisma.idempotencyKey.deleteMany({
      where: { expiresAt: { lte: cutoff } } as never,
    });
    return result.count;
  }
}

export interface IdempotencyMiddlewareOptions {
  /** Logical operation scope (e.g. `"settlement.execute"`, `"expense.settle"`). */
  scope: string;
  /** Storage backend; defaults to {@link PrismaIdempotencyStore}. */
  store?: IdempotencyStore;
  /** When `true`, requests omitting the idempotency header fail with 400. */
  required?: boolean;
  /** Primary header name to inspect; defaults to `"idempotency-key"`. */
  headerName?: string;
  /** Also accept `X-Idempotency-Key` when the primary header is absent (default `true`). */
  acceptLegacyHeader?: boolean;
  /** Optional resolver binding the key to a route resource identifier (e.g. expense/group ID). */
  resourceId?: (req: FastifyRequest) => string | undefined;
  /** Optional resolver for the caller identity; defaults to `req.user?.id`. */
  getUserId?: (req: FastifyRequest) => string | undefined;
  /** Retention window in ms for completed entries; defaults to `config.IDEMPOTENCY_TTL_MS`. */
  ttlMs?: number;
  /** Abandonment timeout in ms for `in_progress` reservations; defaults to `config.IDEMPOTENCY_IN_PROGRESS_TIMEOUT_MS`. */
  inProgressTimeoutMs?: number;
  /** Response headers captured and replayed verbatim. */
  cachedHeaders?: readonly string[];
}

export interface IdempotencyMiddlewareHooks {
  preHandler: preHandlerHookHandler;
  onSend: onSendHookHandler;
}

function captureResponseHeaders(
  reply: FastifyReply,
  headerNames: readonly string[]
): Record<string, string> {
  const captured: Record<string, string> = {};
  for (const name of headerNames) {
    const value = reply.getHeader(name);
    if (value === undefined || value === null) continue;
    captured[name.toLowerCase()] = Array.isArray(value)
      ? value.join(", ")
      : String(value);
  }
  return captured;
}

function parseOutgoingPayload(payload: unknown): unknown {
  if (typeof payload !== "string") return payload;
  try {
    return JSON.parse(payload);
  } catch {
    return payload;
  }
}

/**
 * Create a paired Fastify `{ preHandler, onSend }` idempotency middleware for
 * payment, treasury, or expense settlement routes.
 */
export function createIdempotencyMiddleware(
  options: IdempotencyMiddlewareOptions
): IdempotencyMiddlewareHooks {
  const store = options.store ?? new PrismaIdempotencyStore();
  const required = options.required ?? false;
  const headerName = options.headerName ?? STANDARD_IDEMPOTENCY_HEADER;
  const acceptLegacyHeader = options.acceptLegacyHeader ?? true;
  const ttlMs = options.ttlMs ?? config.IDEMPOTENCY_TTL_MS;
  const inProgressTimeoutMs =
    options.inProgressTimeoutMs ?? config.IDEMPOTENCY_IN_PROGRESS_TIMEOUT_MS;
  const cachedHeaders =
    options.cachedHeaders ?? DEFAULT_CACHED_RESPONSE_HEADERS;

  const preHandler: preHandlerHookHandler = async (req, reply) => {
    const key = extractIdempotencyKeyHeader(
      req.headers as Record<string, unknown>,
      { headerName, acceptLegacyHeader }
    );

    if (!key) {
      if (required) {
        throw Errors.badRequest(
          "missing_idempotency_key",
          `${headerName} header is required for ${options.scope}`
        );
      }
      return;
    }

    const userId = options.getUserId ? options.getUserId(req) : req.user?.id;
    if (!userId) {
      throw Errors.unauthorized("Authentication required");
    }

    const resourceId = options.resourceId?.(req);
    const requestHash = computeIdempotencyRequestHash(
      options.scope,
      req.body ?? null,
      resourceId
    );

    const outcome = await store.reserve({
      userId,
      scope: options.scope,
      key,
      requestHash,
      ttlMs,
      inProgressTimeoutMs,
    });

    if (outcome.kind === "conflict") {
      throw Errors.conflict(
        "idempotency_conflict",
        "Idempotency-Key already used with a different request payload"
      );
    }

    if (outcome.kind === "in_progress") {
      throw Errors.conflict(
        "idempotency_in_progress",
        "A request with this Idempotency-Key is still being processed. Retry shortly."
      );
    }

    if (outcome.kind === "replay") {
      for (const [name, value] of Object.entries(outcome.response.headers)) {
        reply.header(name, value);
      }
      reply.header(IDEMPOTENT_REPLAY_HEADER, "true");
      return reply.code(outcome.response.statusCode).send(outcome.response.body);
    }

    req.idempotencyMiddleware = {
      store,
      userId,
      scope: options.scope,
      key,
      ttlMs,
      cachedHeaders,
      recording: true,
    };
  };

  const onSend: onSendHookHandler = async (req, reply, payload) => {
    const state = req.idempotencyMiddleware;
    if (!state || !state.recording) return payload;
    state.recording = false;

    const succeeded = reply.statusCode >= 200 && reply.statusCode < 300;
    try {
      if (succeeded) {
        await state.store.complete({
          userId: state.userId,
          scope: state.scope,
          key: state.key,
          ttlMs: state.ttlMs,
          response: {
            statusCode: reply.statusCode,
            headers: captureResponseHeaders(reply, state.cachedHeaders),
            body: parseOutgoingPayload(payload),
          },
        });
      } else {
        await state.store.fail({
          userId: state.userId,
          scope: state.scope,
          key: state.key,
        });
      }
    } catch (error) {
      req.log.error(
        { err: error, scope: state.scope },
        "failed to persist idempotency middleware response"
      );
    }

    return payload;
  };

  return { preHandler, onSend };
}

/**
 * Convenience helper to attach the idempotency `onSend` hook at the Fastify
 * plugin/scope level while returning the route-level `preHandler`.
 */
export function registerIdempotencyHooks(
  app: FastifyInstance,
  options: IdempotencyMiddlewareOptions
): preHandlerHookHandler {
  const { preHandler, onSend } = createIdempotencyMiddleware(options);
  app.addHook("onSend", onSend);
  return preHandler;
}
