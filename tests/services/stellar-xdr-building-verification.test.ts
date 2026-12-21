import {
  Account,
  Asset,
  BASE_FEE,
  Keypair,
  Memo,
  Networks,
  Operation,
  Transaction,
  TransactionBuilder,
} from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { config } from "../../src/config";
import {
  expensePaymentIntent,
  validateExpenseXdr,
  type ExpenseIntentRecord,
} from "../../src/services/expense-xdr";
import {
  assertSettlementConfirmable,
  buildDeterministicSettlementPaymentXdr,
  isConfirmable,
  settlementPaymentIntent,
  validateSettlementXdr,
  type SettlementIntentRecord,
} from "../../src/services/settlement-xdr";
import { inspectSignedTransaction } from "../../src/services/xdr-inspection";

const NETWORK = config.networkPassphrase || Networks.TESTNET;

function futureWindow() {
  const nowSec = Math.floor(Date.now() / 1000);
  return {
    minTime: nowSec - 10,
    maxTime: nowSec + 240,
    expiresAt: new Date((nowSec + 240) * 1000),
  };
}

function signUnsignedXdr(unsignedXdr: string, signer: Keypair, network = NETWORK): string {
  const tx = new Transaction(unsignedXdr, network);
  tx.sign(signer);
  return tx.toXDR();
}

