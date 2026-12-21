/**
 * Unified Treasury Service — Issue #884.
 *
 * Coordinates group treasury operations, multisig proposals, signer configuration,
 * and comprehensive audit logging.
 */

import { prisma } from "../db";
import { Prisma } from "@prisma/client";
import {
  auditTreasurySignerChange,
  auditMultisigActionTx,
  type TreasurySignerChangeAuditParams,
  type MultisigAuditParams,
} from "./audit";
import { treasurySignaturesService } from "./treasury-signatures";
import { verifyTreasuryProposalSignature } from "./treasury-signature-verification";
import {
  verifyMultisigSignatures,
  analyzeMultisigRequirements,
} from "./treasury-multisig-verification";
import type {
  MultisigVerificationParams,
  MultisigVerificationResult,
} from "./treasury-multisig-verification";
import { reconcileTreasuryBalance } from "./treasuryService";
import {
  validateProposedSignerConfig,
  validateSignerChangeAgainstAccount,
  snapshotToSignerConfig,
  type ProposedSignerConfig,
} from "./treasury-validation";

export {
  verifyTreasuryProposalSignature,
  verifyMultisigSignatures,
  analyzeMultisigRequirements,
  treasurySignaturesService,
  reconcileTreasuryBalance,
  auditTreasurySignerChange,
  auditMultisigActionTx,
  validateProposedSignerConfig,
  validateSignerChangeAgainstAccount,
  snapshotToSignerConfig,
};

export type {
  TreasurySignerChangeAuditParams,
  MultisigAuditParams,
  ProposedSignerConfig,
  MultisigVerificationParams,
  MultisigVerificationResult,
};

import { logActionTx } from "./audit";
import { AuditAction } from "./audit-actions";

export interface SignTreasuryProposalParams {
  proposalId: string;
  userId: string;
  actorPublicKey: string;
  groupId: string;
}

export async function signTreasuryProposal(
  params: SignTreasuryProposalParams,
  txClient?: Prisma.TransactionClient
): Promise<void> {
  const runner = async (tx: Prisma.TransactionClient) => {
    await tx.treasuryProposal.update({
      where: { id: params.proposalId },
      data: { status: "SIGNED" },
    });
    await logActionTx({
      correlationId: "",
      userId: params.userId,
      groupId: params.groupId,
      actorPublicKey: params.actorPublicKey,
      action: AuditAction.TREASURY_PROPOSAL_SIGNED,
      entityType: "treasury_proposal",
      entityId: params.proposalId,
      metadata: {
        proposalId: params.proposalId,
        signerPublicKey: params.actorPublicKey,
        outcome: "SUCCESS",
        timestamp: new Date().toISOString(),
      },
    }, tx);
  };
  if (txClient) {
    await runner(txClient);
  } else {
    await prisma.$transaction(runner);
  }
}

export interface RejectTreasuryProposalParams {
  proposalId: string;
  userId: string;
  actorPublicKey: string;
  groupId: string;
  reason?: string;
}

export async function rejectTreasuryProposal(
  params: RejectTreasuryProposalParams,
  txClient?: Prisma.TransactionClient
): Promise<void> {
  const runner = async (tx: Prisma.TransactionClient) => {
    await tx.treasuryProposal.update({
      where: { id: params.proposalId },
      data: { status: "REJECTED" },
    });
    await logActionTx({
      correlationId: "",
      userId: params.userId,
      groupId: params.groupId,
      actorPublicKey: params.actorPublicKey,
      action: AuditAction.TREASURY_PROPOSAL_REJECTED,
      entityType: "treasury_proposal",
      entityId: params.proposalId,
      metadata: {
        proposalId: params.proposalId,
        signerPublicKey: params.actorPublicKey,
        outcome: "REJECTED",
        reason: params.reason,
        timestamp: new Date().toISOString(),
      },
    }, tx);
  };
  if (txClient) {
    await runner(txClient);
  } else {
    await prisma.$transaction(runner);
  }
}

export interface UpdateTreasurySignersParams {
  groupId: string;
  userId: string;
  actorPublicKey?: string | null;
  treasuryAccountPublicKey: string;
  requiredSigners: number;
  signers?: Array<{ publicKey: string; weight: number }>;
}

/**
 * Updates treasury signer configuration with atomic audit logging.
 */
export async function updateTreasurySigners(
  params: UpdateTreasurySignersParams,
  txClient?: Prisma.TransactionClient
): Promise<void> {
  const runner = async (tx: Prisma.TransactionClient) => {
    const existing = await tx.group.findUnique({
      where: { id: params.groupId },
      select: { treasuryRequiredSigners: true, treasuryAccountPublicKey: true },
    });

    await tx.group.update({
      where: { id: params.groupId },
      data: {
        treasuryEnabled: true,
        treasuryAccountPublicKey: params.treasuryAccountPublicKey,
        treasuryRequiredSigners: params.requiredSigners,
      },
    });

    await auditTreasurySignerChange(
      {
        userId: params.userId,
        actorPublicKey: params.actorPublicKey ?? null,
        groupId: params.groupId,
        treasuryAccountPublicKey: params.treasuryAccountPublicKey,
        requiredSigners: params.requiredSigners,
        previousRequiredSigners: existing?.treasuryRequiredSigners ?? null,
        signers: params.signers,
      },
      tx
    );
  };

  if (txClient) {
    await runner(txClient);
  } else {
    await prisma.$transaction(runner);
  }
}
