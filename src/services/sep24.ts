/**
 * SEP-24 anchor callback verification and state application.
 *
 * Anchors report deposit and withdrawal progress asynchronously: instead of
 * Mergepay polling `GET /transaction` on every session, the anchor POSTs a
 * status update whenever a transfer moves. Those callbacks arrive from the
 * public internet with no session and no bearer token, so the only thing that
 * distinguishes a real anchor from an attacker is an HMAC-SHA256 signature
 * computed over the *exact bytes* the anchor sent.
 *
 * ## Why the raw body matters
 *
 * The signature covers the serialized payload, not the parsed object. Once
 * Fastify has parsed JSON, key order, whitespace, and numeric formatting are
 * all lost, and re-serializing produces different bytes than the anchor
 * signed — every signature would fail. The route therefore buffers the raw
 * body (see `src/routes/webhooks.ts`) and hands it here untouched.
 *
 * ## Verification rules
 *
 *  - The signature header is parsed leniently (`sha256=<hex>` or bare hex) but
 *    compared strictly, in constant time, against an HMAC of the raw body
 *    keyed by the configured per-anchor secret.
 *  - A missing, malformed, or non-matching signature is rejected *before* the
 *    body is parsed or any database work happens. Nothing about which check
 *    failed is returned to the caller.
 *  - A timestamp header, when the anchor sends one, bounds replay: a signature
 *    is only accepted inside `SEP24_WEBHOOK_TOLERANCE_MS` of now. Anchors that
 *    do not send one are unaffected.
 *
 * ## State application
 *
 * Applying the update is delegated to `applyAnchorSessionTransition`, which
 * validates the transition against the finite state map and writes its audit
 * record inside the same database transaction as the status change. That makes
 * duplicate and out-of-order deliveries no-ops rather than regressions, which
 * matters because anchors retry aggressively and give no ordering guarantee.
 */
import crypto from "node:crypto";
import type { AnchorSession } from "@prisma/client";
import { config } from "../config";
import { prisma } from "../db";
import { ErrorCode, Errors } from "../errors";
import { validateAmount } from "../lib/money";
import {
  DEFAULT_SEP24_DEPOSIT_LIMITS,
  parseSep24DepositLimitsConfig,
  sep24CallbackSchema,
  sep24DepositLimitCheckSchema,
  validateSep24DepositRequest,
  validateSep24WithdrawalRequest,
  type Sep24Callback,
  type Sep24DepositAssetLimits,
} from "../schemas/sep24";
import { audit, logActionTx } from "./audit";
import { AuditAction } from "./audit-actions";
import { anchorService, mapAnchorStatus } from "./anchor";
import { applyAnchorSessionTransition } from "./anchor-status";
import {
  applyWithdrawalTransition,
  mapAnchorStatusToWithdrawalStatus,
} from "./withdrawal-status";
import { validateAsset } from "./assets";
import {
  accountPublicKeys,
  anchorTransactionAuditMetadata,
  sep24CallbackAuditMetadata,
  sep24LifecycleAction,
  sep24StartAction,
} from "./sep24-audit";
import { sanitizeStatusReason } from "./sep24-status";
import { parseSep24TransactionResponse } from "./anchor-schemas";
import { isTerminalSep24Status } from "./sep24-types";

/** Header carrying the anchor's HMAC-SHA256 signature over the raw body. */
export const SEP24_SIGNATURE_HEADER = "x-sep24-signature";

/**
 * Optional header carrying the signing timestamp (seconds or milliseconds
 * since the epoch). Present, it bounds how long a captured request stays
 * replayable; absent, signature verification alone is the gate.
 */
export const SEP24_TIMESTAMP_HEADER = "x-sep24-timestamp";

/** Signature encodings anchors are known to emit. */
const SIGNATURE_PREFIX = "sha256=";

// The callback payload contract lives in src/schemas/sep24.ts — the single
// source of truth shared by every SEP-24 callback surface. It is re-exported
// here so HMAC-authenticated callers keep one obvious import home.
export { sep24CallbackSchema };
export type { Sep24Callback };

/** Why a callback was rejected. Never returned to the caller — logs only. */
export type Sep24RejectionReason =
  | "missing_signature"
  | "malformed_signature"
  | "invalid_signature"
  | "stale_timestamp";

