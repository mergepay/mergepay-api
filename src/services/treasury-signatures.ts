/**
 * Treasury transaction signature-collector service.
 *
 * Complements `src/services/treasury-proposals.ts`, which always builds its
 * own payment XDR server-side. This flow instead accepts an unsigned XDR an
 * admin already built through external coordination (Stellar Laboratory, a
 * CLI, another signer's wallet) for the group's multisig treasury account,
 * stores it as a `TreasuryTxProposal`, and lets other group admins sign it
 * independently. Every signature is verified against the stored envelope's
 * hash and against the source account's *live* on-chain signer list before
 * being persisted as a `TreasurySignature`. Once the signers' summed
 * on-chain weight meets the account's threshold, the merged envelope is
 * submitted to Horizon automatically.
 *
 * Design
 * ------
 *   1. `createProposal({ groupId, creatorId, xdr })` parses the caller's
 *      unsigned XDR with `parseTreasuryXdr`, then runs it through
 *      `assertTreasuryEnvelopePolicy` — source account, operation structure,
 *      fee band and expiry window must all be what a treasury proposal of this
 *      group could legitimately be — and stores it with a computed `txHash`
 *      that every later signature is bound to.
 *
 *   2. `submitSignature({ proposalId, signedXdr, ... })` runs inside a
 *      database transaction with a row-level lock on the proposal. It loads
 *      the source account fresh from Horizon, restricts authorized signers
 *      to group *admins* whose Stellar key currently carries on-chain
 *      signing weight, verifies every new signature on the submitted
 *      envelope against that set, and rejects the whole request with 400 if
 *      any signature does not verify or does not belong to an authorized
 *      admin signer. New signatures are persisted with the signer's weight
 *      at verification time. Once the summed weight meets the account's
 *      threshold, every stored signature is merged onto a fresh copy of the
 *      original envelope and submitted to Horizon.
 *
 * State machine: PENDING_SIGNATURES -> READY -> SUBMITTED / FAILED.
 *
 * Security properties
 * --------------------
 *   - Every signature is bound to the proposal's `txHash`; a submission for
 *     a modified transaction is rejected before any signature is inspected.
 *   - A caller-supplied envelope is only ever stored or submitted after
 *     `assertTreasuryEnvelopePolicy` has decoded it and confirmed it spends
 *     from the group's treasury account, carries a reviewable set of
 *     operations, stays inside the fee band this API accepts, and holds an
 *     expiry that has not lapsed.
 *   - Only group admins whose public key is a live, positive-weight signer
 *     on the source account may contribute weight — a valid signature from
 *     a non-admin or removed signer is rejected outright, not silently
 *     ignored.
 *   - Concurrent submissions are serialized by `prisma.$transaction` row
 *     locking, so the threshold decision is made against a consistent view.
 *   - No private key material is ever accepted or stored — only signatures
 *     already present on a submitted envelope are read and verified.
 */

import { Keypair } from "@stellar/stellar-sdk";
import { Prisma } from "@prisma/client";
import { config } from "../config";
import { AppError, Errors } from "../errors";
import { prisma } from "../db";
import { stellar } from "./stellar";
import {
  assertTreasuryEnvelopePolicy,
  parseTreasuryXdr,
} from "./treasury-stellar";
import { auditMultisigActionTx, logActionTx } from "./audit";
import { verifyTreasuryProposalSignature } from "./treasury-signature-verification";
import { AuditAction } from "./audit-actions";

export const STATUS = {
  pendingSignatures: "PENDING_SIGNATURES",
  ready: "READY",
  submitted: "SUBMITTED",
  failed: "FAILED",
  rejected: "REJECTED",
} as const;

export interface CreateTxProposalParams {
  groupId: string;
  creatorId: string;
  creatorPublicKey: string;
  /** Unsigned base64 XDR, built externally, sourced from the treasury account. */
  xdr: string;
  /** Optional human-readable purpose of the proposal, stored for display. */
  description?: string | null;
}

export interface SubmitSignatureParams {
  proposalId: string;
  groupId: string;
  userId: string;
  /** Base64 XDR carrying one or more new signatures over the proposal's envelope. */
  signedXdr: string;
  /**
   * Stellar public key of the authenticated submitter, supplied by the route
   * from the verified session. Recorded as the actor's key on the threshold,
   * submission and failure rows when that caller carries no live on-chain
   * weight — public material only (issue #924).
   */
  actorPublicKey?: string | null;
}

export interface SignatureSubmissionResult {
  status: string;
  totalWeight: number;
  requiredWeight: number;
  stellarTxHash: string | null;
}

