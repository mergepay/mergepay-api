/**
 * Stellar service — all Horizon I/O and transaction construction lives here so
 * tests can mock a single module. Mergepay only ever builds UNSIGNED envelopes;
 * the user's wallet signs, then we submit the signed XDR.
 *
 * Every external Horizon call has a bounded timeout. Timeout and transport
 * errors are classified so callers (API routes, worker) can distinguish them
 * from business-logic errors.
 */

import {
  Account,
  Asset,
  BASE_FEE,
  FeeBumpTransaction,
  Horizon,
  Keypair,
  Memo,
  Networks,
  Operation,
  StrKey,
  Transaction,
  TransactionBuilder,
} from "@stellar/stellar-sdk";
import { config } from "../config";
import { AppError, Errors } from "../errors";
import { ProviderError } from "../lib/provider-error";
import { extractHorizonResultCodes } from "./horizon-errors";
import { createLogger } from "../lib/logger";
import { validateAssetSpec, assetConfigToSpec } from "./assets";
import { submitWithBackoff } from "./submit-with-backoff";
import { withTimeout, toProviderError } from "./timeout";
import {
  defaultReadPolicy,
  logRetryAttempt,
  upstreamStatusOf,
  withRetry,
  type RetryPolicy,
} from "./retry";
import {
  INTENT_VALIDITY_SECONDS,
  assertTimeBoundsMatchIntent,
  readTimeBounds,
} from "../lib/time-bounds";
import { assertPaymentBuildParams } from "../validations/transaction-build";

const horizonClients = new Map<string, Horizon.Server>();
let _servers: Horizon.Server[] | null = null;
let activeServer = 0;
const failedUntil = new Map<number, number>();
const log = createLogger({ name: "stellar" });

/**
 * Return the process-wide Horizon client for `url`, constructing it on first
 * use. All Horizon I/O in the service layer shares this helper so endpoint
 * failover, fee reads, and transaction verification reuse one client per URL
 * instead of each maintaining its own constructor and connection pool.
 */
export function getHorizonClient(url: string): Horizon.Server {
  let client = horizonClients.get(url);
  if (!client) {
    client = new Horizon.Server(url);
    horizonClients.set(url, client);
  }
  return client;
}

function servers(): Horizon.Server[] {
  if (!_servers) _servers = config.HORIZON_ENDPOINTS.map((url) => getHorizonClient(url));
  return _servers;
}
function server(): Horizon.Server {
  const now = Date.now();
  const available = servers().map((_, i) => i).filter((i) => (failedUntil.get(i) ?? 0) <= now);
  activeServer = available.find((i) => i === activeServer) ?? available[0] ?? activeServer;
  return servers()[activeServer];
}
/**
 * The slice of a Horizon/axios failure this module reads. Declared explicitly
 * so error handling never depends on an `any` cast: provider errors are
 * untrusted values, and every field access below goes through this shape.
 */
interface HorizonFailureShape {
  name?: string;
  message?: string;
  response?: {
    status?: number;
    data?: {
      extras?: { result_codes?: unknown };
      result_codes?: unknown;
    };
  };
}

function asHorizonFailure(error: unknown): HorizonFailureShape {
  return error !== null && typeof error === "object"
    ? (error as HorizonFailureShape)
    : {};
}

function isRetryableHorizonError(error: unknown): boolean {
  const status = asHorizonFailure(error).response?.status;
  return status === undefined || status === 408 || status === 429 || status >= 500;
}
/**
 * Run a Horizon operation against the currently preferred endpoint, rotating
 * to the next configured endpoint when the failure looks transient.
 *
 * A failed endpoint is quarantined for 30s so a single outage does not cost
 * every call in flight one round trip, and each endpoint is tried at most once
 * per call. Non-retryable failures (4xx validation, rejected transaction) are
 * re-thrown immediately — rotating endpoints cannot fix a bad request.
 *
 * @param operation - Receives the selected `Horizon.Server` and performs the
 *   call. Invoked once per attempt, at most `HORIZON_ENDPOINTS.length` times.
 * @returns Whatever `operation` resolves to from the first attempt that
 *   succeeds.
 * @throws The last error encountered once every endpoint has been tried, or
 *   immediately for a non-retryable (non-408/429/5xx) Horizon error. Callers
 *   see the raw SDK error — the wrapping into `ProviderError`/`AppError`
 *   happens in the helpers below, not here.
 */
export async function withHorizonFailover<T>(operation: (horizon: Horizon.Server) => Promise<T>): Promise<T> {
  const tried = new Set<number>();
  let lastError: unknown;
  for (let attempt = 0; attempt < servers().length; attempt++) {
    const index = activeServer;
    tried.add(index);
    try {
      return await operation(server());
    } catch (error) {
      lastError = error;
      if (!isRetryableHorizonError(error)) throw error;
      failedUntil.set(index, Date.now() + 30_000);
      const next = servers().findIndex((_, i) => !tried.has(i) && (failedUntil.get(i) ?? 0) <= Date.now());
      if (next < 0) break;
      activeServer = next;
      log.warn({ provider: "horizon", fromEndpoint: index, toEndpoint: next }, "Horizon endpoint failed; rotating to next endpoint");
    }
  }
  throw lastError;
}

/**
 * Operational logger for Horizon failures. Only safe fields are logged — the
 * operation label, normalized failure category, and provider result codes.
 * Raw error objects, response bodies, and signed envelopes never reach here.
 */
