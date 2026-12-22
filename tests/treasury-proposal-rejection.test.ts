/**
 * Treasury proposal rejection flow (#1150).
 *
 * Covers both multisig proposal flows:
 *   - server-built payment proposals
 *       POST /groups/:groupId/treasury/proposals/:proposalId/reject
 *   - caller-supplied transaction proposals
 *       POST /treasury/:id/reject
 *       POST /api/treasury/proposals/:id/reject
 *
 * Verifies Zod body validation, admin/membership enforcement, state
 * transitions, transaction-scoped rejection audit rows, and that a rejected
 * proposal can no longer accept signatures.
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import {
  Account,
  Asset,
  Keypair,
  Memo,
  Operation,
  TransactionBuilder,
} from "@stellar/stellar-sdk";
import { config } from "../src/config";

const h = vi.hoisted(() => {
  const model = () => ({
    create: vi.fn(),
    findUnique: vi.fn(),
    findFirst: vi.fn(),
    findMany: vi.fn(async () => []),
    update: vi.fn(),
    updateMany: vi.fn(),
    delete: vi.fn(),
    deleteMany: vi.fn(),
    count: vi.fn(async () => 0),
    $queryRaw: vi.fn().mockResolvedValue(undefined),
  });
  const prisma: any = {
    user: model(),
    group: model(),
    groupMember: model(),
    treasuryProposal: model(),
    treasuryTxProposal: model(),
    treasuryApproval: model(),
    treasurySignature: model(),
    auditLog: model(),
    $transaction: vi.fn(async (arg: any) =>
      typeof arg === "function" ? arg(prisma) : Promise.all(arg)
    ),
    $queryRaw: vi.fn().mockResolvedValue(undefined),
    $disconnect: vi.fn(),
  };
  return { prisma };
});

vi.mock("../src/db", () => ({ prisma: h.prisma }));

vi.mock("../src/services/stellar", async (importActual) => {
  const actual = await importActual<typeof import("../src/services/stellar")>();
  return {
    ...actual,
    stellar: {
      ...actual.stellar,
      loadAccount: vi.fn(),
      buildPayment: vi.fn(),
      submitPayment: vi.fn(),
      submitMultisigPayment: vi.fn(),
      submitSigned: vi.fn(),
    },
  };
});

import { buildApp } from "../src/app";
import { signToken } from "../src/plugins/auth";
import { treasuryProposalRejectSchema } from "../src/validations/treasury";
import { AuditAction } from "../src/services/audit-actions";

const prisma = h.prisma;
const admin = {
  id: "admin_1",
  stellarPublicKey: Keypair.random().publicKey(),
};
const member = {
  id: "member_1",
  stellarPublicKey: Keypair.random().publicKey(),
};

function authHeader(user = admin) {
  return {
    authorization: `Bearer ${signToken({
      id: user.id,
      stellarPublicKey: user.stellarPublicKey,
    })}`,
  };
}

function auditRows(): any[] {
  return prisma.auditLog.create.mock.calls.map((c: any) => c[0].data);
}

/** A structurally valid transaction envelope for routes that validate XDR. */
function validXdr(): string {
  return new TransactionBuilder(
    new Account(Keypair.random().publicKey(), "1"),
    { fee: "100", networkPassphrase: config.networkPassphrase }
  )
    .addOperation(
      Operation.payment({
        destination: Keypair.random().publicKey(),
        asset: Asset.native(),
        amount: "5",
      })
    )
    .addMemo(Memo.text("MP:REJECT"))
    .setTimeout(300)
    .build()
    .toXDR();
}

