/**
 * Unit tests for treasury multisig proposal creation error handling and
 * transaction rollback behavior (issue #1334).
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
    $transaction: vi.fn(),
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

import { treasuryProposalsService } from "../src/services/treasury-proposals";

const treasuryKeypair = Keypair.random();
const dest = Keypair.random().publicKey();
const creatorPub = Keypair.random().publicKey();

describe("treasuryProposalsService.create rollback & error classification (#1334)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.prisma.group.findUnique.mockResolvedValue({
      id: "grp_1334",
      treasuryEnabled: true,
      treasuryAccountPublicKey: treasuryKeypair.publicKey(),
    });
    h.loadAccount.mockResolvedValue({
      exists: true,
      sequence: "100",
      signers: [{ key: treasuryKeypair.publicKey(), weight: 1 }],
      thresholds: { low_threshold: 1, med_threshold: 2, high_threshold: 2 },
    });
  });

  it("rejects non-positive threshold with 400 AppError before touching Stellar or DB", async () => {
    await expect(
      treasuryProposalsService.create(
        {
          groupId: "grp_1334",
          creatorId: "usr_1",
          creatorPublicKey: creatorPub,
          destination: dest,
          amount: "10",
          assetCode: "XLM",
          assetIssuer: null,
          memo: null,
        },
        0
      )
    ).rejects.toMatchObject({
      name: "AppError",
      statusCode: 400,
      code: "INVALID_THRESHOLD",
    });
    expect(h.loadAccount).not.toHaveBeenCalled();
  });

  it("rolls back transaction and hides raw DB errors when audit write fails inside $transaction", async () => {
    let persistedCount = 0;
    h.prisma.$transaction.mockImplementation(async (fn: any) => {
      const tx = {
        treasuryProposal: {
          create: vi.fn(async (args: any) => {
            persistedCount += 1;
            return { id: "prop_rollback", ...args.data };
          }),
        },
        auditLog: {
          create: vi.fn(async () => {
            throw Object.assign(new Error("postgresql://secret:pass@db.internal:5432 failure"), {
              code: "P1001",
            });
          }),
        },
      };
      try {
        return await fn(tx);
      } catch (err) {
        persistedCount = 0; // simulate Prisma rollback
        throw err;
      }
    });
    h.prisma.auditLog.create.mockRejectedValue(new Error("db unreachable"));

    let caught: any;
    try {
      await treasuryProposalsService.create(
        {
          groupId: "grp_1334",
          creatorId: "usr_1",
          creatorPublicKey: creatorPub,
          destination: dest,
          amount: "10",
          assetCode: "XLM",
          assetIssuer: null,
          memo: null,
        },
        2
      );
    } catch (err) {
      caught = err;
    }

    expect(persistedCount).toBe(0);
    expect(caught).toMatchObject({
      name: "AppError",
      statusCode: 500,
    });
    expect(String(caught.message)).not.toContain("secret:pass");
  });

  it("classifies Prisma foreign-key error P2003 as 400 AppError", async () => {
    h.prisma.$transaction.mockRejectedValue(
      Object.assign(new Error("Foreign key constraint failed"), { code: "P2003" })
    );
    h.prisma.auditLog.create.mockResolvedValue({});

    await expect(
      treasuryProposalsService.create(
        {
          groupId: "grp_1334",
          creatorId: "usr_missing",
          creatorPublicKey: creatorPub,
          destination: dest,
          amount: "10",
          assetCode: "XLM",
          assetIssuer: null,
          memo: null,
        },
        2
      )
    ).rejects.toMatchObject({
      name: "AppError",
      statusCode: 400,
      code: "PROPOSAL_REFERENCE_INVALID",
    });
  });
});