function logHorizonFailure(
  operation: string,
  category: string,
  resultCodes: string | null
): void {
  log.warn(
    { provider: "horizon", operation, category, resultCodes },
    "Horizon call failed"
  );
}

/**
 * Translate anything a Horizon *submission* threw into the API's typed error
 * and write one safe log line for it (#1057).
 *
 * This is the single mapping point for every on-chain submission in this
 * module — plain payments, multisig payments, and the treasury signature
 * collector all pass their failure through here, so `stellar` result codes
 * (`tx_bad_seq`, `op_underfunded`, …) reach the client with the same stable
 * code, status and hint regardless of which flow submitted the envelope, and
 * an operational log entry exists for every failed attempt.
 *
 * Only the operation label, the normalized category, and allow-listed result
 * codes are logged; the raw provider error and envelope bytes never are.
 *
 * @param error - Whatever the SDK rejected with (or a `TimeoutError` /
 *   `TransportError` from `withTimeout`).
 * @param operation - Horizon operation label used in the error and log.
 * @returns The `AppError` the caller should throw.
 */
function submissionFailure(error: unknown, operation: string): AppError {
  const converted = toProviderError(error, {
    provider: "horizon",
    operation,
    fallbackMessage: "Stellar rejected the transaction",
  });
  const category =
    converted instanceof ProviderError ? converted.category : "rejected";
  const resultCodes = extractHorizonResultCodes(error);
  logHorizonFailure(
    operation,
    category,
    resultCodes.length > 0 ? resultCodes.join(",") : null
  );
  return converted;
}

/**
 * Structured sink for retry telemetry. This module has no request context to
 * borrow a Fastify logger from — it is called from routes and from the worker
 * alike — so attempt metadata goes to the same console channel as the upstream
 * errors above. It carries the operation and attempt number and nothing from
 * the upstream's response body.
 */
const retryLog = {
  warn(entry: object, message: string): void {
    console.warn(`[stellar] ${message}`, JSON.stringify(entry));
  },
};

/**
 * Retry policy for Horizon *reads* (`loadAccount`, `getTransaction`).
 *
 * The shared read policy (UPSTREAM_RETRY_* — attempts, exponential backoff,
 * jitter) plus 429: a Horizon read is a pure GET, so repeating it after the
 * limiter's window cannot duplicate anything, and a brief throttle during a
 * burst should not fail the request outright. Disable with
 * HORIZON_RETRY_ON_RATE_LIMIT=false.
 *
 * Submissions do not use this: a submitTransaction may only be repeated after
 * the hash lookup in `submit-with-backoff.ts` shows it has not applied.
 */
function horizonReadPolicy(): RetryPolicy {
  return { ...defaultReadPolicy(), retryRateLimited: config.HORIZON_RETRY_ON_RATE_LIMIT };
}

/**
 * Horizon's 404, which the read helpers translate into a domain answer
 * ("unfunded account", "transaction not visible yet") rather than an error.
 * Recognized before retry policy runs so a legitimate absence never consumes
 * the attempt budget.
 */
function isNotFound(error: unknown): boolean {
  const candidate = asHorizonFailure(error);
  return candidate.response?.status === 404 || candidate.name === "NotFoundError";
}

/**
 * Whether a value is a well-formed ed25519 Stellar account address (G...).
 *
 * Exported so route handlers validate account-shaped input through this
 * service instead of importing the SDK themselves, which keeps every Stellar
 * concern mockable behind one module (issue #845).
 */
export function isValidPublicKey(value: string): boolean {
  return StrKey.isValidEd25519PublicKey(value);
}

/**
 * The asset a payment moves, in the app's own shape. `issuer` omitted (or
 * `null`) means native XLM; otherwise it is the issuing account's public key.
 * Validated by `validateAssetSpec` before any SDK object is built.
 */
export interface AssetSpec {
  code: string;
  issuer?: string | null;
}

/**
 * Convert an `AssetSpec` into a Stellar SDK `Asset`, validating it is a
 * supported asset first.
 *
 * @param spec - `{ code, issuer? }`. A `null`/undefined issuer yields the
 *   native XLM asset; otherwise an issued asset requiring a valid issuer key.
 * @returns The corresponding `Asset` (native or issued).
 * @throws {AppError} when the asset code/issuer combination is unsupported.
 */
export function toAsset(spec: AssetSpec): Asset {
  // Validate the asset is supported before constructing the SDK object.
  const config = validateAssetSpec(spec);
  if (config.type === "native") return Asset.native();
  return new Asset(config.code, config.issuer!);
}

/**
 * Build the 28-byte-bounded text memo Mergepay stamps on every outgoing
 * payment transaction (prefixed with `MP:`), truncating if necessary.
 *
 * @param code - The raw memo code (e.g. an expense or settlement reference).
 * @returns A memo string no longer than Stellar's 28-byte text-memo limit.
 */
export function memoText(code: string): string {
  // Keep within Stellar's 28-byte text memo limit.
  const text = `MP:${code}`;
  return text.length > 28 ? text.slice(0, 28) : text;
}

/**
 * A point-in-time view of a Stellar account as Horizon reports it, in the
 * app's own field names. Every field is always present: an unfunded account
 * is returned with `exists: false`, `sequence: "0"`, and empty collections
 * rather than being reported as an error.
 */
