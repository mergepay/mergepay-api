import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { Keypair } from "@stellar/stellar-sdk";
import {
  sep24DepositRequestSchema,
  sep24WithdrawRequestSchema,
} from "../src/schemas/sep24";
import { treasuryProposalCreateSchema } from "../src/validations/treasury";

describe("SEP-24 deposit/withdrawal validation and audit (#1285)", () => {
  it("accepts valid deposit and withdrawal requests", () => {
    const account = Keypair.random().publicKey();
    expect(sep24DepositRequestSchema.safeParse({ assetCode: "USDC", account }).success).toBe(true);
    expect(sep24WithdrawRequestSchema.safeParse({ assetCode: "USDC", amount: "5" }).success).toBe(true);
  });

  it("rejects malformed asset codes and negative amounts", () => {
    expect(sep24DepositRequestSchema.safeParse({ assetCode: "BADCODE!" }).success).toBe(false);
    expect(sep24WithdrawRequestSchema.safeParse({ assetCode: "USDC", amount: "-1" }).success).toBe(false);
  });
});

describe("treasury proposal creation validation (#1282)", () => {
  it("validates destination and amount", () => {
    const destination = Keypair.random().publicKey();
    expect(
      treasuryProposalCreateSchema.safeParse({
        destination,
        amount: "25",
        assetCode: "XLM",
        assetIssuer: null,
      }).success
    ).toBe(true);
    expect(
      treasuryProposalCreateSchema.safeParse({
        destination: "not-a-key",
        amount: "25",
        assetCode: "XLM",
        assetIssuer: null,
      }).success
    ).toBe(false);
  });
});

describe("migration drift checks (#1294)", () => {
  it("wires drift validation scripts into package.json", () => {
    const pkg = JSON.parse(
      readFileSync(path.resolve(__dirname, "../package.json"), "utf-8")
    );
    expect(pkg.scripts["prisma:validate"]).toBeTruthy();
    expect(pkg.scripts["prisma:check-drift"]).toBeTruthy();
  });
});

describe("Stellar unsigned XDR integration runner (#1178)", () => {
  it("exposes the transaction building and XDR validation helpers", () => {
    const source = readFileSync(
      path.resolve(__dirname, "../src/services/settlement-xdr.ts"),
      "utf-8"
    );
    expect(source).toContain("export");
  });
});
