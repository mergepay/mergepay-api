import { describe, expect, it } from "vitest";
import { treasuryMultisigProposalPayloadSchema as schema } from "../../validations/treasury";

const native = {
  destination: "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
  amount: "10.0000000",
  assetCode: "XLM",
};

describe("treasury proposal creation", () => {
  it("accepts a native transfer", () => {
    expect(schema.safeParse(native).success).toBe(true);
  });

  it.each([
    { destination: "invalid" },
    { amount: "0" },
    { amount: "-1" },
    { amount: "0.00000001" },
    { assetCode: "USDC" },
    { assetCode: "!" },
    { assetIssuer: native.destination },
    { unrecognised: true },
  ])("rejects invalid fields %j", (fields) => {
    expect(schema.safeParse({ ...native, ...fields }).success).toBe(false);
  });
});
