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
import {
  runSignatureTransaction,
  SubmissionFailure,
  submitTreasuryTransaction,
} from "./treasury-submission";
import { Errors } from "../errors";
import { prisma } from "../db";
import { stellar } from "./stellar";
import {
  assertTreasuryEnvelopePolicy,
  parseTreasuryXdr,
} from "./treasury-stellar";
import { auditMultisigActionTx, buildTreasuryStateDiff } from "./audit";
import { verifyTreasuryProposalSignature } from "./treasury-signature-verification";
import { verifyMultisigSignatures } from "./treasury-multisig-verification";
import { AuditAction } from "./audit-actions";

export const STATUS = {
  pendingSignatures: "PENDING_SIGNATURES",
  ready: "READY",
  submitted: "SUBMITTED",
  failed: "FAILED",
  rejected: "REJECTED",
} as const;

function extractUniqueSignerKeys(
  signatures: readonly { signerPublicKey?: string | null }[]
): string[] {
  const seen = new Set<string>();
  const keys: string[] = [];
  for (const sig of signatures) {
    const pk = typeof sig.signerPublicKey === "string" ? sig.signerPublicKey.trim() : "";
    if (pk && !seen.has(pk)) {
      seen.add(pk);
      keys.push(pk);
    }
  }
  return keys;
}

export interface CreateTxProposalParams {
  groupId: string;
  creatorId: string;
  creatorPublicKey: string;
  /** Unsigned base64 XDR, built externally, sourced from the treasury account. */
  xdr: string;
  /** Optional human-readable purpose of the proposal, stored for display. */
  description?: string | null;
  /** Per-request correlation id recorded on the audit row. */
  correlationId?: string | null;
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
  /** Per-request correlation id recorded on every audit row the call writes. */
  correlationId?: string | null;
}

export interface SignatureSubmissionResult {
  status: string;
  totalWeight: number;
  requiredWeight: number;
  stellarTxHash: string | null;
}

