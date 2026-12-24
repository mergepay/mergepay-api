/**
 * Settlement engine — pure functions, no I/O, fully unit-testable.
 *
 * Handles split computation, net balance derivation, and minimal settle-up
 * suggestions. All math runs in BigInt stroops (see money.ts).
 */

import { bigIntAbs, fromStroops, toStroops } from "./money";
import { isSupportedAsset } from "../lib/money";

export type SplitType = "equal" | "custom" | "percentage";

/**
 * Stable machine-readable codes for the errors this engine can raise.
 *
 * The engine is pure and its callers are spread across the API (the expense
 * creation route, the balance preview routes, and this file itself), so the
 * codes — not prose — are the contract a client branches on. They are
 * exported so routes can map them onto HTTP responses without re-deriving
 * the distinction from message text.
 */
export const SETTLEMENT_ENGINE_ERROR_CODES = {
  /** The expense total was missing, zero, or negative. */
  INVALID_SPLIT_AMOUNT: "INVALID_SPLIT_AMOUNT",
  /** A split was requested with no participants at all. */
  INVALID_SPLIT_PARTICIPANT: "INVALID_SPLIT_PARTICIPANT",
  /** Custom amounts did not sum exactly to the expense total. */
  INVALID_SPLIT_SUM: "INVALID_SPLIT_SUM",
  /** Percentage weights did not sum to 100. */
  INVALID_SPLIT_PERCENT: "INVALID_SPLIT_PERCENT",
  /** The asset is outside Mergepay's supported settlement registry. */
  UNSUPPORTED_ASSET: "UNSUPPORTED_ASSET",
} as const;

export type SettlementEngineErrorCode =
  (typeof SETTLEMENT_ENGINE_ERROR_CODES)[keyof typeof SETTLEMENT_ENGINE_ERROR_CODES];

/**
 * An error raised by the settlement engine, carrying a stable code.
 *
 * Deliberately not an `AppError`: the engine has no HTTP opinion, and routes
 * decide how a code maps to a status. The message is written for clients —
 * it names the request's own fields, never internal state — so a caller may
 * forward it verbatim once the code has been validated against this map.
 */
export class SettlementEngineError extends Error {
  readonly code: SettlementEngineErrorCode;

  constructor(code: SettlementEngineErrorCode, message: string) {
    super(message);
    this.name = "SettlementEngineError";
    this.code = code;
  }
}

/** Narrow an unknown thrown value to an engine error. */
export function isSettlementEngineError(
  error: unknown
): error is SettlementEngineError {
  return error instanceof SettlementEngineError;
}

/**
 * How far a percentage split's weights may drift from 100 before it is
 * rejected.
 *
 * Shared with the expense request schema (`src/validations/expense.ts`) so a
 * payload the schema accepts can never be refused by this engine for a
 * different threshold: the two checks used to differ by an order of magnitude,
 * which turned a validation-passing request into a late `INVALID_SPLIT_PERCENT`.
 */
export const PERCENT_TOTAL_TOLERANCE = 0.001;

export interface ShareInput {
  userId: string;
  amount?: string; // custom
  percent?: number; // percentage
}

export interface ComputedShare {
  userId: string;
  shareAmount: string; // decimal string, 7dp-safe
}

/**
 * A percentage weight is quantized to a millionth of a percent before any
 * money arithmetic runs — far finer than the ±0.001 tolerance on the total, so
 * no percentage the request schema accepts loses meaningful precision — and
 * the allocation itself is then integer-only.
 */
const PERCENT_WEIGHT_SCALE = 1_000_000;

/**
 * Allocate `total` stroops across non-negative integer `weights` without
 * creating or losing a stroop (#1348).
 *
 * This is the largest-remainder method: entry `i` first receives
 * `floor(total * weights[i] / sum(weights))`, then the stroops that flooring
 * left over — always fewer than the number of entries — are handed out one at
 * a time, largest fractional remainder first, with list position breaking
 * ties (earlier first). Consequently:
 *
 *   - the result sums to exactly `total`;
 *   - every entry is within one stroop of its exact proportional share, so no
 *     entry is ever negative and none absorbs another entry's rounding;
 *   - with equal weights the `total % n` leftover stroops go one each to the
 *     first `total % n` entries (5 stroops among 3 is `[2, 2, 1]`);
 *   - the result depends only on the inputs: the tie-break makes the order
 *     total, so it never hinges on sort stability.
 *
 * @throws {RangeError} when `total` is negative, a weight is negative, or the
 *   weights sum to zero — caller bugs `computeShares` rules out before calling.
 */
