/**
 * Deterministic remainder distribution for group expense splits (#1348).
 *
 * `computeShares` floors every equal and percentage share, then hands the
 * stroops flooring leaves over to participants one at a time — largest
 * fractional remainder first, list order breaking ties — through
 * `allocateStroops`. These tests pin that contract:
 *
 *   - the shares always sum to exactly the expense total: no stroop is created
 *     or lost, however unevenly the total divides;
 *   - no share is more than one stroop away from its exact proportional value,
 *     so no share is ever negative and no participant absorbs everyone else's
 *     rounding;
 *   - for an equal split, the `total % n` leftover stroops go one each to the
 *     first `total % n` participants;
 *   - the same input always produces the same shares.
 *
 * Everything is asserted in integer stroops (`toStroops`), never by comparing
 * floats, so the tests themselves cannot hide a precision bug.
 */
import { describe, it, expect } from "vitest";
import {
  allocateStroops,
  computeShares,
  SETTLEMENT_ENGINE_ERROR_CODES,
  SettlementEngineError,
  type ShareInput,
} from "../src/services/settlement";
import { toStroops } from "../src/services/money";

const participants = (count: number): ShareInput[] =>
  Array.from({ length: count }, (_, i) => ({ userId: `u${i + 1}` }));

const withPercents = (percents: number[]): ShareInput[] =>
  percents.map((percent, i) => ({ userId: `u${i + 1}`, percent }));

const stroopsOf = (shares: { shareAmount: string }[]): bigint[] =>
  shares.map((share) => toStroops(share.shareAmount));

const sum = (values: bigint[]): bigint => values.reduce((acc, v) => acc + v, 0n);

/**
 * Assert that `shares` is a faithful allocation of `total` by `weights`:
 * exact total, and each share strictly within one stroop of
 * `total * weight / sum(weights)` — checked by cross-multiplying, so the
 * comparison stays in integers.
 */
function expectFaithfulAllocation(shares: bigint[], total: bigint, weights: bigint[]): void {
  expect(sum(shares)).toBe(total);
  const weightSum = sum(weights);
  shares.forEach((share, i) => {
    expect(share >= 0n).toBe(true);
    const drift = share * weightSum - total * weights[i];
    expect(drift > -weightSum && drift < weightSum).toBe(true);
  });
}

describe("allocateStroops (#1348)", () => {
  it("gives the leftover one stroop each to the first entries when weights are equal", () => {
    expect(allocateStroops(1n, [1n, 1n, 1n])).toEqual([1n, 0n, 0n]);
    expect(allocateStroops(2n, [1n, 1n, 1n])).toEqual([1n, 1n, 0n]);
    expect(allocateStroops(5n, [1n, 1n, 1n])).toEqual([2n, 2n, 1n]);
    expect(allocateStroops(7n, [1n, 1n, 1n, 1n])).toEqual([2n, 2n, 2n, 1n]);
  });

  it("leaves nothing over when the total divides exactly", () => {
    expect(allocateStroops(9n, [1n, 1n, 1n])).toEqual([3n, 3n, 3n]);
    expect(allocateStroops(0n, [1n, 1n])).toEqual([0n, 0n]);
  });

  it("hands leftover stroops to the largest fractional remainders before list order", () => {
    // 10 by 1:2:3 is exactly 1.67 / 3.33 / 5: the floors leave one stroop,
    // and the first entry's 0.67 is the largest fraction.
    expect(allocateStroops(10n, [1n, 2n, 3n])).toEqual([2n, 3n, 5n]);
    // 3 by 2:1:1 is exactly 1.5 / 0.75 / 0.75: the two 0.75 fractions outrank
    // the first entry's 0.5, so position alone does not decide.
    expect(allocateStroops(3n, [2n, 1n, 1n])).toEqual([1n, 1n, 1n]);
  });

  it("breaks equal fractional remainders by list position", () => {
    expect(allocateStroops(1n, [1n, 1n])).toEqual([1n, 0n]);
    expect(allocateStroops(3n, [1n, 2n, 1n, 2n])).toEqual([1n, 1n, 0n, 1n]);
  });

  it("never gives a stroop to a zero weight", () => {
    expect(allocateStroops(5n, [0n, 1n, 1n])).toEqual([0n, 3n, 2n]);
  });

  it("stays within one stroop of every exact share across many uneven weightings", () => {
    const weightSets: bigint[][] = [
      [1n, 1n, 1n],
      [1n, 2n, 3n, 4n],
      [7n, 11n, 13n],
      [1n, 1_000_000n],
      [33_333_000n, 33_333_000n, 33_334_000n],
      [5n, 0n, 5n, 1n, 9n],
    ];
    const totals = [1n, 2n, 7n, 99n, 1_000n, 999_983n, 10_000_000n, 123_456_789_012n];
    for (const weights of weightSets) {
      for (const total of totals) {
        expectFaithfulAllocation(allocateStroops(total, weights), total, weights);
      }
    }
  });

  it("returns an empty allocation for no entries", () => {
    expect(allocateStroops(10n, [])).toEqual([]);
  });

  it("rejects inputs computeShares never produces", () => {
    expect(() => allocateStroops(-1n, [1n])).toThrow(RangeError);
    expect(() => allocateStroops(1n, [1n, -1n])).toThrow(RangeError);
    expect(() => allocateStroops(1n, [0n, 0n])).toThrow(RangeError);
  });
});

