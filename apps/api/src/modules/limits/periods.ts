import { LimitPeriod } from '@qedami/shared';
import { DISPLAY_TIME_ZONE } from '../../common/clock';
import { addisToday } from '../auth/age';

/**
 * Where each spending period begins, as a UTC instant.
 *
 * The periods are calendar periods in Addis Ababa, not rolling 24-hour windows: a daily
 * limit resets at midnight here, a weekly one on Monday, a monthly one on the 1st. That
 * is what a person means by "per day", and it is the only reading that cannot be gamed
 * by bidding at 23:59.
 */
export function periodStart(period: LimitPeriod, now: Date): Date {
  const today = addisToday(now);
  const midnight = addisMidnight(today.year, today.month, today.day);

  if (period === LimitPeriod.DAILY) return midnight;

  if (period === LimitPeriod.WEEKLY) {
    // The weekday of the Addis calendar date, read off a date built in UTC.
    const weekday = new Date(Date.UTC(today.year, today.month - 1, today.day)).getUTCDay();
    const sinceMonday = (weekday + 6) % 7;
    return new Date(midnight.getTime() - sinceMonday * 86_400_000);
  }

  return addisMidnight(today.year, today.month, 1);
}

/** Every period a limit can be set for, tightest first. */
export const LIMIT_PERIODS: LimitPeriod[] = [
  LimitPeriod.DAILY,
  LimitPeriod.WEEKLY,
  LimitPeriod.MONTHLY,
];

/**
 * The UTC instant of midnight in Addis Ababa on a given calendar date.
 *
 * Ethiopia has been UTC+3 since 1936 and has never kept daylight saving, but the offset
 * is read from the zone database rather than written in, so this stays correct if that
 * ever changes.
 */
export function addisMidnight(year: number, month: number, day: number): Date {
  const naive = Date.UTC(year, month - 1, day);
  return new Date(naive - addisOffsetMs(new Date(naive)));
}

const OFFSET_FORMATTER = new Intl.DateTimeFormat('en-US', {
  timeZone: DISPLAY_TIME_ZONE,
  timeZoneName: 'longOffset',
});

function addisOffsetMs(at: Date): number {
  const name = OFFSET_FORMATTER.formatToParts(at).find(
    (part) => part.type === 'timeZoneName',
  )?.value;

  const match = /GMT([+-])(\d{2}):(\d{2})/.exec(name ?? '');
  if (!match) return 3 * 3_600_000;

  const [, sign, hours, minutes] = match;
  const magnitude = Number(hours) * 3_600_000 + Number(minutes) * 60_000;
  return sign === '-' ? -magnitude : magnitude;
}
