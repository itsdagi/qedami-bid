/**
 * Durations are configured as short strings (`15m`, `30d`) and used as milliseconds,
 * seconds or cookie max-age. One parser, so the three never drift apart.
 */

const UNIT_MS: Record<string, number> = {
  ms: 1,
  s: 1000,
  m: 60 * 1000,
  h: 60 * 60 * 1000,
  d: 24 * 60 * 60 * 1000,
};

const PATTERN = /^(\d+)(ms|s|m|h|d)$/;

export class DurationParseError extends Error {
  constructor(input: string) {
    super(`Cannot parse "${input}" as a duration. Use a form like 900s, 15m, 24h or 30d.`);
    this.name = 'DurationParseError';
  }
}

/** `parseDurationMs("15m") === 900000`. */
export function parseDurationMs(input: string): number {
  const match = PATTERN.exec(String(input).trim());
  if (!match) throw new DurationParseError(input);

  const [, amount, unit] = match;
  return Number(amount) * (UNIT_MS[unit as string] as number);
}

export function parseDurationSeconds(input: string): number {
  return Math.floor(parseDurationMs(input) / 1000);
}