describe("Stellar XDR building and unsigned/signed payload verification helpers (#1289)", () => {
  it("deterministically builds unsigned native XLM and issued USDC payment XDRs with zero signatures", () => {
    const source = Keypair.random();
    const destination = Keypair.random();
    const issuer = Keypair.random();
    const { minTime, maxTime } = futureWindow();

    const xlmParams = {
      sourcePublicKey: source.publicKey(),
      sourceSequence: "100",
      destination: destination.publicKey(),
      assetCode: "XLM",
      assetIssuer: null,
      amount: "25.5000000",
      memoCode: "SETTLE-XLM1",
      minTime,
      maxTime,
      feeStroops: Number(BASE_FEE) * 2,
    };

    const xdrA = buildDeterministicSettlementPaymentXdr(xlmParams);
    const xdrB = buildDeterministicSettlementPaymentXdr(xlmParams);
    expect(xdrA).toBe(xdrB);

    const parsedXlm = new Transaction(xdrA, NETWORK);
    expect(parsedXlm.signatures).toHaveLength(0);
    expect(parsedXlm.source).toBe(source.publicKey());
    expect(parsedXlm.sequence).toBe("101");
    expect(parsedXlm.operations).toHaveLength(1);
    expect(parsedXlm.operations[0]?.type).toBe("payment");
    expect(parsedXlm.memo.value?.toString()).toContain("SETTLE-XLM1");

    const usdcXdr = buildDeterministicSettlementPaymentXdr({
      ...xlmParams,
      assetCode: "USDC",
      assetIssuer: issuer.publicKey(),
      amount: "12.3456789",
      memoCode: "SETTLE-USDC",
    });
    const parsedUsdc = new Transaction(usdcXdr, NETWORK);
    expect(parsedUsdc.signatures).toHaveLength(0);
    const op = parsedUsdc.operations[0];
    expect(op?.type).toBe("payment");
    if (op?.type === "payment") {
      expect(op.asset.code).toBe("USDC");
      expect(op.asset.issuer).toBe(issuer.publicKey());
      expect(op.amount).toBe("12.3456789");
    }
  });

  it("rejects invalid build parameters before constructing an XDR envelope", () => {
    const source = Keypair.random();
    const destination = Keypair.random();
    const { minTime, maxTime } = futureWindow();

    const base = {
      sourcePublicKey: source.publicKey(),
      sourceSequence: "42",
      destination: destination.publicKey(),
      assetCode: "XLM",
      assetIssuer: null,
      amount: "10",
      memoCode: "PAY-001",
      minTime,
      maxTime,
    };

    expect(() =>
      buildDeterministicSettlementPaymentXdr({ ...base, sourcePublicKey: "NOT_A_KEY" })
    ).toThrow();
    expect(() =>
      buildDeterministicSettlementPaymentXdr({ ...base, destination: "NOT_A_KEY" })
    ).toThrow();
    expect(() =>
      buildDeterministicSettlementPaymentXdr({ ...base, assetCode: "USDC", assetIssuer: "BAD_ISSUER" })
    ).toThrow();
    expect(() =>
      buildDeterministicSettlementPaymentXdr({ ...base, sourceSequence: "not-a-number" })
    ).toThrow();
    expect(() =>
      buildDeterministicSettlementPaymentXdr({ ...base, memoCode: "" })
    ).toThrow();
    expect(() =>
      buildDeterministicSettlementPaymentXdr({ ...base, amount: "0" })
    ).toThrow();
    expect(() =>
      buildDeterministicSettlementPaymentXdr({ ...base, amount: "-5.00" })
    ).toThrow();
  });

  it("verifies unsigned envelopes only when requireSignature=false and validates signed XLM/USDC settlement & expense XDRs", () => {
    const source = Keypair.random();
    const destination = Keypair.random();
    const assetCode = config.STABLE_ASSET_CODE;
    const issuer = config.STABLE_ASSET_ISSUER;
    const { minTime, maxTime, expiresAt } = futureWindow();

    const unsignedXdr = buildDeterministicSettlementPaymentXdr({
      sourcePublicKey: source.publicKey(),
      sourceSequence: "500",
      destination: destination.publicKey(),
      assetCode,
      assetIssuer: issuer,
      amount: "42.5",
      memoCode: "EXP-42",
      minTime,
      maxTime,
    });

    const settlement: SettlementIntentRecord = {
      shortCode: "EXP-42",
      amount: "42.5000000",
      assetCode,
      assetIssuer: issuer,
      sourceSequence: "501",
      expiresAt,
      from: { stellarPublicKey: source.publicKey() },
      to: { stellarPublicKey: destination.publicKey() },
    };

    const intent = settlementPaymentIntent(settlement);

    // Unsigned envelope accepted for read-only inspection when requireSignature=false
    const unsignedPreview = inspectSignedTransaction(unsignedXdr, intent, {
      requireSignature: false,
    });
    expect(unsignedPreview.ok).toBe(true);
    if (unsignedPreview.ok) {
      expect(unsignedPreview.source).toBe(source.publicKey());
      expect(unsignedPreview.sequence).toBe("501");
    }

    // Unsigned envelope rejected by default (requireSignature=true)
    const unsignedRejected = inspectSignedTransaction(unsignedXdr, intent);
    expect(unsignedRejected).toMatchObject({
      ok: false,
      code: "xdr_unsigned",
      field: "signature",
    });

    // Properly signed envelope passes settlement validation, expense validation, and inspection
    const signedXdr = signUnsignedXdr(unsignedXdr, source);
    const validatedSettlement = validateSettlementXdr(signedXdr, settlement);
    expect(validatedSettlement.hash).toMatch(/^[0-9a-f]{64}$/);

    const expense: ExpenseIntentRecord = {
      memoCode: "EXP-42",
      amount: "42.5",
      assetCode,
      assetIssuer: issuer,
      sourceSequence: "501",
      expiresAt,
      from: { stellarPublicKey: source.publicKey() },
      to: { stellarPublicKey: destination.publicKey() },
    };
    expect(expensePaymentIntent(expense).resource).toBe("expense");
    expect(validateExpenseXdr(signedXdr, expense).hash).toBe(validatedSettlement.hash);

    const inspected = inspectSignedTransaction(signedXdr, intent);
    expect(inspected.ok).toBe(true);
  });

  it("rejects malformed XDR, fee-bump wrappers, wrong signers, wrong amounts/destinations/assets, and expired windows without leaking raw XDR", () => {
    const source = Keypair.random();
    const attacker = Keypair.random();
    const destination = Keypair.random();
    const wrongDest = Keypair.random();
    const issuer = Keypair.random();
    const { minTime, maxTime, expiresAt } = futureWindow();

    const settlement: SettlementIntentRecord = {
      shortCode: "SAFE-99",
      amount: "10.0000000",
      assetCode: "XLM",
      assetIssuer: null,
      sourceSequence: "201",
      expiresAt,
      from: { stellarPublicKey: source.publicKey() },
      to: { stellarPublicKey: destination.publicKey() },
    };
    const intent = settlementPaymentIntent(settlement);

    // 1. Malformed base64 XDR
    const malformed = inspectSignedTransaction("not-valid-base64-xdr!!!", intent);
    expect(malformed).toMatchObject({ ok: false, code: "xdr_malformed", field: "envelope" });
    if (!malformed.ok) expect(malformed.message).not.toContain("not-valid-base64-xdr!!!");

    // 2. Valid envelope signed by wrong keypair
    const unsignedGood = buildDeterministicSettlementPaymentXdr({
      sourcePublicKey: source.publicKey(),
      sourceSequence: "200",
      destination: destination.publicKey(),
      assetCode: "XLM",
      assetIssuer: null,
      amount: "10",
      memoCode: "SAFE-99",
      minTime,
      maxTime,
    });
    const wrongSigned = signUnsignedXdr(unsignedGood, attacker);
    expect(inspectSignedTransaction(wrongSigned, intent)).toMatchObject({
      ok: false,
      code: "xdr_unsigned",
      field: "signature",
    });

    // 3. Fee-bump wrapped envelope rejected as xdr_mismatch
    const innerTx = new Transaction(signUnsignedXdr(unsignedGood, source), NETWORK);
    const feeBump = TransactionBuilder.buildFeeBumpTransaction(
      attacker.publicKey(),
      String(Number(BASE_FEE) * 4),
      innerTx,
      NETWORK
    );
    feeBump.sign(attacker);
    expect(inspectSignedTransaction(feeBump.toXDR(), intent)).toMatchObject({
      ok: false,
      code: "xdr_mismatch",
      field: "envelope",
    });

    // 4. Tampered destination
    const wrongDestXdr = signUnsignedXdr(
      buildDeterministicSettlementPaymentXdr({
        sourcePublicKey: source.publicKey(),
        sourceSequence: "200",
        destination: wrongDest.publicKey(),
        assetCode: "XLM",
        assetIssuer: null,
        amount: "10",
        memoCode: "SAFE-99",
        minTime,
        maxTime,
      }),
      source
    );
    expect(inspectSignedTransaction(wrongDestXdr, intent)).toMatchObject({
      ok: false,
      code: "xdr_mismatch",
      field: "destination",
    });

    // 5. Tampered asset (USDC instead of native XLM)
    const wrongAssetXdr = signUnsignedXdr(
      buildDeterministicSettlementPaymentXdr({
        sourcePublicKey: source.publicKey(),
        sourceSequence: "200",
        destination: destination.publicKey(),
        assetCode: "USDC",
        assetIssuer: issuer.publicKey(),
        amount: "10",
        memoCode: "SAFE-99",
        minTime,
        maxTime,
      }),
      source
    );
    expect(inspectSignedTransaction(wrongAssetXdr, intent)).toMatchObject({
      ok: false,
      code: "xdr_mismatch",
      field: "asset",
    });

    // 6. Tampered amount
    const wrongAmountXdr = signUnsignedXdr(
      buildDeterministicSettlementPaymentXdr({
        sourcePublicKey: source.publicKey(),
        sourceSequence: "200",
        destination: destination.publicKey(),
        assetCode: "XLM",
        assetIssuer: null,
        amount: "10.0000001",
        memoCode: "SAFE-99",
        minTime,
        maxTime,
      }),
      source
    );
    expect(inspectSignedTransaction(wrongAmountXdr, intent)).toMatchObject({
      ok: false,
      code: "xdr_mismatch",
      field: "amount",
    });

    // 7. Expired timebounds
    const pastSec = Math.floor(Date.now() / 1000) - 600;
    const expiredTx = new TransactionBuilder(new Account(source.publicKey(), "200"), {
      fee: String(Number(BASE_FEE) * 2),
      networkPassphrase: NETWORK,
      timebounds: { minTime: pastSec - 60, maxTime: pastSec },
    })
      .addOperation(
        Operation.payment({
          destination: destination.publicKey(),
          asset: Asset.native(),
          amount: "10.0000000",
        })
      )
      .addMemo(Memo.text("MP:SAFE-99"))
      .build();
    expiredTx.sign(source);
    expect(inspectSignedTransaction(expiredTx.toXDR(), intent)).toMatchObject({
      ok: false,
      code: "intent_expired",
      field: "timeBounds",
    });
  });

  it("enforces settlement confirmability status guards", () => {
    expect(isConfirmable("pending")).toBe(true);
    expect(isConfirmable("failed")).toBe(true);
    expect(isConfirmable("confirmed")).toBe(false);
    expect(isConfirmable("completed")).toBe(false);

    expect(() => assertSettlementConfirmable({ status: "pending" })).not.toThrow();
    expect(() => assertSettlementConfirmable({ status: "confirmed" })).toThrow();
    expect(() => assertSettlementConfirmable({ status: "completed" })).toThrow();
  });
});