export interface AccountSnapshot {
  exists: boolean;
  sequence: string;
  balances: { assetCode: string; assetIssuer: string | null; balance: string }[];
  signers: { key: string; weight: number }[];
  thresholds: { low: number; med: number; high: number };
}

/**
 * A server-issued payment intent. `PaymentExpectation` (below) is the same
 * shape plus the optional expiry and resource name used when validating a
 * signed envelope against it.
 */
export type PaymentIntent = Pick<
  PaymentExpectation,
  "sourcePublicKey" | "destination" | "asset" | "amount" | "memoCode"
>;

/**
 * Who may authorize a treasury payment and how many of them must sign.
 * Enforced by {@link verifyMultisig} before any envelope reaches Horizon.
 */
export interface MultisigRequirement {
  /** Public keys of the accounts authorized to sign for this treasury. */
  signers: string[];
  /** Minimum number of distinct authorized signers required. */
  threshold: number;
}

export const stellar = {
  /**
   * Load an account from Horizon. Returns `exists: false` for unfunded accounts
   * (HTTP 404) rather than throwing.
   *
   * @param publicKey - The Stellar account's public key (G...) to load.
   * @returns An `AccountSnapshot` describing the account's sequence, balances,
   *   signers and thresholds. When the account is unfunded, `exists` is `false`
   *   and the remaining fields are zero/empty defaults.
   * @throws {AppError} for any non-404 Horizon failure once the read's bounded
   *   retries are spent, normalized to a `ProviderError` carrying a category of
   *   `timeout`, `transport`, `rate_limited`, or `unavailable`. Only the
   *   operation label and safe identifiers survive — Horizon's response body
   *   never reaches the caller. A 404 is a legitimate "not funded" answer, not
   *   a failure.
   */
  async loadAccount(publicKey: string): Promise<AccountSnapshot> {
    try {
      const acct = await withRetry(
        {
          operation: "Horizon.loadAccount",
          timeoutMs: config.HORIZON_ACCOUNT_TIMEOUT_MS,
          policy: horizonReadPolicy(),
          isExpected: isNotFound,
          onAttemptFailed: (entry) => logRetryAttempt(retryLog, entry),
        },
        async () => {
          // Horizon.Server.loadAccount doesn't accept AbortSignal directly,
          // but the wrapper still fires and rejects the promise on timeout.
          return withHorizonFailover((horizon) => horizon.loadAccount(publicKey));
        }
      );
      return {
        exists: true,
        sequence: acct.sequenceNumber(),
        balances: acct.balances.map((balance) => {
          if (balance.asset_type === "native") {
            return { assetCode: "XLM", assetIssuer: null, balance: balance.balance };
          }
          if ("asset_code" in balance) {
            return {
              assetCode: balance.asset_code,
              assetIssuer: balance.asset_issuer,
              balance: balance.balance,
            };
          }
          // Liquidity-pool shares carry no asset code; the asset type is the
          // only stable identifier the snapshot can report for them.
          return { assetCode: balance.asset_type, assetIssuer: null, balance: balance.balance };
        }),
        signers: acct.signers.map((signer) => ({ key: signer.key, weight: signer.weight })),
        thresholds: {
          low: acct.thresholds.low_threshold,
          med: acct.thresholds.med_threshold,
          high: acct.thresholds.high_threshold,
        },
      };
    } catch (error: unknown) {
      if (isNotFound(error)) {
        return {
          exists: false,
          sequence: "0",
          balances: [],
          signers: [],
          thresholds: { low: 0, med: 0, high: 0 },
        };
      }
      const converted = toProviderError(error, {
        provider: "horizon",
        operation: "Horizon.loadAccount",
        fallbackMessage: "Stellar account lookup failed",
      });
      if (converted instanceof ProviderError) {
        logHorizonFailure(converted.operation, converted.category, converted.detail?.join(",") ?? null);
      }
      throw converted;
    }
  },

  /**
   * Build an unsigned single-payment transaction.
   * Caller provides the source account's current sequence (loaded separately).
   *
   * @param params - `{ sourcePublicKey, sourceSequence, destination, asset, amount,
   *   memoCode, validitySeconds? }`. `asset` is an `AssetSpec` (`{ code, issuer? }`);
   * `amount` is a string of decimal stroops-precision units; `validitySeconds`
   * defaults to the shared intent window when omitted.
   * @returns The base64-encoded unsigned transaction XDR. The caller (or the
   *   user's wallet) signs this before submission; Mergepay never signs or holds
   *   the private key.
   */
  buildPayment(params: {
    sourcePublicKey: string;
    sourceSequence: string;
    destination: string;
    asset: AssetSpec;
    amount: string;
    memoCode: string;
    /**
     * Seconds the built envelope stays valid. Defaults to the shared intent
     * window so the transaction's own `maxTime` and the intent expiry the
     * caller records describe the same deadline. Callers pass the value they
     * persisted, never a client-supplied one.
     */
    validitySeconds?: number;
    feeStroops?: number | string;
  }): string {
    // Validate every input before constructing anything (#880, #1126)
    assertPaymentBuildParams({ ...params, assetIssuer: params.asset?.issuer });

    const networkPassphrase = config.networkPassphrase || Networks.TESTNET;
    const source = new Account(params.sourcePublicKey, params.sourceSequence);
    const fee = params.feeStroops
      ? String(params.feeStroops)
      : String(Number(BASE_FEE) * 2);

    const tx = new TransactionBuilder(source, {
      fee,
      networkPassphrase,
    })
      .addOperation(
        Operation.payment({
          destination: params.destination,
          asset: toAsset(params.asset),
          amount: params.amount,
        })
      )
      .addMemo(Memo.text(memoText(params.memoCode)))
      // An unbounded envelope could be submitted indefinitely, so the timeout
      // is what puts the intent's deadline on-chain: past it, Horizon itself
      // rejects the transaction as tx_too_late.
      .setTimeout(params.validitySeconds ?? INTENT_VALIDITY_SECONDS)
      .build();
    return tx.toXDR();
  },

  /**
   * Validate a signed payment XDR matches an expected intent, then submit it.
   * Throws AppError on mismatch or Horizon failure. Returns the tx hash.
   *
   * @param signedXdr - The wallet-signed, base64 transaction envelope.
   * @param expected - The server-issued `PaymentExpectation` the envelope must
   *   match (source, destination, asset, amount, memo, optional expiry).
   * @returns The submitted transaction's hex hash on success.
   * @throws {AppError} `bad_request` for a malformed or intent-mismatched XDR,
   *   `upstream` if Stellar rejects the transaction.
   */
  async submitPayment(signedXdr: string, expected: PaymentExpectation): Promise<string> {
    const tx = parseSignedPaymentXdr(signedXdr, "Malformed transaction envelope");
    validatePaymentTx(tx, expected);
    return submitToHorizon(tx);
  },

  /**
   * Same as `submitPayment`, but additionally requires the envelope to carry
   * signatures from at least `threshold` distinct accounts in
   * `multisig.signers`. Every signature on the envelope must be attributable
   * to a configured signer — an envelope carrying any signature outside that
   * set is rejected outright rather than having the extra signature ignored.
   * All checks happen before any Horizon submission is attempted.
   *
   * @param signedXdr - The wallet-signed, base64 transaction envelope.
   * @param expected - The server-issued intent (source, destination, asset, amount,
   *   memo, optional expiry and resource name). `skipSourceSignatureCheck` is
   *   implied here, since shared multisig accounts never sign with their own key.
   * @param requirement - `{ signers, threshold }`: the authorized co-signer public
   *   keys and the minimum distinct signers required.
   * @returns The submitted transaction's hex hash on success.
   * @throws {AppError} `bad_request`/`unauthorized` for intent or multisig mismatch;
   *   `upstream`/`TimeoutError`/`TransportError` for submission failure (the latter
   *   two are re-thrown unmapped so reconciliation can distinguish "unknown outcome"
   *   from "Horizon rejected it").
   */
  async submitMultisigPayment(
    signedXdr: string,
    expected: {
      sourcePublicKey: string;
      destination: string;
      asset: AssetSpec;
      amount: string;
      memoCode: string;
      /**
       * The intent's recorded expiry. When present, the envelope's own time
       * bounds are validated against it and an expired intent is rejected
       * *before* anything is sent to Horizon.
       */
      expiresAt?: Date | null;
      /** Names the resource in the expiration error, e.g. "settlement". */
      resource?: string;
    },
    requirement: MultisigRequirement
  ): Promise<string> {
    const { tx } = validateSignedXdr(signedXdr, {
      ...expected,
      skipSourceSignatureCheck: true,
    });
    verifyMultisig(tx, requirement);
    // Deliberately a single attempt here, unlike submitSigned/submitToHorizon
    // below, which retry transient submission failures (#305, #1130). A timeout on a
    // submission leaves the outcome genuinely unknown — Horizon may have
    // applied the transaction and lost the response — and this is the treasury
    // path, where the caller already holds the envelope hash. Recovery
    // therefore belongs to the worker, which checks that deterministic hash
    // (stellar.hashOf) against Horizon before deciding whether anything still
    // needs submitting, rather than resubmitting blind.
    //
    // TimeoutError and TransportError are re-thrown unmapped below precisely so
    // that reconciliation can tell "unknown outcome" from "Horizon rejected it".
    try {
      const res = await withTimeout(
        "Horizon.submitTransaction",
        config.HORIZON_SUBMIT_TIMEOUT_MS,
        async (signal) => {
          // Horizon.Server.submitTransaction doesn't accept AbortSignal directly,
          // but we wrap it so timeout still fires and rejects the promise.
          return withHorizonFailover((horizon) => horizon.submitTransaction(tx));
        }
      );
      return res.hash;
    } catch (e: unknown) {
      // Normalize everything into a categorized ProviderError: timeouts stay
      // indeterminate, transports transient, and Horizon result codes a
      // permanent rejection — the worker's retry decision reads the category.
      throw submissionFailure(e, "Horizon.submitTransaction");
    }
  },

  /**
   * Submit a fully-signed envelope without a content-level matching check.
   * Used by the multisig proposal flow, which has already verified each
   * signer against the proposal's stored transaction hash.
   *
   * @param signedXdr - A fully-signed, base64 transaction envelope.
   * @returns The submitted transaction's hex hash on success.
   * @throws {AppError} `upstream` if Stellar rejects the transaction (with the
   *   Horizon result codes included in the message when available).
   */
  async submitSigned(signedXdr: string): Promise<string> {
    const tx = new Transaction(signedXdr, config.networkPassphrase);
    try {
      return await submitEnvelope(tx);
    } catch (e: unknown) {
      // Normalize into a categorized ProviderError exactly like the worker's
      // submission path: Horizon result codes become a permanent rejection
      // carrying only the safe code identifiers.
      throw submissionFailure(e, "Horizon.submitTransaction");
    }
  },

  /**
   * Look up a transaction by hash. Returns null if not yet visible.
   *
   * @param hash - The hex transaction hash to look up on Horizon.
   * @returns `{ successful: boolean }` when the transaction is found, or `null`
   *   if it has not yet reached Horizon (a 404 is treated as "not visible yet",
   *   not an error).
   * @throws {AppError} `upstream` once the read's bounded retries are spent on
   *   a non-404 Horizon failure (timeout, transport, rate limit, 5xx). Callers
   *   distinguish "not visible yet" (`null`) from "Horizon could not answer"
   *   (throw) — the latter says nothing about whether the transaction applied.
   */
  async getTransaction(
    hash: string
  ): Promise<{ successful: boolean } | null> {
    try {
      const tx = await withRetry(
        {
          operation: "Horizon.getTransaction",
          timeoutMs: config.HORIZON_STATUS_TIMEOUT_MS,
          policy: horizonReadPolicy(),
          isExpected: isNotFound,
          onAttemptFailed: (entry) => logRetryAttempt(retryLog, entry),
        },
        async () => {
          return withHorizonFailover((horizon) =>
            horizon.transactions().transaction(hash).call()
          );
        }
      );
      return { successful: tx.successful };
    } catch (error: unknown) {
      if (asHorizonFailure(error).response?.status === 404) return null;
      throw error;
    }
  },

  /**
   * Compute the hash a signed XDR will submit under, without submitting it.
   * Used to check Horizon for an already-applied transaction when a prior
   * submission attempt's response was lost (network timeout, worker crash)
   * — the hash is deterministic from the envelope, so it's known before we
   * ever call Horizon again.
   *
   * @param signedXdr - A base64 (signed or unsigned) transaction envelope.
   * @returns The transaction's hex hash for the configured network passphrase.
   */
  hashOf(signedXdr: string): string {
    return new Transaction(signedXdr, config.networkPassphrase).hash().toString("hex");
  },
};

