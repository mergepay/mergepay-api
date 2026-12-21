import { describe, it, expect, vi } from "vitest";
import { submitWithBackoff } from "../../src/services/submit-with-backoff";
import { TimeoutError } from "../../src/services/timeout";

const policy = { maxAttempts: 3, initialDelayMs: 100, maxDelayMs: 1_000, jitterRatio: 0 };
const httpError = (status: number) => Object.assign(new Error(`HTTP ${status}`), { response: { status } });

function run(submit: () => Promise<string>, lookup: (hash: string) => Promise<{ successful: boolean } | null>) {
  const delay = vi.fn(async () => {});
  return { delay, result: submitWithBackoff({ hash: "abc", submit, lookup, policy, delay }) };
}

describe("submitWithBackoff (#1130)", () => {
  it("retries transient failures with a doubling delay", async () => {
    const submit = vi
      .fn()
      .mockRejectedValueOnce(httpError(503))
      .mockRejectedValueOnce(httpError(429))
      .mockResolvedValue("abc");
    const { delay, result } = run(submit, async () => null);

    await expect(result).resolves.toBe("abc");
    expect(delay.mock.calls).toEqual([[100], [200]]);
  });

  it("does not resubmit a transaction the ledger already applied", async () => {
    const submit = vi.fn().mockRejectedValue(httpError(504));
    const lookup = vi.fn(async () => ({ successful: true }));
    const { result } = run(submit, lookup);

    await expect(result).resolves.toBe("abc");
    expect(submit).toHaveBeenCalledTimes(1);
    expect(lookup).toHaveBeenCalledWith("abc");
  });

  it.each([
    ["the transaction failed on the ledger", async () => ({ successful: false })],
    [
      "the lookup fails",
      async () => {
        throw new Error("Horizon down");
      },
    ],
  ])("stops retrying when %s", async (_label, lookup) => {
    const error = httpError(503);
    const submit = vi.fn().mockRejectedValue(error);
    const { result } = run(submit, lookup);

    await expect(result).rejects.toBe(error);
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it("never retries a permanent rejection", async () => {
    const error = httpError(400);
    const submit = vi.fn().mockRejectedValue(error);
    const lookup = vi.fn(async () => null);
    const { result } = run(submit, lookup);

    await expect(result).rejects.toBe(error);
    expect(submit).toHaveBeenCalledTimes(1);
    expect(lookup).not.toHaveBeenCalled();
  });

  it.each(["tx_bad_auth", "tx_too_early", "op_no_trust"])(
    "never retries permanent Stellar result code %s and skips the hash lookup",
    async (code) => {
      const error = {
        response: {
          data: { extras: { result_codes: { transaction: code } } },
        },
      };
      const submit = vi.fn().mockRejectedValue(error);
      const lookup = vi.fn(async () => null);
      const { delay, result } = run(submit, lookup);

      await expect(result).rejects.toBe(error);
      expect(submit).toHaveBeenCalledTimes(1);
      expect(lookup).not.toHaveBeenCalled();
      expect(delay).not.toHaveBeenCalled();
    }
  );

  it("gives up after the attempt budget with the last error", async () => {
    const error = httpError(503);
    const submit = vi.fn().mockRejectedValue(error);
    const { result } = run(submit, async () => null);

    await expect(result).rejects.toBe(error);
    expect(submit).toHaveBeenCalledTimes(3);
  });

  it("passes the failed error and its category to onRetry", async () => {
    const transient = httpError(503);
    const timeout = new TimeoutError("Horizon.submitTransaction", 100);
    const submit = vi
      .fn()
      .mockRejectedValueOnce(transient)
      .mockRejectedValueOnce(timeout)
      .mockResolvedValue("abc");
    const onRetry = vi.fn();
    const delay = vi.fn(async () => {});

    await expect(
      submitWithBackoff({ hash: "abc", submit, lookup: async () => null, policy, delay, onRetry })
    ).resolves.toBe("abc");

    expect(onRetry.mock.calls).toEqual([
      [{ attempt: 1, delayMs: 100, category: "transient", error: transient }],
      [{ attempt: 2, delayMs: 200, category: "indeterminate", error: timeout }],
    ]);
  });
});
