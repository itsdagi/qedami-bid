import { COVERAGE_LOW_AMOUNTS, COVERAGE_RUN_LENGTH } from './fraud.constants';

export interface CoverageRules {
  minBidSantim: number;
  bidStepSantim: number;
}

export interface CoverageRun {
  /** Where the run starts, in santim. */
  fromSantim: number;
  /** Where it ends, inclusive. */
  toSantim: number;
  /** How many consecutive permitted amounts it covers. */
  length: number;
}

/**
 * The longest run of consecutive permitted amounts inside the cheapest
 * `COVERAGE_LOW_AMOUNTS` of an auction that a set of amounts covers.
 *
 * "Consecutive" is in steps of `bidStepSantim`, not santim: an auction that only
 * allows multiples of 50 has 100, 150, 200 next to each other. Amounts above the low
 * window are ignored — a group that happens to hold 3 000, 3 050 and 3 100 in a
 * thousand-amount auction has covered nothing that matters.
 *
 * Returns `null` when nothing reaches `COVERAGE_RUN_LENGTH`.
 */
export function longestLowRun(amounts: number[], rules: CoverageRules): CoverageRun | null {
  const step = Math.max(1, rules.bidStepSantim);
  const ceiling = rules.minBidSantim + step * (COVERAGE_LOW_AMOUNTS - 1);

  const ladder = [
    ...new Set(
      amounts.filter(
        (amount) =>
          amount >= rules.minBidSantim &&
          amount <= ceiling &&
          (amount - rules.minBidSantim) % step === 0,
      ),
    ),
  ].sort((a, b) => a - b);

  let best: CoverageRun | null = null;
  let runStart = 0;

  for (let index = 0; index < ladder.length; index += 1) {
    const broken = index > 0 && ladder[index] - ladder[index - 1] !== step;
    if (broken) runStart = index;

    const length = index - runStart + 1;
    if (length >= COVERAGE_RUN_LENGTH && (!best || length > best.length)) {
      best = { fromSantim: ladder[runStart], toSantim: ladder[index], length };
    }
  }

  return best;
}