/**
 * Parse an envelope against **our** network passphrase, rejecting malformed
 * input and fee-bump wrappers as client errors.
 *
 * A fee-bump envelope wraps someone else's transaction and pays for it with a
 * different source account. Nothing in this API builds one, so accepting one
 * would mean submitting a transaction whose outer envelope we never authored.
 *
 * @param signedXdr - The base64 envelope to parse.
 * @param malformedMessage - Error message used when parsing fails.
 * @returns The parsed `Transaction`.
 * @throws {AppError} `bad_request` (`xdr_malformed`) for unparseable input or
 *   `xdr_mismatch` for fee-bump envelopes.
 */
export function parseSignedPaymentXdr(
  signedXdr: string,
  malformedMessage = "Signed transaction could not be parsed"
): Transaction {
  let parsed: Transaction | FeeBumpTransaction;
  try {
    parsed = TransactionBuilder.fromXDR(signedXdr, config.networkPassphrase);
  } catch {
    throw Errors.badRequest("xdr_malformed", malformedMessage);
  }

  if (parsed instanceof FeeBumpTransaction) {
    throw Errors.badRequest(
      "xdr_mismatch",
      "Fee-bump transaction envelopes are not accepted"
    );
  }

  return parsed;
}

/**
 * Submit a signed envelope, retrying transient failures with exponential
 * backoff. See {@link submitWithBackoff} for why a retry cannot pay twice.
 */
