import { describe, expect, it } from "vitest";
import { Keypair } from "@stellar/stellar-sdk";
import {
  treasuryProposalCreateSchema,
  treasuryProposalSignSchema,
  treasuryProposalParamsSchema,
  treasuryProposalSignParamsSchema,
} from "../src/validations/treasury";

const destination = Keypair.random().publicKey();

describe("treasury proposal request validation (#1163)", () => {
  const valid = { destination, amount: "12.0000001", assetCode: "XLM" };

  it("accepts a valid native payment proposal", () => {
    expect(treasuryProposalCreateSchema.safeParse(valid).success).toBe(true);
  });

  it.each([
    { ...valid, amount: "-1" },
    { ...valid, amount: "0" },
    { ...valid, amount: "1.12345678" },
    { ...valid, destination: "invalid" },
    { ...valid, assetCode: "TOO_LONG_ASSET_CODE" },
    { ...valid, assetCode: "USD" },
    { ...valid, unexpected: true },
  ])("rejects malformed creation payloads (HTTP 400 via route parser)", (body) => {
    expect(treasuryProposalCreateSchema.safeParse(body).success).toBe(false);
  });

  it("rejects malformed and additional signing fields (HTTP 400 via route parser)", () => {
    expect(treasuryProposalSignSchema.safeParse({ signedXdr: "" }).success).toBe(false);
    expect(treasuryProposalSignSchema.safeParse({ signedXdr: "abc", role: "admin" }).success).toBe(false);
    expect(treasuryProposalSignSchema.safeParse({ signedXdr: "abc" }).success).toBe(true);
  });

  it("rejects missing and extra path parameters", () => {
    expect(treasuryProposalParamsSchema.safeParse({ groupId: "" }).success).toBe(false);
    expect(treasuryProposalSignParamsSchema.safeParse({ groupId: "g", proposalId: "" }).success).toBe(false);
    expect(treasuryProposalSignParamsSchema.safeParse({ groupId: "g", proposalId: "p", admin: true }).success).toBe(false);
  });
});
