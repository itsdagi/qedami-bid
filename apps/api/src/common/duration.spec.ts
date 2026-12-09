import { DurationParseError, parseDurationMs, parseDurationSeconds } from './duration';

describe('parseDurationMs', () => {
  it.each([
    ['500ms', 500],
    ['30s', 30_000],
    ['15m', 900_000],
    ['24h', 86_400_000],
    ['30d', 2_592_000_000],
  ])('parses %s', (input, expected) => {
    expect(parseDurationMs(input)).toBe(expected);
  });

  it('trims whitespace', () => {
    expect(parseDurationMs('  15m ')).toBe(900_000);
  });

  it.each(['', '15', 'm', '15 m', '-5m', '1.5h', '15 minutes', '15M'])('rejects %p', (input) => {
    expect(() => parseDurationMs(input)).toThrow(DurationParseError);
  });
});

describe('parseDurationSeconds', () => {
  it('converts to whole seconds', () => {
    expect(parseDurationSeconds('15m')).toBe(900);
    expect(parseDurationSeconds('30d')).toBe(2_592_000);
    expect(parseDurationSeconds('500ms')).toBe(0);
  });
});