function submitEnvelope(tx: Transaction): Promise<string> {
  const hash = tx.hash().toString("hex");
  return submitWithBackoff({
    hash,
    submit: async () => {
      const res = await withTimeout(
        "Horizon.submitTransaction",
        config.HORIZON_SUBMIT_TIMEOUT_MS,
        async () => withHorizonFailover((horizon) => horizon.submitTransaction(tx))
      );
      return res.hash;
    },
    lookup: (txHash) => stellar.getTransaction(txHash),
    policy: defaultReadPolicy(),
    onRetry: (info) => {
      // Log enough to correlate and classify a stuck submission without ever
      // writing the raw provider response or envelope bytes: only the safe
      // category, HTTP status, and allow-listed Stellar result codes.
      const status = upstreamStatusOf(info.error);
      const resultCodes = extractHorizonResultCodes(info.error);
      log.warn(
        {
          provider: "horizon",
          operation: "Horizon.submitTransaction",
          attempt: info.attempt,
          nextAttempt: info.attempt + 1,
          delayMs: info.delayMs,
          hash,
          category: info.category,
          ...(status !== null ? { httpStatus: status } : {}),
          ...(resultCodes.length > 0 ? { resultCodes: resultCodes.join(",") } : {}),
        },
        "Retrying transaction submission"
      );
    },
  });
}

async function submitToHorizon(tx: Transaction): Promise<string> {
  try {
    return await submitEnvelope(tx);
  } catch (e: unknown) {
    // Route every Horizon rejection through the shared mapping (#810/#1057) so
    // the failure carries a stable API code, a ledger-appropriate status, an
    // actionable hint, and one log entry. Only validated result-code tokens
    // survive; the raw SDK error and its response payload never reach the client.
    throw submissionFailure(e, "Horizon.submitTransaction");
  }
}

