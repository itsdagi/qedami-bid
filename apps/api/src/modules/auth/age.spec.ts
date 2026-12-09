import { addisToday, calculateAge, isAdult, parseBirthDate, toCalendarDate } from './age';

describe('addisToday', () => {
  it('uses Addis Ababa, not UTC, to decide the date', () => {
    // 21:30 UTC is already the next day in Addis Ababa (UTC+3).
    expect(addisToday(new Date('2026-12-20T21:30:00Z'))).toEqual({
      year: 2026,
      month: 12,
      day: 21,
    });
    expect(addisToday(new Date('2026-12-20T20:59:00Z'))).toEqual({
      year: 2026,
      month: 12,
      day: 20,
    });
  });
});

describe('calculateAge', () => {
  const now = new Date('2026-12-20T09:00:00Z');

  it('counts whole years', () => {
    expect(calculateAge(new Date('2000-12-20T00:00:00Z'), now)).toBe(26);
    expect(calculateAge(new Date('2008-12-20T00:00:00Z'), now)).toBe(18);
  });

  it('turns 18 on the birthday itself', () => {
    expect(isAdult(new Date('2008-12-20T00:00:00Z'), now)).toBe(true);
  });

  it('is still 17 the day before the eighteenth birthday', () => {
    expect(calculateAge(new Date('2008-12-21T00:00:00Z'), now)).toBe(17);
    expect(isAdult(new Date('2008-12-21T00:00:00Z'), now)).toBe(false);
  });

  it('handles a birthday later in the year', () => {
    expect(calculateAge(new Date('2008-01-05T00:00:00Z'), now)).toBe(18);
    expect(calculateAge(new Date('2009-01-05T00:00:00Z'), now)).toBe(17);
  });

  it('uses the Addis Ababa date at the UTC day boundary', () => {
    // 22:00 UTC on the 19th is the 20th in Addis: the birthday has arrived.
    const lateEvening = new Date('2026-12-19T22:00:00Z');
    expect(isAdult(new Date('2008-12-20T00:00:00Z'), lateEvening)).toBe(true);
  });
});

describe('toCalendarDate', () => {
  it('reads the stored date in UTC', () => {
    expect(toCalendarDate(new Date('1995-06-20T00:00:00Z'))).toEqual({
      year: 1995,
      month: 6,
      day: 20,
    });
  });
});

describe('parseBirthDate', () => {
  it('parses an ISO date into UTC midnight', () => {
    expect(parseBirthDate('1995-06-20')?.toISOString()).toBe('1995-06-20T00:00:00.000Z');
  });

  it.each(['1995-6-20', '20/06/1995', '1995-02-31', '1995-13-01', 'yesterday', ''])(
    'rejects %p',
    (input) => {
      expect(parseBirthDate(input)).toBeNull();
    },
  );
});
