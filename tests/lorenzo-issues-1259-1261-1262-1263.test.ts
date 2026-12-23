import { describe, expect, it } from "vitest";
import { Keypair } from "@stellar/stellar-sdk";
import { AuditAction } from "../src/services/audit-actions";
import { sep10ChallengeRequestSchema } from "../src/validations/sep10";
import { sep24CallbackSchema } from "../src/schemas/sep24";
import { groupCurrencySchema } from "../src/schemas/groups";
import { treasuryProposalListQuerySchema } from "../src/validations/treasury";

describe("SEP-10 challenge generation and verification validation (#1259)", () => {
  it("accepts a valid Stellar account and rejects malformed input", () => {
    const account = Keypair.random().publicKey();
    expect(sep10ChallengeRequestSchema.safeParse({ account }).success).toBe(true);
    expect(sep10ChallengeRequestSchema.safeParse({}).success).toBe(false);
    expect(sep10ChallengeRequestSchema.safeParse({ account: "bad" }).success).toBe(false);
  });
});

describe("treasury proposal execution status check validation (#1261)", () => {
  it("applies cursor pagination bounds", () => {
    expect(treasuryProposalListQuerySchema.safeParse({ limit: "20" }).success).toBe(true);
    expect(treasuryProposalListQuerySchema.safeParse({ limit: "500" }).success).toBe(false);
  });
});

describe("SEP-24 completion callback audit contract (#1262)", () => {
  it("requires id and status and pins callback audit actions", () => {
    expect(sep24CallbackSchema.safeParse({ id: "tx_1", status: "completed" }).success).toBe(true);
    expect(sep24CallbackSchema.safeParse({ status: "completed" }).success).toBe(false);
    expect(AuditAction.SEP24_CALLBACK_APPLIED).toBe("sep24.callback.applied");
  });
});

describe("group currency preference validation (#1263)", () => {
  it("accepts supported currencies and rejects unknown ones", () => {
    expect(groupCurrencySchema.safeParse("XLM").success).toBe(true);
    expect(groupCurrencySchema.safeParse("USDC").success).toBe(true);
    expect(groupCurrencySchema.safeParse("DOGE").success).toBe(false);
  });
});