/**
 * Verify the envelope carries valid signatures from at least `threshold`
 * distinct accounts in `signers`, and no signature from outside that set.
 * Independent of Horizon — this is enforced before any network submission.
 *
 * @param tx - The parsed, signed `Transaction` to verify.
 * @param requirement - `{ signers, threshold }`: authorized public keys and the
 *   minimum distinct signers required.
 * @throws {AppError} `treasury_misconfigured` when no signers are configured,
 *   `unauthorized` for missing or unauthorized signatures.
 */
export function verifyMultisig(tx: Transaction, requirement: MultisigRequirement): void {
  if (requirement.signers.length === 0) {
    throw Errors.badRequest(
      "treasury_misconfigured",
      "No signers are configured for this treasury account"
    );
  }
  if (tx.signatures.length === 0) {
    throw Errors.unauthorized("Transaction has no signatures");
  }

  const txHash = tx.hash();
  const matchedSigners = new Set<string>();

  for (const decorated of tx.signatures) {
    const signature = decorated.signature();
    const matched = requirement.signers.find((signer) => {
      try {
        return Keypair.fromPublicKey(signer).verify(txHash, signature);
      } catch {
        return false;
      }
    });
    if (!matched) {
      throw Errors.unauthorized(
        "Transaction contains a signature from an unauthorized signer"
      );
    }
    matchedSigners.add(matched);
  }

  if (matchedSigners.size < requirement.threshold) {
    throw Errors.unauthorized(
      `At least ${requirement.threshold} authorized signer(s) must sign this transaction`
    );
  }
}

/**
 * Parse, authenticate, and intent-check a signed payment XDR before it's
 * ever handed to Horizon. This is the single choke point every settlement
 * and treasury confirmation submission goes through:
 *
 *  1. malformed XDRs fail to parse and are rejected outright
 *  2. expired time bounds are rejected without a network round-trip
 *  3. the transaction must carry a signature that verifies against its own
 *     source account for *our* configured network passphrase — this is what
 *     catches unsigned transactions and transactions signed for the wrong
 *     network (a signature made against a different passphrase produces a
 *     different hash and will not verify here)
 *  4. the transaction's source/destination/asset/amount/memo/operation shape
 *     must match the server-issued payment intent (see validatePaymentTx)
 *
 * Never touches private key material — only verifies signatures already
 * present on the envelope.
 *
 * @param signedXdr - The wallet-signed, base64 transaction envelope.
 * @param expected - The server-issued `PaymentExpectation` the envelope must match.
 * @returns The parsed, validated `Transaction`.
 * @throws {AppError} `bad_request` for malformed, expired, unsigned, or
 *   intent-mismatched XDR.
 */
export function verifySignedPaymentXdr(
  signedXdr: string,
  expected: PaymentExpectation
): Transaction {
  const tx = parseSignedPaymentXdr(signedXdr);

  assertTimeBoundsValid(tx, expected.expiresAt, expected.resource);

  if (!hasValidSourceSignature(tx)) {
    throw Errors.badRequest(
      "xdr_unsigned",
      "Transaction is not validly signed by its source account for the configured network"
    );
  }

  assertMatchesIntent(tx, expected);
  return tx;
}

/**
 * True only if at least one signature on the envelope verifies against
 * `publicKey`, over the transaction hash — which is computed from bytes that
 * include the network passphrase, so a signature produced for another network
 * fails here too. An unsigned envelope, and a `publicKey` that is not a valid
 * ed25519 account, both answer false rather than throwing: the caller's job is
 * to reject, and an unparseable key is not a signature it can accept.
 *
 * Exported because this is the only signature check in the codebase — the
 * submission paths, the multisig collector, and the non-throwing inspector in
 * src/services/xdr-inspection.ts all route through it.
 */
export function verifySourceSignature(tx: Transaction, publicKey: string): boolean {
  if (!tx.signatures || tx.signatures.length === 0) return false;
  let keypair: Keypair;
  try {
    keypair = Keypair.fromPublicKey(publicKey);
  } catch {
    return false;
  }
  const hash = tx.hash();
  return tx.signatures.some((sig) => {
    try {
      return keypair.verify(hash, sig.signature());
    } catch {
      return false;
    }
  });
}

/**
 * {@link verifySourceSignature} against the envelope's *own* declared source,
 * for the paths that check authorship before they know which account the
 * intent names.
 */
function hasValidSourceSignature(tx: Transaction): boolean {
  return verifySourceSignature(tx, tx.source);
}

/**
 * What a signed envelope must match to be the payment this API authorized.
 * Every field a wallet could alter between XDR creation and submission is
 * named here; anything absent from an intent is not checked, so callers pass
 * the whole intent, never a subset.
 */
