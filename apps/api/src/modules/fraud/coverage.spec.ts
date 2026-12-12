import { longestLowRun } from './coverage';
import { COVERAGE_LOW_AMOUNTS, COVERAGE_RUN_LENGTH } from './fraud.constants';

describe('longestLowRun (B13 coordinated coverage)', () => {
  const ones = { minBidSantim: 1, bidStepSantim: 1 };

  it('finds nothing in a run one short of the threshold', () => {
    const amounts = Array.from({ length: COVERAGE_RUN_LENGTH - 1 }, (_, i) => i + 1);
    expect(longestLowRun(amounts, ones)).toBeNull();
  });

  it('finds a run exactly as long as the threshold', () => {
    const amounts = Array.from({ length: COVERAGE_RUN_LENGTH }, (_, i) => i + 1);
    expect(longestLowRun(amounts, ones)).toEqual({
      fromSantim: 1,
      toSantim: COVERAGE_RUN_LENGTH,
      length: COVERAGE_RUN_LENGTH,
    });
  });

  it('ignores a gap, and reports the longest run either side of it', () => {
    // 1..3, then 5..11 — the second run is the long one.
    const amounts = [1, 2, 3, 5, 6, 7, 8, 9, 10, 11];
    expect(longestLowRun(amounts, ones)).toEqual({ fromSantim: 5, toSantim: 11, length: 7 });
  });

  it('counts in bid steps, not in santim', () => {
    const fifties = { minBidSantim: 100, bidStepSantim: 50 };
    const amounts = Array.from({ length: COVERAGE_RUN_LENGTH }, (_, i) => 100 + i * 50);

    expect(longestLowRun(amounts, fifties)).toEqual({
      fromSantim: 100,
      toSantim: 100 + (COVERAGE_RUN_LENGTH - 1) * 50,
      length: COVERAGE_RUN_LENGTH,
    });
    // The same spread of santim in a one-santim auction is not consecutive at all.
    expect(longestLowRun(amounts, ones)).toBeNull();
  });

  it('ignores a run that sits above the low window', () => {
    const start = COVERAGE_LOW_AMOUNTS + 10;
    const amounts = Array.from({ length: COVERAGE_RUN_LENGTH + 3 }, (_, i) => start + i);
    expect(longestLowRun(amounts, ones)).toBeNull();
  });

  it('keeps the part of a run that is inside the window', () => {
    // A run that starts inside the window and climbs out of it is truncated, not lost.
    const amounts = Array.from({ length: COVERAGE_LOW_AMOUNTS + 5 }, (_, i) => i + 1);
    const run = longestLowRun(amounts, ones);
    expect(run).toEqual({ fromSantim: 1, toSantim: COVERAGE_LOW_AMOUNTS, length: COVERAGE_LOW_AMOUNTS });
  });

  it('ignores amounts off the step ladder and repeats', () => {
    const amounts = [1, 1, 2, 2, 3, 4, 5];
    expect(longestLowRun(amounts, ones)).toEqual({
      fromSantim: 1,
      toSantim: 5,
      length: 5,
    });

    const fifties = { minBidSantim: 100, bidStepSantim: 50 };
    // 125 is not a permitted amount, so it cannot bridge 100 and 150.
    expect(longestLowRun([100, 125, 150], fifties)).toBeNull();
  });

  it('finds nothing in nothing', () => {
    expect(longestLowRun([], ones)).toBeNull();
  });
});
