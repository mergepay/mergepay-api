/**
 * Settlement routes.
 *
 * Two shapes of write live here and both are idempotent (see
 * src/services/idempotency.ts):
 *
 *  - **creation** (`POST /expenses/:id/settle`, `POST /groups/:id/settlements`)
 *    mints a settlement record and returns an *unsigned* XDR for the wallet to
 *    sign. `Idempotency-Key` is optional but honoured: a retry with the same
 *    key and an equivalent payload returns the original settlement and XDR
 *    instead of creating a second record.
 *  - **submission** (`POST /settlements/:id/confirm`) accepts the wallet's
 *    signed envelope. `Idempotency-Key` is optional but honoured here: existing
 *    clients keep working, and a wallet that retries with the same key gets its
 *    original response instead of a second on-chain submission.
 *
 * The API never holds a private key. Everything Horizon-facing lives in
 * src/services/stellar.ts so it can be mocked in tests.
 */
import { FastifyInstance } from "fastify";
import { z } from "zod";
import { prisma } from "../db";
import {
  openApiBody,
  openApiEnvelope,
  openApiErrorResponses,
  openApiIdParams,
  openApiResponse,
} from "../lib/openapi";
import { config } from "../config";
import { Errors } from "../errors";
import { requireUser } from "../plugins/auth";
import { requireActiveMembership, requireMembership } from "../services/access";
import { requireGroupRole } from "../plugins/group-access";
import { stellar, memoText } from "../services/stellar";
import { validateSettlementXdr } from "../services/settlement-xdr";
import { shortCode } from "../services/codes";
import { audit, logActionTx } from "../services/audit";
import { AuditAction } from "../services/audit-actions";
import { settlementFailureFields } from "../services/settlement-failure";
import { rateLimited } from "../lib/rate-limit";
import {
  listGroupSettlements,
  settlementListQuerySchema,
} from "../services/settlement-history";
import {
  assertValidRange as assertValidLedgerRange,
  includesType as includesLedgerType,
  ledgerDateFilter,
  ledgerQuerySchema,
} from "../services/ledger";
import {
  readIdempotencyKey,
  readIdempotentResponse,
  runIdempotent,
} from "../services/idempotency";
import {
  serializeSettlement,
  serializeExpense,
  serializeTreasuryTx,
} from "../serializers";
import {
  buildPage,
  cursorFilter,
  cursorOrderBy,
  requireCursor,
  takeForPage,
} from "../lib/pagination";
import {
  loadGroupBalancesWithSuggestionsByAsset,
  groupPrimaryAsset,
  verifySettlementLimit,
} from "../services/group-balances";
import { balanceAssetKey, type Suggestion } from "../services/settlement";
import {
  freeformSettlementPayloadSchema,
  settleExpenseBodySchema,
  settlementConfirmPayloadSchema,
  settlementExecutePayloadSchema,
  type FreeformSettlementPayload,
  type SettleExpensePayload,
  type SettlementConfirmPayload,
  type SettlementExecutePayload,
} from "../schemas/expense";
import { settlementIntentSchema, settlementShareSchema } from "../validations/settlement";
import { validateRequest } from "../middleware/validate-request";
import { intentExpiry, secondsUntilExpiry } from "../lib/time-bounds";
import {
  isTerminalSettlementStatus,
  resolveSettlementStatus,
  toFailureInfo,
  toPublicStatus,
} from "../services/settlement-status";
import { applySettlementTransition } from "../services/settlement-machine";
import { recordStatusTransitionInTransaction } from "../services/status-history";
import {
  assertPreflightResult,
  evaluatePreflight,
} from "../services/settlement-preflight";

// `StatusHistory` is a polymorphic table keyed by `(entityType, entityId)` with
// no foreign key, so Prisma cannot include it from a settlement. Asking for it
// was a `PrismaClientValidationError` — every route below 500s before this line
// is reached. Read history with `getStatusHistory()` instead.
const settlementInclude = { from: true, to: true } as const;

/** Every route in this file takes a single opaque resource id. */
const idParamSchema = z.object({ id: z.string().min(1).max(64) });

type ConfirmResponse = { settlement: ReturnType<typeof serializeSettlement> };

/**
 * A settlement's public identifier: either its cuid or its short code. Both are
 * unique. Constrained to the characters those identifiers actually use, so a
 * malformed path is a validation error before it reaches the database.
 */
const settlementIdParamSchema = z.object({
  id: z
    .string()
    .min(4)
    .max(64)
    .regex(/^[A-Za-z0-9_-]+$/, "Not a valid settlement identifier"),
});

/*
 * Request bodies are validated by the shared schemas in
 * src/validations/settlement.ts (#644). Execution takes the settlement id in
 * the body rather than the path: the idempotency reservation hashes the body,
 * so putting every field that defines the request there is what makes "same
 * key, different request" detectable at all — a path parameter would sit
 * outside the hash. Those schemas are strict, bounded, and asset/amount-aware;
 * this file does not re-declare them.
 */

/** Request-body schemas used for OpenAPI documentation of the settlement
 * creation routes (both routes validate the payload with Zod in-handler; the
 * schemas here render the accepted shapes in the Swagger UI). */
const settleBodyDocSchema = z.object({
  assetCode: z.string().max(12).optional(),
  assetIssuer: z.string().nullable().optional(),
  // `.min(MIN)` rather than `.positive()`: under OpenAPI 3, zod-to-json-schema
  // renders `.positive()` as the draft-04 `exclusiveMinimum: true` form, which
  // @fastify/swagger rejects on a route schema. Bounds mirror
  // `intentValiditySchema` (src/lib/time-bounds.ts) so the documented shape
  // matches what the handler enforces.
  validitySeconds: z.number().int().min(30).max(300).optional(),
});

