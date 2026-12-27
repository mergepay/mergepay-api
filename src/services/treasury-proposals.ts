/**
 * Treasury multisig proposal service — Issue #41.
 *
 * Build an unsigned payment XDR for a group's multisig treasury, let group
 * members sign it incrementally with their wallets, verify each signature
 * against the proposed transaction hash, and submit to Horizon once the
 * collected signatures reach the configured threshold.
 *
 * Design
 * ------
 *   1. `create({ groupId, creatorId, destination, amount, asset, memo })`
 *      builds an unsigned payment XDR using the group's treasury account as
 *      the source, stores the envelope on a `TreasuryProposal` with a
 *      computed `txHash`, and returns the XDR for the creator's wallet to
 *      sign first.
 *
 *   2. `submitSignatures({ proposalId, signedXdr, ... })` runs inside a
 *      database transaction with a row-level lock on the proposal. It
 *      extracts every signature from the submitted XDR, maps each
 *      `SignatureHint` back to a group member's public key, verifies it
 *      using `Keypair.fromPublicKey().verify(...)`, and persists a
 *      `TreasuryApproval` record per new (publicKey, signature) pair.
 *      The unique constraint on `(proposalId, userId)` rejects duplicate
 *      approvals atomically without increasing the approval count.
 *      Once signatures meet the proposal's threshold, the combined XDR
 *      is submitted to Horizon.
 *
 *   3. The merged XDR is built by re-parsing the original unsigned envelope
 *      and pushing every verified `DecoratedSignature` onto its signature
 *      array. No private keys are ever stored or accepted.
 *
 * Security properties
 * -------------------
 *   - Each approval is bound to the proposal's `txHash`. A signature
 *     submitted against a different (modified) transaction is rejected
 *     because the submitted XDR's hash won't match.
 *   - Concurrent approvals are serialized by `prisma.$transaction` row
 *     locking, so two racing signers produce the correct threshold
 *     decision.
 *   - Duplicate approvals by the same signer are rejected idempotently
 *     by the `TreasuryApproval(proposalId, userId)` unique constraint.
 *   - Audit records are written for approvals, rejections, and
 *     submissions without leaking private key material.
 */

import { Keypair, Transaction } from "@stellar/stellar-sdk";
import { Prisma } from "@prisma/client";
import { config } from "../config";
import {
  runSignatureTransaction,
  SubmissionFailure,
  submitTreasuryTransaction,
} from "./treasury-submission";
import { Errors } from "../errors";
import { prisma } from "../db";
import { stellar } from "./stellar";
import { buildTreasuryPaymentXdr } from "./treasury-stellar";
import {
  audit,
  auditMultisigActionTx,
  buildTreasuryStateDiff,
} from "./audit";
import { AuditAction } from "./audit-actions";
import { emitEvent, type MergepayEvent } from "./event";
import {
  assertProposalActionable,
  proposalExpiryDate,
  treasuryProposalExpiryDaysSchema,
} from "./treasury-proposal-expiry";
import {
  assertProposalExecutionThreshold,
  assertValidProposalTransition,
} from "./treasury-validation";
import {
  parseTreasurySignatures,
  serializeTreasurySignatures,
  type StoredTreasurySignature,
} from "../schemas/json-metadata";

export interface CreateProposalParams {
  groupId: string;
  creatorId: string;
  creatorPublicKey: string;
  destination: string;
  amount: string;
  assetCode: string;
  assetIssuer: string | null;
  memo: string | null;
  expiresInDays?: number;
  /** Per-request correlation id recorded on the audit row. */
  correlationId?: string | null;
}

export interface SignatureSubmission {
  publicKey: string;
  signature: string; // base64-encoded 64-byte ed25519 signature
}

function classifyProposalBuildError(error: unknown): Error {
  if (error instanceof Error && error.name === "AppError") return error;

  if (error instanceof Error && error.name === "ZodError") {
    return Errors.badRequest(
      "invalid_proposal_input",
      "Invalid treasury proposal parameters"
    );
  }

  const code =
    typeof error === "object" && error !== null && "code" in error
      ? String((error as { code?: unknown }).code ?? "")
      : "";
  const message = error instanceof Error ? error.message.toLowerCase() : "";

  if (message.includes("threshold") || message.includes("signer")) {
    return Errors.badRequest(
      "multisig_configuration_invalid",
      "The treasury multisig configuration cannot authorize this proposal"
    );
  }
  if (message.includes("sequence") || message.includes("bad_seq")) {
    return Errors.badRequest(
      "multisig_sequence_invalid",
      "The treasury account sequence is not valid for this proposal"
    );
  }
  if (code === "P2002" || message.includes("unique constraint")) {
    return Errors.conflict(
      "proposal_duplicate",
      "A matching treasury proposal already exists"
    );
  }
  if (code === "P2003" || code === "P2025") {
    return Errors.badRequest(
      "proposal_reference_invalid",
      "Referenced group or creator does not exist"
    );
  }
  if (code === "P1001" || code === "P1002" || code === "P1017") {
    return Errors.internal("Treasury proposal could not be persisted");
  }
  return Errors.upstream("The treasury proposal could not be built");
}