export interface Sep24VerificationResult {
  valid: boolean;
  reason?: Sep24RejectionReason;
}

function constantTimeEqualHex(a: string, b: string): boolean {
  // timingSafeEqual throws on length mismatch, which would itself leak length
  // through an exception path, so the lengths are compared first and the
  // comparison is skipped rather than attempted.
  if (a.length !== b.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex"));
  } catch {
    return false;
  }
}

/** Normalize `sha256=<hex>` / bare hex to lowercase hex, or null if unusable. */
function normalizeSignature(raw: unknown): string | null {
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value !== "string") return null;

  const trimmed = value.trim();
  const hex = trimmed.toLowerCase().startsWith(SIGNATURE_PREFIX)
    ? trimmed.slice(SIGNATURE_PREFIX.length)
    : trimmed;

  // A SHA-256 HMAC is always 64 hex characters. Anything else is malformed
  // input, not a failed comparison, and is rejected without touching the key.
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) return null;
  return hex.toLowerCase();
}

/** Parse a seconds- or milliseconds-precision epoch header. */
function parseTimestamp(raw: unknown): number | null {
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value !== "string" && typeof value !== "number") return null;

  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return null;

  // Values below ~1e12 are seconds; anchors differ, and guessing wrong by a
  // factor of 1000 would make every callback look stale.
  return numeric < 1e12 ? numeric * 1000 : numeric;
}

/** Compute the expected signature for a payload. Exported for tests. */
export function signSep24Payload(rawBody: string | Buffer, secret: string): string {
  return crypto.createHmac("sha256", secret).update(rawBody).digest("hex");
}

/**
 * Verify an anchor callback's HMAC-SHA256 signature over the raw request body.
 *
 * The secret is resolved per anchor so a compromised anchor credential cannot
 * be used to forge updates attributed to another.
 */
export function verifySep24Signature(params: {
  rawBody: string | Buffer;
  headers: Record<string, unknown>;
  secret?: string;
  now?: number;
}): Sep24VerificationResult {
  const { rawBody, headers, now = Date.now() } = params;
  const secret = params.secret ?? resolveAnchorSecret();

  const provided = normalizeSignature(headers[SEP24_SIGNATURE_HEADER]);
  if (provided === null) {
    const present = headers[SEP24_SIGNATURE_HEADER] !== undefined;
    return { valid: false, reason: present ? "malformed_signature" : "missing_signature" };
  }

  // Replay bound. Checked before the HMAC so a captured-and-replayed request
  // is rejected on age even though its signature is, by construction, valid.
  const timestamp = parseTimestamp(headers[SEP24_TIMESTAMP_HEADER]);
  if (timestamp !== null) {
    if (Math.abs(now - timestamp) > config.SEP24_WEBHOOK_TOLERANCE_MS) {
      return { valid: false, reason: "stale_timestamp" };
    }
  }

  const expected = signSep24Payload(rawBody, secret);
  if (!constantTimeEqualHex(provided, expected)) {
    return { valid: false, reason: "invalid_signature" };
  }

  return { valid: true };
}

/**
 * The signing secret for an anchor.
 *
 * Secrets live in configuration, never in the database, so rotating one is a
 * deploy rather than a migration. `SEP24_WEBHOOK_SECRETS` holds the per-anchor
 * map (`name:secret,name:secret`); `ANCHOR_WEBHOOK_SECRET` remains the default
 * for single-anchor deployments, which is every deployment today.
 */
export function resolveAnchorSecret(anchorName?: string): string {
  if (anchorName) {
    const perAnchor = anchorWebhookSecrets().get(anchorName);
    if (perAnchor) return perAnchor;
  }
  return config.ANCHOR_WEBHOOK_SECRET;
}

let secretMapCache: Map<string, string> | null = null;