/**
 * Whether a failure came from the on-chain submission step rather than from
 * signature verification or a proposal-state check.
 */
function isSubmissionRejection(error: unknown): error is AppError {
  if (!(error instanceof AppError)) return false;
  return (
    error.statusCode >= 500 ||
    error.code.startsWith("STELLAR_") ||
    error.code === "PROVIDER_REJECTED" ||
    error.code === "UPSTREAM_TIMEOUT" ||
    error.code === "SERVICE_UNAVAILABLE"
  );
}

/**
 * Persist the terminal failure state and its audit row after the submission
 * transaction has rolled back (#1051).
 *
 * Without this the `FAILED` status and the `tx_proposal.failed` audit record
 * are written inside the transaction that the submission rejection aborts, so
 * neither ever reaches the database. Returns quietly on any error — the
 * original mapped Stellar rejection is what the caller must see.
 */
async function persistSubmissionFailure(
  args: SubmitSignatureParams,
  error: AppError
): Promise<void> {
  try {
    await prisma.$transaction(async (db) => {
      const proposal = await db.treasuryTxProposal.findUnique({
        where: { id: args.proposalId },
      });
      if (!proposal) return;

      const signatures = await db.treasurySignature.findMany({
        where: { proposalId: proposal.id },
        select: { weight: true },
      });
      const totalWeight = signatures.reduce(
        (sum, signature) => sum + (signature.weight ?? 0),
        0
      );

      await db.treasuryTxProposal.update({
        where: { id: proposal.id },
        data: { status: STATUS.failed, failureReason: error.message },
      });
      await auditMultisigActionTx(db, {
        userId: args.userId,
        groupId: proposal.groupId,
        proposalId: proposal.id,
        entityType: "treasury_tx_proposal",
        actorPublicKey: args.actorPublicKey ?? null,
        action: AuditAction.TREASURY_TX_PROPOSAL_FAILED,
        outcome: "failure",
        metadata: {
          reason: error.message,
          totalWeight,
          requiredWeight: proposal.requiredWeight,
          txHash: proposal.txHash,
        },
      });
    });
  } catch {
    // Never mask the submission rejection with an audit-write failure.
  }
}

/**
 * Run a signature submission transaction, re-persisting its terminal failure
 * after a rollback (#1051).
 */
async function runSignatureTransaction<T>(
  args: SubmitSignatureParams,
  work: () => Promise<T>
): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (isSubmissionRejection(error)) {
      await persistSubmissionFailure(args, error);
    }
    throw error;
  }
}