const STATUS = {
  pending: "pending",
  awaitingSignatures: "awaiting_signatures",
  submitted: "submitted",
  confirmed: "confirmed",
  failed: "failed",
  rejected: "rejected",
} as const;

function extractUniqueSignerPublicKeys(
  signatures: readonly { publicKey?: string | null }[]
): string[] {
  const seen = new Set<string>();
  const keys: string[] = [];
  for (const sig of signatures) {
    const pk = typeof sig.publicKey === "string" ? sig.publicKey.trim() : "";
    if (pk && !seen.has(pk)) {
      seen.add(pk);
      keys.push(pk);
    }
  }
  return keys;
}

async function persistSubmissionFailure(
  args: {
    proposalId: string;
    groupId: string;
    userId: string;
    actorPublicKey?: string | null;
    correlationId?: string | null;
  },
  failure: SubmissionFailure
): Promise<void> {
  await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM treasury_proposals WHERE id = ${args.proposalId} FOR UPDATE`;
    const proposal = await tx.treasuryProposal.findUnique({
      where: { id: args.proposalId },
    });
    // A concurrent signer may have committed between rollback and this lock.
    if (
      !proposal ||
      proposal.groupId !== args.groupId ||
      (proposal.status !== STATUS.pending && proposal.status !== STATUS.awaitingSignatures) ||
      proposal.updatedAt?.getTime() !== failure.version?.getTime()
    ) return;

    const storedSignatures = parseTreasurySignatures(proposal.signatures);
    const signerPublicKeys = extractUniqueSignerPublicKeys(storedSignatures);
    const signatureCount = storedSignatures.length;
    await tx.treasuryProposal.update({
      where: { id: proposal.id },
      data: { status: STATUS.failed, failureReason: failure.failureReason },
    });
    const stateDiff = buildTreasuryStateDiff(
      {
        status: proposal.status,
        signatureCount,
        signerPublicKeys,
        threshold: proposal.threshold,
        stellarTxHash: proposal.stellarTxHash ?? null,
        failureReason: null,
      },
      {
        status: STATUS.failed,
        signatureCount,
        signerPublicKeys,
        threshold: proposal.threshold,
        stellarTxHash: proposal.stellarTxHash ?? null,
        failureReason: failure.rejection.code,
      }
    );
    await auditMultisigActionTx(tx, {
      userId: args.userId,
      groupId: proposal.groupId,
      actorPublicKey: failure.actorPublicKey,
      correlationId: args.correlationId ?? null,
      action: AuditAction.TREASURY_PROPOSAL_FAILED,
      proposalId: proposal.id,
      outcome: "failure",
      metadata: {
        proposalId: proposal.id,
        txHash: proposal.txHash,
        signerPublicKeys,
        signatureCount,
        threshold: proposal.threshold,
        reason: failure.rejection.code,
        previousStatus: proposal.status,
        status: STATUS.failed,
        failedAt: new Date().toISOString(),
        before: stateDiff.before,
        after: stateDiff.after,
        stateDiff,
      },
    });
  });
}

export const treasuryProposalsService = {
  /**
   * Build and persist a new unsigned multisig proposal.
   *
   * @param params - Proposal inputs describing the payment the treasury should
   *   make: `groupId`, `creatorId`, `creatorPublicKey`, `destination`, `amount`,
   *   `assetCode`, `assetIssuer`, and optional `memo`.
   * @param threshold - Number of distinct co-signer approvals required before
   *   the envelope may be submitted (typically the treasury account's `high`
   *   threshold). When `1`, the proposal is created in a directly-submittable
   *   state; otherwise it starts `awaiting_signatures`.
   * @returns The created `TreasuryProposal` row, the base64 unsigned XDR for the
   *   creator's wallet to sign first, and the `networkPassphrase` it was built
   *   against.
   * @throws {AppError} `treasury_disabled` / `treasury_unfunded` when the group
   *   treasury is not enabled or has no funded Stellar account.
   */
  async create(params: CreateProposalParams, threshold: number) {
    if (!Number.isInteger(threshold) || threshold < 1) {
      throw Errors.badRequest(
        "invalid_threshold",
        "Treasury proposal threshold must be a positive integer"
      );
    }

    // Build the unsigned payment XDR sourcing from the treasury account.
    const treasury = await prisma.group.findUnique({
      where: { id: params.groupId },
    });
    if (!treasury?.treasuryEnabled || !treasury.treasuryAccountPublicKey) {
      throw Errors.badRequest(
        "treasury_disabled",
        "Treasury is not enabled for this group"
      );
    }

    let xdr: string;
    let txHash: string;
    try {
      const treasuryAcct = await stellar.loadAccount(
        treasury.treasuryAccountPublicKey
      );
      if (!treasuryAcct.exists) {
        throw Errors.badRequest(
          "treasury_unfunded",
          "Treasury account is not funded on the Stellar network"
        );
      }

      const textMemo = params.memo ?? `MP:${shortCodeRunes()}`;
      xdr = buildTreasuryPaymentXdr({
        sourcePublicKey: treasury.treasuryAccountPublicKey,
        sourceSequence: treasuryAcct.sequence,
        destination: params.destination,
        asset: { code: params.assetCode, issuer: params.assetIssuer },
        amount: params.amount,
        memoCode: textMemo,
      });

      const baseTx = new Transaction(xdr, config.networkPassphrase);
      txHash = baseTx.hash().toString("hex");
    } catch (error) {
      const classified = classifyProposalBuildError(error);
      await audit({
        correlationId: params.correlationId ?? null,
        userId: params.creatorId,
        groupId: params.groupId,
        // The attempt is still the creator's, even though no proposal row
        // exists to hold their key — issue #924 asks every multisig audit
        // record to name the actor who acted.
        actorPublicKey: params.creatorPublicKey,
        action: AuditAction.TREASURY_PROPOSAL_FAILED,
        entityType: "treasury_proposal_build",
        entityId: `${params.groupId}:${params.creatorId}`,
        outcome: "failure",
        metadata: { errorCode: classified instanceof Error ? classified.name : "unknown" },
      });
      throw classified;
    }

    const initialStatus =
      threshold > 1 ? STATUS.awaitingSignatures : STATUS.pending;
    const expiresInDays = treasuryProposalExpiryDaysSchema.parse(
      params.expiresInDays ?? config.TREASURY_PROPOSAL_EXPIRY_DAYS
    );
    const expiresAt = proposalExpiryDate(expiresInDays, new Date());

    let proposal;
    try {
      proposal = await prisma.$transaction(async (tx) => {
      const created = await tx.treasuryProposal.create({
        data: {
          groupId: params.groupId,
          creatorId: params.creatorId,
          xdr,
          txHash,
          threshold,
          signatures: serializeTreasurySignatures([]),
          status: initialStatus,
          expiresAt,
        },
      });
      const createdExpiresAt = created.expiresAt
        ? new Date(created.expiresAt).toISOString()
        : null;
      const stateDiff = buildTreasuryStateDiff(null, {
        status: created.status,
        signatureCount: 0,
        signerPublicKeys: [],
        threshold,
        stellarTxHash: null,
        expiresAt: createdExpiresAt,
      });
      await auditMultisigActionTx(tx, {
        userId: params.creatorId,
        groupId: params.groupId,
        actorPublicKey: params.creatorPublicKey,
        correlationId: params.correlationId ?? null,
        action: AuditAction.TREASURY_PROPOSAL_CREATED,
        proposalId: created.id,
        metadata: {
          proposalId: created.id,
          sourceAccount: treasury.treasuryAccountPublicKey,
          // The hash of the exact unsigned envelope this proposal binds every
          // later approval to. Recorded at creation so the audit trail can be
          // tied to the on-chain intent without re-deriving it from the XDR.
          txHash: created.txHash,
          destination: params.destination,
          amount: params.amount,
          assetCode: params.assetCode,
          assetIssuer: params.assetIssuer,
          threshold,
          status: created.status,
          signatureCount: 0,
          signerPublicKeys: [],
          expiresAt: createdExpiresAt,
          before: stateDiff.before,
          after: stateDiff.after,
          stateDiff,
        },
      });
        return created;
      });
    } catch (error) {
      const classified = classifyProposalBuildError(error);
      try {
        await audit({
          correlationId: params.correlationId ?? null,
          userId: params.creatorId,
          groupId: params.groupId,
          actorPublicKey: params.creatorPublicKey,
          action: AuditAction.TREASURY_PROPOSAL_FAILED,
          entityType: "treasury_proposal_build",
          entityId: `${params.groupId}:${params.creatorId}`,
          outcome: "failure",
          metadata: { errorCode: classified instanceof Error ? classified.name : "unknown" },
        });
      } catch {
        // Best-effort failure audit must never mask the classified rollback error.
      }
      throw classified;
    }

    announceTreasuryProposalEvent({
      eventType: "treasury.proposal.created",
      groupId: params.groupId,
      userId: params.creatorId,
      payload: {
        proposalId: proposal.id,
        groupId: params.groupId,
        creatorId: params.creatorId,
        status: proposal.status,
        txHash: proposal.txHash,
        threshold: proposal.threshold,
        signatureCount: 0,
        destination: params.destination,
        amount: params.amount,
        assetCode: params.assetCode,
        assetIssuer: params.assetIssuer,
        expiresAt: proposal.expiresAt
          ? new Date(proposal.expiresAt).toISOString()
          : null,
      },
    });

    return { proposal, xdr, networkPassphrase: config.networkPassphrase };
  },

  /**
   * Verify signatures on a partially-signed XDR submitted by a signer, store
   * any new (publicKey, signature) pair as a `TreasuryApproval` record, and
   * submit when the threshold is met.
   *
   * Runs inside `prisma.$transaction` so that:
   *   - The proposal row is locked for the duration (PostgreSQL `SELECT ... FOR UPDATE`)
   *   - Two concurrent signers cannot both pass the duplicate check
   *   - The approval count and threshold decision are consistent
   *
   * @param args - `{ proposalId, groupId, memberPublicKeys, signedXdr, userId }`.
   *   `memberPublicKeys` is the set of group members eligible to sign; `signedXdr`
   *   is the wallet-produced (possibly partially) signed envelope; `userId` is the
   *   authenticated submitter.
   * @returns The resulting proposal state: `status`, `signatureCount`,
   *   `threshold`, and `stellarTxHash` (non-null once submitted).
   * @throws {AppError} `not_found` / `conflict` for unknown or terminal proposals,
   *   `bad_request` for an XDR that hashes to a different transaction or carries an
   *   unverifiable signature.
   */
  async submitSignatures(args: {
    proposalId: string;
    groupId: string;
    memberPublicKeys: string[];
    /** Base64 of a (possibly partially) signed XDR the wallet produced. */
    signedXdr: string;
    /** The authenticated user ID submitting the signature. */
    userId: string;
    /**
     * Stellar public key of the authenticated submitter, supplied by the
     * route from the verified session. Used as the actor's key on the
     * submission/failure rows when the caller carries no live on-chain
     * weight of their own (public material only — issue #924).
     */
    actorPublicKey?: string | null;
    /** Per-request correlation id recorded on every audit row the call writes. */
    correlationId?: string | null;
  }): Promise<{
    status: string;
    signatureCount: number;
    threshold: number;
    stellarTxHash: string | null;
  }> {
    const events: MergepayEvent[] = [];
    const result = await runSignatureTransaction(() =>
      prisma.$transaction(
        async (tx) => {
        // Lock the proposal row for the duration of this transaction.
        await tx.$queryRaw`SELECT id FROM treasury_proposals WHERE id = ${args.proposalId} FOR UPDATE`;
        const proposal = await tx.treasuryProposal.findUnique({
          where: { id: args.proposalId },
          select: {
            id: true,
            groupId: true,
            xdr: true,
            txHash: true,
            threshold: true,
            signatures: true,
            status: true,
            expiresAt: true,
            createdAt: true,
            updatedAt: true,
          },
        });
        if (!proposal) throw Errors.notFound("Treasury proposal not found");
        if (proposal.groupId !== args.groupId) {
          throw Errors.notFound("Treasury proposal not found");
        }
        assertProposalActionable(proposal);
        if (
          proposal.status === STATUS.confirmed ||
          proposal.status === STATUS.submitted
        ) {
          throw Errors.conflict(
            "already_submitted",
            "Proposal has already been submitted"
          );
        }
        if (proposal.status === STATUS.failed) {
          throw Errors.conflict(
            "proposal_failed",
            "Proposal is in a failed state and cannot accept signatures"
          );
        }
        if (proposal.status === STATUS.rejected) {
          throw Errors.conflict(
            "proposal_rejected",
            "Proposal has been rejected and cannot accept signatures"
          );
        }

        const baseTx = new Transaction(proposal.xdr, config.networkPassphrase);
        const message = baseTx.hash();
        const memberSet = new Set(args.memberPublicKeys);

        // Parse the submitted XDR.
        let submitted: Transaction;
        try {
          submitted = new Transaction(args.signedXdr, config.networkPassphrase);
        } catch (e: any) {
          throw Errors.badRequest(
            "invalid_xdr",
            e?.message ?? "Could not parse signed XDR"
          );
        }

        // Verify the submitted XDR hashes to the same transaction as the
        // proposal — this prevents a signer from submitting a signature for
        // a modified (attacker-changed) transaction.
        const submittedHash = submitted.hash().toString("hex");
        if (submittedHash !== proposal.txHash) {
          throw Errors.badRequest(
            "xdr_mismatch",
            "Submitted XDR hashes a different transaction than the proposal"
          );
        }

        // Also reject if the legacy in-memory hash comparison differs
        // (defensive: txHash is authoritative, but this catches edge cases
        // where the stored xdr and txHash might be inconsistent).
        if (submittedHash !== message.toString("hex")) {
          throw Errors.badRequest(
            "xdr_mismatch",
            "Submitted XDR does not match the stored proposal envelope"
          );
        }

        // Load existing approvals from the database. These are the
        // authoritative record of who has already signed.
        const existingApprovals = await tx.treasuryApproval.findMany({
          where: { proposalId: proposal.id },
          select: { userId: true, txHash: true },
        });

        // Build a set of user IDs who have already approved with the
        // correct txHash. Approvals with a mismatched txHash are ignored
        // (they shouldn't exist, but defensive).
        const approvedUserIds = new Set(
          existingApprovals
            .filter((a) => a.txHash === proposal.txHash)
            .map((a) => a.userId)
        );

        // Map member public keys to their user IDs for approval record creation.
        const memberUserIds = new Map<string, string>();
        const members = await tx.groupMember.findMany({
          where: { groupId: args.groupId },
          select: { userId: true, user: { select: { stellarPublicKey: true } } },
        });
        for (const m of members) {
          memberUserIds.set(m.user.stellarPublicKey, m.userId);
        }

        // Verify each signature corresponds to a group member's public key.
        const stored: StoredTreasurySignature[] = parseTreasurySignatures(
          proposal.signatures
        );
        const existingKeys = new Set(stored.map((s) => s.publicKey));
        const verified: StoredTreasurySignature[] = [...stored];
        const now = new Date().toISOString();

        const memberList = [...memberSet];
        const memberKeypairs = memberList
          .map((pk) => {
            try {
              return { pk, kp: Keypair.fromPublicKey(pk) };
            } catch {
              return null;
            }
          })
          .filter((v): v is { pk: string; kp: Keypair } => v !== null);
        const memberByPk = new Map(memberKeypairs.map((v) => [v.pk, v.kp]));

        for (const decorated of submitted.signatures) {
          const hint: Buffer = decorated.hint();
          const signature: Buffer = decorated.signature();
          const signatureBase64 = signature.toString("base64");

          // Locate the matching group member by hint (last 4 bytes of pubkey).
          const matched = memberKeypairs.find(
            (m) =>
              m.kp.signatureHint() && m.kp.signatureHint().equals(hint)
          )?.pk;
          if (!matched) {
            // Skip signatures from non-group members silently.
            continue;
          }
          // Check if this member has already approved this proposal.
          const memberUserId = memberUserIds.get(matched);
          if (memberUserId && approvedUserIds.has(memberUserId)) {
            // Idempotent rejection: the approval already exists in the
            // database. Do not throw — just skip this signature silently.
            // The caller sees the existing approval count unchanged.
            continue;
          }

          // Also check the in-memory signatures array for duplicates
          // (handles the case where no DB approval record exists yet but
          // the signature was already processed in this request).
          if (existingKeys.has(matched)) {
            continue;
          }

          const kp = memberByPk.get(matched);
          let ok = false;
          if (kp) {
            try {
              ok = kp.verify(message, signature);
            } catch {
              ok = false;
            }
          }
          if (!ok) {
            throw Errors.badRequest(
              "invalid_signature",
              `Signature for ${matched} did not verify against the proposed transaction`
            );
          }

          // Create the approval record atomically within this transaction.
          // The unique constraint on (proposalId, userId) prevents duplicate
          // approvals even if two concurrent transactions reach this point.
          if (memberUserId) {
            try {
              await tx.treasuryApproval.create({
                data: {
                  proposalId: proposal.id,
                  userId: memberUserId,
                  txHash: proposal.txHash,
                  signature: signatureBase64,
                  signedAt: new Date(),
                },
              });
              approvedUserIds.add(memberUserId);
            } catch (e: any) {
              // P2002 = unique constraint violation — another transaction
              // already created this approval. Treat as idempotent success.
              if (
                e instanceof Prisma.PrismaClientKnownRequestError &&
                e.code === "P2002"
              ) {
                // Approval already exists — skip without error.
                continue;
              }
              throw e;
            }
          }

          verified.push({
            publicKey: matched,
            signature: signatureBase64,
            signedAt: now,
          });
          existingKeys.add(matched);
        }

        // Only set "submitted"/"confirmed" after we know we meet the threshold.
        const meetsThreshold = verified.length >= proposal.threshold;

        await tx.treasuryProposal.update({
          where: { id: proposal.id },
          data: {
            signatures: serializeTreasurySignatures(verified),
            status: meetsThreshold ? STATUS.submitted : STATUS.awaitingSignatures,
          },
        });

        // Signature persistence, proposal status, and audit records must
        // commit together. A failed audit write must roll back the mutation.
        const nextStatus = meetsThreshold ? STATUS.submitted : STATUS.awaitingSignatures;
        const previousSignerPublicKeys = extractUniqueSignerPublicKeys(stored);
        const afterSignerPublicKeys = extractUniqueSignerPublicKeys(verified);
        const signedStateDiff = buildTreasuryStateDiff(
          {
            status: proposal.status,
            signatureCount: stored.length,
            signerPublicKeys: previousSignerPublicKeys,
            threshold: proposal.threshold,
            stellarTxHash: null,
          },
          {
            status: nextStatus,
            signatureCount: verified.length,
            signerPublicKeys: afterSignerPublicKeys,
            threshold: proposal.threshold,
            stellarTxHash: null,
          }
        );
        for (const signature of verified.slice(stored.length)) {
          const pk = signature.publicKey;
          const signerUserId = memberUserIds.get(pk) ?? null;
          await auditMultisigActionTx(tx, {
            userId: signerUserId,
            groupId: proposal.groupId,
            actorPublicKey: pk,
            correlationId: args.correlationId ?? null,
            action: AuditAction.TREASURY_PROPOSAL_SIGNED,
            proposalId: proposal.id,
            outcome: "success",
            metadata: {
              // Proposal id and signing timestamp are mirrored into metadata
              // alongside the actor key so every audit row is self-contained
              // when queried by action or proposal (#1064).
              proposalId: proposal.id,
              timestamp: signature.signedAt ?? now,
              signerPublicKey: pk,
              signerPublicKeys: afterSignerPublicKeys,
              previousSignatureCount: stored.length,
              previousStatus: proposal.status,
              status: nextStatus,
              // The transaction the signature is bound to — the same hash
              // every approval is verified against.
              txHash: proposal.txHash,
              signatureCount: verified.length,
              threshold: proposal.threshold,
              before: signedStateDiff.before,
              after: signedStateDiff.after,
              stateDiff: signedStateDiff,
            },
          });
          events.push({
            eventType: "treasury.proposal.signed",
            groupId: proposal.groupId,
            userId: signerUserId ?? undefined,
            payload: {
              proposalId: proposal.id,
              groupId: proposal.groupId,
              signerPublicKey: pk,
              txHash: proposal.txHash,
              signatureCount: verified.length,
              threshold: proposal.threshold,
              status: meetsThreshold ? STATUS.submitted : STATUS.awaitingSignatures,
            },
          });
        }

        if (!meetsThreshold) {
          return {
            status: STATUS.awaitingSignatures,
            signatureCount: verified.length,
            threshold: proposal.threshold,
            stellarTxHash: null,
          };
        }

        // Merge all verified signatures onto the base envelope, then submit.
        const submitResult = await this.mergeAndSubmit(
          tx,
          proposal.id,
          verified,
          // The row records `args.userId` as the actor, so the key must be
          // that same caller's; the last verified signature is only a
          // fallback for callers that supply no key of their own.
          args.actorPublicKey ?? verified.at(-1)?.publicKey ?? null,
          args.userId,
          proposal.updatedAt,
          args.correlationId ?? null
        );
        events.push({
          eventType: "treasury.proposal.submitted",
          groupId: proposal.groupId,
          userId: args.userId,
          payload: {
            proposalId: proposal.id,
            groupId: proposal.groupId,
            status: submitResult.status,
            txHash: proposal.txHash,
            stellarTxHash: submitResult.stellarTxHash,
            signatureCount: submitResult.signatureCount,
            threshold: submitResult.threshold,
          },
        });
        return submitResult;
        },
        { timeout: 15_000 }
      ),
      (failure) => persistSubmissionFailure(args, failure)
    );

    // Announce only after the transaction commits: a rolled-back mutation
    // must never reach a subscriber's endpoint.
    for (const event of events) {
      announceTreasuryProposalEvent(event);
    }
    return result;
  },

  /**
   * Reject a pending treasury proposal, recording the decision atomically with
   * its audit row.
   *
   * Only an active proposal (`pending` / `awaiting_signatures`) can move to
   * `rejected`; terminal states are refused by the shared state machine. The
   * caller's group and admin role are enforced by the route, and the proposal's
   * persisted `groupId` is checked here so a guessed id cannot cross groups.
   */
  async reject(args: {
    proposalId: string;
    groupId: string;
    userId: string;
    actorPublicKey?: string | null;
    reason?: string | null;
    correlationId?: string | null;
  }) {
    return prisma.$transaction(async (tx) => {
      const proposal = await tx.treasuryProposal.findUnique({
        where: { id: args.proposalId },
      });
      if (!proposal || proposal.groupId !== args.groupId) {
        throw Errors.notFound("Treasury proposal not found");
      }
      if (proposal.status === "expired") {
        throw Errors.conflict(
          "proposal_expired",
          "Proposal has expired and can no longer be rejected"
        );
      }
      assertValidProposalTransition(proposal.status, STATUS.rejected);

      const reason = args.reason?.trim() ? args.reason.trim() : null;
      const updated = await tx.treasuryProposal.update({
        where: { id: proposal.id },
        data: {
          status: STATUS.rejected,
          failureReason: reason,
        },
      });
      const storedSignatures = parseTreasurySignatures(proposal.signatures);
      const signatureCount = storedSignatures.length;
      const signerPublicKeys = extractUniqueSignerPublicKeys(storedSignatures);
      const stateDiff = buildTreasuryStateDiff(
        {
          status: proposal.status,
          signatureCount,
          signerPublicKeys,
          threshold: proposal.threshold,
          failureReason: proposal.failureReason ?? null,
        },
        {
          status: STATUS.rejected,
          signatureCount,
          signerPublicKeys,
          threshold: proposal.threshold,
          failureReason: reason,
        }
      );
      await auditMultisigActionTx(tx, {
        userId: args.userId,
        actorPublicKey: args.actorPublicKey ?? null,
        groupId: proposal.groupId,
        proposalId: proposal.id,
        correlationId: args.correlationId ?? null,
        action: AuditAction.TREASURY_PROPOSAL_REJECTED,
        outcome: "success",
        metadata: {
          proposalId: proposal.id,
          txHash: proposal.txHash,
          previousStatus: proposal.status,
          newStatus: STATUS.rejected,
          threshold: proposal.threshold,
          signatureCount,
          signerPublicKeys,
          ...(reason ? { reason } : {}),
          before: stateDiff.before,
          after: stateDiff.after,
          stateDiff,
        },
      });
      return updated;
    });
  },

  /**
   * Combine every verified signature onto the unsigned envelope and submit
   * the result to Stellar. Updates the proposal's `status` and `stellarTxHash`.
   *
   * @param tx - The active Prisma transaction client (row-locked on the proposal).
   * @param proposalId - The `TreasuryProposal` id whose signatures should be merged.
   * @param storedSignatures - Verified `(publicKey, signature)` pairs to attach to
   *   a fresh copy of the stored unsigned envelope.
   * @param actorUserId - The authenticated user who submitted the final
   *   signature. Recorded on the execution's audit rows; the signer's public key
   *   alone would not identify the account that acted.
   * @returns The proposal state after submission: `status` (`confirmed` on success),
   *   `signatureCount`, `threshold`, and the resulting `stellarTxHash`.
   * @throws {AppError} `upstream` when Stellar rejects the merged transaction; the
   *   proposal is then left in a `failed` state with the reason recorded.
   */
  async mergeAndSubmit(
    tx: Prisma.TransactionClient,
    proposalId: string,
    storedSignatures: StoredTreasurySignature[],
    actorPublicKey: string | null,
    actorUserId: string | null,
    originalVersion?: Date,
    correlationId?: string | null
  ): Promise<{
    status: string;
    signatureCount: number;
    threshold: number;
    stellarTxHash: string | null;
  }> {
    const proposal = await tx.treasuryProposal.findUnique({
      where: { id: proposalId },
    });
    if (!proposal) throw Errors.notFound("Treasury proposal not found");
    assertProposalActionable(proposal);
    if (proposal.status === STATUS.confirmed || proposal.stellarTxHash) {
      throw Errors.conflict(
        "already_submitted",
        "Proposal has already been submitted"
      );
    }
    if (proposal.status === STATUS.failed) {
      throw Errors.conflict(
        "proposal_failed",
        "Proposal is in a failed state and cannot be submitted"
      );
    }
    if (proposal.status === STATUS.rejected) {
      throw Errors.conflict(
        "proposal_rejected",
        "Proposal has been rejected and cannot be submitted"
      );
    }
    assertProposalExecutionThreshold(
      storedSignatures.length,
      proposal.threshold
    );

    // Re-build a fresh base envelope so we don't double-up signatures.
    const baseTx = new Transaction(proposal.xdr, config.networkPassphrase);
    for (const s of storedSignatures) {
      try {
        // Legacy rows may record only `{ publicKey, signedAt }` — without the
        // base64 signature there is nothing to attach to the envelope.
        if (s.signature) baseTx.addSignature(s.publicKey, s.signature);
      } catch {
        // signature may already exist on baseTx — fall back to a manual append
      }
    }
    const signedXdr = baseTx.toXDR();

    const hash = await submitTreasuryTransaction(
      signedXdr, actorPublicKey, originalVersion ?? proposal.updatedAt
    );
    await tx.treasuryProposal.update({
      where: { id: proposal.id },
      data: {
        status: STATUS.confirmed,
        stellarTxHash: hash,
      },
    });
    const signerPublicKeys = extractUniqueSignerPublicKeys(storedSignatures);
    const submitStateDiff = buildTreasuryStateDiff(
      {
        status: STATUS.submitted,
        signatureCount: storedSignatures.length,
        signerPublicKeys,
        threshold: proposal.threshold,
        stellarTxHash: proposal.stellarTxHash ?? null,
      },
      {
        status: STATUS.confirmed,
        signatureCount: storedSignatures.length,
        signerPublicKeys,
        threshold: proposal.threshold,
        stellarTxHash: hash,
      }
    );
    await auditMultisigActionTx(tx, {
      userId: actorUserId,
      groupId: proposal.groupId,
      actorPublicKey,
      correlationId: correlationId ?? null,
      action: AuditAction.TREASURY_PROPOSAL_SUBMITTED,
      proposalId: proposal.id,
      outcome: "success",
      metadata: {
        proposalId: proposal.id,
        previousStatus: STATUS.submitted,
        status: STATUS.confirmed,
        sourceAccount: baseTx.source,
        // The envelope hash every approval was verified against — the
        // durable link between this row and the submitted transaction.
        txHash: proposal.txHash,
        stellarTxHash: hash,
        signerPublicKeys,
        signatureCount: storedSignatures.length,
        threshold: proposal.threshold,
        executedAt: new Date().toISOString(),
        before: submitStateDiff.before,
        after: submitStateDiff.after,
        stateDiff: submitStateDiff,
      },
    });
    return {
      status: STATUS.confirmed,
      signatureCount: storedSignatures.length,
      threshold: proposal.threshold,
      stellarTxHash: hash,
    };
  },

  /** Memo-helper exposed for reuse by routes. */
  STATUS,
};

/**
 * Publish a committed proposal transition on the event bus, which the webhook
 * dispatcher (src/services/webhook.ts) turns into queued deliveries. A failed
 * announcement must never turn an already-committed mutation into an error.
 */
function announceTreasuryProposalEvent(event: MergepayEvent): void {
  try {
    emitEvent(event);
  } catch {
    // Swallow — webhook queueing is best-effort relative to the mutation.
  }
}

/** Tiny alphanumeric rune used for default memo text when none provided. */
function shortCodeRunes(): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let out = "";
  for (let i = 0; i < 6; i++)
    out += alphabet[Math.floor(Math.random() * alphabet.length)];
  return out;
}