function serverProposal(overrides: Record<string, unknown> = {}) {
  const now = new Date("2026-01-01T00:00:00.000Z");
  return {
    id: "prop_1",
    groupId: "group_1",
    creatorId: admin.id,
    xdr: "AAAA",
    txHash: "txhash_1",
    threshold: 2,
    signatures: [{ publicKey: admin.stellarPublicKey }],
    status: "awaiting_signatures",
    failureReason: null,
    stellarTxHash: null,
    expiresAt: new Date("2099-01-01T00:00:00.000Z"),
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function txProposal(overrides: Record<string, unknown> = {}) {
  const now = new Date("2026-01-01T00:00:00.000Z");
  return {
    id: "ttp_1",
    groupId: "group_1",
    creatorId: admin.id,
    xdr: "AAAA",
    description: null,
    txHash: "txhash_tx_1",
    sourceAccount: Keypair.random().publicKey(),
    requiredWeight: 2,
    status: "PENDING_SIGNATURES",
    failureReason: null,
    stellarTxHash: null,
    createdAt: now,
    updatedAt: now,
    signatures: [],
    ...overrides,
  };
}

let app: Awaited<ReturnType<typeof buildApp>>;

beforeEach(async () => {
  vi.clearAllMocks();
  if (!app) app = await buildApp({ rateLimit: "off" });
  prisma.auditLog.create.mockResolvedValue({});
  prisma.groupMember.findUnique.mockResolvedValue({
    groupId: "group_1",
    userId: admin.id,
    role: "admin",
  });
});

describe("treasuryProposalRejectSchema", () => {
  it("accepts an empty body and a bounded reason", () => {
    expect(treasuryProposalRejectSchema.safeParse({}).success).toBe(true);
    expect(
      treasuryProposalRejectSchema.safeParse({ reason: "Duplicate proposal" })
        .success
    ).toBe(true);
  });

  it("rejects an empty or oversized reason", () => {
    expect(treasuryProposalRejectSchema.safeParse({ reason: "   " }).success).toBe(
      false
    );
    expect(
      treasuryProposalRejectSchema.safeParse({ reason: "x".repeat(501) }).success
    ).toBe(false);
  });

  it("rejects unexpected fields such as key material", () => {
    expect(
      treasuryProposalRejectSchema.safeParse({ reason: "no", secret: "S..." })
        .success
    ).toBe(false);
  });
});

describe("POST /groups/:groupId/treasury/proposals/:proposalId/reject", () => {
  it("rejects a pending proposal, stores the reason, and writes a rejection audit row", async () => {
    const pending = serverProposal();
    const rejected = serverProposal({
      status: "rejected",
      failureReason: "Vendor invoice already paid",
    });
    prisma.treasuryProposal.findUnique.mockResolvedValueOnce(pending);
    prisma.treasuryProposal.update.mockResolvedValueOnce(rejected);

    const res = await app.inject({
      method: "POST",
      url: "/groups/group_1/treasury/proposals/prop_1/reject",
      headers: authHeader(),
      payload: { reason: "  Vendor invoice already paid  " },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json().proposal.status).toBe("rejected");
    expect(res.json().proposal.failureReason).toBe("Vendor invoice already paid");
    expect(res.json().proposal.actionable).toBe(false);
    expect(prisma.treasuryProposal.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "prop_1" },
        data: {
          status: "rejected",
          failureReason: "Vendor invoice already paid",
        },
      })
    );

    expect(auditRows()).toHaveLength(1);
    expect(auditRows()[0]).toMatchObject({
      action: AuditAction.TREASURY_PROPOSAL_REJECTED,
      entityType: "treasury_proposal",
      entityId: "prop_1",
      groupId: "group_1",
      userId: admin.id,
      metadata: expect.objectContaining({
        actorPublicKey: admin.stellarPublicKey,
        txHash: "txhash_1",
        previousStatus: "awaiting_signatures",
        newStatus: "rejected",
        signatureCount: 1,
        reason: "Vendor invoice already paid",
        outcome: "success",
      }),
    });
  });

  it("denies a non-admin group member before any proposal lookup or write", async () => {
    prisma.groupMember.findUnique.mockResolvedValueOnce({
      groupId: "group_1",
      userId: member.id,
      role: "member",
    });

    const res = await app.inject({
      method: "POST",
      url: "/groups/group_1/treasury/proposals/prop_1/reject",
      headers: authHeader(member),
      payload: { reason: "No" },
    });

    expect(res.statusCode).toBe(403);
    expect(prisma.treasuryProposal.update).not.toHaveBeenCalled();
    expect(auditRows()).toHaveLength(0);
  });

  it("denies a caller who is not a member of the group", async () => {
    prisma.groupMember.findUnique.mockResolvedValueOnce(null);
    prisma.group.findUnique.mockResolvedValueOnce({ id: "group_1" });

    const res = await app.inject({
      method: "POST",
      url: "/groups/group_1/treasury/proposals/prop_1/reject",
      headers: authHeader(member),
      payload: {},
    });

    expect(res.statusCode).toBe(403);
    expect(prisma.treasuryProposal.update).not.toHaveBeenCalled();
    expect(auditRows()).toHaveLength(0);
  });

  it("returns 404 when the proposal is unknown or belongs to another group", async () => {
    prisma.treasuryProposal.findUnique.mockResolvedValueOnce(
      serverProposal({ groupId: "other_group" })
    );

    const res = await app.inject({
      method: "POST",
      url: "/groups/group_1/treasury/proposals/prop_1/reject",
      headers: authHeader(),
      payload: {},
    });

    expect(res.statusCode).toBe(404);
    expect(prisma.treasuryProposal.update).not.toHaveBeenCalled();
  });

  it("rejects an invalid body before changing state", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/groups/group_1/treasury/proposals/prop_1/reject",
      headers: authHeader(),
      payload: { reason: "x".repeat(501), secret: "leak" },
    });

    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe("VALIDATION_ERROR");
    expect(prisma.treasuryProposal.findUnique).not.toHaveBeenCalled();
    expect(prisma.treasuryProposal.update).not.toHaveBeenCalled();
    expect(auditRows()).toHaveLength(0);
  });

  it.each([
    ["confirmed", "confirmed"],
    ["already rejected", "rejected"],
    ["failed", "failed"],
  ])("returns 409 for a %s proposal", async (_label, status) => {
    prisma.treasuryProposal.findUnique.mockResolvedValueOnce(
      serverProposal({ status })
    );

    const res = await app.inject({
      method: "POST",
      url: "/groups/group_1/treasury/proposals/prop_1/reject",
      headers: authHeader(),
      payload: {},
    });

    expect(res.statusCode).toBe(409);
    expect(prisma.treasuryProposal.update).not.toHaveBeenCalled();
    expect(auditRows()).toHaveLength(0);
  });

  it("returns 409 for an expired proposal", async () => {
    prisma.treasuryProposal.findUnique.mockResolvedValueOnce(
      serverProposal({ status: "expired" })
    );

    const res = await app.inject({
      method: "POST",
      url: "/groups/group_1/treasury/proposals/prop_1/reject",
      headers: authHeader(),
      payload: {},
    });

    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe("PROPOSAL_EXPIRED");
  });

  it("refuses signatures after rejection", async () => {
    prisma.groupMember.findUnique.mockResolvedValueOnce({
      groupId: "group_1",
      userId: member.id,
      role: "member",
    });
    prisma.groupMember.findMany.mockResolvedValueOnce([]);
    prisma.treasuryProposal.findUnique.mockResolvedValueOnce(
      serverProposal({ status: "rejected" })
    );

    const res = await app.inject({
      method: "POST",
      url: "/groups/group_1/treasury/proposals/prop_1/sign",
      headers: authHeader(member),
      payload: { signedXdr: validXdr() },
    });

    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe("PROPOSAL_REJECTED");
  });
});

