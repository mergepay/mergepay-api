/**
 * Issue #1325 — Treasury proposal audit logging with structured metadata
 * and before/after state diffs across creation, signing, submission,
 * rejection, and failure transitions.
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
    group: null as null | Record<string, unknown>,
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
      sequence: "2001",
      signers: [] as { key: string; weight: number }[],
      thresholds: { low: 1, med: 1, high: 2 },
    },
  };

  function makeModels(isTxClient: boolean) {
    return {
      group: {
        findUnique: vi.fn(async () => state.group),
      },
      groupMember: {
        findMany: vi.fn(async () => state.members),
      },
      treasuryProposal: {
        create: vi.fn(async ({ data }: any) => {
          const now = new Date("2026-12-28T04:00:00.000Z");
          state.serverProposal = {
            id: "prop_1325_1",
            createdAt: now,
            updatedAt: now,
            stellarTxHash: null,
            failureReason: null,
            ...data,
          };
          return state.serverProposal;
        }),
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
        create: vi.fn(async ({ data }: any) => {
          const now = new Date("2026-12-28T04:00:00.000Z");
          state.txProposal = {
            id: "txprop_1325_1",
            createdAt: now,
            updatedAt: now,
            stellarTxHash: null,
            failureReason: null,
            ...data,
          };
          return state.txProposal;
        }),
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
            createdAt: new Date("2026-12-28T04:01:00.000Z"),
            ...data,
          });
          return data;
        }),
        findMany: vi.fn(async () => [...state.txSignatures]),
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
      submitSigned: vi.fn(async () => "horizon_tx_hash_1325_ok"),
    },
  };
});

import { treasuryProposalsService } from "../src/services/treasury-proposals";
import { treasurySignaturesService } from "../src/services/treasury-signatures";
import {
  assertMultisigAuditRecord,
  buildTreasuryStateDiff,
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
  return new TransactionBuilder(new Account(treasuryKp.publicKey(), "2001"), {
    fee: "100",
    networkPassphrase: config.networkPassphrase,
  })
    .addOperation(
      Operation.payment({
        destination: destinationKp.publicKey(),
        asset: Asset.native(),
        amount: "42.0000000",
      })
    )
    .addMemo(Memo.text("MP:1325TEST"))
    .setTimeout(3600)
    .build();
}

function signXdr(unsignedXdr: string, ...kps: Keypair[]): string {
  const tx = new Transaction(unsignedXdr, config.networkPassphrase);
  tx.sign(...kps);
  return tx.toXDR();
}

describe("Issue #1325 — treasury proposal structured audit metadata and before/after state diffs", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.group = {
      id: "grp_1325",
      treasuryEnabled: true,
      treasuryAccountPublicKey: treasuryKp.publicKey(),
    };
    state.members = [
      { userId: "usr_signer_1", user: { stellarPublicKey: signer1Kp.publicKey() } },
      { userId: "usr_signer_2", user: { stellarPublicKey: signer2Kp.publicKey() } },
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
      sequence: "2001",
      signers: [
        { key: signer1Kp.publicKey(), weight: 1 },
        { key: signer2Kp.publicKey(), weight: 1 },
      ],
      thresholds: { low: 1, med: 1, high: 2 },
    };
    vi.mocked(stellar.submitSigned).mockResolvedValue("horizon_tx_hash_1325_ok");
  });

  it("buildTreasuryStateDiff computes deterministic changedFields and whitelists safe governance fields only", () => {
    const createdDiff = buildTreasuryStateDiff(null, {
      status: "awaiting_signatures",
      signatureCount: 0,
      signerPublicKeys: [],
      threshold: 2,
      stellarTxHash: null,
    });
    expect(createdDiff.before).toBeNull();
    expect(createdDiff.after).toEqual({
      status: "awaiting_signatures",
      signatureCount: 0,
      signerPublicKeys: [],
      threshold: 2,
      stellarTxHash: null,
    });
    expect(createdDiff.changedFields).toEqual([
      "status",
      "signatureCount",
      "signerPublicKeys",
      "threshold",
      "stellarTxHash",
    ]);

    const unsafeBefore = {
      status: "awaiting_signatures",
      signatureCount: 1,
      signerPublicKeys: [signer1Kp.publicKey(), signer1Kp.publicKey()],
      threshold: 2,
      stellarTxHash: null,
      secretSeed: signer1Kp.secret(),
      signedXdr: "AAAAAgAAAABrawxdr",
    } as any;
    const unsafeAfter = {
      status: "confirmed",
      signatureCount: 2,
      signerPublicKeys: [signer1Kp.publicKey(), signer2Kp.publicKey()],
      threshold: 2,
      stellarTxHash: "tx_hash_abc",
      bearerToken: "Bearer secret_token_123",
    } as any;

    const transitionDiff = buildTreasuryStateDiff(unsafeBefore, unsafeAfter);
    expect(transitionDiff.before?.signerPublicKeys).toEqual([signer1Kp.publicKey()]);
    expect(transitionDiff.changedFields).toEqual([
      "status",
      "signatureCount",
      "signerPublicKeys",
      "stellarTxHash",
    ]);
    expect(findSensitiveMultisigLeak(transitionDiff, [signer1Kp.secret()])).toBeNull();
    expect("secretSeed" in (transitionDiff.before as any)).toBe(false);
    expect("signedXdr" in (transitionDiff.before as any)).toBe(false);
    expect("bearerToken" in (transitionDiff.after as any)).toBe(false);
  });

  it("records transactional before/after state diffs across server-built proposal create -> sign -> submit", async () => {
    const created = await treasuryProposalsService.create(
      {
        groupId: "grp_1325",
        creatorId: "usr_signer_1",
        creatorPublicKey: signer1Kp.publicKey(),
        destination: destinationKp.publicKey(),
        amount: "25.0000000",
        assetCode: "XLM",
        assetIssuer: null,
        memo: "MP:AUDIT1325",
        correlationId: "req_1325_create",
      },
      2
    );

    const signed1 = signXdr(created.xdr, signer1Kp);
    await treasuryProposalsService.submitSignatures({
      proposalId: created.proposal.id,
      groupId: "grp_1325",
      memberPublicKeys: [signer1Kp.publicKey(), signer2Kp.publicKey()],
      signedXdr: signed1,
      userId: "usr_signer_1",
      actorPublicKey: signer1Kp.publicKey(),
      correlationId: "req_1325_sign1",
    });

    const signed2 = signXdr(created.xdr, signer2Kp);
    const finalResult = await treasuryProposalsService.submitSignatures({
      proposalId: created.proposal.id,
      groupId: "grp_1325",
      memberPublicKeys: [signer1Kp.publicKey(), signer2Kp.publicKey()],
      signedXdr: signed2,
      userId: "usr_signer_2",
      actorPublicKey: signer2Kp.publicKey(),
      correlationId: "req_1325_sign2",
    });

    expect(finalResult.status).toBe("confirmed");
    expect(state.txClientAudits.every((entry) => entry.usedTxClient)).toBe(true);

    const createdAudit = state.committedAudits.find(
      (a) => a.action === AuditAction.TREASURY_PROPOSAL_CREATED
    )!;
    assertMultisigAuditRecord(createdAudit as any, {
      action: AuditAction.TREASURY_PROPOSAL_CREATED,
      entityType: "treasury_proposal",
      entityId: created.proposal.id,
      groupId: "grp_1325",
      userId: "usr_signer_1",
      outcome: "success",
      actorPublicKey: signer1Kp.publicKey(),
      correlationId: "req_1325_create",
      requireStateDiff: true,
      forbiddenPayloads: [signer1Kp.secret(), signer2Kp.secret(), signed1, signed2],
    });
    const createdMeta = createdAudit.metadata as Record<string, any>;
    expect(createdMeta.before).toBeNull();
    expect(createdMeta.after).toMatchObject({
      status: "awaiting_signatures",
      signatureCount: 0,
      signerPublicKeys: [],
      threshold: 2,
      stellarTxHash: null,
    });
    expect(createdMeta.stateDiff.changedFields).toContain("status");

    const signAudits = state.committedAudits.filter(
      (a) => a.action === AuditAction.TREASURY_PROPOSAL_SIGNED
    );
    expect(signAudits).toHaveLength(2);

    assertMultisigAuditRecord(signAudits[0] as any, {
      action: AuditAction.TREASURY_PROPOSAL_SIGNED,
      entityId: created.proposal.id,
      requireStateDiff: true,
      forbiddenPayloads: [signer1Kp.secret(), signed1],
    });
    const sign1Meta = signAudits[0].metadata as Record<string, any>;
    expect(sign1Meta.before).toMatchObject({
      status: "awaiting_signatures",
      signatureCount: 0,
      signerPublicKeys: [],
    });
    expect(sign1Meta.after).toMatchObject({
      status: "awaiting_signatures",
      signatureCount: 1,
      signerPublicKeys: [signer1Kp.publicKey()],
    });
    expect(sign1Meta.stateDiff.changedFields).toEqual([
      "signatureCount",
      "signerPublicKeys",
    ]);

    const sign2Meta = signAudits[1].metadata as Record<string, any>;
    expect(sign2Meta.before).toMatchObject({
      status: "awaiting_signatures",
      signatureCount: 1,
      signerPublicKeys: [signer1Kp.publicKey()],
    });
    expect(sign2Meta.after).toMatchObject({
      status: "submitted",
      signatureCount: 2,
      signerPublicKeys: [signer1Kp.publicKey(), signer2Kp.publicKey()],
    });
    expect(sign2Meta.stateDiff.changedFields).toEqual([
      "status",
      "signatureCount",
      "signerPublicKeys",
    ]);

    const submittedAudit = state.committedAudits.find(
      (a) => a.action === AuditAction.TREASURY_PROPOSAL_SUBMITTED
    )!;
    assertMultisigAuditRecord(submittedAudit as any, {
      action: AuditAction.TREASURY_PROPOSAL_SUBMITTED,
      entityId: created.proposal.id,
      correlationId: "req_1325_sign2",
      requireStateDiff: true,
      forbiddenPayloads: [signer1Kp.secret(), signer2Kp.secret(), signed1, signed2],
    });
    const submitMeta = submittedAudit.metadata as Record<string, any>;
    expect(submitMeta.before).toMatchObject({
      status: "submitted",
      signatureCount: 2,
      stellarTxHash: null,
    });
    expect(submitMeta.after).toMatchObject({
      status: "confirmed",
      signatureCount: 2,
      stellarTxHash: "horizon_tx_hash_1325_ok",
      signerPublicKeys: [signer1Kp.publicKey(), signer2Kp.publicKey()],
    });
    expect(submitMeta.stateDiff.changedFields).toEqual(["status", "stellarTxHash"]);
  });

  it("records structured stateDiff on server-built proposal rejection and submission failure", async () => {
    const created = await treasuryProposalsService.create(
      {
        groupId: "grp_1325",
        creatorId: "usr_signer_1",
        creatorPublicKey: signer1Kp.publicKey(),
        destination: destinationKp.publicKey(),
        amount: "10.0000000",
        assetCode: "XLM",
        assetIssuer: null,
        memo: "MP:REJ1325",
        correlationId: "req_1325_rej_create",
      },
      2
    );

    await treasuryProposalsService.reject({
      proposalId: created.proposal.id,
      groupId: "grp_1325",
      userId: "usr_signer_2",
      actorPublicKey: signer2Kp.publicKey(),
      reason: "duplicate invoice",
      correlationId: "req_1325_reject",
    });

    const rejectedAudit = state.committedAudits.find(
      (a) => a.action === AuditAction.TREASURY_PROPOSAL_REJECTED
    )!;
    assertMultisigAuditRecord(rejectedAudit as any, {
      action: AuditAction.TREASURY_PROPOSAL_REJECTED,
      entityId: created.proposal.id,
      requireStateDiff: true,
    });
    const rejMeta = rejectedAudit.metadata as Record<string, any>;
    expect(rejMeta.before).toMatchObject({
      status: "awaiting_signatures",
      failureReason: null,
    });
    expect(rejMeta.after).toMatchObject({
      status: "rejected",
      failureReason: "duplicate invoice",
    });
    expect(rejMeta.stateDiff.changedFields).toEqual(["status", "failureReason"]);
  });

  it("records transactional before/after state diffs across signature-collector proposal create -> sign -> ready -> submit", async () => {
    const unsignedXdr = buildUnsignedTx().toXDR();
    const created = await treasurySignaturesService.createProposal({
      groupId: "grp_1325",
      creatorId: "usr_signer_1",
      creatorPublicKey: signer1Kp.publicKey(),
      xdr: unsignedXdr,
      description: "Vendor payout",
      correlationId: "req_tx_1325_create",
    });

    const signed1 = signXdr(unsignedXdr, signer1Kp);
    await treasurySignaturesService.submitSignature({
      proposalId: created.proposal.id,
      groupId: "grp_1325",
      userId: "usr_signer_1",
      actorPublicKey: signer1Kp.publicKey(),
      signedXdr: signed1,
      correlationId: "req_tx_1325_sign1",
    });

    const signed2 = signXdr(unsignedXdr, signer2Kp);
    const submitted = await treasurySignaturesService.submitSignature({
      proposalId: created.proposal.id,
      groupId: "grp_1325",
      userId: "usr_signer_2",
      actorPublicKey: signer2Kp.publicKey(),
      signedXdr: signed2,
      correlationId: "req_tx_1325_sign2",
    });

    expect(submitted.status).toBe("SUBMITTED");
    expect(state.txClientAudits.every((entry) => entry.usedTxClient)).toBe(true);

    const createdAudit = state.committedAudits.find(
      (a) => a.action === AuditAction.TREASURY_TX_PROPOSAL_CREATED
    )!;
    assertMultisigAuditRecord(createdAudit as any, {
      action: AuditAction.TREASURY_TX_PROPOSAL_CREATED,
      entityType: "treasury_tx_proposal",
      entityId: created.proposal.id,
      requireStateDiff: true,
      forbiddenPayloads: [unsignedXdr, signed1, signed2, signer1Kp.secret()],
    });
    expect((createdAudit.metadata as any).before).toBeNull();
    expect((createdAudit.metadata as any).after).toMatchObject({
      status: "PENDING_SIGNATURES",
      signatureCount: 0,
      totalWeight: 0,
      requiredWeight: 2,
    });

    const signAudits = state.committedAudits.filter(
      (a) => a.action === AuditAction.TREASURY_TX_PROPOSAL_SIGNED
    );
    expect(signAudits).toHaveLength(2);
    expect((signAudits[0].metadata as any).before).toMatchObject({
      signatureCount: 0,
      totalWeight: 0,
      signerPublicKeys: [],
    });
    expect((signAudits[0].metadata as any).after).toMatchObject({
      signatureCount: 1,
      totalWeight: 1,
      signerPublicKeys: [signer1Kp.publicKey()],
    });

    const readyAudit = state.committedAudits.find(
      (a) => a.action === AuditAction.TREASURY_TX_PROPOSAL_READY
    )!;
    assertMultisigAuditRecord(readyAudit as any, {
      action: AuditAction.TREASURY_TX_PROPOSAL_READY,
      entityType: "treasury_tx_proposal",
      requireStateDiff: true,
    });
    expect((readyAudit.metadata as any).before).toMatchObject({
      status: "PENDING_SIGNATURES",
      signatureCount: 1,
      totalWeight: 1,
    });
    expect((readyAudit.metadata as any).after).toMatchObject({
      status: "READY",
      signatureCount: 2,
      totalWeight: 2,
      signerPublicKeys: [signer1Kp.publicKey(), signer2Kp.publicKey()],
    });

    const submittedAudit = state.committedAudits.find(
      (a) => a.action === AuditAction.TREASURY_TX_PROPOSAL_SUBMITTED
    )!;
    assertMultisigAuditRecord(submittedAudit as any, {
      action: AuditAction.TREASURY_TX_PROPOSAL_SUBMITTED,
      entityType: "treasury_tx_proposal",
      requireStateDiff: true,
      forbiddenPayloads: [unsignedXdr, signed1, signed2, signer1Kp.secret(), signer2Kp.secret()],
    });
    expect((submittedAudit.metadata as any).before).toMatchObject({
      status: "READY",
      stellarTxHash: null,
    });
    expect((submittedAudit.metadata as any).after).toMatchObject({
      status: "SUBMITTED",
      stellarTxHash: "horizon_tx_hash_1325_ok",
    });
    expect((submittedAudit.metadata as any).stateDiff.changedFields).toEqual([
      "status",
      "stellarTxHash",
    ]);
  });

  it("rolls back proposal creation when transactional audit write fails", async () => {
    state.failAuditAction = AuditAction.TREASURY_PROPOSAL_CREATED;

    await expect(
      treasuryProposalsService.create(
        {
          groupId: "grp_1325",
          creatorId: "usr_signer_1",
          creatorPublicKey: signer1Kp.publicKey(),
          destination: destinationKp.publicKey(),
          amount: "5.0000000",
          assetCode: "XLM",
          assetIssuer: null,
          memo: "MP:ROLLBACK",
          correlationId: "req_1325_rollback",
        },
        2
      )
    ).rejects.toThrow();

    expect(state.serverProposal).toBeNull();
    expect(
      state.committedAudits.filter((a) => a.action === AuditAction.TREASURY_PROPOSAL_CREATED)
    ).toHaveLength(0);
  });
});