async function persistSubmissionFailure(
  args: SubmitSignatureParams,
  failure: SubmissionFailure
): Promise<void> {
  await prisma.$transaction(async (db) => {
    await db.$queryRaw`SELECT id FROM treasury_tx_proposals WHERE id = ${args.proposalId} FOR UPDATE`;
    const proposal = await db.treasuryTxProposal.findUnique({
      where: { id: args.proposalId },
    });
    // A concurrent signer may have committed between rollback and this lock.
    if (
      !proposal ||
      proposal.groupId !== args.groupId ||
      (proposal.status !== STATUS.pendingSignatures && proposal.status !== STATUS.ready) ||
      proposal.updatedAt?.getTime() !== failure.version?.getTime()
    ) return;

    const signatures = await db.treasurySignature.findMany({
      where: { proposalId: proposal.id },
      select: { weight: true, signerPublicKey: true },
    });
    const totalWeight = signatures.reduce(
      (sum, signature) => sum + (signature.weight ?? 0),
      0
    );
    const signerPublicKeys = extractUniqueSignerKeys(signatures);

    await db.treasuryTxProposal.update({
      where: { id: proposal.id },
      data: { status: STATUS.failed, failureReason: failure.failureReason },
    });
    const stateDiff = buildTreasuryStateDiff(
      {
        status: proposal.status,
        signatureCount: signatures.length,
        signerPublicKeys,
        totalWeight,
        requiredWeight: proposal.requiredWeight,
        stellarTxHash: proposal.stellarTxHash ?? null,
        failureReason: null,
      },
      {
        status: STATUS.failed,
        signatureCount: signatures.length,
        signerPublicKeys,
        totalWeight,
        requiredWeight: proposal.requiredWeight,
        stellarTxHash: proposal.stellarTxHash ?? null,
        failureReason: failure.rejection.code,
      }
    );
    await auditMultisigActionTx(db, {
      userId: args.userId,
      groupId: proposal.groupId,
      proposalId: proposal.id,
      entityType: "treasury_tx_proposal",
      actorPublicKey: failure.actorPublicKey,
      correlationId: args.correlationId ?? null,
      action: AuditAction.TREASURY_TX_PROPOSAL_FAILED,
      outcome: "failure",
      metadata: {
        proposalId: proposal.id,
        sourceAccount: proposal.sourceAccount,
        reason: failure.rejection.code,
        previousStatus: proposal.status,
        status: STATUS.failed,
        signerPublicKeys,
        signatureCount: signatures.length,
        totalWeight,
        requiredWeight: proposal.requiredWeight,
        txHash: proposal.txHash,
        failedAt: new Date().toISOString(),
        before: stateDiff.before,
        after: stateDiff.after,
        stateDiff,
      },
    });
  });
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
      const stateDiff = buildTreasuryStateDiff(null, {
        status: created.status,
        signatureCount: 0,
        signerPublicKeys: [],
        totalWeight: 0,
        requiredWeight: created.requiredWeight,
        stellarTxHash: null,
      });
      await auditMultisigActionTx(db, {
        userId: params.creatorId,
        groupId: params.groupId,
        proposalId: created.id,
        entityType: "treasury_tx_proposal",
        actorPublicKey: params.creatorPublicKey,
        correlationId: params.correlationId ?? null,
        action: AuditAction.TREASURY_TX_PROPOSAL_CREATED,
        metadata: {
          proposalId: created.id,
          sourceAccount: created.sourceAccount,
          // Hash of the caller-supplied unsigned envelope; every later
          // signature is verified against it.
          txHash: created.txHash,
          requiredWeight: created.requiredWeight,
          signatureCount: 0,
          signerPublicKeys: [],
          totalWeight: 0,
          status: created.status,
          before: stateDiff.before,
          after: stateDiff.after,
          stateDiff,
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
    correlationId?: string | null;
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
      const rejectStateDiff = buildTreasuryStateDiff(
        {
          status: proposal.status,
          requiredWeight: proposal.requiredWeight,
          failureReason: proposal.failureReason ?? null,
        },
        {
          status: STATUS.rejected,
          requiredWeight: proposal.requiredWeight,
          failureReason: reason,
        }
      );
      await auditMultisigActionTx(db, {
        userId: args.userId,
        actorPublicKey: args.actorPublicKey ?? null,
        groupId: proposal.groupId,
        proposalId: proposal.id,
        entityType: "treasury_tx_proposal",
        correlationId: args.correlationId ?? null,
        action: AuditAction.TREASURY_TX_PROPOSAL_REJECTED,
        outcome: "success",
        metadata: {
          proposalId: proposal.id,
          txHash: proposal.txHash,
          previousStatus: proposal.status,
          newStatus: STATUS.rejected,
          requiredWeight: proposal.requiredWeight,
          ...(reason ? { reason } : {}),
          before: rejectStateDiff.before,
          after: rejectStateDiff.after,
          stateDiff: rejectStateDiff,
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
    return runSignatureTransaction(() =>
      prisma.$transaction(
        async (db) => {
        // Lock the proposal row for the duration of this transaction so two
        // concurrent signers can't both pass the threshold decision.
        await db.$queryRaw`SELECT id FROM treasury_tx_proposals WHERE id = ${args.proposalId} FOR UPDATE`;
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

        const existingCount = existing.length;
        const existingWeight = existing.reduce((sum, s) => sum + (s.weight ?? 0), 0);
        const existingSignerKeys = extractUniqueSignerKeys(existing);
        let runningWeight = existingWeight;
        let runningCount = existingCount;
        let runningSignerKeys = [...existingSignerKeys];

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
          const beforeSnapshot = {
            status: proposal.status,
            signatureCount: runningCount,
            signerPublicKeys: [...runningSignerKeys],
            totalWeight: runningWeight,
            requiredWeight: proposal.requiredWeight,
          };
          runningCount += 1;
          runningWeight += sig.weight;
          if (!runningSignerKeys.includes(sig.publicKey)) {
            runningSignerKeys = [...runningSignerKeys, sig.publicKey];
          }
          const signStateDiff = buildTreasuryStateDiff(beforeSnapshot, {
            status: STATUS.pendingSignatures,
            signatureCount: runningCount,
            signerPublicKeys: [...runningSignerKeys],
            totalWeight: runningWeight,
            requiredWeight: account.thresholds.high,
          });
          await auditMultisigActionTx(db, {
            userId: sig.userId,
            groupId: proposal.groupId,
            proposalId: proposal.id,
            entityType: "treasury_tx_proposal",
            actorPublicKey: sig.publicKey,
            correlationId: args.correlationId ?? null,
            action: AuditAction.TREASURY_TX_PROPOSAL_SIGNED,
            metadata: {
              // Proposal id and signing timestamp make each signature row
              // traceable on its own (#1064).
              proposalId: proposal.id,
              timestamp: new Date().toISOString(),
              signerPublicKey: sig.publicKey,
              signerPublicKeys: [...runningSignerKeys],
              signatureCount: runningCount,
              totalWeight: runningWeight,
              // The transaction this signature contributes weight to.
              txHash: proposal.txHash,
              weight: sig.weight,
              requiredWeight: account.thresholds.high,
              previousStatus: proposal.status,
              status: STATUS.pendingSignatures,
              before: signStateDiff.before,
              after: signStateDiff.after,
              stateDiff: signStateDiff,
            },
          });
        }

        const allSignatures = await db.treasurySignature.findMany({
          where: { proposalId: proposal.id },
        });
        const totalWeight = allSignatures.reduce((sum, s) => sum + s.weight, 0);
        const requiredWeight = account.thresholds.high;
        const allSignerKeys = extractUniqueSignerKeys(allSignatures);

        if (totalWeight < requiredWeight) {
          const pendingChanged =
            proposal.status !== STATUS.pendingSignatures || proposal.requiredWeight !== requiredWeight;
          // Advance the proposal version with each new approval. A replay with
          // unchanged weight must not mutate the proposal or add audit rows.
          if (pendingChanged || allSignatures.length > existingCount) {
            await db.treasuryTxProposal.update({
              where: { id: proposal.id },
              data: { status: STATUS.pendingSignatures, requiredWeight },
            });
          }
          if (pendingChanged) {
            const pendingStateDiff = buildTreasuryStateDiff(
              {
                status: proposal.status,
                signatureCount: existingCount,
                signerPublicKeys: existingSignerKeys,
                totalWeight: existingWeight,
                requiredWeight: proposal.requiredWeight,
              },
              {
                status: STATUS.pendingSignatures,
                signatureCount: allSignatures.length,
                signerPublicKeys: allSignerKeys,
                totalWeight,
                requiredWeight,
              }
            );
            await auditMultisigActionTx(db, {
              userId: args.userId,
              groupId: proposal.groupId,
              proposalId: proposal.id,
              entityType: "treasury_tx_proposal",
              actorPublicKey,
              correlationId: args.correlationId ?? null,
              action: AuditAction.TREASURY_TX_PROPOSAL_PENDING_UPDATED,
              metadata: {
                proposalId: proposal.id,
                txHash: proposal.txHash,
                previousStatus: proposal.status,
                status: STATUS.pendingSignatures,
                previousRequiredWeight: proposal.requiredWeight,
                requiredWeight,
                signatureCount: allSignatures.length,
                signerPublicKeys: allSignerKeys,
                totalWeight,
                before: pendingStateDiff.before,
                after: pendingStateDiff.after,
                stateDiff: pendingStateDiff,
              },
            });
          }
          return {
            status: STATUS.pendingSignatures,
            totalWeight,
            requiredWeight,
            stellarTxHash: null,
          };
        }

        const signerPublicKeys = allSignerKeys;
        const readyStateDiff = buildTreasuryStateDiff(
          {
            status: proposal.status,
            signatureCount: existingCount,
            signerPublicKeys: existingSignerKeys,
            totalWeight: existingWeight,
            requiredWeight: proposal.requiredWeight,
            stellarTxHash: proposal.stellarTxHash ?? null,
          },
          {
            status: STATUS.ready,
            signatureCount: allSignatures.length,
            signerPublicKeys,
            totalWeight,
            requiredWeight,
            stellarTxHash: proposal.stellarTxHash ?? null,
          }
        );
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
          correlationId: args.correlationId ?? null,
          action: AuditAction.TREASURY_TX_PROPOSAL_READY,
          outcome: "success",
          metadata: {
            proposalId: proposal.id,
            sourceAccount: proposal.sourceAccount,
            previousStatus: proposal.status,
            status: STATUS.ready,
            signerPublicKeys,
            signatureCount: allSignatures.length,
            totalWeight,
            requiredWeight,
            // The envelope hash this threshold decision was made against.
            txHash: proposal.txHash,
            before: readyStateDiff.before,
            after: readyStateDiff.after,
            stateDiff: readyStateDiff,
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

        // Re-verify the exact bytes about to be broadcast before Horizon sees
        // them. Signatures were verified when each was first submitted, but
        // the rows that are merged here are read back from the database: a
        // tampered or corrupted signature row would otherwise be submitted
        // without any cryptographic check, leaving Horizon as the only
        // backstop. The live weights read above are reused so this costs no
        // extra Horizon round trip, and only signatures that verify count
        // toward the threshold.
        const verification = await verifyMultisigSignatures({
          xdr: mergedXdr,
          treasuryAccountPublicKey: proposal.sourceAccount,
          authorizedSigners: new Set(
            allSignatures.map((signature) => signature.signerPublicKey)
          ),
          signerWeights: onChainWeight,
          requiredWeight,
        });
        if (!verification.meetsThreshold) {
          throw Errors.badRequest(
            "signature_verification_failed",
            "Merged envelope does not carry enough verified signature weight to meet the treasury threshold"
          );
        }

        const hash = await submitTreasuryTransaction(
          mergedXdr, actorPublicKey, proposal.updatedAt
        );
        await db.treasuryTxProposal.update({
          where: { id: proposal.id },
          data: { status: STATUS.submitted, stellarTxHash: hash },
        });
        const submitStateDiff = buildTreasuryStateDiff(
          {
            status: STATUS.ready,
            signatureCount: allSignatures.length,
            signerPublicKeys,
            totalWeight,
            requiredWeight,
            stellarTxHash: null,
          },
          {
            status: STATUS.submitted,
            signatureCount: allSignatures.length,
            signerPublicKeys,
            totalWeight,
            requiredWeight,
            stellarTxHash: hash,
          }
        );
        await auditMultisigActionTx(db, {
          userId: args.userId,
          groupId: proposal.groupId,
          proposalId: proposal.id,
          entityType: "treasury_tx_proposal",
          actorPublicKey,
          correlationId: args.correlationId ?? null,
          action: AuditAction.TREASURY_TX_PROPOSAL_SUBMITTED,
          outcome: "success",
          metadata: {
            proposalId: proposal.id,
            sourceAccount: proposal.sourceAccount,
            previousStatus: STATUS.ready,
            status: STATUS.submitted,
            stellarTxHash: hash,
            signerPublicKeys,
            signatureCount: allSignatures.length,
            totalWeight,
            requiredWeight,
            // On-chain hash and envelope hash together: which transaction
            // was broadcast, and which proposal it was collected for.
            txHash: proposal.txHash,
            executedAt: new Date().toISOString(),
            before: submitStateDiff.before,
            after: submitStateDiff.after,
            stateDiff: submitStateDiff,
          },
        });
        return {
          status: STATUS.submitted,
          totalWeight,
          requiredWeight,
          stellarTxHash: hash,
        };
        },
        { timeout: 15_000 }
      ),
      (failure) => persistSubmissionFailure(args, failure)
    );
  },
};