describe("computeShares equal split: remainder distribution (#1348)", () => {
  it("spreads a multi-stroop remainder over the first participants instead of one", () => {
    // 5 stroops among 3: floor 1 each, 2 left over -> first two get one more.
    expect(stroopsOf(computeShares("0.0000005", "equal", participants(3)))).toEqual([2n, 2n, 1n]);
    // 7 stroops among 4: floor 1 each, 3 left over -> first three get one more.
    expect(stroopsOf(computeShares("0.0000007", "equal", participants(4)))).toEqual([
      2n,
      2n,
      2n,
      1n,
    ]);
  });

  it("keeps a single leftover stroop on the first participant (1 / 3)", () => {
    expect(stroopsOf(computeShares("1", "equal", participants(3)))).toEqual([
      3_333_334n,
      3_333_333n,
      3_333_333n,
    ]);
  });

  it("gives a total smaller than the participant count one stroop each to the first entries", () => {
    expect(stroopsOf(computeShares("0.0000002", "equal", participants(5)))).toEqual([
      1n,
      1n,
      0n,
      0n,
      0n,
    ]);
  });

  // Amounts written with every precision from 0 to 7 decimal places (Stellar's
  // maximum, shared by XLM and every issued asset such as USDC), including a
  // single stroop and the largest representable amount.
  const AMOUNTS = [
    "7",
    "10.5",
    "13.37",
    "0.333",
    "1.0001",
    "0.12345",
    "12345.678901",
    "100.0000001",
    "0.0000001",
    "922337203685.4775807",
  ];
  const COUNTS = [2, 3, 4, 5, 6, 7, 9, 11, 13, 17];

  it("sums exactly and hands the extra stroops to the first total % n participants", () => {
    for (const amount of AMOUNTS) {
      for (const count of COUNTS) {
        const total = toStroops(amount);
        const shares = stroopsOf(computeShares(amount, "equal", participants(count)));
        const n = BigInt(count);
        const floor = total / n;
        const extra = Number(total % n);

        expect(sum(shares)).toBe(total);
        shares.forEach((share, i) => {
          expect(share).toBe(i < extra ? floor + 1n : floor);
        });
      }
    }
  });

  it("is deterministic: the same split twice gives identical shares", () => {
    for (const amount of AMOUNTS) {
      const first = computeShares(amount, "equal", participants(7));
      const second = computeShares(amount, "equal", participants(7));
      expect(second).toEqual(first);
    }
  });

  it("follows the caller's participant order, not the user ids", () => {
    const reversed: ShareInput[] = [{ userId: "zed" }, { userId: "amy" }, { userId: "kim" }];
    const shares = computeShares("0.0000005", "equal", reversed);
    expect(shares.map((share) => share.userId)).toEqual(["zed", "amy", "kim"]);
    expect(stroopsOf(shares)).toEqual([2n, 2n, 1n]);
  });
});

