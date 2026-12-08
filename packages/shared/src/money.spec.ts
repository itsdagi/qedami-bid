import {
  SANTIM_PER_ETB,
  MoneyParseError,
  parseEtb,
  formatEtb,
  formatEtbWithUnit,
  isSantim,
  assertSantim,
  isOnBidGrid,
} from './money';

describe('parseEtb', () => {
  it('parses the spec examples', () => {
    expect(parseEtb('1.37')).toBe(137);
    expect(parseEtb('0.05')).toBe(5);
    expect(parseEtb('100')).toBe(10000);
    expect(parseEtb('0')).toBe(0);
  });

  it('parses one decimal place as tens of santim', () => {
    expect(parseEtb('1.3')).toBe(130);
  });

  it('trims surrounding spaces', () => {
    expect(parseEtb('  2.10  ')).toBe(210);
  });

  it('parses negative amounts', () => {
    expect(parseEtb('-1.37')).toBe(-137);
  });

  it('throws on more than two decimals', () => {
    expect(() => parseEtb('1.375')).toThrow(MoneyParseError);
  });

  it.each(['', '  ', 'abc', '1,000', '1.2.3', '1e2', '.5', '1.', '+1.00', '١.٣٧'])(
    'throws on %p',
    (bad) => {
      expect(() => parseEtb(bad)).toThrow(MoneyParseError);
    },
  );

  it('throws on a non-string', () => {
    expect(() => parseEtb(1.37 as unknown as string)).toThrow(MoneyParseError);
  });
});

describe('formatEtb', () => {
  it('formats the spec examples', () => {
    expect(formatEtb(5)).toBe('0.05');
    expect(formatEtb(137)).toBe('1.37');
    expect(formatEtb(0)).toBe('0.00');
    expect(formatEtb(10000)).toBe('100.00');
    expect(formatEtb(-137)).toBe('-1.37');
  });

  it('round-trips with parseEtb', () => {
    for (const santim of [0, 1, 5, 99, 100, 137, 30000, 123456789]) {
      expect(parseEtb(formatEtb(santim))).toBe(santim);
    }
  });

  it('refuses floats', () => {
    expect(() => formatEtb(1.5)).toThrow(TypeError);
  });

  it('adds the unit when asked', () => {
    expect(formatEtbWithUnit(137)).toBe('ETB 1.37');
  });
});

describe('santim guards', () => {
  it('recognises integers only', () => {
    expect(isSantim(137)).toBe(true);
    expect(isSantim(1.37)).toBe(false);
    expect(isSantim('137')).toBe(false);
    expect(isSantim(Number.NaN)).toBe(false);
  });

  it('asserts', () => {
    expect(() => assertSantim(1.37)).toThrow(TypeError);
    expect(() => assertSantim(137)).not.toThrow();
  });

  it('exposes the conversion factor', () => {
    expect(SANTIM_PER_ETB).toBe(100);
  });
});

describe('isOnBidGrid', () => {
  it('accepts amounts on the grid', () => {
    expect(isOnBidGrid(136, 100, 1000, 1)).toBe(true);
    expect(isOnBidGrid(137, 100, 1000, 1)).toBe(true);
    expect(isOnBidGrid(105, 100, 1000, 5)).toBe(true);
  });

  it('rejects amounts off the step', () => {
    expect(isOnBidGrid(137, 100, 1000, 5)).toBe(false);
  });

  it('rejects amounts out of range', () => {
    expect(isOnBidGrid(99, 100, 1000, 1)).toBe(false);
    expect(isOnBidGrid(1001, 100, 1000, 1)).toBe(false);
  });
});
