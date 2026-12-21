import { describe, it, expect, vi, beforeEach } from "vitest";
import { buildApp } from "../../app";
import { signToken } from "../../plugins/auth";
import { prisma } from "../../db";
import { treasuryProposalsService } from "../../services/treasury-proposals";

vi.mock("../../db", () => ({
  prisma: {
    group: {
      findUnique: vi.fn(),
    },
    $transaction: vi.fn(async (cb) => cb(prisma)),
  },
}));

vi.mock("../../services/treasury-proposals", () => ({
  treasuryProposalsService: {
    create: vi.fn(),
  },
}));

describe("Treasury Proposal Creation Validation and Audit Logging", () => {
  let app: Awaited<ReturnType<typeof buildApp>>;

  beforeEach(async () => {
    vi.clearAllMocks();
    if (!app) {
      app = await buildApp();
    }
  });

  it("rejects proposal creation with invalid destination address", async () => {
    const token = signToken({ id: "user_1", stellarPublicKey: "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" });
    
    const res = await app.inject({
      method: "POST",
      url: "/groups/group_1/treasury/proposals",
      headers: { authorization: `Bearer ${token}` },
      payload: {
        destination: "invalid-stellar-address",
        amount: "10.0000000",
        assetCode: "USDC",
      },
    });

    expect(res.statusCode).toBe(400);
  });

  it("rejects proposal creation with zero or negative amount", async () => {
    const token = signToken({ id: "user_1", stellarPublicKey: "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" });
    
    const res = await app.inject({
      method: "POST",
      url: "/groups/group_1/treasury/proposals",
      headers: { authorization: `Bearer ${token}` },
      payload: {
        destination: "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
        amount: "0.0000000",
        assetCode: "USDC",
      },
    });

    expect(res.statusCode).toBe(400);
  });
});
