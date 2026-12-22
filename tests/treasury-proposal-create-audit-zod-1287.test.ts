/**
 * Unit tests for treasury multisig proposal creation Zod payload refinements
 * and mandatory transactional audit logging (issue #1287).
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import { Keypair } from "@stellar/stellar-sdk";

const h = vi.hoisted(() => {
  const model = () => ({
    create: vi.fn(),
    findUnique: vi.fn(),
    findMany: vi.fn(async () => []),
    update: vi.fn(),
  });
  const prisma: any = {
    group: model(),
    treasuryProposal: model(),
    auditLog: model(),
    webhook: model(),
    webhookDelivery: model(),
    $transaction: vi.fn(async (fn: any) => fn(prisma)),
  };
  const loadAccount = vi.fn();
  return { prisma, loadAccount };
});

vi.mock("../src/db", () => ({ prisma: h.prisma }));

vi.mock("../src/services/stellar", async (importActual) => {
  const actual = await importActual<typeof import("../src/services/stellar")>();
  return {
    ...actual,
    stellar: {
      ...actual.stellar,
      loadAccount: h.loadAccount,
    },
  };
});

import {
  treasuryMultisigProposalPayloadSchema,
  treasuryProposalGroupParamsSchema,
} from "../src/validations/treasury";
import { treasuryProposalsService } from "../src/services/treasury-proposals";
import { AuditAction } from "../src/services/audit-actions";
import { getAssetConfig } from "../src/services/assets";

const dest = Keypair.random().publicKey();
const issuer = getAssetConfig("USDC").issuer as string;
const signerA = Keypair.random().publicKey();
const signerB = Keypair.random().publicKey();
const treasuryKeypair = Keypair.random();
const creatorPub = Keypair.random().publicKey();

describe("treasuryMultisigProposalPayloadSchema refinements (#1287)", () => {
  it("accepts valid native XLM and non-native USDC proposal payloads", () => {
    expect(
      treasuryMultisigProposalPayloadSchema.safeParse({
        destination: dest,
        amount: "25.5",
        assetCode: "XLM",
      }).success
    ).toBe(true);

    expect(
      treasuryMultisigProposalPayloadSchema.safeParse({
        destination: dest,
        amount: "100",
        assetCode: "USDC",
        assetIssuer: issuer,
        expiresInDays: 7,
      }).success
    ).toBe(true);
  });

  it("rejects non-native assets without assetIssuer and native XLM with an assetIssuer", () => {
    const missingIssuer = treasuryMultisigProposalPayloadSchema.safeParse({
      destination: dest,
      amount: "10",
      assetCode: "USDC",
    });
    expect(missingIssuer.success).toBe(false);

    const nativeWithIssuer = treasuryMultisigProposalPayloadSchema.safeParse({
      destination: dest,
      amount: "10",
      assetCode: "XLM",
      assetIssuer: issuer,
    });
    expect(nativeWithIssuer.success).toBe(false);
    if (!nativeWithIssuer.success) {
      expect(nativeWithIssuer.error.issues[0].path).toEqual(["assetIssuer"]);
    }
  });

  it("rejects duplicate signer public keys and out-of-range signer thresholds", () => {
    const duplicateSigners = treasuryMultisigProposalPayloadSchema.safeParse({
      destination: dest,
      amount: "10",
      assetCode: "XLM",
      signers: [
        { publicKey: signerA, weight: 2 },
        { publicKey: signerA, weight: 1 },
      ],
      threshold: 2,
    });
    expect(duplicateSigners.success).toBe(false);

    const thresholdTooHigh = treasuryMultisigProposalPayloadSchema.safeParse({
      destination: dest,
      amount: "10",
      assetCode: "XLM",
      signers: [
        { publicKey: signerA, weight: 1 },
        { publicKey: signerB, weight: 1 },
      ],
      threshold: 3,
    });
    expect(thresholdTooHigh.success).toBe(false);

    const thresholdZero = treasuryMultisigProposalPayloadSchema.safeParse({
      destination: dest,
      amount: "10",
      assetCode: "XLM",
      signers: [{ publicKey: signerA, weight: 2 }],
      threshold: 0,
    });
    expect(thresholdZero.success).toBe(false);

    const validSigners = treasuryMultisigProposalPayloadSchema.safeParse({
      destination: dest,
      amount: "10",
      assetCode: "XLM",
      signers: [
        { publicKey: signerA, weight: 2 },
        { publicKey: signerB, weight: 1 },
      ],
      threshold: 3,
    });
    expect(validSigners.success).toBe(true);
  });

  it("rejects unknown fields (such as secret keys), invalid amounts, and oversized groupId params", () => {
    const smuggledSecret = treasuryMultisigProposalPayloadSchema.safeParse({
      destination: dest,
      amount: "10",
      assetCode: "XLM",
      secret: Keypair.random().secret(),
    });
    expect(smuggledSecret.success).toBe(false);

    const secretAsDestination = treasuryMultisigProposalPayloadSchema.safeParse({
      destination: Keypair.random().secret(),
      amount: "10",
      assetCode: "XLM",
    });
    expect(secretAsDestination.success).toBe(false);

    expect(
      treasuryProposalGroupParamsSchema.safeParse({ groupId: "" }).success
    ).toBe(false);
    expect(
      treasuryProposalGroupParamsSchema.safeParse({
        groupId: "g".repeat(65),
      }).success
    ).toBe(false);
    expect(
      treasuryProposalGroupParamsSchema.safeParse({ groupId: "group_123" })
        .success
    ).toBe(true);
  });
});

describe("treasuryProposalsService.create transactional audit logging (#1287)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.prisma.group.findUnique.mockResolvedValue({
      id: "group_1",
      treasuryEnabled: true,
      treasuryAccountPublicKey: treasuryKeypair.publicKey(),
      treasuryRequiredSigners: 2,
    });
    h.loadAccount.mockResolvedValue({
      exists: true,
      sequence: "100",
      balances: [],
      signers: [],
      thresholds: { low: 1, med: 2, high: 2 },
    });
    h.prisma.treasuryProposal.create.mockImplementation(async ({ data }: any) => ({
      id: "prop_1287",
      ...data,
      createdAt: new Date("2026-12-21T00:00:00.000Z"),
      updatedAt: new Date("2026-12-21T00:00:00.000Z"),
    }));
    h.prisma.auditLog.create.mockResolvedValue({ id: "audit_1" });
    h.prisma.$transaction.mockImplementation(async (fn: any) => fn(h.prisma));
  });

  it("writes TREASURY_PROPOSAL_CREATED inside the database transaction with assetIssuer and zero secret leakage", async () => {
    const result = await treasuryProposalsService.create(
      {
        groupId: "group_1",
        creatorId: "user_admin",
        creatorPublicKey: creatorPub,
        destination: dest,
        amount: "50",
        assetCode: "USDC",
        assetIssuer: issuer,
        memo: null,
        expiresInDays: 5,
      },
      2
    );

    expect(result.proposal.id).toBe("prop_1287");
    expect(h.prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(h.prisma.auditLog.create).toHaveBeenCalledTimes(1);

    const auditData = h.prisma.auditLog.create.mock.calls[0][0].data;
    expect(auditData.action).toBe(AuditAction.TREASURY_PROPOSAL_CREATED);
    expect(auditData.userId).toBe("user_admin");
    expect(auditData.groupId).toBe("group_1");
    expect(auditData.entityId).toBe("prop_1287");
    expect(auditData.metadata).toEqual(
      expect.objectContaining({
        sourceAccount: treasuryKeypair.publicKey(),
        txHash: result.proposal.txHash,
        destination: dest,
        amount: "50",
        assetCode: "USDC",
        assetIssuer: issuer,
        threshold: 2,
      })
    );
    const serializedMeta = JSON.stringify(auditData.metadata);
    expect(serializedMeta).not.toContain("secret");
    expect(serializedMeta).not.toContain("seed");
  });

  it("aborts the transaction and records a failure audit when transactional audit persistence throws", async () => {
    h.prisma.auditLog.create
      .mockRejectedValueOnce(new Error("audit insert failed"))
      .mockResolvedValueOnce({ id: "audit_fail_1" });

    await expect(
      treasuryProposalsService.create(
        {
          groupId: "group_1",
          creatorId: "user_admin",
          creatorPublicKey: creatorPub,
          destination: dest,
          amount: "15",
          assetCode: "XLM",
          assetIssuer: null,
          memo: null,
        },
        2
      )
    ).rejects.toThrow();

    expect(h.prisma.$transaction).toHaveBeenCalledTimes(1);
    // Second call is the best-effort failure audit emitted after transaction failure
    expect(h.prisma.auditLog.create).toHaveBeenCalledTimes(2);
    expect(h.prisma.auditLog.create.mock.calls[1][0].data.action).toBe(
      AuditAction.TREASURY_PROPOSAL_FAILED
    );
  });
});