const freeformSettleBodyDocSchema = z.object({
  toUserId: z.string(),
  amount: z.string(),
  assetCode: z.string().max(12),
  assetIssuer: z.string().nullable().optional(),
  // Mirrors `intentValiditySchema` bounds (30-300s); see settleBodyDocSchema.
  validitySeconds: z.number().int().min(30).max(300).optional(),
});

const settlementStatusQuerySchema = z.object({
  /**
   * Whether to consult Horizon for on-chain confirmation. On by default —
   * confirming a payment is the point of the endpoint — but a client rendering
   * a list can pass `refresh=false` to read only persisted state.
   */
  refresh: z
    .enum(["true", "false"])
    .default("true")
    .transform((value) => value === "true"),
});

export default async function settlementRoutes(app: FastifyInstance) {
  app.addHook("preHandler", app.authenticate);

  // Settlement submission builds a real Stellar payment XDR (create) or
  // hands a signed one off for submission (confirm) — both are the kind of
  // expensive, state-changing operation that needs its own explicit budget
  // rather than sharing the blanket global limit, and neither shares a bucket
  // with the read routes below. Both policies run as a preHandler (after the
  // app.authenticate hook above sets req.user) so the key is the authenticated
  // user rather than falling back to IP.
  const createLimit = rateLimited("settlementCreate");
  const confirmLimit = rateLimited("settlementConfirm");
  const executeLimit = rateLimited("settlementExecute");

  // -- settle a specific expense share ----------------------------------------
  app.post(
    "/expenses/:id/settle",
    {
      ...createLimit,
      // The body is validated by `validateRequest` before the handler runs
      // (#1095); the group plugin keeps the membership guard ahead of it, so a
      // non-member still gets 403 rather than a 400 about the body.
      preHandler: [
        requireGroupRole("member", { param: "id", fromExpense: true, active: true }),
        validateRequest({ params: idParamSchema, body: settleExpenseBodySchema }),
      ],
      schema: {
        tags: ["Settlements"],
        summary: "Settle your share of an expense",
        params: openApiIdParams(),
        body: openApiBody(settleBodyDocSchema),
        response: {
          ...openApiEnvelope("settlement"),
          ...openApiErrorResponses(400, 401, 403, 404, 409, 429),
        },
      },
    },
    async (req) => {
    const auth = requireUser(req);
    const { id: expenseId } = req.params as { id: string };
    // Validated by the preHandler: the optional asset override and the
    // signing window. assetCode omitted means "use the expense's own asset".
    const body = req.body as SettleExpensePayload;
    const idempotencyKey = readIdempotencyKey(req.headers);

    const expense = await prisma.expense.findUnique({
      where: { id: expenseId },
      include: { shares: true, payer: true },
    });
    if (!expense) throw Errors.notFound("Expense not found");
    await requireActiveMembership(expense.groupId, auth.id);

    const payerMembership = await prisma.groupMember.findUnique({
      where: { groupId_userId: { groupId: expense.groupId, userId: expense.payerUserId } },
      select: { userId: true },
    });
    if (!payerMembership) {
      throw Errors.badRequest("invalid_payer", "Expense payer is no longer an active group member");
    }

    const myShare = expense.shares.find((s) => s.userId === auth.id);
    if (!myShare) throw Errors.badRequest("no_share", "You have no share in this expense");
    if (myShare.status === "settled") {
      throw Errors.conflict("already_settled", "Your share is already settled");
    }
    if (expense.payerUserId === auth.id) {
      throw Errors.badRequest("payer_share", "You are the payer of this expense");
    }

    // The share being settled is the amount that will move on-chain. Validate
    // it against the same stroop-exact rules as a request amount, so a corrupt
    // row fails here instead of producing an unbuildable envelope later.
    const share = settlementShareSchema.parse({
      userId: auth.id,
      amount: myShare.shareAmount.toString(),
    });

    const assetCode = body.assetCode ?? expense.assetCode;
    const assetIssuer =
      body.assetCode !== undefined ? body.assetIssuer ?? null : expense.assetIssuer;

    return runIdempotent({
      userId: auth.id,
      scope: "settlement.create",
      key: idempotencyKey,
      resourceId: expenseId,
      payload: body,
      operation: async (tx) => {
        // Re-check inside the atomic unit: a concurrent request without an
        // idempotency key (or a different one) could have already settled
        // this share while this request was validating above.
        const freshShare = await tx.expenseShare.findUnique({ where: { id: myShare.id } });
        if (!freshShare || freshShare.status === "settled") {
          throw Errors.conflict("already_settled", "Your share is already settled");
        }

        // Database-level duplicate guard: even if the request-level idempotency
        // service is bypassed (e.g. no key, or a test double), the unique
        // constraint on (expenseShareId, idempotencyKey) catches duplicates.
        if (idempotencyKey) {
          const existing = await tx.settlement.findFirst({
            where: {
              expenseShareId: myShare.id,
              idempotencyKey,
              status: { notIn: ["failed"] },
            },
            select: { id: true, shortCode: true, status: true },
          });
          if (existing) {
            return {
              settlement: serializeSettlement(existing),
              xdr: null,
              networkPassphrase: config.networkPassphrase,
              duplicate: true,
            };
          }
        }

        const code = shortCode();
        const { expiresAt, validitySeconds } = intentExpiry(body.validitySeconds);
        const settlement = await tx.settlement.create({
          data: {
            shortCode: code,
            groupId: expense.groupId,
            fromUserId: auth.id,
            toUserId: expense.payerUserId,
            amount: myShare.shareAmount,
            assetCode,
            assetIssuer,
            status: "pending",
            memo: memoText(code),
            idempotencyKey: idempotencyKey ?? undefined,
            expenseId: expense.id,
            expenseShareId: myShare.id,
            expiresAt,
          },
          include: settlementInclude,
        });

        await recordStatusTransitionInTransaction(tx, {
          entityType: "settlement",
          entityId: settlement.id,
          newStatus: "pending",
          source: "api",
        });

        await tx.expenseShare.update({
          where: { id: myShare.id },
          data: { status: "settling" },
        });

        await logActionTx(tx, {
        correlationId: req.id,
          actorId: auth.id,
          groupId: expense.groupId,
          action: AuditAction.SETTLEMENT_CREATE,
          resourceType: "settlement",
          resourceId: settlement.id,
          metadata: {
            from: auth.id,
            to: expense.payerUserId,
            amount: myShare.shareAmount.toString(),
            assetCode,
            assetIssuer,
            expenseId: expense.id,
            // Split breakdown: how many participants shared this expense, and
            // how many of those shares were already settled before this one.
            shareCount: expense.shares.length,
            settledShareCount: expense.shares.filter((s) => s.status === "settled").length,
          },
        });

        const xdr = await buildSettlementXdr({
          fromPublicKey: auth.stellarPublicKey,
          toPublicKey: expense.payer.stellarPublicKey,
          assetCode,
          assetIssuer,
          amount: share.amount,
          memoCode: code,
          validitySeconds,
        });

        return {
          settlement: serializeSettlement(settlement),
          xdr,
          networkPassphrase: config.networkPassphrase,
          expiresAt: expiresAt.toISOString(),
          expiresInSeconds: secondsUntilExpiry(expiresAt),
        };
      },
    });
  });

  // -- freeform settle-up against net balance ---------------------------------
  app.post(
    "/groups/:id/settlements",
    {
      ...createLimit,
      preHandler: [
        requireGroupRole("member", { param: "id", active: true }),
        validateRequest({ params: idParamSchema, body: freeformSettlementPayloadSchema }),
      ],
      schema: {
        tags: ["Settlements"],
        summary: "Settle up against a group's net balance",
        params: openApiIdParams(),
        body: openApiBody(freeformSettleBodyDocSchema),
        response: {
          ...openApiEnvelope("settlement"),
          ...openApiErrorResponses(400, 401, 403, 404, 429),
        },
      },
    },
    async (req) => {
    const auth = requireUser(req);
    const { id: groupId } = req.params as { id: string };
    // Recipient id, on-chain amount, asset, and signing window were all
    // validated by the preHandler before any lookup or write.
    const body = req.body as FreeformSettlementPayload;
    const idempotencyKey = readIdempotencyKey(req.headers);

    if (body.toUserId === auth.id) {
      throw Errors.badRequest("self_settle", "You cannot settle with yourself");
    }
    const recipient = await prisma.groupMember.findUnique({
      where: { groupId_userId: { groupId, userId: body.toUserId } },
      include: { user: true },
    });
    if (!recipient) throw Errors.badRequest("invalid_recipient", "Recipient is not a member");

    return runIdempotent({
      userId: auth.id,
      scope: "settlement.create",
      key: idempotencyKey,
      resourceId: groupId,
      payload: body,
      operation: async (tx) => {
        await verifySettlementLimit(
          tx,
          groupId,
          auth.id,
          body.toUserId,
          body.amount
        );

        const code = shortCode();
        const { expiresAt, validitySeconds } = intentExpiry(body.validitySeconds);
        const settlement = await tx.settlement.create({
          data: {
            shortCode: code,
            groupId,
            fromUserId: auth.id,
            toUserId: body.toUserId,
            amount: body.amount,
            assetCode: body.assetCode,
            assetIssuer: body.assetIssuer ?? null,
            status: "pending",
            memo: memoText(code),
            idempotencyKey: idempotencyKey ?? undefined,
            expiresAt,
          },
          include: settlementInclude,
        });

        await recordStatusTransitionInTransaction(tx, {
          entityType: "settlement",
          entityId: settlement.id,
          newStatus: "pending",
          source: "api",
        });

        await logActionTx(tx, {
        correlationId: req.id,
          actorId: auth.id,
          actorPublicKey: auth.stellarPublicKey,
          groupId,
          action: AuditAction.SETTLEMENT_CREATE,
          resourceType: "settlement",
          resourceId: settlement.id,
          metadata: {
            from: auth.id,
            to: body.toUserId,
            amount: body.amount,
            assetCode: body.assetCode,
            assetIssuer: body.assetIssuer ?? null,
            // A freeform settle-up against the group's net balance, not tied
            // to a single expense's share split.
            freeform: true,
          },
        });

        const xdr = await buildSettlementXdr({
          fromPublicKey: auth.stellarPublicKey,
          toPublicKey: recipient.user.stellarPublicKey,
          assetCode: body.assetCode,
          assetIssuer: body.assetIssuer ?? null,
          amount: body.amount,
          memoCode: code,
          validitySeconds,
        });

        return {
          settlement: serializeSettlement(settlement),
          xdr,
          networkPassphrase: config.networkPassphrase,
          expiresAt: expiresAt.toISOString(),
          expiresInSeconds: secondsUntilExpiry(expiresAt),
        };
      },
    });
  });

  // -- confirm (submit signed xdr) --------------------------------------------
  app.post(
    "/settlements/:id/confirm",
    {
      ...confirmLimit,
      preHandler: [
        validateRequest({ params: idParamSchema, body: settlementConfirmPayloadSchema }),
      ],
      schema: {
        tags: ["Settlements"],
        summary: "Confirm a settlement with a signed transaction",
        description:
          "Validates the wallet's signed XDR against the original intent and submits it for on-chain execution. An optional `Idempotency-Key` replays the original response on retry; reusing it with a different body returns 409. Only the settlement's payer may confirm it.",
        params: openApiIdParams(),
        body: openApiBody(settlementConfirmPayloadSchema),
        response: {
          ...openApiEnvelope("settlement"),
          ...openApiErrorResponses(400, 401, 403, 404, 409, 429),
        },
      },
    },
    async (req) => {
    const auth = requireUser(req);
    const { id } = req.params as { id: string };
    const body = req.body as SettlementConfirmPayload;

    const idempotencyKey = readIdempotencyKey(req.headers);

    // Resolve a replay first, before XDR validation or any database mutation.
    // A retry with the same key must return the same response even if its new
    // payload would otherwise fail validation, and a different payload under
    // the same key must be a conflict rather than a fresh submission.
    const replay = await readIdempotentResponse<ConfirmResponse>({
      userId: auth.id,
      scope: "settlement.confirm",
      key: idempotencyKey,
      resourceId: id,
      payload: body,
    });
    if (replay !== undefined) {
      const replaySettlement = replay.settlement as { groupId?: string } | undefined;
      const groupId = replaySettlement?.groupId ?? (await prisma.settlement.findUnique({ where: { id }, select: { groupId: true } }))?.groupId;
      if (groupId) {
        await audit({
          userId: auth.id,
          groupId,
          action: AuditAction.SETTLEMENT_IDEMPOTENT_REPLAY,
          entityType: "settlement",
          entityId: id,
          metadata: { idempotencyKey, endpoint: "POST /settlements/:id/confirm" },
        });
      }
      return replay;
    }

    // Load the *original* intent and validate the signed envelope against it
    // BEFORE entering the idempotent operation. Two reasons: a validation
    // failure is never recorded as an idempotent success, and a transaction
    // that does not match what the API authorized is rejected before it can be
    // persisted, submitted to Horizon, or advance the settlement's status.
    const settlementRow = await prisma.settlement.findUnique({
      where: { id },
      include: settlementInclude,
    });
    if (!settlementRow) throw Errors.notFound("Settlement not found");
    await requireActiveMembership(settlementRow.groupId, auth.id);
    if (settlementRow.fromUserId !== auth.id) {
      throw Errors.forbidden("Only the payer can confirm this settlement");
    }

    try {
      validateSettlementXdr(body.signedXdr, settlementRow);
    } catch (err) {
      // `settlementFailureFields` classifies the error onto the same stable
      // vocabulary (src/services/settlement-failure.ts) persisted settlements
      // use, and scrubs the detail — never the signed envelope itself.
      const { failureCategory, failureReason } = settlementFailureFields(err);
      await audit({
        correlationId: req.id,
        userId: auth.id,
        groupId: settlementRow.groupId,
        action: AuditAction.SETTLEMENT_CONFIRM_VALIDATION_FAILED,
        entityType: "settlement",
        entityId: id,
        outcome: "failure",
        metadata: {
          // The message is the service's own stable text, never the envelope.
          reason: err instanceof Error ? err.message : "validation failed",
          errorCategory: failureCategory,
          failureReason,
        },
      });
      throw err;
    }

    return runIdempotent({
      userId: auth.id,
      scope: "settlement.confirm",
      key: idempotencyKey,
      resourceId: id,
      payload: body,
      operation: async (tx) => {
        const settlement = await tx.settlement.findUnique({
          where: { id },
          include: settlementInclude,
        });
        if (!settlement) throw Errors.notFound("Settlement not found");
        if (settlement.fromUserId !== auth.id) {
          throw Errors.forbidden("Only the payer can confirm this settlement");
        }

        // Already accepted or in-flight — return the current state rather
        // than re-submitting or erroring, so a retry without the original key
        // is still safe. When a transaction hash exists, the worker already
        // submitted to Horizon and is tracking the outcome; the confirm
        // endpoint must not interfere.
        if (
          settlement.status === "completed" ||
          settlement.status === "confirmed" ||
          settlement.status === "submitted" ||
          settlement.status === "verifying" ||
          settlement.status === "needs_review"
        ) {
          // Safe Stellar timeout reconciliation: if the user's confirmation
          // response was lost (network timeout, process crash), the settlement
          // may already be on-chain. Verify the ledger before returning so the
          // client gets an accurate picture rather than a stale "submitted".
          if (settlement.stellarTxHash) {
            try {
              const onChain = await stellar.getTransaction(settlement.stellarTxHash);
              if (onChain?.successful) {
                await applySettlementTransition({
                  settlementId: settlement.id,
                  nextStatus: "confirmed",
                  source: "system",
                  extraData: {
                    retryCount: 0,
                    errorCategory: null,
                    failureReason: null,
                  },
                  settleExpenseShare: true,
                });
                const refreshed = await tx.settlement.findUnique({
                  where: { id },
                  include: settlementInclude,
                });
                return { settlement: serializeSettlement(refreshed!) };
              }
              if (onChain && !onChain.successful) {
                await applySettlementTransition({
                  settlementId: settlement.id,
                  nextStatus: "failed",
                  source: "system",
                  extraData: {
                    failureReason: `Transaction ${settlement.stellarTxHash} failed on Stellar`,
                  },
                });
                const refreshed = await tx.settlement.findUnique({
                  where: { id },
                  include: settlementInclude,
                });
                return { settlement: serializeSettlement(refreshed!) };
              }
            } catch {
              // Horizon unreachable — return persisted state, not an error.
              // The worker's reconciliation will keep watching the hash.
            }
          }
          return { settlement: serializeSettlement(settlement) };
        }

        if (settlement.status === "failed") {
          // A previously-failed settlement can be re-signed and retried. The
          // retry bookkeeping is reset below so the worker picks it up fresh.
          await logActionTx(tx, {
        correlationId: req.id,
            actorId: auth.id,
            actorPublicKey: auth.stellarPublicKey,
            groupId: settlement.groupId,
            action: AuditAction.SETTLEMENT_CONFIRM_RETRY,
            resourceType: "settlement",
            resourceId: id,
            metadata: { previousFailure: settlement.failureReason },
          });
        }

        // Guard the transition with a conditional update: only rows still in a
        // confirmable status are moved to "submitted". If a concurrent request
        // moved the settlement off a confirmable status between the read above
        // and here, this affects zero rows and we return the winning state
        // instead of clobbering it.
        const { count } = await tx.settlement.updateMany({
          where: { id, status: { in: ["pending", "failed"] } },
          data: {
            transactionXdr: body.signedXdr,
            status: "submitted",
            submittedAt: new Date(),
            retryCount: 0,
            // A re-signed settlement starts clean: leaving the previous
            // attempt's category behind would report a live submission as
            // having failed for a reason that no longer applies.
            failureReason: null,
            failureCategory: null,
          },
        });

        if (count > 0) {
          await recordStatusTransitionInTransaction(tx, {
            entityType: "settlement",
            entityId: id,
            newStatus: "submitted",
            source: "api",
          });
          await logActionTx(tx, {
        correlationId: req.id,
            actorId: auth.id,
            actorPublicKey: auth.stellarPublicKey,
            groupId: settlement.groupId,
            action: AuditAction.SETTLEMENT_CONFIRM,
            resourceType: "settlement",
            resourceId: id,
            metadata: { status: "submitted" },
          });
        }

        const finalSettlement = await tx.settlement.findUniqueOrThrow({
          where: { id },
          include: settlementInclude,
        });

        return { settlement: serializeSettlement(finalSettlement) };
      },
    });
  });

  // -- execute (idempotent submission) ----------------------------------------
  //
  // The same effect as `POST /settlements/:id/confirm` — hand a signed envelope
  // toward Horizon — but with idempotency enforced at the HTTP layer rather
  // than around the transaction.
  //
  // The distinction matters for retries. `runIdempotent` replays the
  // *operation's return value*; this route replays the *response the first
  // attempt sent*, status code included, because a client that retried after a
  // 202 and got back a 200 would draw a different conclusion about what
  // happened to its payment. The `X-Idempotency-Key` preHandler (see
  // src/plugins/idempotency.ts) reserves the key before the handler runs, so
  // two concurrent retries resolve at the database's unique constraint and only
  // one of them ever builds or submits a transaction.
  //
  // The key is mandatory here. This is the request that ends in money moving,
  // and network latency between a client and this API is exactly the condition
  // that produces an unacknowledged retry.
  app.post(
    "/settlements/execute",
    {
      ...executeLimit,
      preHandler: [
        app.idempotent({
          scope: "settlement.execute",
          required: true,
        }),
        validateRequest({ body: settlementExecutePayloadSchema }),
      ],
      schema: {
        tags: ["Settlements"],
        summary: "Execute a settlement (idempotent submission)",
        description:
          "Submits a signed envelope toward Horizon with idempotency enforced at the HTTP layer. `X-Idempotency-Key` is required. Responds 202 when this request accepted the submission and 200 when it was already in flight.",
        body: openApiBody(settlementExecutePayloadSchema),
        response: {
          ...openApiEnvelope("settlement"),
          202: {
            type: "object",
            additionalProperties: true,
            properties: {
              settlement: { type: "object", additionalProperties: true },
            },
          },
          ...openApiErrorResponses(400, 401, 403, 404, 409, 429),
        },
      },
    },
    async (req, reply) => {
      const auth = requireUser(req);
      const body = req.body as SettlementExecutePayload;

      const settlementRow = await prisma.settlement.findUnique({
        where: { id: body.settlementId },
        include: settlementInclude,
      });
      if (!settlementRow) throw Errors.notFound("Settlement not found");
      await requireActiveMembership(settlementRow.groupId, auth.id);
      if (settlementRow.fromUserId !== auth.id) {
        throw Errors.forbidden("Only the payer can execute this settlement");
      }

      // Validate the envelope against the original intent before any state
      // changes, so a transaction that does not match what the API authorized
      // is rejected before it can be persisted or reach the worker — and so a
      // validation failure is never cached as an idempotent success.
      try {
        validateSettlementXdr(body.signedXdr, settlementRow);
      } catch (err) {
        await audit({
        correlationId: req.id,
          userId: auth.id,
          groupId: settlementRow.groupId,
          action: AuditAction.SETTLEMENT_EXECUTE_VALIDATION_FAILED,
          entityType: "settlement",
          entityId: settlementRow.id,
          outcome: "failure",
          metadata: {
            // The service's own stable text, never the envelope itself.
            reason: err instanceof Error ? err.message : "validation failed",
          },
        });
        throw err;
      }

      const result = await prisma.$transaction(async (tx) => {
        const settlement = await tx.settlement.findUnique({
          where: { id: body.settlementId },
          include: settlementInclude,
        });
        if (!settlement) throw Errors.notFound("Settlement not found");

        // Already accepted. Returning current state rather than re-submitting
        // keeps a retry that lost its idempotency key safe too: the key is the
        // first line of defence against a duplicate submission, not the only
        // one.
        if (
          settlement.status === "completed" ||
          settlement.status === "confirmed" ||
          settlement.status === "submitted"
        ) {
          return {
            settlement: serializeSettlement(settlement),
            accepted: false,
          };
        }

        // Conditional update, not a read-then-write: if a concurrent request
        // moved the settlement off a submittable status between the read above
        // and here, this affects zero rows and the winning state is returned
        // instead of being clobbered.
        const { count } = await tx.settlement.updateMany({
          where: { id: settlement.id, status: { in: ["pending", "failed"] } },
          data: {
            transactionXdr: body.signedXdr,
            status: "submitted",
            submittedAt: new Date(),
            retryCount: 0,
            failureReason: null,
          },
        });

        if (count > 0) {
          await recordStatusTransitionInTransaction(tx, {
            entityType: "settlement",
            entityId: settlement.id,
            newStatus: "submitted",
            source: "api",
          });
          await logActionTx(tx, {
        correlationId: req.id,
            actorId: auth.id,
            actorPublicKey: auth.stellarPublicKey,
            groupId: settlement.groupId,
            action: AuditAction.SETTLEMENT_EXECUTE,
            resourceType: "settlement",
            resourceId: settlement.id,
            metadata: { status: "submitted" },
          });
        }

        const finalSettlement = await tx.settlement.findUniqueOrThrow({
          where: { id: settlement.id },
          include: settlementInclude,
        });

        return {
          settlement: serializeSettlement(finalSettlement),
          accepted: count > 0,
        };
      });

      // 202 for a submission this request accepted, 200 for one that was
      // already in flight. Both are cached against the idempotency key exactly
      // as sent, so a retry cannot observe the status flipping underneath it.
      return reply
        .code(result.accepted ? 202 : 200)
        .send({ settlement: result.settlement });
    }
  );

  // -- status -----------------------------------------------------------------
  //
  // The single source of truth a client polls after creating or signing a
  // settlement, so it never has to infer progress from an unrelated group or
  // expense response.
  //
  // Access: any member of the settlement's group may read it, enforced through
  // the same `requireMembership` helper the mutating routes build on
  // (`requireActiveMembership`) — there is no second authorization path here,
  // only the read's deliberate lack of the archived-group refusal. A settlement
  // that does not exist is a 404; one the caller may not inspect is a 403. That
  // distinction is deliberate (clients need to tell "gone" from "not yours") and
  // leaks only the existence of an opaque identifier, never any amount, party,
  // group, or on-chain detail.
  //
  // The response never includes a signed or unsigned XDR, a token, provider
  // credentials, or upstream error text — see src/services/settlement-status.ts.
  app.get(
    "/settlements/:id/status",
    {
      schema: {
        tags: ["Settlements"],
        summary: "Get a settlement's status",
        description:
          "Returns the public, safe-to-expose status of a settlement (by cuid or short code), optionally refreshing against Horizon. Any member of the settlement's group may read it. Never returns an XDR, token, or provider error text.",
        params: openApiIdParams(),
        response: {
          ...openApiResponse(
            {
              settlement: { type: "object", additionalProperties: true },
              status: { type: "string" },
              terminal: { type: "boolean" },
              onChain: { type: "object", additionalProperties: true, nullable: true },
              failure: { type: "object", additionalProperties: true, nullable: true },
              expiresAt: { type: "string", nullable: true, format: "date-time" },
              expiresInSeconds: { type: "number", nullable: true },
              createdAt: { type: "string", format: "date-time" },
              updatedAt: { type: "string", format: "date-time" },
              checkedAt: { type: "string", format: "date-time" },
            }
          ),
          ...openApiErrorResponses(400, 401, 403, 404),
        },
      },
    },
    async (req) => {
    const auth = requireUser(req);
    const { id } = settlementIdParamSchema.parse(req.params);
    const { refresh } = settlementStatusQuerySchema.parse(req.query ?? {});

    // `id` accepts either the cuid or the human-facing short code, both of
    // which are unique and already public (the short code appears in the
    // payment memo, so a user reading their wallet history can look it up).
    const settlement = await prisma.settlement.findFirst({
      where: { OR: [{ id }, { shortCode: id }] },
      include: settlementInclude,
    });
    if (!settlement) throw Errors.notFound("Settlement not found");

    await requireMembership(settlement.groupId, auth.id);

    // Skipping the provider lookup is opt-in via `refresh=false`, for a client
    // that wants only the persisted state (e.g. rendering a list).
    const persistedStatus = toPublicStatus(settlement);
    const resolved = refresh
      ? await resolveSettlementStatus(settlement)
      : {
          status: persistedStatus,
          onChain: {
            checked: false,
            found: false,
            successful: null,
            transactionHash: settlement.stellarTxHash ?? null,
          },
          // Same helper the refreshing path uses, so skipping the Horizon
          // lookup changes what is *known*, never how a failure is reported.
          failure: toFailureInfo(settlement, persistedStatus),
          expiresAt: settlement.expiresAt
            ? settlement.expiresAt.toISOString()
            : null,
          expiresInSeconds: settlement.expiresAt
            ? secondsUntilExpiry(settlement.expiresAt)
            : null,
          checkedAt: new Date().toISOString(),
        };

    return {
      settlement: serializeSettlement(settlement),
      status: resolved.status,
      terminal: isTerminalSettlementStatus(resolved.status),
      onChain: resolved.onChain,
      failure: resolved.failure,
      expiresAt: resolved.expiresAt,
      expiresInSeconds: resolved.expiresInSeconds,
      createdAt: settlement.createdAt.toISOString(),
      updatedAt: settlement.updatedAt.toISOString(),
      checkedAt: resolved.checkedAt,
    };
  });

  // -- list settlements for a group ------------------------------------------
  //
  // Returns settlements scoped to the caller's group membership, ordered by
  // the same deterministic (createdAt, id) pair every other list endpoint
  // uses. The cursor carries no membership authority — the groupId filter
  // always scopa the query independently.
  app.get(
    "/groups/:id/settlements",
    {
      preHandler: requireGroupRole("member", { param: "id" }),
      schema: {
        tags: ["Settlements"],
        summary: "List settlements for a group",
        description:
          "Returns a paginated, filterable list of the group's settlements, ordered deterministically by creation timestamp and ID. Filter by public status, asset, and an inclusive date range; pass `includeTotal=true` for a count of the filtered set.",
        params: openApiIdParams(),
        response: {
          200: {
            type: "object",
            required: ["settlements", "meta"],
            properties: {
              settlements: {
                type: "array",
                items: { type: "object", additionalProperties: true },
              },
              meta: { type: "object", additionalProperties: true },
            },
          },
          ...openApiErrorResponses(400, 401, 403),
        },
      },
    },
    async (req) => {
    const { id: groupId } = idParamSchema.parse(req.params);
    // Membership was checked by the route guard before any row is read, and
    // the `groupId` filter the service applies is what scopes the page —
    // never the cursor. See src/services/settlement-history.ts.
    const query = settlementListQuerySchema.parse(req.query ?? {});

    const { items, meta } = await listGroupSettlements(
      groupId,
      query,
      settlementInclude
    );

    return { settlements: items.map(serializeSettlement), meta };
  });

  // -- balances + suggestions -------------------------------------------------
  app.get(
    "/groups/:id/settlement/preview",
    {
      preHandler: requireGroupRole("member", { param: "id" }),
      schema: {
        tags: ["Settlements"],
        summary: "Preview group settlement suggestions",
        description: "Computes net member balances and generates optimized debt simplification transfers to settle all group obligations.",
        params: openApiIdParams(),
        response: {
          200: {
            type: "object",
            required: ["assetCode", "operations"],
            properties: {
              assetCode: { type: "string" },
              assetIssuer: { type: "string", nullable: true },
              operations: {
                type: "array",
                items: { type: "object", additionalProperties: true },
              },
              assets: {
                type: "array",
                items: { type: "object", additionalProperties: true },
              },
            },
          },
          ...openApiErrorResponses(400, 401, 403),
        },
      },
    },
    async (req) => {
    const { id: groupId } = idParamSchema.parse(req.params);
    const asset = await groupPrimaryAsset(groupId);
    const byAsset = await loadGroupBalancesWithSuggestionsByAsset(groupId);

    // Top level stays the primary asset's operations for backward
    // compatibility. `assets` carries every asset the group holds, each with
    // its own net balances and minimal settle-up transfers — an XLM operation
    // can never settle a USDC debt.
    const primary = byAsset.find(
      (a) =>
        balanceAssetKey(a.assetCode, a.assetIssuer) ===
        balanceAssetKey(asset.assetCode, asset.assetIssuer)
    );
    const withAsset = (
      assetCode: string,
      assetIssuer: string | null,
      suggestions: Suggestion[]
    ) =>
      suggestions.map((suggestion) => ({
        ...suggestion,
        assetCode,
        assetIssuer,
      }));

    return {
      assetCode: asset.assetCode,
      assetIssuer: asset.assetIssuer,
      operations: withAsset(
        asset.assetCode,
        asset.assetIssuer,
        primary?.suggestions ?? []
      ),
      assets: byAsset.map((a) => ({
        assetCode: a.assetCode,
        assetIssuer: a.assetIssuer,
        balances: a.balances,
        operations: withAsset(a.assetCode, a.assetIssuer, a.suggestions),
      })),
    };
  });

  app.get(
    "/groups/:id/balances",
    {
      preHandler: requireGroupRole("member", { param: "id" }),
      schema: {
        tags: ["Settlements"],
        summary: "Get group member balances and settlement suggestions",
        description: "Returns net member balances and suggested payment transfers for settling group balances.",
        params: openApiIdParams(),
        response: {
          200: {
            type: "object",
            required: ["balances", "suggestions"],
            properties: {
              balances: {
                type: "array",
                items: { type: "object", additionalProperties: true },
              },
              suggestions: {
                type: "array",
                items: { type: "object", additionalProperties: true },
              },
              assets: {
                type: "array",
                items: { type: "object", additionalProperties: true },
              },
            },
          },
          ...openApiErrorResponses(400, 401, 403),
        },
      },
    },
    async (req) => {
    const { id: groupId } = idParamSchema.parse(req.params);

    const asset = await groupPrimaryAsset(groupId);
    const byAsset = await loadGroupBalancesWithSuggestionsByAsset(groupId);

    const userIds = new Set<string>();
    byAsset.forEach((a) => {
      a.balances.forEach((b) => userIds.add(b.userId));
      a.suggestions.forEach((s) => {
        userIds.add(s.fromUserId);
        userIds.add(s.toUserId);
      });
    });
    const users = await prisma.user.findMany({
      where: { id: { in: [...userIds] } },
    });
    const userMap = new Map(users.map((u) => [u.id, u]));

    const serializeBalances = (
      assetCode: string,
      balances: { userId: string; net: string }[]
    ) =>
      balances
        .filter((b) => userMap.has(b.userId))
        .map((b) => ({
          userId: b.userId,
          user: serializeUserSafe(userMap.get(b.userId)),
          net: b.net,
          assetCode,
        }));
    const serializeSuggestions = (
      assetCode: string,
      assetIssuer: string | null,
      suggestions: Suggestion[]
    ) =>
      suggestions.map((s) => ({
        fromUserId: s.fromUserId,
        from: serializeUserSafe(userMap.get(s.fromUserId)),
        toUserId: s.toUserId,
        to: serializeUserSafe(userMap.get(s.toUserId)),
        amount: s.amount,
        assetCode,
        assetIssuer,
      }));

    const primary = byAsset.find(
      (a) =>
        balanceAssetKey(a.assetCode, a.assetIssuer) ===
        balanceAssetKey(asset.assetCode, asset.assetIssuer)
    );

    return {
      // Top level is the primary asset for backward compatibility; `assets`
      // carries the full per-asset picture.
      balances: serializeBalances(asset.assetCode, primary?.balances ?? []),
      suggestions: serializeSuggestions(
        asset.assetCode,
        asset.assetIssuer,
        primary?.suggestions ?? []
      ),
      assets: byAsset.map((a) => ({
        assetCode: a.assetCode,
        assetIssuer: a.assetIssuer,
        balances: serializeBalances(a.assetCode, a.balances),
        suggestions: serializeSuggestions(
          a.assetCode,
          a.assetIssuer,
          a.suggestions
        ),
      })),
    };
  });

  // -- ledger -----------------------------------------------------------------
  //
  // The ledger interleaves three tables. Each is read with the same bounded
  // `limit + 1` window and the same `(createdAt, id)` ordering, then merged
  // using that identical total order, so the merged page obeys the shared
  // pagination contract: a cursor from any page resumes exactly where the last
  // one stopped, whichever table the boundary row came from.
  app.get(
    "/groups/:id/ledger",
    { preHandler: requireGroupRole("member", { param: "id" }) },
    async (req) => {
    const { id: groupId } = idParamSchema.parse(req.params);
    const query = ledgerQuerySchema.parse(req.query ?? {});
    const { cursor, limit, order } = query;
    assertValidLedgerRange(query.startDate, query.endDate);

    const position = requireCursor(cursor);
    // The date bound is pushed into each table's query rather than applied to
    // the merged page: each table is read with its own `limit + 1` window, so
    // filtering after the merge would shrink pages and make `hasMore`
    // describe the unfiltered scan. See src/services/ledger.ts.
    const where = {
      groupId,
      ...ledgerDateFilter(query),
      ...cursorFilter(position, order),
    };
    const orderBy = cursorOrderBy(order);
    const take = takeForPage(limit);

    // A `type` filter selects which tables are read at all, so a request for
    // one kind issues one query instead of three. An unasked-for kind
    // resolves to an empty array without touching the database.
    const [expenses, settlements, treasuryTxs] = await Promise.all([
      includesLedgerType(query, "expense")
        ? prisma.expense.findMany({
            where,
            include: { payer: true, shares: { include: { user: true } } },
            orderBy,
            take,
          })
        : [],
      includesLedgerType(query, "settlement")
        ? prisma.settlement.findMany({
            where,
            include: settlementInclude,
            orderBy,
            take,
          })
        : [],
      includesLedgerType(query, "treasury")
        ? prisma.treasuryTransaction.findMany({
            where,
            include: { user: true },
            orderBy,
            take,
          })
        : [],
    ]);

    const direction = order === "desc" ? -1 : 1;
    const entries = [
      ...expenses.map((e) => ({
        type: "expense" as const,
        createdAt: e.createdAt,
        id: e.id,
        expense: serializeExpense(e),
      })),
      ...settlements.map((s) => ({
        type: "settlement" as const,
        createdAt: s.createdAt,
        id: s.id,
        settlement: serializeSettlement(s),
      })),
      ...treasuryTxs.map((t) => ({
        type: "treasury" as const,
        createdAt: t.createdAt,
        id: t.id,
        treasuryTransaction: serializeTreasuryTx(t),
      })),
    ].sort((a, b) => {
      if (a.createdAt.getTime() !== b.createdAt.getTime()) {
        return a.createdAt < b.createdAt ? -direction : direction;
      }
      // Ids from different tables can collide in sort position only by string
      // comparison, which is still a total order — the same one the per-table
      // queries used, so the merge stays consistent with the cursor.
      if (a.id === b.id) return 0;
      return a.id < b.id ? -direction : direction;
    });

    const { items, meta } = buildPage(entries, limit, order);

    return {
      entries: items.map(({ id: _id, createdAt, ...rest }) => ({
        ...rest,
        createdAt: createdAt.toISOString(),
      })),
      meta,
    };
  });
}

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

