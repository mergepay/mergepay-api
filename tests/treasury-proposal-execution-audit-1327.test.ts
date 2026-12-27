/**
 * Issue #1327 — Treasury proposal execution audit logging with comprehensive
 * metadata (transaction hashes, signer public keys, execution timestamp, and
 * strict exclusion of sensitive key material / signed envelope bytes).
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import {
  Account,
  Asset,
  Keypair,
  Memo,
  Operation,
  Transaction,
  TransactionBuilder,
} from "@stellar/stellar-sdk";
import { config } from "../src/config";

const h = vi.hoisted(() => {
  const state = {
    members: [] as { userId: string; user: { stellarPublicKey: string } }[],
    serverProposal: null as null | Record<string, unknown>,
    approvals: [] as Record<string, unknown>[],
    txProposal: null as null | Record<string, unknown>,
    txSignatures: [] as Record<string, unknown>[],
    txClientAudits: [] as { usedTxClient: boolean; data: Record<string, unknown> }[],
    committedAudits: [] as Record<string, unknown>[],
    failAuditAction: null as null | string,
    account: {
      exists: true,
      sequence: "1001",
      signers: [] as { key: string; weight: number }[],
      thresholds: { low: 1, med: 1, high: 2 },
    },
  };

  function makeModels(isTxClient: boolean) {
    return {
      groupMember: {
        findMany: vi.fn(async () => state.members),
      },
      treasuryProposal: {
        findUnique: vi.fn(async () => state.serverProposal),
        update: vi.fn(async ({ data }: any) => {
          state.serverProposal = { ...state.serverProposal, ...data };
          return state.serverProposal;
        }),
      },
      treasuryApproval: {
        findMany: vi.fn(async () => state.approvals),
        create: vi.fn(async ({ data }: any) => {
          state.approvals.push(data);
          return { id: `appr_${state.approvals.length}`, ...data };
        }),
      },
      treasuryTxProposal: {
        findUnique: vi.fn(async () => state.txProposal),
        update: vi.fn(async ({ data }: any) => {
          state.txProposal = { ...state.txProposal, ...data };
          return state.txProposal;
        }),
      },
      treasurySignature: {
        create: vi.fn(async ({ data }: any) => {
          state.txSignatures.push({
            id: `tsig_${state.txSignatures.length + 1}`,
            createdAt: new Date("2026-12-26T00:00:00.000Z"),
            ...data,
          });
          return data;
        }),
        findMany: vi.fn(async () => state.txSignatures),
      },
      auditLog: {
        create: vi.fn(async ({ data }: any) => {
          if (state.failAuditAction && data.action === state.failAuditAction) {
            state.failAuditAction = null;
            throw new Error("simulated_audit_write_failure");
          }
          state.txClientAudits.push({ usedTxClient: isTxClient, data });
          return { id: `aud_${state.txClientAudits.length}`, ...data };
        }),
      },
      $queryRaw: vi.fn(async () => []),
    };
  }

  const rootModels = makeModels(false);
  const prisma: any = {
    ...rootModels,
    $transaction: vi.fn(async (arg: any) => {
      const snapshot = {
        serverProposal: state.serverProposal ? { ...state.serverProposal } : null,
        approvals: [...state.approvals],
        txProposal: state.txProposal ? { ...state.txProposal } : null,
        txSignatures: [...state.txSignatures],
        auditLen: state.txClientAudits.length,
      };
      const txClient = makeModels(true);
      try {
        const out =
          typeof arg === "function" ? await arg(txClient) : await Promise.all(arg);
        const added = state.txClientAudits.slice(snapshot.auditLen).map((e) => e.data);
        state.committedAudits.push(...added);
        return out;
      } catch (err) {
        state.serverProposal = snapshot.serverProposal;
        state.approvals = snapshot.approvals;
        state.txProposal = snapshot.txProposal;
        state.txSignatures = snapshot.txSignatures;
        state.txClientAudits.splice(snapshot.auditLen);
        throw err;
      }
    }),
  };

  return { prisma, state };
});

vi.mock("../src/db", () => ({ prisma: h.prisma }));

vi.mock("../src/services/stellar", async (importActual) => {
  const actual = await importActual<typeof import("../src/services/stellar")>();
  return {
    ...actual,
    stellar: {
      ...actual.stellar,
      loadAccount: vi.fn(async () => ({
        exists: h.state.account.exists,
        sequence: h.state.account.sequence,
        balances: [{ assetCode: "XLM", assetIssuer: null, balance: "500.0000000" }],
        signers: h.state.account.signers,
        thresholds: h.state.account.thresholds,
      })),
      submitSigned: vi.fn(async () => "horizon_tx_hash_1327_ok"),
    },
  };
});

import { treasuryProposalsService } from "../src/services/treasury-proposals";
import { treasurySignaturesService } from "../src/services/treasury-signatures";
import {
  assertMultisigAuditRecord,
  findSensitiveMultisigLeak,
} from "../src/services/audit";
import { AuditAction } from "../src/services/audit-actions";
import { stellar } from "../src/services/stellar";

const state = h.state;
const treasuryKp = Keypair.random();
const signer1Kp = Keypair.random();
const signer2Kp = Keypair.random();
const destinationKp = Keypair.random();

function buildUnsignedTx(): Transaction {
  return new TransactionBuilder(new Account(treasuryKp.publicKey(), "1001"), {
    fee: "100",
    networkPassphrase: config.networkPassphrase,
  })
    .addOperation(
      Operation.payment({
        destination: destinationKp.publicKey(),
        asset: Asset.native(),
        amount: "50",
      })
    )
    .addMemo(Memo.text("MP:1327"))
    .setTimeout(300)
    .build();
}

function signEnvelope(xdr: string, signers: Keypair[]): string {
  const tx = new Transaction(xdr, config.networkPassphrase);
  for (const kp of signers) tx.sign(kp);
  return tx.toXDR();
}

function parseMeta(raw: unknown): Record<string, unknown> {
  return typeof raw === "string" ? JSON.parse(raw) : (raw as Record<string, unknown>);
}

beforeEach(() => {
  vi.clearAllMocks();
  state.members = [
    { userId: "user_signer_1", user: { stellarPublicKey: signer1Kp.publicKey() } },
    { userId: "user_signer_2", user: { stellarPublicKey: signer2Kp.publicKey() } },
  ];
  state.serverProposal = null;
  state.approvals = [];
  state.txProposal = null;
  state.txSignatures = [];
  state.txClientAudits = [];
  state.committedAudits = [];
  state.failAuditAction = null;
  state.account = {
    exists: true,
    sequence: "1001",
    signers: [
      { key: signer1Kp.publicKey(), weight: 1 },
      { key: signer2Kp.publicKey(), weight: 1 },
    ],
    thresholds: { low: 1, med: 1, high: 2 },
  };
  vi.mocked(stellar.submitSigned).mockResolvedValue("horizon_tx_hash_1327_ok");
});

describe("Treasury proposal execution audit logging (#1327)", () => {
  it("records txHash, stellarTxHash, sourceAccount, signerPublicKeys, and executedAt on server-built proposal execution without leaking sensitive payloads", async () => {
    const unsignedTx = buildUnsignedTx();
    const unsignedXdr = unsignedTx.toXDR();
    const txHash = unsignedTx.hash().toString("hex");
    const signedXdr = signEnvelope(unsignedXdr, [signer1Kp, signer2Kp]);

    state.serverProposal = {
      id: "prop_exec_1327",
      groupId: "grp_1327",
      xdr: unsignedXdr,
      txHash,
      threshold: 2,
      signatures: [],
      status: "awaiting_signatures",
      expiresAt: new Date(Date.now() + 86_400_000),
      createdAt: new Date("2026-12-26T00:00:00.000Z"),
      updatedAt: new Date("2026-12-26T00:00:00.000Z"),
      stellarTxHash: null,
      failureReason: null,
    };

    const result = await treasuryProposalsService.submitSignatures({
      proposalId: "prop_exec_1327",
      groupId: "grp_1327",
      memberPublicKeys: [signer1Kp.publicKey(), signer2Kp.publicKey()],
      signedXdr,
      userId: "user_signer_2",
      actorPublicKey: signer2Kp.publicKey(),
      correlationId: "req_exec_1327",
    });

    expect(result.status).toBe("confirmed");
    expect(result.stellarTxHash).toBe("horizon_tx_hash_1327_ok");
    expect(state.txClientAudits.every((entry) => entry.usedTxClient)).toBe(true);

    const submittedRecord = state.committedAudits.find(
      (r) => r.action === AuditAction.TREASURY_PROPOSAL_SUBMITTED
    );
    expect(submittedRecord).toBeDefined();

    const meta = parseMeta(submittedRecord!.metadata);
    expect(meta.proposalId).toBe("prop_exec_1327");
    expect(meta.txHash).toBe(txHash);
    expect(meta.stellarTxHash).toBe("horizon_tx_hash_1327_ok");
    expect(meta.sourceAccount).toBe(treasuryKp.publicKey());
    expect(meta.signerPublicKeys).toEqual([
      signer1Kp.publicKey(),
      signer2Kp.publicKey(),
    ]);
    expect(meta.signatureCount).toBe(2);
    expect(meta.threshold).toBe(2);
    expect(meta.previousStatus).toBe("submitted");
    expect(meta.status).toBe("confirmed");
    expect(meta.outcome).toBe("success");
    expect(typeof meta.executedAt).toBe("string");
    expect(Number.isNaN(Date.parse(meta.executedAt as string))).toBe(false);

    assertMultisigAuditRecord(
      {
        ...(submittedRecord as any),
        metadata: meta,
      },
      {
        action: AuditAction.TREASURY_PROPOSAL_SUBMITTED,
        entityType: "treasury_proposal",
        entityId: "prop_exec_1327",
        groupId: "grp_1327",
        userId: "user_signer_2",
        outcome: "success",
        actorPublicKey: signer2Kp.publicKey(),
        correlationId: "req_exec_1327",
        forbiddenPayloads: [
          signer1Kp.secret(),
          signer2Kp.secret(),
          treasuryKp.secret(),
          signedXdr,
          unsignedXdr,
        ],
      }
    );
  });

  it("rolls back server-built proposal finalization when the execution audit write fails", async () => {
    const unsignedTx = buildUnsignedTx();
    const unsignedXdr = unsignedTx.toXDR();
    const txHash = unsignedTx.hash().toString("hex");
    const signedXdr = signEnvelope(unsignedXdr, [signer1Kp, signer2Kp]);

    state.serverProposal = {
      id: "prop_rollback_1327",
      groupId: "grp_1327",
      xdr: unsignedXdr,
      txHash,
      threshold: 2,
      signatures: [],
      status: "awaiting_signatures",
      expiresAt: new Date(Date.now() + 86_400_000),
      createdAt: new Date("2026-12-26T00:00:00.000Z"),
      updatedAt: new Date("2026-12-26T00:00:00.000Z"),
      stellarTxHash: null,
      failureReason: null,
    };
    state.failAuditAction = AuditAction.TREASURY_PROPOSAL_SUBMITTED;

    await expect(
      treasuryProposalsService.submitSignatures({
        proposalId: "prop_rollback_1327",
        groupId: "grp_1327",
        memberPublicKeys: [signer1Kp.publicKey(), signer2Kp.publicKey()],
        signedXdr,
        userId: "user_signer_2",
        actorPublicKey: signer2Kp.publicKey(),
      })
    ).rejects.toThrow("simulated_audit_write_failure");

    expect(state.serverProposal.status).toBe("awaiting_signatures");
    expect(state.serverProposal.stellarTxHash).toBeNull();
    expect(state.committedAudits).toHaveLength(0);
  });

  it("records signerPublicKeys and failure metadata when server-built proposal submission fails on Horizon", async () => {
    const unsignedTx = buildUnsignedTx();
    const unsignedXdr = unsignedTx.toXDR();
    const txHash = unsignedTx.hash().toString("hex");
    const sig1 = signer1Kp.sign(unsignedTx.hash()).toString("base64");
    const signedBy2Xdr = signEnvelope(unsignedXdr, [signer2Kp]);

    state.serverProposal = {
      id: "prop_fail_1327",
      groupId: "grp_1327",
      xdr: unsignedXdr,
      txHash,
      threshold: 2,
      signatures: [
        {
          publicKey: signer1Kp.publicKey(),
          signature: sig1,
          signedAt: "2026-12-26T00:00:00.000Z",
        },
      ],
      status: "awaiting_signatures",
      expiresAt: new Date(Date.now() + 86_400_000),
      createdAt: new Date("2026-12-26T00:00:00.000Z"),
      updatedAt: new Date("2026-12-26T00:00:00.000Z"),
      stellarTxHash: null,
      failureReason: null,
    };
    vi.mocked(stellar.submitSigned).mockRejectedValueOnce(new Error("tx_bad_seq"));

    await expect(
      treasuryProposalsService.submitSignatures({
        proposalId: "prop_fail_1327",
        groupId: "grp_1327",
        memberPublicKeys: [signer1Kp.publicKey(), signer2Kp.publicKey()],
        signedXdr: signedBy2Xdr,
        userId: "user_signer_2",
        actorPublicKey: signer2Kp.publicKey(),
        correlationId: "req_fail_1327",
      })
    ).rejects.toThrow();

    const failedRecord = state.committedAudits.find(
      (r) => r.action === AuditAction.TREASURY_PROPOSAL_FAILED
    );
    expect(failedRecord).toBeDefined();
    const meta = parseMeta(failedRecord!.metadata);
    expect(meta.proposalId).toBe("prop_fail_1327");
    expect(meta.txHash).toBe(txHash);
    expect(meta.signerPublicKeys).toEqual([signer1Kp.publicKey()]);
    expect(meta.signatureCount).toBe(1);
    expect(meta.outcome).toBe("failure");
    expect(typeof meta.failedAt).toBe("string");
    expect(
      findSensitiveMultisigLeak(meta, [signer1Kp.secret(), signedBy2Xdr, sig1])
    ).toBeNull();
  });

  it("records comprehensive execution metadata on signature-collector tx proposal submission", async () => {
    const unsignedTx = buildUnsignedTx();
    const unsignedXdr = unsignedTx.toXDR();
    const txHash = unsignedTx.hash().toString("hex");
    const signedXdr = signEnvelope(unsignedXdr, [signer1Kp, signer2Kp]);

    state.txProposal = {
      id: "ttp_exec_1327",
      groupId: "grp_1327",
      creatorId: "user_signer_1",
      xdr: unsignedXdr,
      txHash,
      sourceAccount: treasuryKp.publicKey(),
      requiredWeight: 2,
      status: "PENDING_SIGNATURES",
      stellarTxHash: null,
      failureReason: null,
      createdAt: new Date("2026-12-26T00:00:00.000Z"),
      updatedAt: new Date("2026-12-26T00:00:00.000Z"),
    };

    const result = await treasurySignaturesService.submitSignature({
      proposalId: "ttp_exec_1327",
      groupId: "grp_1327",
      userId: "user_signer_2",
      signedXdr,
      actorPublicKey: signer2Kp.publicKey(),
      correlationId: "req_ttp_1327",
    });

    expect(result.status).toBe("SUBMITTED");
    expect(result.stellarTxHash).toBe("horizon_tx_hash_1327_ok");
    expect(state.txClientAudits.every((entry) => entry.usedTxClient)).toBe(true);

    const readyRecord = state.committedAudits.find(
      (r) => r.action === AuditAction.TREASURY_TX_PROPOSAL_READY
    );
    const submittedRecord = state.committedAudits.find(
      (r) => r.action === AuditAction.TREASURY_TX_PROPOSAL_SUBMITTED
    );
    expect(readyRecord).toBeDefined();
    expect(submittedRecord).toBeDefined();

    const readyMeta = parseMeta(readyRecord!.metadata);
    expect(readyMeta.proposalId).toBe("ttp_exec_1327");
    expect(readyMeta.sourceAccount).toBe(treasuryKp.publicKey());
    expect(readyMeta.signerPublicKeys).toEqual([
      signer1Kp.publicKey(),
      signer2Kp.publicKey(),
    ]);
    expect(readyMeta.signatureCount).toBe(2);

    const submittedMeta = parseMeta(submittedRecord!.metadata);
    expect(submittedMeta.proposalId).toBe("ttp_exec_1327");
    expect(submittedMeta.sourceAccount).toBe(treasuryKp.publicKey());
    expect(submittedMeta.txHash).toBe(txHash);
    expect(submittedMeta.stellarTxHash).toBe("horizon_tx_hash_1327_ok");
    expect(submittedMeta.signerPublicKeys).toEqual([
      signer1Kp.publicKey(),
      signer2Kp.publicKey(),
    ]);
    expect(submittedMeta.signatureCount).toBe(2);
    expect(submittedMeta.totalWeight).toBe(2);
    expect(submittedMeta.requiredWeight).toBe(2);
    expect(submittedMeta.outcome).toBe("success");
    expect(typeof submittedMeta.executedAt).toBe("string");
    expect(Number.isNaN(Date.parse(submittedMeta.executedAt as string))).toBe(false);

    assertMultisigAuditRecord(
      {
        ...(submittedRecord as any),
        metadata: submittedMeta,
      },
      {
        action: AuditAction.TREASURY_TX_PROPOSAL_SUBMITTED,
        entityType: "treasury_tx_proposal",
        entityId: "ttp_exec_1327",
        groupId: "grp_1327",
        userId: "user_signer_2",
        outcome: "success",
        actorPublicKey: signer2Kp.publicKey(),
        correlationId: "req_ttp_1327",
        forbiddenPayloads: [
          signer1Kp.secret(),
          signer2Kp.secret(),
          treasuryKp.secret(),
          signedXdr,
          unsignedXdr,
        ],
      }
    );
  });

  it("records signerPublicKeys and failure metadata when signature-collector submission fails on Horizon", async () => {
    const unsignedTx = buildUnsignedTx();
    const unsignedXdr = unsignedTx.toXDR();
    const txHash = unsignedTx.hash().toString("hex");
    const sig1 = signer1Kp.sign(unsignedTx.hash()).toString("base64");
    const signedBy2Xdr = signEnvelope(unsignedXdr, [signer2Kp]);

    state.txProposal = {
      id: "ttp_fail_1327",
      groupId: "grp_1327",
      creatorId: "user_signer_1",
      xdr: unsignedXdr,
      txHash,
      sourceAccount: treasuryKp.publicKey(),
      requiredWeight: 2,
      status: "PENDING_SIGNATURES",
      stellarTxHash: null,
      failureReason: null,
      createdAt: new Date("2026-12-26T00:00:00.000Z"),
      updatedAt: new Date("2026-12-26T00:00:00.000Z"),
    };
    state.txSignatures = [
      {
        id: "tsig_existing_1",
        proposalId: "ttp_fail_1327",
        signerUserId: "user_signer_1",
        signerPublicKey: signer1Kp.publicKey(),
        signature: sig1,
        weight: 1,
      },
    ];
    vi.mocked(stellar.submitSigned).mockRejectedValueOnce(new Error("tx_bad_auth"));

    await expect(
      treasurySignaturesService.submitSignature({
        proposalId: "ttp_fail_1327",
        groupId: "grp_1327",
        userId: "user_signer_2",
        signedXdr: signedBy2Xdr,
        actorPublicKey: signer2Kp.publicKey(),
        correlationId: "req_ttp_fail_1327",
      })
    ).rejects.toThrow();

    const failedRecord = state.committedAudits.find(
      (r) => r.action === AuditAction.TREASURY_TX_PROPOSAL_FAILED
    );
    expect(failedRecord).toBeDefined();
    const meta = parseMeta(failedRecord!.metadata);
    expect(meta.proposalId).toBe("ttp_fail_1327");
    expect(meta.sourceAccount).toBe(treasuryKp.publicKey());
    expect(meta.txHash).toBe(txHash);
    expect(meta.signerPublicKeys).toEqual([signer1Kp.publicKey()]);
    expect(meta.signatureCount).toBe(1);
    expect(meta.outcome).toBe("failure");
    expect(typeof meta.failedAt).toBe("string");
    expect(
      findSensitiveMultisigLeak(meta, [signer1Kp.secret(), signedBy2Xdr, sig1])
    ).toBeNull();
  });
});