export function allocateStroops(total: bigint, weights: readonly bigint[]): bigint[] {
  if (total < 0n) throw new RangeError("allocateStroops: total must not be negative");
  if (weights.length === 0) return [];

  let weightSum = 0n;
  for (const weight of weights) {
    if (weight < 0n) throw new RangeError("allocateStroops: weights must not be negative");
    weightSum += weight;
  }
  if (weightSum === 0n) throw new RangeError("allocateStroops: weights must not all be zero");

  const shares = weights.map((weight) => (total * weight) / weightSum);
  const fractions = weights.map((weight) => (total * weight) % weightSum);

  let leftover = total - shares.reduce((sum, share) => sum + share, 0n);
  const order = weights
    .map((_, index) => index)
    .sort((a, b) =>
      fractions[a] === fractions[b] ? a - b : fractions[a] > fractions[b] ? -1 : 1
    );
  for (const index of order) {
    if (leftover === 0n) break;
    shares[index] += 1n;
    leftover -= 1n;
  }
  return shares;
}

/** A percentage as an integer weight in millionths of a percent. */
function percentWeight(percent: number, userId: string): bigint {
  if (!Number.isFinite(percent) || percent < 0) {
    throw new SettlementEngineError(
      SETTLEMENT_ENGINE_ERROR_CODES.INVALID_SPLIT_PERCENT,
      `Percent for "${userId}" must be a finite, non-negative number`
    );
  }
  return BigInt(Math.round(percent * PERCENT_WEIGHT_SCALE));
}

/**
 * Split `amount` across participants according to `splitType`.
 *
 * All arithmetic runs in integer stroops. Custom amounts pass through as given
 * and must sum to the total exactly. Equal and percentage splits are allocated
 * by {@link allocateStroops}: each participant gets the floor of their exact
 * share, and the few stroops flooring leaves over go one each to the
 * participants with the largest fractional remainder, list order breaking
 * ties. The shares therefore always sum to exactly `amount`, and no
 * participant carries more than one stroop beyond their exact share.
 *
 * A percentage split is allocated by the percentages' own proportions, so a
 * set the ±{@link PERCENT_TOTAL_TOLERANCE} tolerance admits without summing to
 * exactly 100 is scaled to the total instead of leaving the gap — positive or
 * negative — on whichever participant happens to be listed first.
 */
export function computeShares(
  amount: string,
  splitType: SplitType,
  shares: ShareInput[]
): ComputedShare[] {
  if (shares.length === 0)
    throw new SettlementEngineError(
      SETTLEMENT_ENGINE_ERROR_CODES.INVALID_SPLIT_PARTICIPANT,
      "At least one participant required"
    );
  const total = toStroops(amount);
  if (total <= 0n)
    throw new SettlementEngineError(
      SETTLEMENT_ENGINE_ERROR_CODES.INVALID_SPLIT_AMOUNT,
      "Amount must be greater than zero"
    );

  if (splitType === "custom") {
    const computed = shares.map((s) => {
      if (s.amount === undefined)
        throw new SettlementEngineError(
          SETTLEMENT_ENGINE_ERROR_CODES.INVALID_SPLIT_SUM,
          "Custom split requires an amount for every participant"
        );
      return { userId: s.userId, stroops: toStroops(s.amount) };
    });
    const sum = computed.reduce((a, c) => a + c.stroops, 0n);
    if (sum !== total) {
      throw new SettlementEngineError(
        SETTLEMENT_ENGINE_ERROR_CODES.INVALID_SPLIT_SUM,
        `Custom amounts must sum to ${amount} (got ${fromStroops(sum)})`
      );
    }
    return computed.map((c) => ({
      userId: c.userId,
      shareAmount: fromStroops(c.stroops),
    }));
  }

  if (splitType === "percentage") {
    let pctTotal = 0;
    for (const s of shares) {
      if (s.percent === undefined)
        throw new SettlementEngineError(
          SETTLEMENT_ENGINE_ERROR_CODES.INVALID_SPLIT_PERCENT,
          "Percentage split requires a percent for every participant"
        );
      pctTotal += s.percent;
    }
    if (Math.abs(pctTotal - 100) > PERCENT_TOTAL_TOLERANCE) {
      throw new SettlementEngineError(
        SETTLEMENT_ENGINE_ERROR_CODES.INVALID_SPLIT_PERCENT,
        `Percentages must sum to 100 (got ${pctTotal})`
      );
    }
    const weights = shares.map((s) => percentWeight(s.percent ?? 0, s.userId));
    return toComputedShares(shares, allocateStroops(total, weights));
  }

  // equal split
  return toComputedShares(shares, allocateStroops(total, shares.map(() => 1n)));
}