function anchorWebhookSecrets(): Map<string, string> {
  if (secretMapCache) return secretMapCache;

  const map = new Map<string, string>();
  for (const entry of config.SEP24_WEBHOOK_SECRETS.split(",")) {
    const trimmed = entry.trim();
    if (!trimmed) continue;

    // Split on the first separator only: a secret may legitimately contain ':'.
    const separator = trimmed.indexOf(":");
    if (separator <= 0) continue;

    const name = trimmed.slice(0, separator).trim();
    const secret = trimmed.slice(separator + 1).trim();
    if (name && secret) map.set(name, secret);
  }

  secretMapCache = map;
  return map;
}

/** Drop the parsed secret map. Tests mutate config between cases. */
export function resetAnchorSecretCache(): void {
  secretMapCache = null;
}

/**
 * Anchor statuses that mean the transfer will not complete, but which are not
 * themselves values `AnchorSession.status` can hold. SEP-24 defines several
 * distinct terminal failures (`no_market`, `too_small`, `too_large`,
 * `expired`); Mergepay tracks one failure state.
 *
 * Collapsing them here rather than at the session layer matters: an unmapped
 * status reaching `applyAnchorSessionTransition` is coerced to
 * `pending_anchor`, which would leave a dead transfer looking like one still
 * in flight — the exact misreading a status callback exists to prevent. The
 * anchor's own wording is preserved separately in the audit metadata.
 */
const TERMINAL_FAILURE_STATUSES = new Set([
  "error",
  "expired",
  "no_market",
  "too_small",
  "too_large",
]);

/** Normalize a raw anchor status onto the session status vocabulary. */
export function toSessionStatus(rawStatus: string): string {
  const mapped = mapAnchorStatus(rawStatus);
  return TERMINAL_FAILURE_STATUSES.has(mapped) ? "error" : mapped;
}

export interface Sep24ApplyResult {
  /** Sessions matched by the callback's external transaction id. */
  matched: number;
  /** Sessions whose status actually advanced. */
  updated: number;
  /** The normalized Mergepay status the callback mapped to. */
  status: string;
}

/**
 * Apply a verified callback to every anchor session tracking its transaction.
 *
 * Each session transitions through `applyAnchorSessionTransition`, so the
 * finite state map decides whether the update applies and the audit record is
 * written atomically with the status change. A callback for a transaction
 * Mergepay does not track is not an error — anchors legitimately broadcast for
 * sessions started elsewhere — but it is audited so operators can see it.
 */
export async function applySep24Callback(
  callback: Sep24Callback
): Promise<Sep24ApplyResult> {
  const status = toSessionStatus(callback.rawStatus);

  const sessions = await prisma.anchorSession.findMany({
    where: { externalTransactionId: callback.externalTransactionId },
    select: { id: true, status: true, kind: true, userId: true },
  });

  const correlationId = `job_sep24_webhook_${callback.externalTransactionId}`;
  const withdrawal = await prisma.withdrawal?.findUnique?.({
    where: { anchorTxId: callback.externalTransactionId },
  });
  if (withdrawal) {
    const wKeys = await accountPublicKeys([withdrawal.userId]);
    await applyWithdrawalTransition({
      withdrawalId: withdrawal.id,
      nextStatus: mapAnchorStatusToWithdrawalStatus(mapAnchorStatus(callback.rawStatus)),
      source: "webhook",
      correlationId,
      auditAction: sep24LifecycleAction("withdrawal", callback.rawStatus),
      auditMetadata: sep24CallbackAuditMetadata(callback),
      actorPublicKey: wKeys.get(withdrawal.userId),
    });
  }

  if (sessions.length === 0) {
    await audit({
      correlationId,
      action: AuditAction.SEP24_WEBHOOK_UNMATCHED,
      entityType: "anchor_session",
      entityId: callback.externalTransactionId,
      outcome: "failure",
      metadata: sep24CallbackAuditMetadata(callback),
    });
    return { matched: 0, updated: 0, status };
  }

  const publicKeys = await accountPublicKeys(sessions.map((session) => session.userId));
  const callbackMetadata = sep24CallbackAuditMetadata(callback);

  let updated = 0;
  for (const session of sessions) {
    const result = await applyAnchorSessionTransition({
      sessionId: session.id,
      nextStatus: status,
      source: "webhook",
      correlationId,
      rawStatus: callback.rawStatus,
      extraData: buildExtraData(callback),
      reason: sanitizeStatusReason(callback.message),
      auditAction: sep24LifecycleAction(session.kind, status),
      auditMetadata: callbackMetadata,
      actorPublicKey: publicKeys.get(session.userId),
    });
    if (result.changed) updated += 1;
  }

  // The per-session audit rows written inside the transition transaction record
  // *what* changed. This one records that a signed callback was accepted at
  // all, which is the record an operator needs when a status did not move
  // because the transition was disallowed rather than because nothing arrived.
  await audit({
    correlationId: `job_sep24_webhook_${callback.externalTransactionId}`,
    action: AuditAction.SEP24_WEBHOOK_APPLIED,
    entityType: "anchor_session",
    entityId: callback.externalTransactionId,
    metadata: {
      ...callbackMetadata,
      status,
      matched: sessions.length,
      updated,
    },
  });

  return { matched: sessions.length, updated, status };
}

