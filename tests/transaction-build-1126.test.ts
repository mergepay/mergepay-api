import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { Keypair, Networks, TransactionBuilder } from "@stellar/stellar-sdk";
import { stellar } from "../src/services/stellar";
import { buildDeterministicSettlementPaymentXdr } from "../src/services/settlement-xdr";
import { buildTreasuryPaymentXdr } from "../src/services/treasury-stellar";
import { config } from "../src/config";

const source = Keypair.random().publicKey();
const destination = Keypair.random().publicKey();
const base = {
  sourcePublicKey: source,
  sourceSequence: "100",
  destination,
  amount: "12.5",
  memoCode: "ABC123",
};
const builders = {
  payment: (over: object) => stellar.buildPayment({ ...base, asset: { code: "XLM", issuer: null }, ...over }),
  treasury: (over: object) => buildTreasuryPaymentXdr({ ...base, asset: { code: "XLM", issuer: null }, ...over }),
  settlement: (over: object) =>
    buildDeterministicSettlementPaymentXdr({ ...base, assetCode: "XLM", assetIssuer: null, ...over }),
};

describe.each(Object.entries(builders))("%s XDR builder (#1126)", (_name, build) => {
  it("returns an envelope with no signatures", () => {
    const tx = TransactionBuilder.fromXDR(build({}), config.networkPassphrase || Networks.TESTNET);

    expect(tx.signatures).toHaveLength(0);
  });

  it.each([
    ["a secret key as the source", { sourcePublicKey: Keypair.random().secret() }, "invalid_source_account"],
    ["a malformed destination", { destination: "GABC" }, "invalid_destination_account"],
    ["a non-numeric sequence", { sourceSequence: "1.5" }, "invalid_sequence"],
    ["a zero amount", { amount: "0" }, "invalid_amount"],
    ["a negative amount", { amount: "-1" }, "invalid_amount"],
    ["eight decimal places", { amount: "1.00000001" }, "invalid_amount"],
    ["more than int64 stroops", { amount: "922337203685.4775808" }, "invalid_amount"],
    ["an empty memo", { memoCode: "" }, "invalid_memo"],
    ["a multi-byte memo over 28 bytes", { memoCode: "é".repeat(20) }, "invalid_memo"],
  ])("rejects %s", (_label, over, code) => {
    let thrown: unknown;
    try {
      build(over);
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toMatchObject({ code: code.toUpperCase(), statusCode: 400 });
  });
});

describe("builder modules hold no private keys (#1126)", () => {
  it.each(["stellar.ts", "settlement-xdr.ts", "treasury-stellar.ts", "expense-xdr.ts"])(
    "%s never loads a secret or signs",
    (file) => {
      const code = readFileSync(new URL(`../src/services/${file}`, import.meta.url), "utf8");

      expect(code).not.toMatch(/fromSecret|\.sign\(|Keypair\.random/);
    }
  );
});