export interface PaymentExpectation {
  sourcePublicKey: string;
  destination: string;
  asset: AssetSpec;
  amount: string;
  memoCode: string;
  /**
   * The envelope's **own** sequence number, as `tx.sequence` reports it.
   *
   * Note the off-by-one against `stellar.buildPayment`, whose `sourceSequence`
   * argument is the *account* sequence Horizon reported: a transaction built
   * from account sequence `n` carries sequence `n + 1`. An intent that records
   * the account sequence must add one before putting it here, or the check
   * below rejects every envelope it was built for. Left unset — as every
   * caller leaves it today, there being no persisted column — the sequence is
   * not checked.
   */
  sourceSequence?: string;
  /** Maximum fee per operation accepted for this intent. */
  maxFeeStroops?: number;
  /** Recorded intent expiry; when present, the envelope's bounds must agree. */
  expiresAt?: Date | null;
  /** Names the resource in the expiration error, e.g. "settlement". */
  resource?: string;
  /**
   * Skip the "source account itself signed" check. Set this for multisig
   * accounts, where the source is a shared account that never signs with
   * its own key — `verifyMultisig` checks authorization instead, against
   * the account's actual configured co-signers and threshold.
   */
  skipSourceSignatureCheck?: boolean;
}

/**
 * Lower bound for an acceptable fee: the network's own minimum per operation.
 * Below it the transaction cannot be included at all.
 *
 * Exported because the treasury signature collector applies the same band to
 * envelopes it never built itself (see `assertTreasuryEnvelopePolicy` in
 * src/services/treasury-stellar.ts) and must not invent a second, drifting
 * copy of the numbers.
 */
export const MIN_FEE_STROOPS_PER_OP = Number(BASE_FEE);

/**
 * Upper bound: the fee this API builds into its envelopes. A wallet may return
 * a *cheaper* transaction, but never a more expensive one — an inflated fee is
 * money leaving the user's account beyond what they agreed to.
 */
export const MAX_FEE_STROOPS_PER_OP = Number(BASE_FEE) * 2;

/**
 * Validate a transaction's own validity window.
 *
 * Three distinct failures, each with its own meaning: an envelope with no
 * expiry (submittable forever), one valid longer than the intent it was built
 * for, and one that has already lapsed. An intent-less call still rejects the
 * first and the third.
 *
 * @param tx - The parsed envelope whose `timeBounds` are checked.
 * @param expiresAt - The intent's recorded expiry. `null`/undefined means the
 *   intent recorded no expiry, so the envelope must not impose one either.
 * @param resource - Name used in the expiration error, e.g. `"settlement"`.
 * @returns `void` — resolves when the envelope's window is acceptable.
 * @throws {AppError} `bad_request` when the envelope has no expiry, outlives
 *   the intent, or has already lapsed.
 */
export function assertTimeBoundsValid(
  tx: Transaction,
  expiresAt?: Date | null,
  resource = "transaction"
): void {
  assertTimeBoundsMatchIntent(
    readTimeBounds(
      tx as unknown as {
        timeBounds?: { minTime: number | string; maxTime: number | string } | null;
      }
    ),
    expiresAt ?? null,
    resource
  );
}

/**
 * Which part of the envelope diverged from the intent.
 *
 * The name is stable and machine-readable, so a caller that needs to react to
 * *what* diverged (an inspector reporting a field, a log line grouping
 * rejections by cause) does not have to pattern-match on prose. One name per
 * check in {@link matchPaymentIntent}.
 */
export type PaymentIntentField =
  | "source"
  | "sequence"
  | "operationCount"
  | "fee"
  | "operationType"
  | "operationSource"
  | "destination"
  | "assetIssuer"
  | "asset"
  | "amount"
  | "memo";

/** A single divergence between an envelope and the intent it should match. */
export interface PaymentIntentMismatch {
  field: PaymentIntentField;
  message: string;
}

/**
 * Structural check that a transaction is exactly the payment we authorized,
 * reported rather than thrown.
 *
 * Ordered deliberately: shape before content, so an envelope carrying extra
 * operations is reported as such rather than as an incidental fee or asset
 * mismatch further down. Returns the *first* divergence, or null when the
 * envelope matches — signatures are not its concern (see
 * {@link verifySourceSignature}).
 *
 * This is the single description of what "matches the intent" means.
 * `assertMatchesIntent` below throws it as an `AppError` for the submission
 * paths; `src/services/xdr-inspection.ts` reports it field-by-field for
 * callers that want to inspect an envelope without raising. Neither has a
 * second copy of the rules.
 *
 * @throws {AppError} only when `expected.asset` is not an asset this
 *   deployment supports — that is a fault in the *expectation* (a stored row
 *   or a caller's argument), not in the envelope being judged.
 */
