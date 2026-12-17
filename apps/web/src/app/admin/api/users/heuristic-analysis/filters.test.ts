import { parseUsageFilters } from './filters';

function parse(query: string) {
  return parseUsageFilters(new URLSearchParams(query));
}

describe('parseUsageFilters', () => {
  test('defaults to the relative time window with no other filters', () => {
    expect(parse('')).toEqual({
      ok: true,
      filters: {
        from: null,
        to: null,
        interval: '7 days',
        model: null,
        sessionId: null,
        minCost: null,
        maxCost: null,
      },
    });
  });

  test('an explicit range replaces the relative window', () => {
    const result = parse('since=30d&from=2026-10-01T00:00:00Z&to=2026-10-02T12:00:00Z');
    expect(result).toEqual({
      ok: true,
      filters: expect.objectContaining({
        from: new Date('2026-10-01T00:00:00Z'),
        to: new Date('2026-10-02T12:00:00Z'),
        interval: null,
      }),
    });
  });

  test('converts dollar cost bounds to microdollars and trims text filters', () => {
    const result = parse('minCost=0.000001&maxCost=1.5&model=%20gpt-x%20&sessionId=abc');
    expect(result).toEqual({
      ok: true,
      filters: expect.objectContaining({
        minCost: 1,
        maxCost: 1_500_000,
        model: 'gpt-x',
        sessionId: 'abc',
      }),
    });
  });

  test('rounds a cost floor up and a ceiling down to whole microdollars', () => {
    expect(parse('minCost=0.0000004&maxCost=0.0000016')).toEqual({
      ok: true,
      filters: expect.objectContaining({ minCost: 1, maxCost: 1 }),
    });
    expect(parse('minCost=1.1&maxCost=1.1')).toEqual({
      ok: true,
      filters: expect.objectContaining({ minCost: 1_100_000, maxCost: 1_100_000 }),
    });
  });

  test.each([
    ['from=not-a-date', 'from and to must be ISO 8601 dates'],
    ['from=2026-10-02T00:00:00Z&to=2026-10-01T00:00:00Z', 'from must be before to'],
    ['minCost=-1', 'minCost and maxCost must be non-negative dollar amounts'],
    ['maxCost=abc', 'minCost and maxCost must be non-negative dollar amounts'],
    ['minCost=1e308', 'minCost and maxCost must be non-negative dollar amounts'],
    ['maxCost=1e10', 'minCost and maxCost must be non-negative dollar amounts'],
    ['minCost=2&maxCost=1', 'minCost must not exceed maxCost'],
  ])('rejects %s', (query, error) => {
    expect(parse(query)).toEqual({ ok: false, error });
  });
});