/**
 * Callback fields worth persisting alongside the transition. Only fields the
 * schema already carries — never the anchor JWT, and never the raw payload.
 */
function buildExtraData(callback: Sep24Callback) {
  const extra: Record<string, unknown> = {};
  // Sanitized on the way in, not only on the way out: this column is returned
  // to clients as `failureReason` on the session payload, and an anchor's
  // message is untrusted text.
  const reason = sanitizeStatusReason(callback.message);
  if (reason) extra.failureReason = reason;
  return Object.keys(extra).length > 0 ? extra : undefined;
}


/** Options for tracking and synchronizing an external SEP-24 transaction status (#877). */
export interface TrackSep24StatusOptions {
  sessionId?: string;
  externalTransactionId: string;
  anchorResponse?: unknown;
  rawStatus?: string;
  message?: string | null;
  source?: "user" | "webhook" | "poll";
  correlationId?: string | null;
}

/** Result of tracking an external SEP-24 transaction status (#877). */
export interface TrackSep24StatusResult {
  success: boolean;
  sessionId?: string;
  externalTransactionId: string;
  status: string;
  previousStatus?: string;
  changed: boolean;
  terminal: boolean;
  error?: string;
}

/**
 * Enhanced SEP-24 deposit and withdrawal status tracking service (#877).
 *
 * Validates anchor response payloads with Zod, normalizes transaction states,
 * and coordinates database transitions through applyAnchorSessionTransition
 * with resilient error recovery to ensure background workers and routes never crash.
 */
export async function trackSep24TransactionStatus(
  options: TrackSep24StatusOptions
): Promise<TrackSep24StatusResult> {
  const { externalTransactionId, source = "poll" } = options;

  try {
    let effectiveRawStatus = options.rawStatus;
    let effectiveMessage = options.message;
    let auditMetadata: Record<string, unknown> | undefined;
    let anchorKind: string | undefined;

    // If an external anchor response payload is supplied, validate it using Zod schema
    if (options.anchorResponse !== undefined) {
      const parsed = parseSep24TransactionResponse(options.anchorResponse);
      if (!parsed.success) {
        return {
          success: false,
          externalTransactionId,
          status: "unknown",
          changed: false,
          terminal: false,
          error: `Invalid anchor response payload: ${parsed.fields.join(", ")}`,
        };
      }
      effectiveRawStatus = parsed.transaction.status;
      anchorKind = parsed.transaction.kind;
      auditMetadata = anchorTransactionAuditMetadata(parsed.transaction);
      if (parsed.transaction.message) {
        effectiveMessage = parsed.transaction.message;
      }
    }

    if (!effectiveRawStatus) {
      return {
        success: false,
        externalTransactionId,
        status: "unknown",
        changed: false,
        terminal: false,
        error: "Missing transaction status in anchor update",
      };
    }

    const normalizedStatus = toSessionStatus(effectiveRawStatus);
    const terminal = isTerminalSep24Status(normalizedStatus);

    // Locate the corresponding AnchorSession by sessionId or externalTransactionId
    const session = options.sessionId
      ? await prisma.anchorSession.findUnique({
          where: { id: options.sessionId },
          select: { id: true, status: true, kind: true, externalTransactionId: true, userId: true },
        })
      : await prisma.anchorSession.findFirst({
          where: { externalTransactionId },
          select: { id: true, status: true, kind: true, externalTransactionId: true, userId: true },
        });

    if (!session) {
      return {
        success: true,
        externalTransactionId,
        status: normalizedStatus,
        changed: false,
        terminal,
        error: "No matching anchor session found in database",
      };
    }

    const previousStatus = session.status;
    const publicKeys = await accountPublicKeys([session.userId]);
    const transitionResult = await applyAnchorSessionTransition({
      sessionId: session.id,
      nextStatus: normalizedStatus,
      source,
      correlationId: options.correlationId ?? `job_sep24_track_${externalTransactionId}`,
      rawStatus: effectiveRawStatus,
      reason: sanitizeStatusReason(effectiveMessage),
      extraData: effectiveMessage ? { failureReason: sanitizeStatusReason(effectiveMessage) } : undefined,
      auditAction: sep24LifecycleAction(anchorKind ?? session.kind, normalizedStatus),
      auditMetadata,
      actorPublicKey: publicKeys.get(session.userId),
    });

    return {
      success: true,
      sessionId: session.id,
      externalTransactionId,
      status: normalizedStatus,
      previousStatus,
      changed: transitionResult.changed,
      terminal,
    };
  } catch (err) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    return {
      success: false,
      sessionId: options.sessionId,
      externalTransactionId,
      status: "error",
      changed: false,
      terminal: true,
      error: `Unexpected error tracking SEP-24 status: ${errorMsg}`,
    };
  }
}

