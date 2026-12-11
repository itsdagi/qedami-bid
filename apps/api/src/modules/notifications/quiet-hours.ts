import { addisInstant, addisTime } from '../../common/addis';

/** Quiet hours in Addis Ababa: nothing non-urgent rings a phone between these hours. */
export const QUIET_FROM_HOUR = 22;
export const QUIET_UNTIL_HOUR = 7;

/** True when the local time in Addis Ababa is inside quiet hours. */
export function inQuietHours(at: Date): boolean {
  const hour = addisTime(at).hour;
  return hour >= QUIET_FROM_HOUR || hour < QUIET_UNTIL_HOUR;
}

/**
 * When a non-urgent SMS may go out: now, or 07:00 in Addis Ababa if now is the middle
 * of the night. The message is never dropped, only held — somebody who placed a bid at
 * 23:30 still hears what happened to it, just not at 23:30.
 *
 * The window straddles midnight, so 23:00 waits for the next morning while 03:00 waits
 * for the one that has already begun.
 */
export function nextSendableAt(now: Date): Date {
  if (!inQuietHours(now)) return now;

  const { year, month, day, hour } = addisTime(now);

  // Late evening: the next 07:00 is tomorrow's. After midnight: it is today's.
  // `Date.UTC` rolls a day past the end of the month over for us.
  const morning = hour >= QUIET_FROM_HOUR ? day + 1 : day;
  return addisInstant(year, month, morning, QUIET_UNTIL_HOUR);
}