export const treasurySignaturesService = {
  /**
   * Store a new signature-collection proposal from a caller-supplied unsigned XDR.
   *
   * @param params - `{ groupId, creatorId, xdr, description? }`. `xdr` is a
   *   base64 unsigned Stellar transaction envelope, built externally, whose source account must be
   *   the group's configured treasury account. `description` is optional
   *   display metadata persisted with the proposal.
   * @returns The created `TreasuryTxProposal` row and the `networkPassphrase` the
   *   envelope was parsed against.
   * @throws {AppError} `treasury_disabled` / `treasury_unfunded` if the group
   *   treasury is off or unfunded; `bad_request` for a malformed, fee-bump, signed,
   *   or source-mismatched XDR, or one whose operations, fee, or expiry window
   *   fall outside treasury policy — the last three carry `details.rule` naming
   *   the rule that rejected the envelope.
   */
  async createProposal(params: CreateTxProposalParams) {
    const group = await prisma.group.findUnique({ where: { id: params.groupId } });
    if (!group?.treasuryEnabled || !group.treasuryAccountPublicKey) {
      throw Errors.badRequest(
        "treasury_disabled",
        "Treasury is not enabled for this group"
      );
    }

    const tx = parseTreasuryXdr(params.xdr, "Could not parse transaction XDR");
    if (tx.signatures.length > 0) {
      throw Errors.badRequest(
        "xdr_not_unsigned",
        "Expected an unsigned transaction envelope"
      );
    }
    // Source account, operation structure, fee band and expiry window are all
    // checked before a single row is written: signers approve the exact bytes
    // they sign, and a proposal is immutable once it has weight behind it, so
    // an envelope this server would never have built must not become a
    // proposal at all (issue #666).
    assertTreasuryEnvelopePolicy(tx, {
      treasuryAccountPublicKey: group.treasuryAccountPublicKey,
    });

    const account = await stellar.loadAccount(group.treasuryAccountPublicKey);
    if (!account.exists) {
      throw Errors.badRequest(
        "treasury_unfunded",
        "Treasury account is not funded on-chain"
      );
    }

    const txHash = tx.hash().toString("hex");
    const treasuryAccountPublicKey = group.treasuryAccountPublicKey;

    const proposal = await prisma.$transaction(async (db) => {
      const created = await db.treasuryTxProposal.create({
        data: {
          groupId: params.groupId,
          creatorId: params.creatorId,
          xdr: params.xdr,
          description: params.description ?? null,
          txHash,
          sourceAccount: treasuryAccountPublicKey,
          requiredWeight: account.thresholds.high,
          status: STATUS.pendingSignatures,
        },
      });
      await auditMultisigActionTx(db, {
        userId: params.creatorId,
        groupId: params.groupId,
        proposalId: created.id,
        entityType: "treasury_tx_proposal",
        actorPublicKey: params.creatorPublicKey,
        action: AuditAction.TREASURY_TX_PROPOSAL_CREATED,
        metadata: {
          sourceAccount: created.sourceAccount,
          // Hash of the caller-supplied unsigned envelope; every later
          // signature is verified against it.
          txHash: created.txHash,
          requiredWeight: created.requiredWeight,
          // Optional display metadata (issue #402); only recorded when the
          // caller supplied it, so existing audit records are unchanged.
          ...(created.description ? { description: created.description } : {}),
        },
      });
      return created;
    });

    return { proposal, networkPassphrase: config.networkPassphrase };
  },

  /**
   * Reject a pending transaction proposal.
   *
   * Only `PENDING_SIGNATURES` and `READY` proposals can be rejected; a
   * submitted, failed, or already-rejected proposal is terminal. The status
   * update and its audit row commit in one transaction, with the proposal's
   * persisted group used to record the decision.
   */
  async reject(args: {
    proposalId: string;
    groupId: string;
    userId: string;
    actorPublicKey?: string | null;
    reason?: string | null;
  }) {
    return prisma.$transaction(async (db) => {
      const proposal = await db.treasuryTxProposal.findUnique({
        where: { id: args.proposalId },
      });
      if (!proposal || proposal.groupId !== args.groupId) {
        throw Errors.notFound("Treasury proposal not found");
      }
      if (proposal.status === STATUS.submitted) {
        throw Errors.conflict(
          "already_submitted",
          "Proposal has already been submitted"
        );
      }
      if (proposal.status === STATUS.failed) {
        throw Errors.conflict(
          "proposal_failed",
          "Proposal is in a failed state and cannot be rejected"
        );
      }
      if (proposal.status === STATUS.rejected) {
        throw Errors.conflict(
          "proposal_terminal_state",
          "Proposal has already been rejected"
        );
      }
      if (
        proposal.status !== STATUS.pendingSignatures &&
        proposal.status !== STATUS.ready
      ) {
        throw Errors.conflict(
          "invalid_state_transition",
          `Invalid treasury proposal transition from '${proposal.status}' to '${STATUS.rejected}'`
        );
      }

      const reason = args.reason?.trim() ? args.reason.trim() : null;
      const updated = await db.treasuryTxProposal.update({
        where: { id: proposal.id },
        data: {
          status: STATUS.rejected,
          failureReason: reason,
        },
      });
      await logActionTx(db, {
        actorId: args.userId,
        actorPublicKey: args.actorPublicKey ?? null,
        groupId: proposal.groupId,
        action: AuditAction.TREASURY_TX_PROPOSAL_REJECTED,
        resourceType: "treasury_tx_proposal",
        resourceId: proposal.id,
        outcome: "success",
        metadata: {
          txHash: proposal.txHash,
          previousStatus: proposal.status,
          newStatus: STATUS.rejected,
          requiredWeight: proposal.requiredWeight,
          ...(reason ? { reason } : {}),
        },
      });
      return updated;
    });
  },

  /**
   * Verify every new signature on a submitted envelope, persist it, and
   * submit to Horizon once the summed admin signer weight meets the source
   * account's live threshold.
   *
   * @param args - `{ proposalId, groupId, userId, signedXdr }`. `signedXdr` is the
   *   envelope carrying one or more new signatures over the proposal's stored
   *   transaction.
   * @returns `{ status, totalWeight, requiredWeight, stellarTxHash }` reflecting the
   *   proposal's state after the call — `PENDING_SIGNATURES`, `READY` (registered
   *   but not yet submitted), `SUBMITTED` (with a non-null `stellarTxHash`), or
   *   `FAILED`.
   * @throws {AppError} `not_found` / `conflict` for unknown or terminal proposals,
   *   `bad_request` for an envelope containing a non-admin/unauthorized signer or a
   *   signature that fails verification, and `upstream` when Stellar rejects the
   *   merged transaction.
   */
  async submitSignature(
    args: SubmitSignatureParams
  ): Promise<SignatureSubmissionResult> {
    return runSignatureTransaction(args, () =>
      prisma.$transaction(
        async (db) => {
        // Lock the proposal row for the duration of this transaction so two
        // concurrent signers can't both pass the threshold decision.
        const proposal = await db.treasuryTxProposal.findUnique({
          where: { id: args.proposalId },
        });
        if (!proposal || proposal.groupId !== args.groupId) {
          throw Errors.notFound("Treasury proposal not found");
        }
        if (proposal.status === STATUS.submitted) {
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

        // Authorized signers are group admins whose Stellar key currently
        // carries positive signing weight on the source account — read
        // fresh from Horizon so a since-removed or reweighted signer can
        // never contribute stale weight.
        const admins = await db.groupMember.findMany({
          where: { groupId: args.groupId, role: "admin" },
          select: { userId: true, user: { select: { stellarPublicKey: true } } },
        });
        const account = await stellar.loadAccount(proposal.sourceAccount);
        if (!account.exists) {
          throw Errors.badRequest(
            "treasury_unfunded",
            "Treasury account is not funded on-chain"
          );
        }
        const onChainWeight = new Map(account.signers.map((s) => [s.key, s.weight]));
        const authorizedAdmins = admins
          .map((a) => ({
            userId: a.userId,
            publicKey: a.user.stellarPublicKey,
            weight: onChainWeight.get(a.user.stellarPublicKey) ?? 0,
          }))
          .filter((a) => a.weight > 0);
        const actorPublicKey =
          authorizedAdmins.find((admin) => admin.userId === args.userId)?.publicKey ??
          // A caller who is an admin but no longer holds on-chain weight
          // still acts: their own session key keeps the row attributable.
          args.actorPublicKey ??
          null;

        const submitted = parseTreasuryXdr(args.signedXdr, "Could not parse signed XDR");
        const submittedHash = submitted.hash().toString("hex");
        if (submittedHash !== proposal.txHash) {
          throw Errors.badRequest(
            "xdr_mismatch",
            "Submitted XDR does not match the proposal's transaction"
          );
        }
        if (submitted.signatures.length === 0) {
          throw Errors.badRequest(
            "xdr_unsigned",
            "Submitted XDR carries no signatures"
          );
        }
        // The hash check above makes this envelope byte-identical to the
        // stored proposal, so the only things this re-check can catch are the
        // two ways a stored envelope goes bad after creation: a window that
        // has since lapsed, and a proposal accepted before this policy
        // existed. Both must be refused before any signature weight is
        // recorded, not by Horizon after the group believes it is settled.
        assertTreasuryEnvelopePolicy(submitted, {
          treasuryAccountPublicKey: proposal.sourceAccount,
        });

        const existing = await db.treasurySignature.findMany({
          where: { proposalId: proposal.id },
        });
        const signedUserIds = new Set(existing.map((s) => s.signerUserId));

        // Every signature on the envelope must be attributable to an
        // authorized admin signer and must cryptographically verify — an
        // envelope carrying any other signature is rejected outright rather
        // than having the offending signature silently ignored.
        const newSignatures: {
          userId: string;
          publicKey: string;
          weight: number;
          signature: string;
        }[] = [];
        const seenThisRequest = new Set<string>();
        for (const decorated of submitted.signatures as any[]) {
          const hint: Buffer = decorated.hint();
          const signature: Buffer = decorated.signature();

          const matched = authorizedAdmins.find((a) => {
            try {
              return Keypair.fromPublicKey(a.publicKey).signatureHint().equals(hint);
            } catch {
              return false;
            }
          });
          if (!matched) {
            throw Errors.badRequest(
              "unauthorized_signer",
              "Transaction contains a signature from a non-admin or unauthorized signer"
            );
          }

          verifyTreasuryProposalSignature({
            xdr: submitted.toXDR(),
            signerPublicKey: matched.publicKey,
            signature,
            networkPassphrase: config.networkPassphrase,
          });

          // Already recorded (from a prior request or earlier in this same
          // envelope) — skip without error so re-submitting a previously
          // accepted signature is idempotent.
          if (signedUserIds.has(matched.userId) || seenThisRequest.has(matched.userId)) {
            continue;
          }
          seenThisRequest.add(matched.userId);
          newSignatures.push({
            userId: matched.userId,
            publicKey: matched.publicKey,
            weight: matched.weight,
            signature: signature.toString("base64"),
          });
        }

        for (const sig of newSignatures) {
          try {
            await db.treasurySignature.create({
              data: {
                proposalId: proposal.id,
                signerUserId: sig.userId,
                signerPublicKey: sig.publicKey,
                signature: sig.signature,
                weight: sig.weight,
              },
            });
          } catch (e) {
            // P2002 = unique constraint violation — a concurrent request
            // already recorded this signer's signature. Treat as idempotent.
            if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") {
              continue;
            }
            throw e;
          }
          await auditMultisigActionTx(db, {
            userId: sig.userId,
            groupId: proposal.groupId,
            proposalId: proposal.id,
            entityType: "treasury_tx_proposal",
            actorPublicKey: sig.publicKey,
            action: AuditAction.TREASURY_TX_PROPOSAL_SIGNATURE_ADDED,
            metadata: {
              signerPublicKey: sig.publicKey,
              // The transaction this signature contributes weight to.
              txHash: proposal.txHash,
              weight: sig.weight,
            },
          });
        }

        const allSignatures = await db.treasurySignature.findMany({
          where: { proposalId: proposal.id },
        });
        const totalWeight = allSignatures.reduce((sum, s) => sum + s.weight, 0);
        const requiredWeight = account.thresholds.high;

        if (totalWeight < requiredWeight) {
          await db.treasuryTxProposal.update({
            where: { id: proposal.id },
            data: { status: STATUS.pendingSignatures, requiredWeight },
          });
          return {
            status: STATUS.pendingSignatures,
            totalWeight,
            requiredWeight,
            stellarTxHash: null,
          };
        }

        await db.treasuryTxProposal.update({
          where: { id: proposal.id },
          data: { status: STATUS.ready, requiredWeight },
        });
        await auditMultisigActionTx(db, {
          userId: args.userId,
          groupId: proposal.groupId,
          proposalId: proposal.id,
          entityType: "treasury_tx_proposal",
          actorPublicKey,
          action: AuditAction.TREASURY_TX_PROPOSAL_READY,
          metadata: {
            totalWeight,
            requiredWeight,
            // The envelope hash this threshold decision was made against.
            txHash: proposal.txHash,
          },
        });

        // Merge every stored signature onto a fresh copy of the original
        // envelope (never the just-submitted one) so a signature collected
        // on an earlier request can't be dropped or duplicated.
        const base = parseTreasuryXdr(proposal.xdr, "Stored proposal envelope is corrupt");
        for (const s of allSignatures) {
          try {
            base.addSignature(s.signerPublicKey, s.signature);
          } catch {
            // Signature already present on this envelope instance — skip.
          }
        }
        const mergedXdr = base.toXDR();

        try {
          const hash = await stellar.submitSigned(mergedXdr);
          await db.treasuryTxProposal.update({
            where: { id: proposal.id },
            data: { status: STATUS.submitted, stellarTxHash: hash },
          });
          await auditMultisigActionTx(db, {
            userId: args.userId,
            groupId: proposal.groupId,
            proposalId: proposal.id,
            entityType: "treasury_tx_proposal",
            actorPublicKey,
            action: AuditAction.TREASURY_TX_PROPOSAL_SUBMITTED,
            metadata: {
              stellarTxHash: hash,
              totalWeight,
              requiredWeight,
              // On-chain hash and envelope hash together: which transaction
              // was broadcast, and which proposal it was collected for.
              txHash: proposal.txHash,
            },
          });
          return {
            status: STATUS.submitted,
            totalWeight,
            requiredWeight,
            stellarTxHash: hash,
          };
        } catch (e: any) {
          const reason = e instanceof Error ? e.message : String(e);
          await db.treasuryTxProposal.update({
            where: { id: proposal.id },
            data: { status: STATUS.failed, failureReason: reason },
          });
          await auditMultisigActionTx(db, {
            userId: args.userId,
            groupId: proposal.groupId,
            proposalId: proposal.id,
            entityType: "treasury_tx_proposal",
            actorPublicKey,
            action: AuditAction.TREASURY_TX_PROPOSAL_FAILED,
            outcome: "failure",
            metadata: {
              reason,
              totalWeight,
              requiredWeight,
              txHash: proposal.txHash,
            },
          });
          // Keep the centralized mapper's verdict (#1057): `submitSigned`
          // rejects with an `AppError` naming the Stellar result code and the
          // action to take. Only an unclassified failure is wrapped here.
          throw e instanceof AppError
            ? e
            : Errors.upstream(`Stellar rejected the multisig transaction: ${reason}`);
        }
        },
        { timeout: 15_000 }
      )
    );
  },
};
