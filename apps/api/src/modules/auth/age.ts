import { DISPLAY_TIME_ZONE } from '../../common/clock';

export const MIN_AGE_YEARS = 18;

export interface CalendarDate {
  year: number;
  month: number;
  day: number;
}

const ADDIS_FORMATTER = new Intl.DateTimeFormat('en-CA', {
  timeZone: DISPLAY_TIME_ZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

/** Today's calendar date in Addis Ababa, which is where the 18+ rule is judged. */
export function addisToday(now: Date): CalendarDate {
  const parts = ADDIS_FORMATTER.formatToParts(now);
  const value = (type: string) => Number(parts.find((part) => part.type === type)?.value);
  return { year: value('year'), month: value('month'), day: value('day') };
}

/** A `@db.Date` column comes back as UTC midnight; read its calendar date, not local time. */
export function toCalendarDate(date: Date): CalendarDate {
  return { year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate() };
}

/** Whole years between a date of birth and today in Addis Ababa. */
export function calculateAge(dateOfBirth: Date, now: Date): number {
  const born = toCalendarDate(dateOfBirth);
  const today = addisToday(now);

  let age = today.year - born.year;
  const hadBirthday =
    today.month > born.month || (today.month === born.month && today.day >= born.day);
  if (!hadBirthday) age -= 1;

  return age;
}

export function isAdult(dateOfBirth: Date, now: Date, minAge = MIN_AGE_YEARS): boolean {
  return calculateAge(dateOfBirth, now) >= minAge;
}

/** Parse a `YYYY-MM-DD` body field into the UTC midnight a `@db.Date` column stores. */
export function parseBirthDate(input: string): Date | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(input.trim());
  if (!match) return null;

  const [, year, month, day] = match;
  const date = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)));

  // Rejects 2026-02-31 and friends, which Date would roll over silently.
  if (
    date.getUTCFullYear() !== Number(year) ||
    date.getUTCMonth() !== Number(month) - 1 ||
    date.getUTCDate() !== Number(day)
  ) {
    return null;
  }
  return date;
}