describe("computeShares percentage split: remainder distribution (#1348)", () => {
  /** Percent weights at the engine's own scale: millionths of a percent. */
  const weightsOf = (percents: number[]): bigint[] =>
    percents.map((percent) => BigInt(Math.round(percent * 1_000_000)));

  it("never produces a negative share when the percentages sum just over 100", () => {
    // Accepted by the request schema (every percent > 0, total 100.0001 is
    // within the ±0.001 tolerance). The previous engine parked the
    // over-allocation on the first participant and returned -10 stroops for
    // them on a 0.1 total.
    const percents = [0.0001, 49.9995, 50.0005];
    const shares = stroopsOf(computeShares("0.1", "percentage", withPercents(percents)));

    expect(shares).toEqual([1n, 499_995n, 500_004n]);
    expectFaithfulAllocation(shares, toStroops("0.1"), weightsOf(percents));
  });

  it("scales a set that sums just under 100 instead of leaving the gap on the first participant", () => {
    // 33.3333 * 3 = 99.9999, within tolerance: the missing 0.0001% is spread
    // proportionally, so three equal percentages produce equal thirds. The
    // previous engine floored each share to 33.333% and gave the first
    // participant the other 10,000 stroops.
    const shares = stroopsOf(
      computeShares("100", "percentage", withPercents([33.3333, 33.3333, 33.3333]))
    );
    expect(shares).toEqual([333_333_334n, 333_333_333n, 333_333_333n]);
  });

  it("honours percentages finer than a thousandth of a percent", () => {
    // 12.3456% of 1 is 0.123456 exactly; quantizing to thousandths of a
    // percent would have produced 0.12346.
    const shares = computeShares("1", "percentage", withPercents([12.3456, 87.6544]));
    expect(shares.map((share) => share.shareAmount)).toEqual(["0.123456", "0.876544"]);
  });

  it("stays within one stroop of every exact percentage share across amounts and counts", () => {
    const percentSets = [
      [50, 50],
      [50, 25, 25],
      [33.333, 33.333, 33.334],
      [10, 20, 30, 40],
      [12.5, 12.5, 12.5, 12.5, 12.5, 12.5, 12.5, 12.5],
      [1.5, 2.5, 96],
      [14.2857, 14.2857, 14.2857, 14.2857, 14.2857, 14.2857, 14.2858],
    ];
    const amounts = ["0.0000001", "0.0000007", "1", "13.37", "0.0999983", "12345.6789012"];
    for (const percents of percentSets) {
      for (const amount of amounts) {
        const shares = stroopsOf(computeShares(amount, "percentage", withPercents(percents)));
        expectFaithfulAllocation(shares, toStroops(amount), weightsOf(percents));
      }
    }
  });

  it("gives a lone leftover stroop to the largest fractional share (1 stroop @ 50/25/25)", () => {
    expect(
      stroopsOf(computeShares("0.0000001", "percentage", withPercents([50, 25, 25])))
    ).toEqual([1n, 0n, 0n]);
    // Same split with the largest percentage listed last: the stroop follows it.
    expect(
      stroopsOf(computeShares("0.0000001", "percentage", withPercents([25, 25, 50])))
    ).toEqual([0n, 0n, 1n]);
  });

  it("rejects a non-finite or negative percent with INVALID_SPLIT_PERCENT", () => {
    // NaN slips past the float tolerance check (every NaN comparison is
    // false); a negative percent can be offset by one above 100. Both are
    // refused before any allocation instead of producing nonsense shares.
    for (const percents of [
      [Number.NaN, 50, 50],
      [-10, 10, 100],
    ]) {
      let caught: unknown;
      try {
        computeShares("1", "percentage", withPercents(percents));
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(SettlementEngineError);
      expect((caught as SettlementEngineError).code).toBe(
        SETTLEMENT_ENGINE_ERROR_CODES.INVALID_SPLIT_PERCENT
      );
    }
  });
});

describe("computeShares custom split is untouched by remainder distribution (#1348)", () => {
  it("passes exact custom amounts through unchanged", () => {
    const shares = computeShares("1", "custom", [
      { userId: "u1", amount: "0.0000001" },
      { userId: "u2", amount: "0.9999999" },
    ]);
    expect(shares.map((share) => share.shareAmount)).toEqual(["0.0000001", "0.9999999"]);
  });
});