function toComputedShares(shares: ShareInput[], stroops: bigint[]): ComputedShare[] {
  return shares.map((s, index) => ({
    userId: s.userId,
    shareAmount: fromStroops(stroops[index]),
  }));
}

// ---------------------------------------------------------------------------
// Net balances
// ---------------------------------------------------------------------------

export interface BalanceShareRow {
  payerUserId: string;
  userId: string; // debtor (share owner)
  shareAmount: string;
  /** A share is only an outstanding debt when not yet settled. */
  settled: boolean;
}

export interface BalanceSettlementRow {
  fromUserId: string;
  toUserId: string;
  amount: string;
  /** Only confirmed settlements reduce debt. */
  confirmed: boolean;
}

export interface NetBalance {
  userId: string;
  /** Positive = is owed money; negative = owes money. Decimal string. */
  net: string;
}

/**
 * A share row tagged with the asset its amount is denominated in.
 *
 * A group can hold expenses in several assets (XLM and USDC), and a stroop of
 * one is not worth a stroop of another. Every amount therefore carries the
 * asset it belongs to so balances never net across currencies.
 */
export interface AssetBalanceShareRow extends BalanceShareRow {
  assetCode: string;
  assetIssuer: string | null;
}

/** A settlement row tagged with the asset it settles in. */
export interface AssetBalanceSettlementRow extends BalanceSettlementRow {
  assetCode: string;
  assetIssuer: string | null;
}

/** Net balances for a single asset within a group. */
export interface AssetNetBalances {
  assetCode: string;
  assetIssuer: string | null;
  balances: NetBalance[];
}

/**
 * Stable grouping key for an asset. The code is upper-cased so `xlm` and `XLM`
 * group together, while the issuer is kept verbatim so two assets that share a
 * code but not an issuer never collapse into one balance bucket.
 */
export function balanceAssetKey(
  assetCode: string,
  assetIssuer: string | null
): string {
  return `${assetCode.toUpperCase()}::${assetIssuer ?? ""}`;
}

/**
 * Validate that a settlement asset is one Mergepay supports — native XLM, or
 * the configured stablecoin (USDC).
 *
 * Throws on anything else so a stray asset code can never enter balance math
 * or be attached to a settlement transaction. This is the service-level guard
 * behind the request-level Zod checks (see `refineStellarAsset`); it exists for
 * values that reach the engine from the database rather than a request body.
 */
export function assertSupportedSettlementAsset(
  assetCode: string,
  assetIssuer: string | null
): void {
  if (!isSupportedAsset(assetCode, assetIssuer)) {
    throw new SettlementEngineError(
      SETTLEMENT_ENGINE_ERROR_CODES.UNSUPPORTED_ASSET,
      `Unsupported settlement asset "${assetCode}"` +
        (assetIssuer ? ` (issuer ${assetIssuer})` : "")
    );
  }
}

/**
 * Net = (what others owe this user) - (what this user owes others).
 *
 * Each unsettled share where user != payer means the share owner owes the payer.
 * Confirmed settlements transfer value from->to and net the books.
 */
export function computeNetBalances(
  shares: BalanceShareRow[],
  settlements: BalanceSettlementRow[]
): NetBalance[] {
  const net = new Map<string, bigint>();
  const add = (userId: string, delta: bigint) =>
    net.set(userId, (net.get(userId) ?? 0n) + delta);

  for (const s of shares) {
    if (s.settled) continue;
    if (s.userId === s.payerUserId) continue; // you don't owe yourself
    const amt = toStroops(s.shareAmount);
    add(s.payerUserId, amt); // payer is owed
    add(s.userId, -amt); // debtor owes
  }

  for (const st of settlements) {
    if (!st.confirmed) continue;
    const amt = toStroops(st.amount);
    // Paying down a debt: debtor's negative net rises toward 0,
    // creditor's positive net falls toward 0.
    add(st.fromUserId, amt);
    add(st.toUserId, -amt);
  }

  return [...net.entries()].map(([userId, stroops]) => ({
    userId,
    net: fromStroops(stroops),
  }));
}