// ─── Interactive deposit amount limits (#1326) ───────────────────────────────

export type Sep24DepositLimitViolationReason = "below_minimum" | "above_maximum";

export type Sep24DepositLimitCheckResult =
  | {
      valid: true;
      assetCode: string;
      amount: string;
      limits: Sep24DepositAssetLimits | null;
    }
  | {
      valid: false;
      reason: Sep24DepositLimitViolationReason;
      code:
        | typeof ErrorCode.DEPOSIT_AMOUNT_BELOW_MINIMUM
        | typeof ErrorCode.DEPOSIT_AMOUNT_ABOVE_MAXIMUM;
      message: string;
      assetCode: string;
      amount: string;
      limits: Sep24DepositAssetLimits;
    };

/**
 * Resolve configured SEP-24 deposit min/max limits for an asset code.
 * Precedence: explicit `overrides` -> `config.SEP24_DEPOSIT_LIMITS` -> `DEFAULT_SEP24_DEPOSIT_LIMITS`.
 */
export function getSep24DepositLimits(
  assetCode: string,
  overrides?: Readonly<Record<string, Sep24DepositAssetLimits>>
): Sep24DepositAssetLimits | null {
  const normalized = assetCode.trim().toUpperCase();
  if (!normalized) return null;

  if (overrides && overrides[normalized]) {
    return overrides[normalized];
  }

  const configured = parseSep24DepositLimitsConfig(config.SEP24_DEPOSIT_LIMITS);
  if (configured[normalized]) {
    return configured[normalized];
  }

  return DEFAULT_SEP24_DEPOSIT_LIMITS[normalized] ?? null;
}

/**
 * Validate a SEP-24 deposit amount against configured per-asset limits using
 * exact BigInt stroop comparisons (never floating-point arithmetic).
 */
