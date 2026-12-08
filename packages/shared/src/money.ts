/**
 * Money helpers. Every amount in this platform is an integer number of santim.
 * 1 ETB = 100 santim. Floats are never used for money; this file is the only
 * place where money is converted to and from text.
 */

export const SANTIM_PER_ETB = 100;

export class MoneyParseError extends Error {
  constructor(
    public readonly input: string,
    reason: string,
  ) {
    super(`Cannot parse "${input}" as ETB: ${reason}`);
    this.name = 'MoneyParseError';
  }
}

/** `^-?digits(.1-2 digits)?$` — no thousands separators, no exponent, at most 2 decimals. */
const ETB_TEXT = /^(-)?(\d+)(?:\.(\d{1,2}))?$/;

/**
 * Parse a human ETB amount into santim.
 * `parseEtb("1.37") === 137`, `parseEtb("0.05") === 5`, `parseEtb("1.375")` throws.
 */
export function parseEtb(input: string): number {
  if (typeof input !== 'string') {
    throw new MoneyParseError(String(input), 'expected a string');
  }
  const text = input.trim();
  if (text === '') throw new MoneyParseError(input, 'empty');

  const match = ETB_TEXT.exec(text);
  if (!match) {
    throw new MoneyParseError(
      input,
      'expected digits with at most two decimal places, e.g. "1.37"',
    );
  }

  const [, sign, whole, fraction = ''] = match;
  const santim = Number(whole) * SANTIM_PER_ETB + Number(fraction.padEnd(2, '0'));
  if (!Number.isSafeInteger(santim)) throw new MoneyParseError(input, 'amount is too large');

  return sign === '-' ? -santim : santim;
}

/** Format santim as plain ETB text with exactly two decimals. `formatEtb(5) === "0.05"`. */
export function formatEtb(santim: number): string {
  assertSantim(santim);
  const sign = santim < 0 ? '-' : '';
  const abs = Math.abs(santim);
  const whole = Math.trunc(abs / SANTIM_PER_ETB);
  const fraction = abs % SANTIM_PER_ETB;
  return `${sign}${whole}.${String(fraction).padStart(2, '0')}`;
}

/** Format for display, e.g. `formatEtbWithUnit(137) === "ETB 1.37"`. */
export function formatEtbWithUnit(santim: number): string {
  return `ETB ${formatEtb(santim)}`;
}

export function isSantim(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value);
}

export function assertSantim(value: unknown): asserts value is number {
  if (!isSantim(value)) {
    throw new TypeError(`Money must be an integer number of santim, got ${String(value)}`);
  }
}

/** True when `amount` sits on the auction's bid grid: min <= a <= max and (a - min) % step === 0. */
export function isOnBidGrid(
  amountSantim: number,
  minSantim: number,
  maxSantim: number,
  stepSantim: number,
): boolean {
  assertSantim(amountSantim);
  if (amountSantim < minSantim || amountSantim > maxSantim) return false;
  if (stepSantim <= 0) return false;
  return (amountSantim - minSantim) % stepSantim === 0;
}
