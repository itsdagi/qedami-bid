import { inQuietHours, nextSendableAt, QUIET_FROM_HOUR, QUIET_UNTIL_HOUR } from './quiet-hours';

/** Addis Ababa is UTC+3, so 22:00 local is 19:00 UTC and 07:00 local is 04:00 UTC. */
describe('quiet hours', () => {
  const at = (utc: string): Date => new Date(utc);

  describe('inQuietHours', () => {
    it('is quiet from 22:00 to 07:00 in Addis Ababa', () => {
      expect(inQuietHours(at('2026-12-11T19:00:00.000Z'))).toBe(true); // 22:00
      expect(inQuietHours(at('2026-12-11T20:30:00.000Z'))).toBe(true); // 23:30
      expect(inQuietHours(at('2026-12-11T22:00:00.000Z'))).toBe(true); // 01:00 next day
      expect(inQuietHours(at('2026-12-12T03:59:00.000Z'))).toBe(true); // 06:59
    });

    it('is not quiet during the day', () => {
      expect(inQuietHours(at('2026-12-12T04:00:00.000Z'))).toBe(false); // 07:00
      expect(inQuietHours(at('2026-12-11T09:00:00.000Z'))).toBe(false); // 12:00
      expect(inQuietHours(at('2026-12-11T18:59:00.000Z'))).toBe(false); // 21:59
    });

    it('reads the hours from the constants, not from UTC', () => {
      // 22:00 UTC is 01:00 in Addis: quiet there, the middle of the evening here.
      expect(QUIET_FROM_HOUR).toBe(22);
      expect(QUIET_UNTIL_HOUR).toBe(7);
      expect(at('2026-12-11T22:00:00.000Z').getUTCHours()).toBe(22);
      expect(inQuietHours(at('2026-12-11T22:00:00.000Z'))).toBe(true);
    });
  });

  describe('nextSendableAt', () => {
    it('leaves a daytime message alone', () => {
      const noon = at('2026-12-11T09:00:00.000Z');
      expect(nextSendableAt(noon)).toEqual(noon);
    });

    it('holds a 23:00 message until 07:00 the next morning', () => {
      // 20:00 UTC on the 11th is 23:00 in Addis; 07:00 on the 12th is 04:00 UTC.
      expect(nextSendableAt(at('2026-12-11T20:00:00.000Z')).toISOString()).toBe(
        '2026-12-12T04:00:00.000Z',
      );
    });

    it('holds an after-midnight message until the morning that has already begun', () => {
      // 22:30 UTC on the 11th is 01:30 on the 12th in Addis.
      expect(nextSendableAt(at('2026-12-11T22:30:00.000Z')).toISOString()).toBe(
        '2026-12-12T04:00:00.000Z',
      );
    });

    it('crosses the end of a month', () => {
      // 20:00 UTC on 31 December is 23:00 local; the morning is 1 January.
      expect(nextSendableAt(at('2026-12-31T20:00:00.000Z')).toISOString()).toBe(
        '2027-01-01T04:00:00.000Z',
      );
    });

    it('never moves a message backwards, and never into quiet hours', () => {
      for (let hour = 0; hour < 24; hour += 1) {
        const now = new Date(Date.UTC(2026, 11, 11, hour, 17));
        const sendAt = nextSendableAt(now);

        expect(sendAt.getTime()).toBeGreaterThanOrEqual(now.getTime());
        expect(inQuietHours(sendAt)).toBe(false);
      }
    });
  });
});