async function buildSettlementXdr(params: {
  fromPublicKey: string;
  toPublicKey: string;
  assetCode: string;
  assetIssuer: string | null;
  amount: string;
  memoCode: string;
  validitySeconds: number;
}): Promise<string> {
  // Last gate before an unsigned transaction exists (#644): both public keys
  // are validated as ed25519 StrKeys, the asset must be supported on this
  // network, the amount must be representable in stroops, and the memo code and
  // validity window must be in range. A malformed intent fails here — before
  // the Horizon account load below and before any XDR is built.
  const intent = settlementIntentSchema.parse(params);

  // One account load serves both the preflight and the sequence number the
  // envelope is built on, so the balance check and the transaction describe the
  // same observation of the account rather than two Horizon reads apart.
  let account;
  try {
    account = await stellar.loadAccount(intent.fromPublicKey);
  } catch {
    throw Errors.upstream(
      "Could not reach the Stellar network to check your balance. Try again shortly."
    );
  }

  // Refuse before building an envelope the account cannot pay for. This does
  // not replace signed-XDR validation — that still runs on whatever the wallet
  // returns — and Horizon state can move between here and submission, so the
  // worker's submission errors are still handled.
  assertPreflightResult(
    evaluatePreflight(account, {
      sourcePublicKey: intent.fromPublicKey,
      assetCode: intent.assetCode,
      assetIssuer: intent.assetIssuer ?? null,
      amount: intent.amount,
    })
  );

  return stellar.buildPayment({
    sourcePublicKey: intent.fromPublicKey,
    sourceSequence: account.sequence,
    destination: intent.toPublicKey,
    asset: { code: intent.assetCode, issuer: intent.assetIssuer ?? null },
    amount: intent.amount,
    memoCode: intent.memoCode,
    // The envelope's own maxTime and the persisted expiresAt describe the same
    // deadline, so a wallet cannot return something valid longer than the
    // intent it was issued for.
    validitySeconds: intent.validitySeconds,
  });
}

function serializeUserSafe(u: any) {
  return u
    ? {
        id: u.id,
        stellarPublicKey: u.stellarPublicKey,
        displayName: u.displayName,
        avatarUrl: u.avatarUrl ?? null,
        createdAt: u.createdAt.toISOString(),
      }
    : null;
}