describe("POST /treasury/:id/reject", () => {
  it("rejects a pending transaction proposal and writes a rejection audit row", async () => {
    const pending = txProposal();
    const rejected = txProposal({
      status: "REJECTED",
      failureReason: "Wrong destination",
    });
    prisma.treasuryTxProposal.findUnique
      .mockResolvedValueOnce({ groupId: "group_1" })
      .mockResolvedValueOnce(pending)
      .mockResolvedValueOnce(rejected);
    prisma.treasuryTxProposal.update.mockResolvedValueOnce(rejected);

    const res = await app.inject({
      method: "POST",
      url: "/treasury/ttp_1/reject",
      headers: authHeader(),
      payload: { reason: "Wrong destination" },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json().proposal.status).toBe("REJECTED");
    expect(res.json().proposal.failureReason).toBe("Wrong destination");
    expect(prisma.treasuryTxProposal.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "ttp_1" },
        data: { status: "REJECTED", failureReason: "Wrong destination" },
      })
    );

    expect(auditRows()).toHaveLength(1);
    expect(auditRows()[0]).toMatchObject({
      action: AuditAction.TREASURY_TX_PROPOSAL_REJECTED,
      entityType: "treasury_tx_proposal",
      entityId: "ttp_1",
      groupId: "group_1",
      userId: admin.id,
      metadata: expect.objectContaining({
        actorPublicKey: admin.stellarPublicKey,
        txHash: "txhash_tx_1",
        previousStatus: "PENDING_SIGNATURES",
        newStatus: "REJECTED",
        reason: "Wrong destination",
        outcome: "success",
      }),
    });
  });

  it("allows rejecting a READY proposal", async () => {
    const ready = txProposal({ status: "READY" });
    const rejected = txProposal({ status: "REJECTED" });
    prisma.treasuryTxProposal.findUnique
      .mockResolvedValueOnce({ groupId: "group_1" })
      .mockResolvedValueOnce(ready)
      .mockResolvedValueOnce(rejected);
    prisma.treasuryTxProposal.update.mockResolvedValueOnce(rejected);

    const res = await app.inject({
      method: "POST",
      url: "/treasury/ttp_1/reject",
      headers: authHeader(),
      payload: {},
    });

    expect(res.statusCode).toBe(200);
    expect(res.json().proposal.status).toBe("REJECTED");
  });

  it("denies a non-admin member", async () => {
    prisma.treasuryTxProposal.findUnique.mockResolvedValueOnce({
      groupId: "group_1",
    });
    prisma.groupMember.findUnique.mockResolvedValueOnce({
      groupId: "group_1",
      userId: member.id,
      role: "member",
    });

    const res = await app.inject({
      method: "POST",
      url: "/treasury/ttp_1/reject",
      headers: authHeader(member),
      payload: {},
    });

    expect(res.statusCode).toBe(403);
    expect(prisma.treasuryTxProposal.update).not.toHaveBeenCalled();
    expect(auditRows()).toHaveLength(0);
  });

  it.each([
    ["submitted", "SUBMITTED", "ALREADY_SUBMITTED"],
    ["failed", "FAILED", "PROPOSAL_FAILED"],
    ["already rejected", "REJECTED", "PROPOSAL_TERMINAL_STATE"],
  ])("returns 409 for a %s proposal", async (_label, status, code) => {
    prisma.treasuryTxProposal.findUnique
      .mockResolvedValueOnce({ groupId: "group_1" })
      .mockResolvedValueOnce(txProposal({ status }));

    const res = await app.inject({
      method: "POST",
      url: "/treasury/ttp_1/reject",
      headers: authHeader(),
      payload: {},
    });

    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe(code);
    expect(prisma.treasuryTxProposal.update).not.toHaveBeenCalled();
    expect(auditRows()).toHaveLength(0);
  });

  it("returns 404 for an unknown proposal", async () => {
    prisma.treasuryTxProposal.findUnique.mockResolvedValueOnce(null);

    const res = await app.inject({
      method: "POST",
      url: "/treasury/missing/reject",
      headers: authHeader(),
      payload: {},
    });

    expect(res.statusCode).toBe(404);
  });

  it("rejects an invalid body with VALIDATION_ERROR", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/treasury/ttp_1/reject",
      headers: authHeader(),
      payload: { reason: "x".repeat(501) },
    });

    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe("VALIDATION_ERROR");
    expect(prisma.treasuryTxProposal.findUnique).not.toHaveBeenCalled();
  });

  it("works through the collection-style /api/treasury/proposals/:id/reject route", async () => {
    const pending = txProposal();
    const rejected = txProposal({ status: "REJECTED" });
    prisma.treasuryTxProposal.findUnique
      .mockResolvedValueOnce({ groupId: "group_1" })
      .mockResolvedValueOnce(pending)
      .mockResolvedValueOnce(rejected);
    prisma.treasuryTxProposal.update.mockResolvedValueOnce(rejected);

    const res = await app.inject({
      method: "POST",
      url: "/api/treasury/proposals/ttp_1/reject",
      headers: authHeader(),
      payload: { reason: "Duplicate" },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json().proposal.status).toBe("REJECTED");
  });

  it("refuses signatures after a transaction proposal is rejected", async () => {
    prisma.treasuryTxProposal.findUnique
      .mockResolvedValueOnce({ groupId: "group_1" })
      .mockResolvedValueOnce(txProposal({ status: "REJECTED" }));

    const res = await app.inject({
      method: "POST",
      url: "/treasury/ttp_1/sign",
      headers: authHeader(),
      payload: { signedXdr: validXdr() },
    });

    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe("PROPOSAL_REJECTED");
  });
});
