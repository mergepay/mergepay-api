/**
 * Transaction submission with exponential backoff (#1130).
 *
 * A failed `submitTransaction` does not prove the payment failed: Horizon may
 * have applied it and lost the response. So before every retry the envelope is
 * looked up by its deterministic hash, and only the identical signed envelope
 * is ever sent again. Its sequence number can be consumed once, which rules out
 * a second payment.
 *
 *  - permanent rejection (4xx, `tx_*`/`op_*`): thrown at once, no retry
 *  - hash found and successful: resolves as a success
 *  - hash found but failed, or the lookup itself fails: stop retrying and throw
 *    the submission error, leaving recovery to the reconciliation worker
 */
import {
  classifyHorizonError,
  isRetrySuccess,
  withHorizonRetry,
  type HorizonErrorCategory,
  type HorizonRetryPolicy,
} from "./horizon-retry";

/** What a caller needs to log one gated submission retry. */
export interface SubmitRetryInfo {
  /** Attempt that just failed (1-based). */
  attempt: number;
  /** Backoff before the next attempt, in milliseconds. */
  delayMs: number;
  /** How the failure was classified: transient or indeterminate. */
  category: HorizonErrorCategory;
  /** The error that caused the retry; callers sanitize before logging. */
  error: unknown;
}

export interface SubmitWithBackoffOptions {
  /** Hex hash the envelope submits under. */
  hash: string;
  /** One submission attempt of the signed envelope. */
  submit: () => Promise<string>;
  /** Resolves `null` while the transaction is not on the ledger. */
  lookup: (hash: string) => Promise<{ successful: boolean } | null>;
  policy: HorizonRetryPolicy;
  onRetry?: (info: SubmitRetryInfo) => void;
  delay?: (ms: number) => Promise<void>;
}

export async function submitWithBackoff(options: SubmitWithBackoffOptions): Promise<string> {
  const { hash, submit, lookup, policy, onRetry, delay } = options;
  let alreadyApplied = false;

  const outcome = await withHorizonRetry(submit, {
    policy,
    delay,
    classify: classifyHorizonError,
    beforeRetry: async () => {
      let found: { successful: boolean } | null;
      try {
        found = await lookup(hash);
      } catch {
        return false;
      }
      if (!found) return true;
      alreadyApplied = found.successful;
      return false;
    },
    onRetry: (error, attempt, delayMs) =>
      onRetry?.({
        attempt,
        delayMs,
        category: classifyHorizonError(error),
        error,
      }),
  });

  if (isRetrySuccess(outcome)) return outcome.value;
  if (alreadyApplied) return hash;
  throw outcome.lastError;
}
