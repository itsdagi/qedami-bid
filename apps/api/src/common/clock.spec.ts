import { Clock, FixedClock, SystemClock, DISPLAY_TIME_ZONE } from './clock';

describe('SystemClock', () => {
  it('returns the current time', () => {
    const clock: Clock = new SystemClock();
    const before = Date.now();
    const now = clock.nowMs();
    expect(now).toBeGreaterThanOrEqual(before);
    expect(now).toBeLessThanOrEqual(Date.now());
  });
});

describe('FixedClock', () => {
  it('freezes time', () => {
    const clock = new FixedClock(new Date('2026-12-20T09:00:00.000Z'));
    expect(clock.isoNow()).toBe('2026-12-20T09:00:00.000Z');
    expect(clock.isoNow()).toBe('2026-12-20T09:00:00.000Z');
  });

  it('moves time', () => {
    const clock = new FixedClock(new Date('2026-12-20T09:00:00.000Z'));
    clock.advanceSeconds(90);
    expect(clock.isoNow()).toBe('2026-12-20T09:01:30.000Z');
    clock.advanceHours(2);
    expect(clock.isoNow()).toBe('2026-12-20T11:01:30.000Z');
    clock.advanceDays(1);
    expect(clock.isoNow()).toBe('2026-12-21T11:01:30.000Z');
    clock.set('2027-01-01T00:00:00.000Z');
    expect(clock.isoNow()).toBe('2027-01-01T00:00:00.000Z');
  });

  it('does not leak its internal date', () => {
    const clock = new FixedClock(new Date('2026-12-20T09:00:00.000Z'));
    const now = clock.now();
    now.setFullYear(1999);
    expect(clock.isoNow()).toBe('2026-12-20T09:00:00.000Z');
  });

  it('offers relative helpers', () => {
    const clock = new FixedClock(new Date('2026-12-20T09:00:00.000Z'));
    expect(clock.plusMinutes(15).toISOString()).toBe('2026-12-20T09:15:00.000Z');
    expect(clock.plusHours(48).toISOString()).toBe('2026-12-22T09:00:00.000Z');
  });

  it('names the display timezone', () => {
    expect(DISPLAY_TIME_ZONE).toBe('Africa/Addis_Ababa');
  });
});