/**
 * Net balances segregated by asset.
 *
 * Each distinct asset gets its own balance sheet: an XLM debt can never offset
 * a USDC credit, because that would claim a debt was paid in a currency it was
 * not denominated in. Rows are grouped by `(assetCode, assetIssuer)` and each
 * group is netted independently with `computeNetBalances`.
 *
 * Every asset encountered is validated against the supported registry, so a
 * bad code surfaces as an error instead of a quietly mis-grouped balance.
 * Asset groups are returned in first-seen order, which keeps the output stable
 * for a given input and lets callers pick a "primary" asset if they need one.
 */
export function computeNetBalancesByAsset(
  shares: AssetBalanceShareRow[],
  settlements: AssetBalanceSettlementRow[]
): AssetNetBalances[] {
  interface Group {
    assetCode: string;
    assetIssuer: string | null;
    shares: BalanceShareRow[];
    settlements: BalanceSettlementRow[];
  }

  const groups = new Map<string, Group>();

  const groupFor = (
    assetCode: string,
    assetIssuer: string | null
  ): Group => {
    assertSupportedSettlementAsset(assetCode, assetIssuer);
    const key = balanceAssetKey(assetCode, assetIssuer);
    let group = groups.get(key);
    if (!group) {
      group = { assetCode, assetIssuer, shares: [], settlements: [] };
      groups.set(key, group);
    }
    return group;
  };

  for (const s of shares) {
    groupFor(s.assetCode, s.assetIssuer).shares.push({
      payerUserId: s.payerUserId,
      userId: s.userId,
      shareAmount: s.shareAmount,
      settled: s.settled,
    });
  }

  for (const st of settlements) {
    groupFor(st.assetCode, st.assetIssuer).settlements.push({
      fromUserId: st.fromUserId,
      toUserId: st.toUserId,
      amount: st.amount,
      confirmed: st.confirmed,
    });
  }

  return [...groups.values()]
    .map((g) => ({
      assetCode: g.assetCode,
      assetIssuer: g.assetIssuer,
      balances: computeNetBalances(g.shares, g.settlements),
    }))
    .filter((g) => g.balances.length > 0);
}

// ---------------------------------------------------------------------------
// Settle-up suggestions (greedy minimal transfers)
// ---------------------------------------------------------------------------

export interface Suggestion {
  fromUserId: string;
  toUserId: string;
  amount: string;
}

/**
 * Greedy debt simplification: repeatedly match the largest debtor with the
 * largest creditor. Produces at most (n-1) transfers that zero all balances.
 */
export function suggestSettlements(balances: NetBalance[]): Suggestion[] {
  const debtors: { userId: string; amount: bigint }[] = [];
  const creditors: { userId: string; amount: bigint }[] = [];

  for (const b of balances) {
    const stroops = toStroops(b.net);
    if (stroops < 0n) debtors.push({ userId: b.userId, amount: -stroops });
    else if (stroops > 0n) creditors.push({ userId: b.userId, amount: stroops });
  }

  debtors.sort((a, b) => (b.amount > a.amount ? 1 : -1));
  creditors.sort((a, b) => (b.amount > a.amount ? 1 : -1));

  const suggestions: Suggestion[] = [];
  let i = 0;
  let j = 0;
  while (i < debtors.length && j < creditors.length) {
    const debtor = debtors[i];
    const creditor = creditors[j];
    const transfer = debtor.amount < creditor.amount ? debtor.amount : creditor.amount;
    if (transfer > 0n) {
      suggestions.push({
        fromUserId: debtor.userId,
        toUserId: creditor.userId,
        amount: fromStroops(transfer),
      });
    }
    debtor.amount -= transfer;
    creditor.amount -= transfer;
    if (debtor.amount === 0n) i++;
    if (creditor.amount === 0n) j++;
  }

  return suggestions;
}

/** Public name used by the settlement preview API. */
export function calculateSimplifiedDebts(balances: NetBalance[]): Suggestion[] {
  return suggestSettlements(balances);
}

/** Convenience: are all balances effectively zero? */
export function isAllSettled(balances: NetBalance[]): boolean {
  return balances.every((b) => bigIntAbs(toStroops(b.net)) === 0n);
}


export {
  auditSettlementInitiated,
  auditSettlementFinalized,
  type SettlementAuditParams,
  type SettlementFinalizeAuditParams,
} from "./audit";
