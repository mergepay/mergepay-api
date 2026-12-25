/**
 * Issue #1331 — Automated audit log helper assertions for treasury multisig
 * proposal creation, signing, submission, and rejection flows.
 *
 * Verifies across all treasury proposal endpoints that:
 *   1. `logActionTx` (via `auditMultisigActionTx`) is invoked uniformly across
 *      proposal creation, co-signing, threshold auto-submission, Horizon
 *      failure recording, and rejection endpoints.
 *   2. Every audit write executes on the active database transaction client `tx`
 *      (never the top-level `prisma` client) so an audit failure rolls back the
 *      state mutation atomically.
 *   3. Audit metadata carries identifiers, outcomes, and before/after values
 *      only — zero secret seeds, bearer tokens, or signed XDR envelope bytes.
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
    membership: null as null | { groupId: string; userId: string; role: string },
    members: [] as { userId: string; user: { stellarPublicKey: string } }[],
    serverProposal: null as null | Record<string, unknown>,
    approvals: [] as Record<string, unknown>[],
    txProposal: null as null | Record<string, unknown>,
    txSignatures: [] as Record<string, unknown>[],
    committedAudits: [] as Record<string, unknown>[],
    txClientAudits: [] as { usedTxClient: boolean; data: Record<string, unknown> }[],
    failNextAuditWrite: false,
    account: {
      exists: true,
      sequence: "1001",
      signers: [] as { key: string; weight: number }[],
      thresholds: { low: 1, med: 1, high: 2 },
    },
  };

  function makeModels(isTxClient: boolean) {
    return {
      group: { findUnique: vi.fn(async () => state.group) },
      groupMember: {
        findUnique: vi.fn(async () => state.membership),
        findMany: vi.fn(async () => state.members),
      },
      treasuryProposal: {
        create: vi.fn(async ({ data }: any) => {
          const row = {
            id: "prop_1331",
            failureReason: null,
            stellarTxHash: null,
            createdAt: new Date("2026-12-01T00:00:00.000Z"),
            updatedAt: new Date("2026-12-01T00:00:00.000Z"),
            ...data,
          };
          state.serverProposal = row;
          return row;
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
          const row = {
            id: "ttp_1331",
            failureReason: null,
            stellarTxHash: null,
            createdAt: new Date("2026-12-01T00:00:00.000Z"),
            updatedAt: new Date("2026-12-01T00:00:00.000Z"),
            ...data,
          };
          state.txProposal = row;
          return row;
        }),
        findUnique: vi.fn(async () =>
          state.txProposal
            ? { ...state.txProposal, signatures: state.txSignatures }
            : null
        ),
        update: vi.fn(async ({ data }: any) => {
          state.txProposal = { ...state.txProposal, ...data };
          return state.txProposal;
        }),
      },
      treasurySignature: {
        create: vi.fn(async ({ data }: any) => {
          state.txSignatures.push({
            id: `tsig_${state.txSignatures.length + 1}`,
            createdAt: new Date("2026-12-01T00:00:00.000Z"),
            ...data,
          });
          return data;
        }),
        findMany: vi.fn(async () => state.txSignatures),
      },
      auditLog: {
        create: vi.fn(async ({ data }: any) => {
          if (state.failNextAuditWrite) {
            state.failNextAuditWrite = false;
            throw new Error("audit_log_tx_write_failed");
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
      buildPayment: vi.fn((intent: any) =>
        new TransactionBuilder(
          new Account(intent.sourcePublicKey, intent.sourceSequence ?? "1001"),
          { fee: "100", networkPassphrase: config.networkPassphrase }
        )
          .addOperation(
            Operation.payment({
              destination: intent.destination,
              asset: Asset.native(),
              amount: intent.amount,
            })
          )
          .addMemo(Memo.text(intent.memoCode ?? "MP:1331"))
          .setTimeout(300)
          .build()
          .toXDR()
      ),
      submitSigned: vi.fn(async () => "horizon_tx_hash_1331"),
    },
  };
});

import { buildApp } from "../src/app";
import { signToken } from "../src/plugins/auth";
import * as auditModule from "../src/services/audit";
import {
  assertMultisigAuditRecord,
  findSensitiveMultisigLeak,
} from "../src/services/audit";
import { AuditAction } from "../src/services/audit-actions";
import { stellar } from "../src/services/stellar";

const state = h.state;
const treasuryKp = Keypair.random();
const admin1Kp = Keypair.random();
const admin2Kp = Keypair.random();
const destinationKp = Keypair.random();

const admin1 = { id: "admin_1331_1", stellarPublicKey: admin1Kp.publicKey() };
const admin2 = { id: "admin_1331_2", stellarPublicKey: admin2Kp.publicKey() };

function bearerFor(user = admin1) {
  return `Bearer ${signToken({ id: user.id, stellarPublicKey: user.stellarPublicKey })}`;
}

function buildUnsignedTx(): Transaction {
  return new TransactionBuilder(new Account(treasuryKp.publicKey(), "1001"), {
    fee: "100",
    networkPassphrase: config.networkPassphrase,
  })
    .addOperation(
      Operation.payment({
        destination: destinationKp.publicKey(),
        asset: Asset.native(),
        amount: "25",
      })
    )
    .addMemo(Memo.text("MP:1331"))
    .setTimeout(300)
    .build();
}

function signEnvelope(xdr: string, signers: Keypair[]): string {
  const tx = new Transaction(xdr, config.networkPassphrase);
  for (const kp of signers) tx.sign(kp);
  return tx.toXDR();
}
let app: Awaited<ReturnType<typeof buildApp>>;

beforeEach(async () => {
  vi.clearAllMocks();
  if (!app) app = await buildApp({ rateLimit: "off" });
  state.group = {
    id: "group_1331",
    archived: false,
    treasuryEnabled: true,
    treasuryAccountPublicKey: treasuryKp.publicKey(),
    treasuryRequiredSigners: 2,
  };
  state.membership = { groupId: "group_1331", userId: admin1.id, role: "admin" };
  state.members = [
    { userId: admin1.id, user: { stellarPublicKey: admin1.stellarPublicKey } },
    { userId: admin2.id, user: { stellarPublicKey: admin2.stellarPublicKey } },
  ];
  state.serverProposal = null;
  state.approvals = [];
  state.txProposal = null;
  state.txSignatures = [];
  state.committedAudits = [];
  state.txClientAudits = [];
  state.failNextAuditWrite = false;
  state.account = {
    exists: true,
    sequence: "1001",
    signers: [
      { key: admin1.stellarPublicKey, weight: 1 },
      { key: admin2.stellarPublicKey, weight: 1 },
    ],
    thresholds: { low: 1, med: 1, high: 2 },
  };
});

describe("assertMultisigAuditRecord & findSensitiveMultisigLeak helpers", () => {
  it("flags leaked secret seeds, JWT bearer tokens, and raw XDR envelopes", () => {
    const unsignedXdr = buildUnsignedTx().toXDR();
    expect(findSensitiveMultisigLeak({ note: admin1Kp.secret() })).toMatch(
      /Stellar secret seed/
    );
    expect(findSensitiveMultisigLeak({ auth: bearerFor(admin1) })).toMatch(
      /Bearer\/JWT token/
    );
    expect(findSensitiveMultisigLeak({ payload: unsignedXdr })).toMatch(
      /Raw Stellar transaction envelope XDR/
    );
    expect(
      findSensitiveMultisigLeak({
        txHash: "abc123",
        signerPublicKey: admin1.stellarPublicKey,
      })
    ).toBeNull();
  });

  it("throws when a multisig audit record lacks txHash or leaks a secret", () => {
    expect(() =>
      assertMultisigAuditRecord({
        action: AuditAction.TREASURY_PROPOSAL_SUBMITTED,
        entityType: "treasury_proposal",
        entityId: "prop_1331",
        groupId: "group_1331",
        userId: admin1.id,
        metadata: { outcome: "success" },
      })
    ).toThrow(/txHash/);

    expect(() =>
      assertMultisigAuditRecord({
        action: AuditAction.TREASURY_PROPOSAL_SUBMITTED,
        entityType: "treasury_proposal",
        entityId: "prop_1331",
        groupId: "group_1331",
        userId: admin1.id,
        metadata: { outcome: "success", txHash: "h1", leak: admin1Kp.secret() },
      })
    ).toThrow(/Stellar secret seed/);
  });
});
describe("Server-built treasury proposal endpoints — transactional logActionTx assertions", () => {
  it("invokes auditMultisigActionTx -> logActionTx within tx scope across create -> partial sign -> threshold submit", async () => {
    const helperSpy = vi.spyOn(auditModule, "auditMultisigActionTx");
    const token1 = bearerFor(admin1);
    const token2 = bearerFor(admin2);

    const createRes = await app.inject({
      method: "POST",
      url: "/groups/group_1331/treasury/proposals",
      headers: { authorization: token1 },
      payload: {
        destination: destinationKp.publicKey(),
        amount: "25",
        assetCode: "XLM",
        memo: "MP:1331",
      },
    });
    expect(createRes.statusCode).toBe(200);
    const proposalXdr = createRes.json().xdr as string;

    const sign1Xdr = signEnvelope(proposalXdr, [admin1Kp]);
    const sign1Res = await app.inject({
      method: "POST",
      url: "/groups/group_1331/treasury/proposals/prop_1331/sign",
      headers: { authorization: token1 },
      payload: { signedXdr: sign1Xdr },
    });
    expect(sign1Res.statusCode).toBe(200);
    expect(sign1Res.json().status).toBe("awaiting_signatures");

    state.membership = { groupId: "group_1331", userId: admin2.id, role: "admin" };
    const sign2Xdr = signEnvelope(proposalXdr, [admin2Kp]);
    const sign2Res = await app.inject({
      method: "POST",
      url: "/groups/group_1331/treasury/proposals/prop_1331/sign",
      headers: { authorization: token2 },
      payload: { signedXdr: sign2Xdr },
    });
    expect(sign2Res.statusCode).toBe(200);
    expect(sign2Res.json().status).toBe("confirmed");
    expect(sign2Res.json().stellarTxHash).toBe("horizon_tx_hash_1331");

    expect(helperSpy).toHaveBeenCalledTimes(4);
    expect(state.txClientAudits).toHaveLength(4);
    expect(state.txClientAudits.every((entry) => entry.usedTxClient)).toBe(true);
    expect(state.committedAudits.map((r) => r.action)).toEqual([
      AuditAction.TREASURY_PROPOSAL_CREATED,
      AuditAction.TREASURY_PROPOSAL_SIGNED,
      AuditAction.TREASURY_PROPOSAL_SIGNED,
      AuditAction.TREASURY_PROPOSAL_SUBMITTED,
    ]);

    const forbidden = [
      treasuryKp.secret(),
      admin1Kp.secret(),
      admin2Kp.secret(),
      token1,
      token2,
      proposalXdr,
      sign1Xdr,
      sign2Xdr,
    ];
    for (const row of state.committedAudits) {
      assertMultisigAuditRecord(row as any, {
        entityType: "treasury_proposal",
        entityId: "prop_1331",
        groupId: "group_1331",
        outcome: "success",
        forbiddenPayloads: forbidden,
      });
    }
  });

  it("propagates correlationId on reject and rolls back when tx audit fails", async () => {
    const token1 = bearerFor(admin1);
    const createRes = await app.inject({
      method: "POST",
      url: "/groups/group_1331/treasury/proposals",
      headers: { authorization: token1 },
      payload: { destination: destinationKp.publicKey(), amount: "25", assetCode: "XLM" },
    });
    expect(createRes.statusCode).toBe(200);

    state.failNextAuditWrite = true;
    const failedReject = await app.inject({
      method: "POST",
      url: "/groups/group_1331/treasury/proposals/prop_1331/reject",
      headers: { authorization: token1 },
      payload: { reason: "Needs updated invoice" },
    });
    expect(failedReject.statusCode).toBe(500);
    expect(state.serverProposal?.status).toBe("awaiting_signatures");

    const okReject = await app.inject({
      method: "POST",
      url: "/groups/group_1331/treasury/proposals/prop_1331/reject",
      headers: { authorization: token1 },
      payload: { reason: "Needs updated invoice" },
    });
    expect(okReject.statusCode).toBe(200);
    const lastAudit = state.committedAudits.at(-1)!;
    expect(lastAudit.correlationId).toBeTruthy();
    assertMultisigAuditRecord(lastAudit as any, {
      action: AuditAction.TREASURY_PROPOSAL_REJECTED,
      entityType: "treasury_proposal",
      entityId: "prop_1331",
      outcome: "success",
      actorPublicKey: admin1.stellarPublicKey,
    });
  });
});
describe("External XDR treasury multisig endpoints — transactional logActionTx assertions", () => {
  it("audits propose -> partial sign -> threshold submit across /treasury and /api/treasury routes", async () => {
    const token1 = bearerFor(admin1);
    const token2 = bearerFor(admin2);
    const unsignedXdr = buildUnsignedTx().toXDR();

    const proposeRes = await app.inject({
      method: "POST",
      url: "/treasury/propose",
      headers: { authorization: token1 },
      payload: { treasuryId: "group_1331", xdr: unsignedXdr, description: "Vendor payout" },
    });
    expect(proposeRes.statusCode).toBe(200);

    const sig1Xdr = signEnvelope(unsignedXdr, [admin1Kp]);
    const sign1Res = await app.inject({
      method: "POST",
      url: "/treasury/ttp_1331/sign",
      headers: { authorization: token1 },
      payload: { signedXdr: sig1Xdr },
    });
    expect(sign1Res.statusCode).toBe(200);
    expect(sign1Res.json().status).toBe("PENDING_SIGNATURES");

    state.membership = { groupId: "group_1331", userId: admin2.id, role: "admin" };
    const sig2Xdr = signEnvelope(unsignedXdr, [admin2Kp]);
    const sign2Res = await app.inject({
      method: "POST",
      url: "/api/treasury/proposals/ttp_1331/signatures",
      headers: { authorization: token2 },
      payload: { signedXdr: sig2Xdr },
    });
    expect(sign2Res.statusCode).toBe(200);
    expect(sign2Res.json().status).toBe("SUBMITTED");
    expect(sign2Res.json().stellarTxHash).toBe("horizon_tx_hash_1331");

    expect(state.txClientAudits.every((entry) => entry.usedTxClient)).toBe(true);
    expect(state.committedAudits.map((r) => r.action)).toEqual([
      AuditAction.TREASURY_TX_PROPOSAL_CREATED,
      AuditAction.TREASURY_TX_PROPOSAL_SIGNED,
      AuditAction.TREASURY_TX_PROPOSAL_SIGNED,
      AuditAction.TREASURY_TX_PROPOSAL_READY,
      AuditAction.TREASURY_TX_PROPOSAL_SUBMITTED,
    ]);

    const forbidden = [
      treasuryKp.secret(),
      admin1Kp.secret(),
      admin2Kp.secret(),
      token1,
      token2,
      unsignedXdr,
      sig1Xdr,
      sig2Xdr,
    ];
    for (const row of state.committedAudits) {
      assertMultisigAuditRecord(row as any, {
        entityType: "treasury_tx_proposal",
        entityId: "ttp_1331",
        groupId: "group_1331",
        outcome: "success",
        forbiddenPayloads: forbidden,
      });
    }
  });

  it("rolls back signature submission when Horizon rejects and audits failure safely", async () => {
    state.account.thresholds = { low: 1, med: 1, high: 1 };
    const token1 = bearerFor(admin1);
    const unsignedXdr = buildUnsignedTx().toXDR();

    await app.inject({
      method: "POST",
      url: "/api/treasury/proposals",
      headers: { authorization: token1 },
      payload: { treasuryId: "group_1331", xdr: unsignedXdr },
    });

    const sig1Xdr = signEnvelope(unsignedXdr, [admin1Kp]);
    vi.mocked(stellar.submitSigned).mockRejectedValueOnce(
      new Error(`Horizon rejected ${sig1Xdr}`)
    );

    const failRes = await app.inject({
      method: "POST",
      url: "/treasury/ttp_1331/sign",
      headers: { authorization: token1 },
      payload: { signedXdr: sig1Xdr },
    });
    expect(failRes.statusCode).toBe(502);
    expect(state.txSignatures).toHaveLength(0);

    const failAudit = state.committedAudits.at(-1)!;
    assertMultisigAuditRecord(failAudit as any, {
      action: AuditAction.TREASURY_TX_PROPOSAL_FAILED,
      entityType: "treasury_tx_proposal",
      entityId: "ttp_1331",
      outcome: "failure",
      forbiddenPayloads: [admin1Kp.secret(), token1, unsignedXdr, sig1Xdr],
    });
  });
});
