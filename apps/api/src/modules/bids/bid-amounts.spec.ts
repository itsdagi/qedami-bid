import { checkAmounts, repeatedAmounts } from './bid-amounts';

/** The worked example from the specification: ETB 1.00 to ETB 100.00, one santim steps. */
const PENNY_RANGE = { minBidSantim: 100, maxBidSantim: 10_000, bidStepSantim: 1 };

describe('checkAmounts', () => {
  it('accepts amounts inside the range and on the step', () => {
    expect(checkAmounts([136, 137], PENNY_RANGE)).toEqual([]);
  });

  it('accepts the two ends of the range', () => {
    expect(checkAmounts([100, 10_000], PENNY_RANGE)).toEqual([]);
  });

  it('refuses an amount below the minimum, naming it', () => {
    expect(checkAmounts([99, 137], PENNY_RANGE)).toEqual([
      {
        code: 'BID_OUT_OF_RANGE',
        amounts: [99],
        details: { minBidSantim: 100, maxBidSantim: 10_000 },
      },
    ]);
  });

  it('refuses an amount above the maximum', () => {
    expect(checkAmounts([10_001], PENNY_RANGE)[0]).toMatchObject({
      code: 'BID_OUT_OF_RANGE',
      amounts: [10_001],
    });
  });

  it('refuses an amount that is not on the step', () => {
    // With a five-santim step counted from 100, 137 is not a bid anyone can place.
    const stepped = { ...PENNY_RANGE, bidStepSantim: 5 };

    expect(checkAmounts([135, 137], stepped)).toEqual([
      {
        code: 'BID_INVALID_STEP',
        amounts: [137],
        details: { minBidSantim: 100, bidStepSantim: 5 },
      },
    ]);
  });

  it('counts the step from the minimum, not from zero', () => {
    const stepped = { minBidSantim: 102, maxBidSantim: 10_000, bidStepSantim: 5 };

    expect(checkAmounts([102, 107, 112], stepped)).toEqual([]);
    expect(checkAmounts([105], stepped)[0]).toMatchObject({ code: 'BID_INVALID_STEP' });
  });

  it('reports the range before the step, and leaves out-of-range amounts out of it', () => {
    const stepped = { ...PENNY_RANGE, bidStepSantim: 5 };
    const problems = checkAmounts([98, 137], stepped);

    expect(problems.map((problem) => problem.code)).toEqual([
      'BID_OUT_OF_RANGE',
      'BID_INVALID_STEP',
    ]);
    // 98 is already explained; repeating it as a step problem would only confuse.
    expect(problems[1].amounts).toEqual([137]);
  });

  it('says nothing about an empty list; the DTO refuses that first', () => {
    expect(checkAmounts([], PENNY_RANGE)).toEqual([]);
  });
});

describe('repeatedAmounts', () => {
  it('finds an amount sent twice in one request', () => {
    expect(repeatedAmounts([137, 250, 137])).toEqual([137]);
  });

  it('reports each repeat once, however many times it was sent', () => {
    expect(repeatedAmounts([137, 137, 137, 250, 250])).toEqual([137, 250]);
  });

  it('is happy with a list of distinct amounts', () => {
    expect(repeatedAmounts([137, 250, 1_005])).toEqual([]);
  });
});
