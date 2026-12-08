import { buildPage, pageSize, DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE } from './pagination';

const rows = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `id-${i}` }));

describe('buildPage', () => {
  it('returns no cursor when the page is not full', () => {
    const page = buildPage(rows(3), 20);
    expect(page.data).toHaveLength(3);
    expect(page.meta.nextCursor).toBeNull();
    expect(page.meta.count).toBe(3);
  });

  it('trims the extra row and returns its predecessor as the cursor', () => {
    const page = buildPage(rows(21), 20);
    expect(page.data).toHaveLength(20);
    expect(page.meta.nextCursor).toBe('id-19');
  });

  it('handles an empty result', () => {
    const page = buildPage([], 20);
    expect(page.data).toEqual([]);
    expect(page.meta.nextCursor).toBeNull();
  });
});

describe('pageSize', () => {
  it('defaults and clamps', () => {
    expect(pageSize(undefined)).toBe(DEFAULT_PAGE_SIZE);
    expect(pageSize(0)).toBe(DEFAULT_PAGE_SIZE);
    expect(pageSize(5)).toBe(5);
    expect(pageSize(1000)).toBe(MAX_PAGE_SIZE);
  });
});
