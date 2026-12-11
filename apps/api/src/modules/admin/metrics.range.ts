import { addisInstant } from '../../common/addis';
import { ApiError } from '../../common/errors/api-error';

/** How far back `GET /admin/metrics` looks when nobody says. */
export const DEFAULT_METRICS_DAYS = 30;

export interface MetricsRange {
  from: Date;
  to: Date;
}

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Turn `?from=&to=` into an instant pair.
 *
 * A bare date means a day in Addis Ababa, not in UTC: an admin asking for
 * `from=2026-12-11&to=2026-12-11` means that Thursday as they lived it, so the range
 * runs from local midnight to the next local midnight. Three hours of a report is
 * worth the special case. A full timestamp is taken as the instant it says.
 */
export function resolveMetricsRange(
  from: string | undefined,
  to: string | undefined,
  now: Date,
): MetricsRange {
  const end = to === undefined ? now : parseBoundary(to, 'to', true);
  const start =
    from === undefined
      ? new Date(end.getTime() - DEFAULT_METRICS_DAYS * 86_400_000)
      : parseBoundary(from, 'from', false);

  if (start >= end) {
    throw ApiError.validation('from must be before to', {
      from: start.toISOString(),
      to: end.toISOString(),
    });
  }
  return { from: start, to: end };
}

function parseBoundary(value: string, field: string, exclusiveEnd: boolean): Date {
  if (DATE_ONLY.test(value)) {
    const [year, month, day] = value.split('-').map(Number);
    // `to=2026-12-11` includes the whole of the 11th, so the boundary is the 12th.
    const midnight = addisInstant(year, month, day + (exclusiveEnd ? 1 : 0));
    if (Number.isNaN(midnight.getTime())) {
      throw ApiError.validation(`${field} must be a real date`);
    }
    return midnight;
  }

  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    throw ApiError.validation(`${field} must be an ISO-8601 date or timestamp`);
  }
  return parsed;
}
