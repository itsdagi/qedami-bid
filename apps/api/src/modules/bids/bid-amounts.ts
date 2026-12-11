import { ErrorCode } from '@qedami/shared';

/** Most amounts one request may buy. Twenty keeps a single checkout readable. */
export const MAX_AMOUNTS_PER_REQUEST = 20;

/** The part of an auction the amount rules depend on. */
export interface BidRange {
  minBidSantim: number;
  maxBidSantim: number;
  bidStepSantim: number;
}

export interface AmountProblem {
  code: ErrorCode;
  /** The amounts that broke this rule, in the order they were sent. */
  amounts: number[];
  details: Record<string, unknown>;
}

/**
 * The amount rules, as a pure function so every case is cheap to test: inside the
 * auction's range, and on one of its steps counted from `minBidSantim`.
 *
 * Returns the problems in the order a bidder should hear about them — an amount that
 * is outside the range is not worth explaining the step for.
 */
export function checkAmounts(amounts: number[], range: BidRange): AmountProblem[] {
  const problems: AmountProblem[] = [];

  const outOfRange = amounts.filter(
    (amount) => amount < range.minBidSantim || amount > range.maxBidSantim,
  );
  if (outOfRange.length > 0) {
    problems.push({
      code: ErrorCode.BID_OUT_OF_RANGE,
      amounts: outOfRange,
      details: { minBidSantim: range.minBidSantim, maxBidSantim: range.maxBidSantim },
    });
  }

  const offStep = amounts.filter(
    (amount) =>
      !outOfRange.includes(amount) && (amount - range.minBidSantim) % range.bidStepSantim !== 0,
  );
  if (offStep.length > 0) {
    problems.push({
      code: ErrorCode.BID_INVALID_STEP,
      amounts: offStep,
      details: { minBidSantim: range.minBidSantim, bidStepSantim: range.bidStepSantim },
    });
  }

  return problems;
}

/** Amounts the request names more than once. A malformed request, not a clash. */
export function repeatedAmounts(amounts: number[]): number[] {
  const seen = new Set<number>();
  const repeated = new Set<number>();

  for (const amount of amounts) {
    if (seen.has(amount)) repeated.add(amount);
    seen.add(amount);
  }

  return [...repeated];
}
