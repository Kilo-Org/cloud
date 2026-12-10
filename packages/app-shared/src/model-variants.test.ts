import { describe, expect, it } from 'vitest';

import {
  findModelVariantKeys,
  getModelVariantKeys,
  getModelVariants,
  getReasoningOptionVariantEfforts,
  reasoningOptionsToVariants,
} from './model-variants';

const on = (effort: string) => ({ reasoning: { enabled: true, effort } });

describe('reasoningOptionsToVariants', () => {
  it('builds one variant per effort', () => {
    expect(
      reasoningOptionsToVariants([{ type: 'effort', values: ['none', 'low', 'high'] }], 'openai')
    ).toStrictEqual({
      none: { reasoning: { enabled: false, effort: 'none' } },
      low: on('low'),
      high: on('high'),
    });
  });

  it('adds the matching verbosity to Anthropic effort variants', () => {
    expect(
      reasoningOptionsToVariants([{ type: 'effort', values: ['none', 'low', 'max'] }], 'anthropic')
    ).toStrictEqual({
      none: { reasoning: { enabled: false, effort: 'none' } },
      low: { ...on('low'), verbosity: 'low' },
      max: { ...on('max'), verbosity: 'max' },
    });
  });

  it('turns a lone toggle into instant and thinking without verbosity', () => {
    expect(reasoningOptionsToVariants([{ type: 'toggle' }], 'anthropic')).toStrictEqual({
      instant: { reasoning: { enabled: false, effort: 'none' } },
      thinking: on('high'),
    });
  });

  it('keeps a single thinking variant for reasoning that is always on', () => {
    expect(reasoningOptionsToVariants([], undefined)).toStrictEqual({ thinking: on('high') });
  });

  it('adds none for a toggle next to effort values', () => {
    expect(
      Object.keys(
        reasoningOptionsToVariants(
          [{ type: 'toggle' }, { type: 'effort', values: ['low', 'high'] }],
          undefined
        ) ?? {}
      )
    ).toEqual(['none', 'low', 'high']);
  });

  it('drops unknown entries and effort values', () => {
    expect(
      reasoningOptionsToVariants(
        [
          { type: 'budget_tokens', min: 0 },
          { type: 'effort', values: [null, 'default', 'low', 'low', 'unknown'] },
        ],
        undefined
      )
    ).toStrictEqual({ low: on('low') });
    expect(reasoningOptionsToVariants([{ type: 'effort', values: ['default'] }], undefined)).toBe(
      undefined
    );
    expect(reasoningOptionsToVariants(undefined, 'anthropic')).toBeUndefined();
  });
});

describe('getReasoningOptionVariantEfforts', () => {
  it('marks on/off variants as carrying no effort level', () => {
    expect(getReasoningOptionVariantEfforts([{ type: 'toggle' }])).toEqual([
      { key: 'instant', effort: 'none', isEffort: false },
      { key: 'thinking', effort: 'high', isEffort: false },
    ]);
  });

  it('returns fresh entries', () => {
    const [entry] = getReasoningOptionVariantEfforts([]);
    if (entry) entry.effort = 'low';
    expect(getReasoningOptionVariantEfforts([])).toEqual([
      { key: 'thinking', effort: 'high', isEffort: false },
    ]);
  });
});

describe('getModelVariants', () => {
  it('derives variants from reasoning_options without explicit variants', () => {
    expect(getModelVariants({ reasoning_options: [{ type: 'toggle' }] })).toStrictEqual({
      instant: { reasoning: { enabled: false, effort: 'none' } },
      thinking: on('high'),
    });
  });

  // What the gateway serves, and what Cloud Agent's and the benchmark's pinned Kilo CLIs use.
  it('prefers explicit variants over reasoning_options', () => {
    const variants = { deep: { reasoning: { effort: 'low' } } };
    expect(getModelVariants({ reasoning_options: [{ type: 'toggle' }], variants })).toBe(variants);
    expect(findModelVariantKeys({ reasoning_options: [{ type: 'toggle' }], variants })).toEqual([
      'deep',
    ]);
  });

  it('keeps explicit variants when reasoning_options offer none', () => {
    const variants = { deep: { reasoning: { effort: 'high' } } };
    expect(
      getModelVariants({ reasoning_options: [{ type: 'effort', values: ['default'] }], variants })
    ).toBe(variants);
  });

  it('returns nothing without settings', () => {
    expect(getModelVariants(undefined)).toBeUndefined();
    expect(getModelVariantKeys({})).toEqual([]);
    expect(findModelVariantKeys({})).toBeUndefined();
    expect(findModelVariantKeys({ variants: {} })).toEqual([]);
  });
});