export function matchPaymentIntent(
  tx: Transaction,
  expected: PaymentExpectation
): PaymentIntentMismatch | null {
  if (tx.source !== expected.sourcePublicKey) {
    return { field: "source", message: "Transaction source does not match" };
  }

  if (expected.sourceSequence !== undefined && tx.sequence.toString() !== expected.sourceSequence) {
    return { field: "sequence", message: "Transaction sequence does not match" };
  }

  if (tx.operations.length !== 1) {
    return { field: "operationCount", message: "Expected exactly one operation" };
  }

  const fee = Number(tx.fee);
  const maxFee = expected.maxFeeStroops ?? MAX_FEE_STROOPS_PER_OP * tx.operations.length;
  if (
    !Number.isFinite(fee) ||
    fee < MIN_FEE_STROOPS_PER_OP * tx.operations.length ||
    fee > maxFee
  ) {
    return { field: "fee", message: "Transaction fee is outside the accepted range" };
  }

  const op = tx.operations[0];
  if (!op || op.type !== "payment") {
    return { field: "operationType", message: "Expected a payment operation" };
  }
  if (op.source && op.source !== expected.sourcePublicKey) {
    return {
      field: "operationSource",
      message: "Payment operation source does not match",
    };
  }
  if (op.destination !== expected.destination) {
    return { field: "destination", message: "Payment destination does not match" };
  }

  const wantAsset = toAsset(expected.asset);
  const gotAsset: Asset = op.asset;
  if (!gotAsset.equals(wantAsset)) {
    // An issuer swap keeps the familiar code and changes what the recipient
    // actually receives, so it is called out separately from a code mismatch.
    if (gotAsset.getCode() === wantAsset.getCode()) {
      return { field: "assetIssuer", message: "Payment asset issuer mismatch" };
    }
    return { field: "asset", message: "Payment asset does not match" };
  }

  if (normalizeAmount(op.amount) !== normalizeAmount(expected.amount)) {
    return { field: "amount", message: "Payment amount does not match" };
  }

  const wantMemo = memoText(expected.memoCode);
  const gotMemo =
    tx.memo.value === null || tx.memo.value === undefined
      ? ""
      : tx.memo.value.toString();
  if (gotMemo !== wantMemo) {
    return { field: "memo", message: "Memo does not match the expense reference" };
  }

  return null;
}

/**
 * {@link matchPaymentIntent} as an assertion: the submission paths want the
 * first divergence to abort the request, with the stable `xdr_mismatch` code.
 */
function assertMatchesIntent(tx: Transaction, expected: PaymentExpectation): void {
  const mismatch = matchPaymentIntent(tx, expected);
  if (mismatch) {
    throw Errors.badRequest("xdr_mismatch", mismatch.message);
  }
}

/**
 * Parse an envelope and check it against an intent, without requiring a
 * signature. Used where the envelope's authorship is established elsewhere
 * (an unsigned intent readback, a multisig proposal), and as the shared core
 * of the signed paths below.
 *
 * @param signedXdr - The base64 (signed or unsigned) transaction envelope.
 * @param expected - The server-issued `PaymentExpectation` the envelope must match.
 * @returns The parsed `Transaction`.
 * @throws {AppError} `bad_request` for malformed, expired, or intent-mismatched XDR.
 */
export function validateSignedPaymentXdr(
  signedXdr: string,
  expected: PaymentExpectation
): Transaction {
  const tx = parseSignedPaymentXdr(signedXdr);
  assertTimeBoundsValid(tx, expected.expiresAt, expected.resource);
  assertMatchesIntent(tx, expected);
  return tx;
}

/**
 * Strict validation that a *signed* transaction is exactly the payment we
 * authorized. This is the guardrail that stops a wallet returning a different
 * transaction than the one it was handed.
 *
 * @param tx - The already-parsed `Transaction` to validate.
 * @param expected - The server-issued `PaymentExpectation` it must match.
 * @throws {AppError} `bad_request` for expired time bounds, an intent-shaped
 *   mismatch, or an invalid/missing source signature (unless
 *   `skipSourceSignatureCheck` is set, as for multisig accounts).
 */
export function validatePaymentTx(tx: Transaction, expected: PaymentExpectation): void {
  // Checked first: a stale envelope should be reported as expired, not as some
  // incidental mismatch further down, and an expired intent must never reach
  // Horizon or an anchor.
  assertTimeBoundsValid(tx, expected.expiresAt, expected.resource);
  assertMatchesIntent(tx, expected);

  // A signature is computed over bytes that include the network passphrase, so
  // verifying it against the expected source account also proves the envelope
  // was signed for *our* network. An unsigned envelope fails here too.
  // Skipped for multisig accounts, whose own key never signs — verifyMultisig
  // checks authorization there instead.
  if (!expected.skipSourceSignatureCheck) {
    if (!verifySourceSignature(tx, expected.sourcePublicKey)) {
      throw Errors.badRequest(
        "xdr_mismatch",
        "Transaction signature is invalid or for the wrong network"
      );
    }
  }
}

function normalizeAmount(a: string): string {
  // Compare at 7dp precision regardless of trailing zeros.
  const [w, f = ""] = a.split(".");
  return `${w}.${(f + "0000000").slice(0, 7)}`;
}

/** Result of {@link validateSignedXdr}: the parsed envelope plus its hex hash. */
export interface SignedXdrValidation {
  tx: Transaction;
  hash: string;
}

/**
 * Parse and validate a signed XDR against the expected payment intent
 * without submitting it to Horizon. Returns the parsed transaction and its
 * hash on success. Throws AppError (bad_request) on any mismatch.
 *
 * Callers use this in API routes to reject invalid signed XDRs *before*
 * persisting them, so Horizon is never called for a transaction that fails
 * validation and no settlement is advanced on the strength of one.
 *
 * @param signedXdr - The wallet-signed, base64 transaction envelope.
 * @param expected - The server-issued `PaymentExpectation` the envelope must match.
 * @returns `{ tx, hash }`: the parsed `Transaction` and its hex hash.
 * @throws {AppError} `bad_request` for malformed, expired, or intent-mismatched XDR.
 */
export function validateSignedXdr(
  signedXdr: string,
  expected: PaymentExpectation
): SignedXdrValidation {
  const tx = parseSignedPaymentXdr(signedXdr, "Malformed or unsupported signed XDR");
  validatePaymentTx(tx, expected);
  return { tx, hash: tx.hash().toString("hex") };
}
