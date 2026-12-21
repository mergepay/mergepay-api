/**
 * Issue #1108 — offline unit coverage for unsigned Stellar XDR building and
 * signed-envelope validation.
 *
 * These tests exercise the treasury payout and group expense settlement paths
 * with no Horizon calls and no database access. They pin the two guarantees a
 * wallet-facing flow depends on:
 *   - the server-built envelope is unsigned and matches the requested payout;
 *   - a signed envelope that was tampered with or signed by the wrong key is
 *     rejected before anything could be submitted.
 */
import { describe, it, expect } from "vitest";
import { Keypair, Transaction, type Transaction as StellarTransaction } from "@stellar/stellar-sdk";
import { config } from "../../src/config";
import {
  buildTreasuryPaymentXdr,
  validateTreasurySignedXdr,
} from "../../src/services/treasury-stellar";
import {
  buildDeterministicSettlementPaymentXdr,
  validateSettlementXdr,
  type SettlementIntentRecord,
} from "../../src/services/settlement-xdr";

function futureWindow() {
  const nowSec = Math.floor(Date.now() / 1000);
  return {
    minTime: nowSec - 10,
    maxTime: nowSec + 240,
    expiresAt: new Date((nowSec + 240) * 1000),
  };
}

function signXdr(xdr: string, signer: Keypair): string {
  const tx = new Transaction(xdr, config.networkPassphrase);
  tx.sign(signer);
  return tx.toXDR();
}

describe("treasury payout XDR building and validation (#1108)", () => {
  const source = Keypair.random();
  const destination = Keypair.random();
  const asset = {
    code: config.STABLE_ASSET_CODE,
    issuer: config.STABLE_ASSET_ISSUER,
  };
  const { expiresAt } = futureWindow();

  function intent(overrides: Record<string, unknown> = {}) {
    return {
      sourcePublicKey: source.publicKey(),
      destination: destination.publicKey(),
      asset,
      amount: "25.0000000",
      memoCode: "PAYOUT-1",
      expiresAt,
      resource: "treasury payout",
      ...overrides,
    };
  }

  function buildXdr(overrides: Partial<Parameters<typeof buildTreasuryPaymentXdr>[0]> = {}) {
    return buildTreasuryPaymentXdr({
      sourcePublicKey: source.publicKey(),
      sourceSequence: "10",
      destination: destination.publicKey(),
      asset,
      amount: "25.0000000",
      memoCode: "PAYOUT-1",
      validitySeconds: 120,
      ...overrides,
    });
  }

  it("builds an unsigned treasury payment envelope with the requested payout", () => {
    const unsigned = buildXdr();
    const tx: StellarTransaction = new Transaction(unsigned, config.networkPassphrase);

    expect(tx.signatures).toHaveLength(0);
    expect(tx.source).toBe(source.publicKey());
    expect(tx.sequence).toBe("11");
    expect(tx.operations).toHaveLength(1);
    expect(tx.operations[0]?.type).toBe("payment");
    if (tx.operations[0]?.type === "payment") {
      expect(tx.operations[0].destination).toBe(destination.publicKey());
      expect(tx.operations[0].asset.code).toBe(asset.code);
      expect(tx.operations[0].asset.issuer).toBe(asset.issuer);
      expect(tx.operations[0].amount).toBe("25.0000000");
    }
  });

  it("accepts a matching wallet-signed treasury envelope", () => {
    const signed = signXdr(buildXdr(), source);
    expect(() => validateTreasurySignedXdr(signed, intent())).not.toThrow();
  });

  it("rejects a treasury envelope whose memo or asset was tampered with", () => {
    const signed = signXdr(buildXdr(), source);

    expect(() =>
      validateTreasurySignedXdr(signed, intent({ memoCode: "PAYOUT-OTHER" }))
    ).toThrow(/memo/i);
    expect(() =>
      validateTreasurySignedXdr(
        signed,
        intent({ asset: { code: "XLM", issuer: null } })
      )
    ).toThrow(/asset|does not match/i);
  });

  it("rejects malformed treasury XDR without attempting any network call", () => {
    expect(() =>
      validateTreasurySignedXdr("not-a-valid-envelope", intent())
    ).toThrow();
  });
});

describe("group expense settlement XDR building and validation (#1108)", () => {
  const payer = Keypair.random();
  const payee = Keypair.random();
  const wrongSigner = Keypair.random();
  const { minTime, maxTime, expiresAt } = futureWindow();

  function buildSettlementXdr(amount = "18.5000000") {
    return buildDeterministicSettlementPaymentXdr({
      sourcePublicKey: payer.publicKey(),
      sourceSequence: "100",
      destination: payee.publicKey(),
      assetCode: "XLM",
      assetIssuer: null,
      amount,
      memoCode: "SETTLE-1",
      minTime,
      maxTime,
    });
  }

  const settlement: SettlementIntentRecord = {
    shortCode: "SETTLE-1",
    amount: "18.5000000",
    assetCode: "XLM",
    assetIssuer: null,
    expiresAt,
    sourceSequence: "101",
    from: { stellarPublicKey: payer.publicKey() },
    to: { stellarPublicKey: payee.publicKey() },
  };

  it("builds a deterministic unsigned settlement envelope", () => {
    const first = buildSettlementXdr();
    const second = buildSettlementXdr();
    expect(first).toBe(second);

    const tx = new Transaction(first, config.networkPassphrase);
    expect(tx.signatures).toHaveLength(0);
    expect(tx.source).toBe(payer.publicKey());
    expect(tx.sequence).toBe("101");
    expect(tx.operations).toHaveLength(1);
    expect(tx.operations[0]?.type).toBe("payment");
    if (tx.operations[0]?.type === "payment") {
      expect(tx.operations[0].destination).toBe(payee.publicKey());
      expect(tx.operations[0].asset.code).toBe("XLM");
      expect(tx.operations[0].amount).toBe("18.5000000");
    }
  });

  it("accepts a correctly signed settlement envelope and returns its hash", () => {
    const signed = signXdr(buildSettlementXdr(), payer);
    const result = validateSettlementXdr(signed, settlement);
    expect(result.hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("rejects a tampered signed settlement envelope", () => {
    const tampered = signXdr(buildSettlementXdr("19.0000000"), payer);
    expect(() => validateSettlementXdr(tampered, settlement)).toThrow(/amount/i);
    expect(() => validateSettlementXdr("AAAA-bad-xdr", settlement)).toThrow();
  });

  it("rejects an unsigned envelope and one signed by the wrong key", () => {
    const unsigned = buildSettlementXdr();
    expect(() => validateSettlementXdr(unsigned, settlement)).toThrow(/signature/i);

    const wrong = signXdr(unsigned, wrongSigner);
    expect(() => validateSettlementXdr(wrong, settlement)).toThrow(/signature/i);
  });
});
