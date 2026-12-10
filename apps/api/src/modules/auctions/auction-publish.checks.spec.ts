import {
  checkPublishable,
  possibleAmountCount,
  MIN_ENTRY_FEE_SANTIM,
  MIN_LEAD_MINUTES,
  MIN_OPEN_MINUTES,
  MIN_POSSIBLE_AMOUNTS,
  type PublishCandidate,
} from './auction-publish.checks';

const NOW = new Date('2026-12-10T08:00:00.000Z');
const MINUTE = 60 * 1000;
const CONTEXT = { now: NOW, settlementWindowMinutes: 15 };

function candidate(overrides: Partial<PublishCandidate> = {}): PublishCandidate {
  const startsAt = new Date(NOW.getTime() + 60 * MINUTE);

  return {
    titleAm: 'ሳምሱንግ A55',
    titleEn: 'Samsung A55',
    descriptionAm: 'መግለጫ',
    descriptionEn: 'Description',
    images: ['auctions/202612/a.jpg'],
    minBidSantim: 1,
    maxBidSantim: 10_000,
    bidStepSantim: 1,
    entryFeeSantim: 2_000,
    startsAt,
    closesAt: new Date(startsAt.getTime() + 48 * 60 * MINUTE),
    resultsAt: new Date(startsAt.getTime() + 48 * 60 * MINUTE + 30 * MINUTE),
    ...overrides,
  };
}

/** The fields the checks complained about, in the order they were reported. */
function fields(overrides: Partial<PublishCandidate> = {}): string[] {
  return checkPublishable(candidate(overrides), CONTEXT).map((problem) => problem.field);
}

describe('possibleAmountCount', () => {
  it('counts both ends of an inclusive range', () => {
    expect(
      possibleAmountCount(candidate({ minBidSantim: 1, maxBidSantim: 10, bidStepSantim: 1 })),
    ).toBe(10);
  });

  it('counts steps, not santim', () => {
    expect(
      possibleAmountCount(candidate({ minBidSantim: 0, maxBidSantim: 1_000, bidStepSantim: 100 })),
    ).toBe(11);
  });

  it('refuses a step that does not divide the range', () => {
    expect(
      possibleAmountCount(candidate({ minBidSantim: 1, maxBidSantim: 1_000, bidStepSantim: 300 })),
    ).toBeNull();
  });
});

describe('checkPublishable', () => {
  it('passes a complete auction', () => {
    expect(checkPublishable(candidate(), CONTEXT)).toEqual([]);
  });

  it.each(['titleAm', 'titleEn', 'descriptionAm', 'descriptionEn'] as const)(
    'needs %s',
    (field) => {
      expect(fields({ [field]: '   ' })).toEqual([field]);
    },
  );

  it('needs at least one image', () => {
    expect(fields({ images: [] })).toEqual(['images']);
  });

  it('needs a bid range that goes somewhere', () => {
    expect(fields({ minBidSantim: 10_000, maxBidSantim: 10_000 })).toEqual([
      'maxBidSantim',
      'bidStepSantim',
    ]);
  });

  it(`needs at least ${MIN_POSSIBLE_AMOUNTS} possible amounts`, () => {
    const problems = checkPublishable(
      candidate({ minBidSantim: 1, maxBidSantim: 50, bidStepSantim: 1 }),
      CONTEXT,
    );

    expect(problems).toHaveLength(1);
    expect(problems[0].field).toBe('bidStepSantim');
    expect(problems[0].constraints[0]).toContain('50 amounts');
  });

  it('accepts exactly the minimum number of amounts', () => {
    expect(fields({ minBidSantim: 1, maxBidSantim: 100, bidStepSantim: 1 })).toEqual([]);
  });

  it('needs a step that divides the range exactly', () => {
    // The span is 9,999 santim, which 7 does not divide: 10,000 would be unreachable.
    expect(fields({ minBidSantim: 1, maxBidSantim: 10_000, bidStepSantim: 7 })).toEqual([
      'bidStepSantim',
    ]);
  });

  it(`needs an entry fee of at least ${MIN_ENTRY_FEE_SANTIM} santim`, () => {
    expect(fields({ entryFeeSantim: MIN_ENTRY_FEE_SANTIM - 1 })).toEqual(['entryFeeSantim']);
    expect(fields({ entryFeeSantim: MIN_ENTRY_FEE_SANTIM })).toEqual([]);
  });

  it(`needs ${MIN_LEAD_MINUTES} minutes of notice before it starts`, () => {
    const soon = new Date(NOW.getTime() + 4 * MINUTE);
    expect(
      fields({
        startsAt: soon,
        closesAt: new Date(soon.getTime() + 60 * MINUTE),
        resultsAt: new Date(soon.getTime() + 90 * MINUTE),
      }),
    ).toEqual(['startsAt']);
  });

  it(`needs to stay open for ${MIN_OPEN_MINUTES} minutes`, () => {
    const startsAt = new Date(NOW.getTime() + 60 * MINUTE);
    expect(
      fields({
        startsAt,
        closesAt: new Date(startsAt.getTime() + 59 * MINUTE),
        resultsAt: new Date(startsAt.getTime() + 120 * MINUTE),
      }),
    ).toEqual(['closesAt']);
  });

  it('names resultsAt when the settlement window is too short', () => {
    const startsAt = new Date(NOW.getTime() + 60 * MINUTE);
    const closesAt = new Date(startsAt.getTime() + 120 * MINUTE);

    const problems = checkPublishable(
      candidate({ startsAt, closesAt, resultsAt: new Date(closesAt.getTime() + 5 * MINUTE) }),
      CONTEXT,
    );

    expect(problems).toEqual([
      {
        field: 'resultsAt',
        constraints: ['resultsAt must be at least 15 minutes after closesAt'],
      },
    ]);
  });

  it('accepts a settlement window of exactly the configured length', () => {
    const startsAt = new Date(NOW.getTime() + 60 * MINUTE);
    const closesAt = new Date(startsAt.getTime() + 120 * MINUTE);

    expect(
      fields({ startsAt, closesAt, resultsAt: new Date(closesAt.getTime() + 15 * MINUTE) }),
    ).toEqual([]);
  });

  it('reports every problem at once, so a draft can be fixed in one pass', () => {
    const problems = checkPublishable(
      candidate({
        titleEn: '',
        images: [],
        entryFeeSantim: 1,
        minBidSantim: 5,
        maxBidSantim: 5,
      }),
      CONTEXT,
    );

    expect(problems.map((problem) => problem.field)).toEqual([
      'titleEn',
      'images',
      'maxBidSantim',
      'bidStepSantim',
      'entryFeeSantim',
    ]);
  });
});
