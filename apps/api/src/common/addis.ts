import { DISPLAY_TIME_ZONE } from './clock';

/**
 * Reading the wall clock in Addis Ababa.
 *
 * Storage and the API are UTC; a few rules are about the hour a person sees on their
 * phone — quiet hours for SMS, the day a spending limit resets. Those belong here, in
 * one place, read from the zone database rather than written as a fixed `+03:00`.
 * Ethiopia has been UTC+3 since 1936 and has never kept daylight saving, so this will
 * almost certainly never matter; it costs one `Intl` lookup to be right if it ever does.
 */

const PARTS = new Intl.DateTimeFormat('en-GB', {
  timeZone: DISPLAY_TIME_ZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

const OFFSET = new Intl.DateTimeFormat('en-US', {
  timeZone: DISPLAY_TIME_ZONE,
  timeZoneName: 'longOffset',
});

export interface AddisTime {
  year: number;
  /** 1–12. */
  month: number;
  day: number;
  /** 0–23. */
  hour: number;
  minute: number;
}

/** The local date and time in Addis Ababa at a given instant. */
export function addisTime(at: Date): AddisTime {
  const parts = PARTS.formatToParts(at);
  const read = (type: Intl.DateTimeFormatPartTypes): number =>
    Number(parts.find((part) => part.type === type)?.value ?? '0');

  return {
    year: read('year'),
    month: read('month'),
    day: read('day'),
    hour: read('hour'),
    minute: read('minute'),
  };
}

/** The hour of the day in Addis Ababa, 0–23. */
export function addisHour(at: Date): number {
  return addisTime(at).hour;
}

/** The UTC instant of a local Addis Ababa date and hour. */
export function addisInstant(year: number, month: number, day: number, hour = 0): Date {
  const naive = Date.UTC(year, month - 1, day, hour);
  return new Date(naive - addisOffsetMs(new Date(naive)));
}

/** Addis Ababa's offset from UTC in milliseconds at a given instant. */
export function addisOffsetMs(at: Date): number {
  const name = OFFSET.formatToParts(at).find((part) => part.type === 'timeZoneName')?.value;

  const match = /GMT([+-])(\d{2}):(\d{2})/.exec(name ?? '');
  if (!match) return 3 * 3_600_000;

  const [, sign, hours, minutes] = match;
  const magnitude = Number(hours) * 3_600_000 + Number(minutes) * 60_000;
  return sign === '-' ? -magnitude : magnitude;
}