export function checkSep24DepositAmountLimits(params: {
  assetCode: string;
  amount: string;
  limits?: Readonly<Record<string, Sep24DepositAssetLimits>>;
}): Sep24DepositLimitCheckResult {
  const parsed = sep24DepositLimitCheckSchema.parse({
    assetCode: params.assetCode,
    amount: params.amount,
  });

  const limits = getSep24DepositLimits(parsed.assetCode, params.limits);
  if (!limits) {
    return {
      valid: true,
      assetCode: parsed.assetCode,
      amount: parsed.amount,
      limits: null,
    };
  }

  const amountVal = validateAmount(parsed.amount);
  const minVal = validateAmount(limits.minAmount);
  const maxVal = validateAmount(limits.maxAmount);
  if (!amountVal.ok || !minVal.ok || !maxVal.ok) {
    return {
      valid: true,
      assetCode: parsed.assetCode,
      amount: parsed.amount,
      limits,
    };
  }

  if (amountVal.value.stroops < minVal.value.stroops) {
    return {
      valid: false,
      reason: "below_minimum",
      code: ErrorCode.DEPOSIT_AMOUNT_BELOW_MINIMUM,
      message: `Deposit amount ${parsed.amount} ${parsed.assetCode} is below the minimum limit of ${limits.minAmount} ${parsed.assetCode}`,
      assetCode: parsed.assetCode,
      amount: parsed.amount,
      limits,
    };
  }

  if (amountVal.value.stroops > maxVal.value.stroops) {
    return {
      valid: false,
      reason: "above_maximum",
      code: ErrorCode.DEPOSIT_AMOUNT_ABOVE_MAXIMUM,
      message: `Deposit amount ${parsed.amount} ${parsed.assetCode} exceeds the maximum limit of ${limits.maxAmount} ${parsed.assetCode}`,
      assetCode: parsed.assetCode,
      amount: parsed.amount,
      limits,
    };
  }

  return {
    valid: true,
    assetCode: parsed.assetCode,
    amount: parsed.amount,
    limits,
  };
}

/**
 * Enforce configured SEP-24 interactive deposit limits for a deposit request.
 *
 * On rejection, records a durable failure audit entry via `logActionTx` and
 * throws a structured 400 `AppError` carrying the asset, requested amount,
 * configured bounds, and violated boundary so clients receive an actionable
 * JSON error before any anchor network I/O is attempted.
 */
export async function enforceSep24DepositLimits(params: {
  assetCode: string;
  amount: string;
  actor: Sep24FlowActor;
  correlationId?: string | null;
  limits?: Readonly<Record<string, Sep24DepositAssetLimits>>;
}): Promise<void> {
  const result = checkSep24DepositAmountLimits({
    assetCode: params.assetCode,
    amount: params.amount,
    limits: params.limits,
  });

  if (result.valid) return;

  await prisma.$transaction(async (tx) => {
    await logActionTx(tx, {
      actorId: params.actor.id,
      actorType: "user",
      actorPublicKey: params.actor.stellarPublicKey,
      correlationId: params.correlationId ?? null,
      action: AuditAction.ANCHOR_DEPOSIT_FAILED,
      resourceType: "anchor_session",
      resourceId: `deposit_limit:${result.assetCode}`,
      outcome: "failure",
      metadata: {
        kind: "deposit",
        reason: result.reason,
        assetCode: result.assetCode,
        amount: result.amount,
        minAmount: result.limits.minAmount,
        maxAmount: result.limits.maxAmount,
      },
    });
  });

  throw Errors.badRequest(result.code, result.message, {
    assetCode: result.assetCode,
    amount: result.amount,
    minAmount: result.limits.minAmount,
    maxAmount: result.limits.maxAmount,
    limitType: result.reason === "below_minimum" ? "min" : "max",
  });
}

// ─── Interactive deposit / withdrawal initialization ───────────────────────

/** The two SEP-24 interactive flows this service starts. */
export type Sep24InteractiveKind = "deposit" | "withdrawal";

/** The authenticated caller starting a flow. Public key material only. */
export interface Sep24FlowActor {
  id: string;
  stellarPublicKey: string;
}

export interface StartSep24InteractiveParams {
  kind: Sep24InteractiveKind;
  /** The raw, unvalidated request body. Validated here with the shared schemas. */
  body: unknown;
  actor: Sep24FlowActor;
  /** Per-request correlation id recorded on the start audit row. */
  correlationId?: string | null;
}

export interface Sep24InteractiveStartResult {
  /** The created anchor session (not serialized — that is the route's job). */
  session: AnchorSession;
  /** The SEP-10 challenge the client signs to obtain an anchor token. */
  challenge: { transaction: string; networkPassphrase: string };
}

