import { DEFAULT_METRICS_DAYS, resolveMetricsRange } from './metrics.range';
import { ApiError } from '../../common/errors/api-error';

const NOW = new Date('2026-12-11T09:30:00.000Z');

describe('resolveMetricsRange (B12)', () => {
  it('defaults to the last thirty days, ending now', () => {
    const range = resolveMetricsRange(undefined, undefined, NOW);

    expect(range.to).toEqual(NOW);
    expect(range.to.getTime() - range.from.getTime()).toBe(DEFAULT_METRICS_DAYS * 86_400_000);
  });

  it('reads a bare date as a whole day in Addis Ababa', () => {
    const range = resolveMetricsRange('2026-12-11', '2026-12-11', NOW);

    // Midnight on the 11th in Addis is 21:00 UTC on the 10th, and the day runs 24 hours.
    expect(range.from.toISOString()).toBe('2026-12-10T21:00:00.000Z');
    expect(range.to.toISOString()).toBe('2026-12-11T21:00:00.000Z');
  });

  it('includes the whole of the last day asked for, not just its first instant', () => {
    const range = resolveMetricsRange('2026-12-01', '2026-12-07', NOW);

    expect(range.to.getTime() - range.from.getTime()).toBe(7 * 86_400_000);
  });

  it('takes a full timestamp as the instant it names', () => {
    const range = resolveMetricsRange('2026-12-11T06:00:00.000Z', '2026-12-11T08:00:00.000Z', NOW);

    expect(range.from.toISOString()).toBe('2026-12-11T06:00:00.000Z');
    expect(range.to.toISOString()).toBe('2026-12-11T08:00:00.000Z');
  });

  it('counts back from an explicit end when no start is given', () => {
    const range = resolveMetricsRange(undefined, '2026-12-11T00:00:00.000Z', NOW);

    expect(range.to.toISOString()).toBe('2026-12-11T00:00:00.000Z');
    expect(range.from.toISOString()).toBe('2026-11-11T00:00:00.000Z');
  });

  it('refuses a window that runs backwards, and one with no width', () => {
    expect(() => resolveMetricsRange('2026-12-11', '2026-12-01', NOW)).toThrow(ApiError);

    // Same instant at both ends: nothing happened in no time.
    expect(() =>
      resolveMetricsRange('2026-12-11T06:00:00.000Z', '2026-12-11T06:00:00.000Z', NOW),
    ).toThrow(ApiError);
    expect(messageOf(() => resolveMetricsRange('2026-12-11', '2026-12-01', NOW))).toContain(
      'from must be before to',
    );
  });

  it('refuses something that is not a date at all', () => {
    expect(() => resolveMetricsRange('last Tuesday', undefined, NOW)).toThrow(ApiError);
  });
});

/** `ApiError` carries its text in the response body, not in `Error.message`. */
function messageOf(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    const body = (error as ApiError).getResponse() as { error: { message: string } };
    return body.error.message;
  }
  throw new Error('Expected the call to throw');
}
