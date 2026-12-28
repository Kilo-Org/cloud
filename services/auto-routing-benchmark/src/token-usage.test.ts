import { describe, expect, it } from 'vitest';
import { normalizeInputTokenUsage, toSummaryInputTokenUsage } from './token-usage';

describe('normalizeInputTokenUsage', () => {
  it('sums uncached input, cache reads and cache writes into total input', () => {
    expect(
      normalizeInputTokenUsage({
        input: 10,
        cacheRead: 30,
        cacheWrite: 20,
        cachedTokens: 25,
      })
    ).toEqual({ inputTokens: 60, cachedInputTokens: 25, inputOverflowed: false });
    expect(normalizeInputTokenUsage({ input: 0 })).toEqual({
      inputTokens: 0,
      cachedInputTokens: null,
      inputOverflowed: false,
    });
    expect(normalizeInputTokenUsage({})).toEqual({
      inputTokens: null,
      cachedInputTokens: null,
      inputOverflowed: false,
    });
  });

  it('returns null for a summed total beyond the safe-integer range', () => {
    expect(
      normalizeInputTokenUsage({
        input: Number.MAX_SAFE_INTEGER,
        cacheRead: 2,
      })
    ).toEqual({ inputTokens: null, cachedInputTokens: 2, inputOverflowed: true });
    expect(
      normalizeInputTokenUsage({
        input: Number.MAX_SAFE_INTEGER,
        cacheWrite: Number.MAX_SAFE_INTEGER,
      })
    ).toEqual({ inputTokens: null, cachedInputTokens: null, inputOverflowed: true });
  });
});

describe('toSummaryInputTokenUsage', () => {
  it('subtracts the cached-read subset so persisted input and cache counts stay disjoint', () => {
    expect(toSummaryInputTokenUsage({ inputTokens: 150, cachedInputTokens: 50 })).toEqual({
      inputTokens: 100,
      cachedInputTokens: 50,
    });
    expect(toSummaryInputTokenUsage({ inputTokens: 36, cachedInputTokens: null })).toEqual({
      inputTokens: 36,
      cachedInputTokens: null,
    });
    expect(toSummaryInputTokenUsage({ inputTokens: null, cachedInputTokens: 50 })).toEqual({
      inputTokens: null,
      cachedInputTokens: 50,
    });
  });

  it('clamps a cached-read count larger than the reported total input', () => {
    expect(toSummaryInputTokenUsage({ inputTokens: 10, cachedInputTokens: 25 })).toEqual({
      inputTokens: 0,
      cachedInputTokens: 10,
    });
  });
});
