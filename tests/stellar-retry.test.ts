/**
 * Issue #1098 — Stellar Horizon transaction submission with exponential backoff
 * and network retry logic.
 *
 * Covers both the reusable retry helper and the real `stellar` submission
 * service with a mocked Horizon client: transient failures are retried with
 * exponential delays, fatal Stellar result codes are never retried, the
 * attempt budget is honored, and failures are logged in a structured form.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  Asset,
  Keypair,
  Operation,
  Transaction,
  TransactionBuilder,
} from "@stellar/stellar-sdk";

const h = vi.hoisted(() => ({
  submit: vi.fn(),
  getTx: vi.fn(),
  warn: vi.fn(),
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

vi.mock("../src/lib/logger", () => ({
  createLogger: () => ({
    warn: h.warn,
    info: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  }),
}));

import { submitWithBackoff } from "../src/services/submit-with-backoff";
import { stellar } from "../src/services/stellar";
import { config } from "../src/config";
import { TimeoutError } from "../src/services/timeout";

const policy = {
  maxAttempts: 3,
  initialDelayMs: 100,
  maxDelayMs: 1_000,
  jitterRatio: 0,
};

const httpError = (status: number) =>
  Object.assign(new Error(`HTTP ${status}`), { response: { status } });

const horizonResultError = (resultCode: string) =>
  Object.assign(new Error("Horizon rejected the transaction"), {
    response: {
      status: 400,
      data: { extras: { result_codes: { transaction: resultCode } } },
    },
  });

function buildSignedEnvelope(): { xdr: string; hash: string } {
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
  return {
    xdr,
    hash: new Transaction(xdr, config.networkPassphrase).hash().toString("hex"),
  };
}

describe("submitWithBackoff retry policy (#1098)", () => {
  it("retries transient network failures with exponential backoff", async () => {
    const delay = vi.fn(async () => {});
    const submit = vi
      .fn()
      .mockRejectedValueOnce(httpError(503))
      .mockRejectedValueOnce(httpError(429))
      .mockResolvedValue("tx-hash");

    const result = await submitWithBackoff({
      hash: "tx-hash",
      submit,
      lookup: async () => null,
      policy,
      delay,
    });

    expect(result).toBe("tx-hash");
    expect(submit).toHaveBeenCalledTimes(3);
    expect(delay.mock.calls).toEqual([[100], [200]]);
  });

  it.each([
    ["tx_bad_auth", "tx_bad_auth"],
    ["tx_insufficient_fee", "tx_insufficient_fee"],
    ["tx_bad_seq", "tx_bad_seq"],
  ])("does not retry fatal Stellar result code %s", async (_label, code) => {
    const delay = vi.fn(async () => {});
    const lookup = vi.fn(async () => null);
    const error = horizonResultError(code);
    const submit = vi.fn().mockRejectedValue(error);

    await expect(
      submitWithBackoff({
        hash: "tx-hash",
        submit,
        lookup,
        policy,
        delay,
      })
    ).rejects.toBe(error);

    expect(submit).toHaveBeenCalledTimes(1);
    expect(delay).not.toHaveBeenCalled();
    expect(lookup).not.toHaveBeenCalled();
  });

  it("stops after the configured attempt budget and propagates the last error", async () => {
    const delay = vi.fn(async () => {});
    const error = httpError(504);
    const submit = vi.fn().mockRejectedValue(error);

    await expect(
      submitWithBackoff({
        hash: "tx-hash",
        submit,
        lookup: async () => null,
        policy,
        delay,
      })
    ).rejects.toBe(error);

    expect(submit).toHaveBeenCalledTimes(3);
    expect(delay).toHaveBeenCalledTimes(2);
  });

  it("retries timeout failures that leave the submission outcome indeterminate", async () => {
    const delay = vi.fn(async () => {});
    const timeout = new TimeoutError("Horizon.submitTransaction", 100);
    const submit = vi
      .fn()
      .mockRejectedValueOnce(timeout)
      .mockResolvedValue("tx-hash");

    await expect(
      submitWithBackoff({
        hash: "tx-hash",
        submit,
        lookup: async () => null,
        policy,
        delay,
      })
    ).resolves.toBe("tx-hash");

    expect(submit).toHaveBeenCalledTimes(2);
    expect(delay).toHaveBeenCalledTimes(1);
  });
});

describe("stellar submission retry integration (#1098)", () => {
  beforeEach(() => {
    h.submit.mockReset();
    h.getTx.mockReset();
    h.warn.mockReset();
  });

  it("retries a transient 503 and returns the confirmed transaction hash", async () => {
    const { xdr, hash } = buildSignedEnvelope();
    h.getTx.mockRejectedValue({ response: { status: 404 } });
    h.submit
      .mockRejectedValueOnce(httpError(503))
      .mockResolvedValueOnce({ hash });

    await expect(stellar.submitSigned(xdr)).resolves.toBe(hash);

    expect(h.submit).toHaveBeenCalledTimes(2);
    expect(h.getTx).toHaveBeenCalledTimes(1);
  });

  it("does not retry a fatal tx_bad_auth and maps it to a 422 STELLAR_AUTH_FAILED error", async () => {
    const { xdr } = buildSignedEnvelope();
    h.submit.mockRejectedValue(horizonResultError("tx_bad_auth"));

    await expect(stellar.submitSigned(xdr)).rejects.toMatchObject({
      statusCode: 422,
      code: "STELLAR_AUTH_FAILED",
    });

    expect(h.submit).toHaveBeenCalledTimes(1);
    expect(h.getTx).not.toHaveBeenCalled();
  });

  it("gives up after max attempts, propagates the error, and logs the submission failure", async () => {
    const { xdr, hash } = buildSignedEnvelope();
    h.getTx.mockRejectedValue({ response: { status: 404 } });
    h.submit.mockRejectedValue(httpError(503));

    await expect(stellar.submitSigned(xdr)).rejects.toMatchObject({
      statusCode: 502,
      code: "UPSTREAM_ERROR",
    });

    expect(h.submit).toHaveBeenCalledTimes(config.UPSTREAM_RETRY_MAX_ATTEMPTS);
    expect(h.warn).toHaveBeenCalled();
    const failedCalls = h.warn.mock.calls.filter(
      ([, message]) => message === "Horizon call failed"
    );
    expect(failedCalls.length).toBeGreaterThan(0);
    const [fields] = failedCalls[failedCalls.length - 1] as [
      Record<string, unknown>,
      string,
    ];
    expect(fields).toMatchObject({
      provider: "horizon",
      operation: "Horizon.submitTransaction",
    });
    expect(JSON.stringify(fields)).not.toContain(xdr);
    expect(JSON.stringify(fields)).not.toContain(hash);
  });
});
