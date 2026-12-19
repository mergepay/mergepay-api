import { describe, it, expect, vi } from "vitest";
import { submitWithBackoff } from "../../src/services/submit-with-backoff";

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

  it("gives up after the attempt budget with the last error", async () => {
    const error = httpError(503);
    const submit = vi.fn().mockRejectedValue(error);
    const { result } = run(submit, async () => null);

    await expect(result).rejects.toBe(error);
    expect(submit).toHaveBeenCalledTimes(3);
  });
});