/**
 * Start a SEP-24 interactive deposit or withdrawal.
 *
 * This is the whole initiation flow, lifted out of the Fastify handlers so it
 * can be unit tested without an HTTP server:
 *
 *  1. Validate the payload with the shared SEP-24 request schema for the kind
 *     (a withdrawal must name its amount; both reject unknown fields).
 *  2. Validate the asset against the supported-asset registry *before* any
 *     anchor I/O, so an unsupported code never reaches the anchor.
 *  3. Fetch the anchor's stellar.toml and request a SEP-10 challenge for the
 *     caller's account.
 *  4. Create the `incomplete` anchor session and its start audit row in one
 *     transaction — a session without its audit record never commits.
 *
 * Anchors are only contacted after the payload and asset are known good; a
 * validation failure therefore costs no upstream call.
 */
export async function startSep24InteractiveFlow(
  params: StartSep24InteractiveParams
): Promise<Sep24InteractiveStartResult> {
  const { kind, actor, correlationId = null } = params;

  const body =
    kind === "deposit"
      ? validateSep24DepositRequest(params.body)
      : validateSep24WithdrawalRequest(params.body);

  validateAsset(body.assetCode, body.assetIssuer);

  if (kind === "deposit" && body.amount !== undefined) {
    await enforceSep24DepositLimits({
      assetCode: body.assetCode,
      amount: body.amount,
      actor,
      correlationId,
    });
  }

  const toml = await anchorService.getToml(config.ANCHOR_HOME_DOMAIN);
  const challenge = await anchorService.getChallenge(
    toml.webAuthEndpoint,
    actor.stellarPublicKey
  );

  const session = await prisma.$transaction(async (tx) => {
    const created = await tx.anchorSession.create({
      data: {
        userId: actor.id,
        anchorName: body.anchorName ?? config.ANCHOR_NAME,
        kind,
        assetCode: body.assetCode,
        status: "incomplete",
      },
    });
    await logActionTx(tx, {
      actorId: actor.id,
      correlationId,
      action: sep24StartAction(kind),
      resourceType: "anchor_session",
      resourceId: created.id,
      actorPublicKey: actor.stellarPublicKey,
      metadata: {
        kind,
        assetCode: body.assetCode,
        ...("amount" in body && body.amount ? { amount: body.amount } : {}),
      },
    });
    return created;
  });

  return { session, challenge };
}

/** Start a SEP-24 interactive deposit with strict asset and parameter validation. */
export async function initiateSep24Deposit(
  params: Omit<StartSep24InteractiveParams, "kind">
): Promise<Sep24InteractiveStartResult> {
  return startSep24InteractiveFlow({ ...params, kind: "deposit" });
}

/** Start a SEP-24 interactive withdrawal with strict asset and parameter validation. */
export async function initiateSep24Withdrawal(
  params: Omit<StartSep24InteractiveParams, "kind">
): Promise<Sep24InteractiveStartResult> {
  return startSep24InteractiveFlow({ ...params, kind: "withdrawal" });
}

// ─── Interactive session completion (deposit / withdrawal) ─────────────────

/** The inputs needed to exchange a signed SEP-10 envelope for an interactive URL. */
export interface CompleteSep24InteractiveParams {
  /** Signed SEP-10 challenge XDR obtained from the wallet. */
  signedXdr: string;
  kind: Sep24InteractiveKind;
  assetCode: string;
  /** Stellar public key of the authenticated account. */
  account: string;
}

export interface Sep24InteractiveCompletion {
  /** Anchor JWT obtained by exchanging the signed SEP-10 challenge. */
  token: string;
  /** Interactive URL and anchor transaction id returned by the anchor. */
  interactive: { url: string; id: string };
}

/**
 * Exchange a signed SEP-10 challenge for an anchor token and start the
 * interactive deposit or withdrawal session (#1065).
 *
 * Shared by the withdrawal confirmation route and the anchor session
 * completion route so both flows fetch stellar.toml, exchange the challenge,
 * and call the anchor's interactive endpoint through one implementation.
 */
export async function completeSep24Interactive(
  params: CompleteSep24InteractiveParams
): Promise<Sep24InteractiveCompletion> {
  const toml = await anchorService.getToml(config.ANCHOR_HOME_DOMAIN);
  const token = await anchorService.getToken(toml.webAuthEndpoint, params.signedXdr);
  const interactive = await anchorService.startInteractive({
    transferServer: toml.transferServerSep24,
    token,
    kind: params.kind,
    assetCode: params.assetCode,
    account: params.account,
  });
  return { token, interactive };
}
