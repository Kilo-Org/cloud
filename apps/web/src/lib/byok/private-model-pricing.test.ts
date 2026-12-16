import { describe, expect, test } from '@jest/globals';
import { editTier, parseModelPricing } from './private-model-pricing';

describe('private model pricing entry', () => {
  const base = {
    ...editTier(),
    start: '0',
    input: '0.15',
    output: '0.6',
    cacheRead: '0',
    reasoning: '2',
  };

  test('distinguishes a cleared price, a zero rate and blank cache fields', () => {
    expect(parseModelPricing([]).data).toBeUndefined();
    const parsed = parseModelPricing([base, { ...base, start: '200001', input: '1' }]);
    expect(parsed.data?.[0].pricing).toEqual({
      prompt_per_million: 0.15,
      completion_per_million: 0.6,
      input_cache_read_per_million: 0,
      input_cache_write_per_million: null,
      reasoning_per_million: 2,
    });
    expect(parsed.data?.map(editTier)).toEqual([base, { ...base, start: '200001', input: '1' }]);
  });

  test.each([
    { input: '' },
    { output: ' ' },
    { cacheRead: '-1' },
    { reasoning: 'Infinity' },
    { start: '0' },
    { start: '1.5' },
  ])('rejects invalid tiers %j', update => {
    expect(parseModelPricing([base, { ...base, start: '100', ...update }]).success).toBe(false);
  });
});
