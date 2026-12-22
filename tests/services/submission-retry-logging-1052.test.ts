/**
 * Issue #1052 — submission retry logging keeps enough detail to debug a
 * stuck settlement without leaking the raw provider payload or envelope.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  Asset,
  Keypair,
  Operation,
  Transaction,
  TransactionBuilder,
} from "@stellar/stellar-sdk";

const h = vi.hoisted(() => ({
  warn: vi.fn(),
  submit: vi.fn(),
  getTx: vi.fn(),
}));

vi.mock("@stellar/stellar-sdk", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@stellar/stellar-sdk")>();
  class MockHorizonServer {
    submitTransaction = (...args: unknown[]) => h.submit(...args);
    transactions() {
      return { transaction: () => ({ call: () => h.getTx() }) };
    }
  }
  return {
    ...actual,
    Horizon: { ...(actual.Horizon as object), Server: MockHorizonServer as never },
  };
});

vi.mock("../../src/lib/logger", () => ({
  createLogger: () => ({
    warn: h.warn,
    info: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  }),
}));

import { stellar } from "../../src/services/stellar";
import { config } from "../../src/config";

describe("submission retry logging (#1052)", () => {
  beforeEach(() => {
    h.warn.mockReset();
    h.submit.mockReset();
    h.getTx.mockReset();
  });

  it("logs category, HTTP status, hash and backoff for a retried submission", async () => {
    // Use the configured network passphrase so submitSigned parses the envelope.
    const source = Keypair.random();
    const destination = Keypair.random();
    const account = {
      accountId: () => source.publicKey(),
      sequenceNumber: () => "100",
      incrementSequenceNumber: () => {},
    };
    const tx = new TransactionBuilder(account as never, {
      fee: "100",
      networkPassphrase: config.networkPassphrase,
    })
      .addOperation(
        Operation.payment({
          destination: destination.publicKey(),
          asset: Asset.native(),
          amount: "10",
        })
      )
      .setTimeout(300)
      .build();
    tx.sign(source);
    const xdr = tx.toXDR();
    const expectedHash = new Transaction(xdr, config.networkPassphrase).hash().toString("hex");

    // Ledger lookup says "not applied yet", then the second submit succeeds.
    h.getTx.mockRejectedValue({ response: { status: 404 } });
    h.submit
      .mockRejectedValueOnce({ response: { status: 503 } })
      .mockResolvedValueOnce({ hash: expectedHash });

    await expect(stellar.submitSigned(xdr)).resolves.toBe(expectedHash);

    expect(h.warn).toHaveBeenCalled();
    const [fields, message] = h.warn.mock.calls[0] as [Record<string, unknown>, string];
    expect(message).toBe("Retrying transaction submission");
    expect(fields).toMatchObject({
      provider: "horizon",
      operation: "Horizon.submitTransaction",
      attempt: 1,
      nextAttempt: 2,
      hash: expectedHash,
      category: "transient",
      httpStatus: 503,
    });
    expect(typeof fields.delayMs).toBe("number");
    expect(fields).not.toHaveProperty("error");
    expect(JSON.stringify(fields)).not.toContain(xdr);
  });

  it("does not log when the first submission succeeds", async () => {
    const source = Keypair.random();
    const destination = Keypair.random();
    const account = {
      accountId: () => source.publicKey(),
      sequenceNumber: () => "100",
      incrementSequenceNumber: () => {},
    };
    const tx = new TransactionBuilder(account as never, {
      fee: "100",
      networkPassphrase: config.networkPassphrase,
    })
      .addOperation(
        Operation.payment({
          destination: destination.publicKey(),
          asset: Asset.native(),
          amount: "10",
        })
      )
      .setTimeout(300)
      .build();
    tx.sign(source);
    const xdr = tx.toXDR();
    const expectedHash = new Transaction(xdr, config.networkPassphrase).hash().toString("hex");

    h.submit.mockResolvedValueOnce({ hash: expectedHash });

    await expect(stellar.submitSigned(xdr)).resolves.toBe(expectedHash);
    expect(h.warn).not.toHaveBeenCalled();
  });
});
