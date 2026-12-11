import { LimitPeriod } from '@qedami/shared';
import { addisMidnight, periodStart } from './periods';

/** Addis Ababa is UTC+3 all year, so local midnight is 21:00 UTC the day before. */
describe('addisMidnight', () => {
  it('is 21:00 UTC on the previous day', () => {
    expect(addisMidnight(2026, 12, 11).toISOString()).toBe('2026-12-10T21:00:00.000Z');
  });

  it('handles the first of a month and of a year', () => {
    expect(addisMidnight(2027, 1, 1).toISOString()).toBe('2026-12-31T21:00:00.000Z');
  });
});

describe('periodStart', () => {
  /** Friday 11 December 2026, 09:00 UTC — midday in Addis Ababa. */
  const middayFriday = new Date('2026-12-11T09:00:00.000Z');

  it('starts the day at midnight in Addis Ababa, not at midnight UTC', () => {
    expect(periodStart(LimitPeriod.DAILY, middayFriday).toISOString()).toBe(
      '2026-12-10T21:00:00.000Z',
    );
  });

  it('starts the week on the Monday before', () => {
    // Monday 7 December 2026, 00:00 in Addis.
    expect(periodStart(LimitPeriod.WEEKLY, middayFriday).toISOString()).toBe(
      '2026-12-06T21:00:00.000Z',
    );
  });

  it('starts the month on the first', () => {
    expect(periodStart(LimitPeriod.MONTHLY, middayFriday).toISOString()).toBe(
      '2026-11-30T21:00:00.000Z',
    );
  });

  it('treats a Monday as the first day of its own week', () => {
    const monday = new Date('2026-12-07T09:00:00.000Z');

    expect(periodStart(LimitPeriod.WEEKLY, monday)).toEqual(
      periodStart(LimitPeriod.DAILY, monday),
    );
  });

  it('treats a Sunday as the last day of the week that began six days earlier', () => {
    const sunday = new Date('2026-12-13T09:00:00.000Z');

    expect(periodStart(LimitPeriod.WEEKLY, sunday).toISOString()).toBe(
      '2026-12-06T21:00:00.000Z',
    );
  });

  it('puts 00:30 in Addis in the day that has just begun, not the one just ended', () => {
    // 21:30 UTC on the 10th is 00:30 on the 11th in Addis.
    const justAfterMidnight = new Date('2026-12-10T21:30:00.000Z');

    expect(periodStart(LimitPeriod.DAILY, justAfterMidnight).toISOString()).toBe(
      '2026-12-10T21:00:00.000Z',
    );
  });

  it('puts 23:30 UTC in the next Addis day, because there it is already 02:30', () => {
    const lateUtc = new Date('2026-12-11T23:30:00.000Z');

    expect(periodStart(LimitPeriod.DAILY, lateUtc).toISOString()).toBe(
      '2026-12-11T21:00:00.000Z',
    );
  });

  it('starts a new month on the 1st even when UTC still says the 30th', () => {
    // 21:30 UTC on 30 November is 00:30 on 1 December in Addis.
    const turnOfMonth = new Date('2026-11-30T21:30:00.000Z');

    expect(periodStart(LimitPeriod.MONTHLY, turnOfMonth).toISOString()).toBe(
      '2026-11-30T21:00:00.000Z',
    );
  });

  it('never returns a start in the future', () => {
    for (const period of [LimitPeriod.DAILY, LimitPeriod.WEEKLY, LimitPeriod.MONTHLY]) {
      for (const hour of [0, 3, 12, 21, 23]) {
        const now = new Date(Date.UTC(2026, 11, 11, hour, 30));
        expect(periodStart(period, now).getTime()).toBeLessThanOrEqual(now.getTime());
      }
    }
  });
});
