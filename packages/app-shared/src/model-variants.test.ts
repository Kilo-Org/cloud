import { describe, expect, it } from 'vitest';

import {
  findModelVariantKeys,
  getModelVariantKeys,
  getModelVariants,
  reasoningOptionsToVariantKeys,
  reasoningOptionsToVariants,
} from './model-variants';

const on = (effort: string) => ({ reasoning: { enabled: true, effort } });
const off = { reasoning: { enabled: false, effort: 'none' } };

describe('reasoningOptionsToVariantKeys', () => {
  it('keeps one key per valid effort, in the given order', () => {
    expect(
      reasoningOptionsToVariantKeys(
        [{ type: 'effort', values: ['none', 'low', 'high'] }],
        'openrouter'
      )
    ).toEqual([
      { key: 'none', effort: 'none' },
      { key: 'low', effort: 'low' },
      { key: 'high', effort: 'high' },
    ]);
  });

  it('maps a lone toggle to none and thinking', () => {
    expect(reasoningOptionsToVariantKeys([{ type: 'toggle' }])).toEqual([
      { key: 'none', effort: 'none' },
      { key: 'thinking', effort: 'high' },
    ]);
  });

  it('has no toggle control on the openai protocol', () => {
    expect(reasoningOptionsToVariantKeys([{ type: 'toggle' }], 'openai')).toEqual([]);
    expect(
      reasoningOptionsToVariantKeys(
        [{ type: 'toggle' }, { type: 'effort', values: ['low', 'high'] }],
        'openai'
      )
    ).toEqual([
      { key: 'low', effort: 'low' },
      { key: 'high', effort: 'high' },
    ]);
  });

  it('has no configurable variants for reasoning that is always on', () => {
    expect(reasoningOptionsToVariantKeys([])).toEqual([]);
  });

  it('adds none for a toggle next to effort values', () => {
    expect(
      reasoningOptionsToVariantKeys([
        { type: 'toggle' },
        { type: 'effort', values: ['high', 'max'] },
      ])
    ).toEqual([
      { key: 'none', effort: 'none' },
      { key: 'high', effort: 'high' },
      { key: 'max', effort: 'max' },
    ]);
  });

  it('does not repeat an effort that already lists none', () => {
    expect(
      reasoningOptionsToVariantKeys([
        { type: 'toggle' },
        { type: 'effort', values: ['none', 'high'] },
      ])
    ).toEqual([
      { key: 'none', effort: 'none' },
      { key: 'high', effort: 'high' },
    ]);
  });

  it('drops unknown entries and effort values', () => {
    expect(
      reasoningOptionsToVariantKeys(
        [
          { type: 'budget_tokens', min: 0 },
          { type: 'effort', values: [null, 'default', 'low', 'low', 'unknown'] },
        ],
        'openrouter'
      )
    ).toEqual([{ key: 'low', effort: 'low' }]);
    expect(reasoningOptionsToVariantKeys([{ type: 'effort', values: ['default'] }])).toEqual([]);
  });

  it('resolves manual-thinking Claude to high and max', () => {
    expect(
      reasoningOptionsToVariantKeys(
        [{ type: 'effort', values: ['none', 'low', 'medium', 'high', 'max'] }],
        'anthropic',
        'anthropic/claude-sonnet-4.5'
      )
    ).toEqual([
      { key: 'high', effort: 'high' },
      { key: 'max', effort: 'max' },
    ]);
  });

  it('keeps the effort values of Opus 4.5 next to its manual thinking budget', () => {
    expect(
      reasoningOptionsToVariantKeys(
        [{ type: 'effort', values: ['low', 'high', 'max'] }],
        'anthropic',
        'anthropic/claude-opus-4.5'
      )
    ).toEqual([
      { key: 'low', effort: 'low' },
      { key: 'high', effort: 'high' },
      { key: 'max', effort: 'max' },
    ]);
  });

  it('drops none and the toggle for always-on Claude', () => {
    expect(
      reasoningOptionsToVariantKeys(
        [{ type: 'effort', values: ['none', 'low', 'high'] }],
        'anthropic',
        'anthropic/claude-mythos-1'
      )
    ).toEqual([
      { key: 'low', effort: 'low' },
      { key: 'high', effort: 'high' },
    ]);
    expect(
      reasoningOptionsToVariantKeys([{ type: 'toggle' }], 'anthropic', 'anthropic/claude-fable-2')
    ).toEqual([]);
  });

  it('reads a release-date suffix as the minor version, not as digits', () => {
    expect(
      reasoningOptionsToVariantKeys(
        [{ type: 'effort', values: ['none', 'low', 'medium', 'high'] }],
        'anthropic',
        'anthropic/claude-sonnet-4-20250514'
      )
    ).toEqual([
      { key: 'high', effort: 'high' },
      { key: 'max', effort: 'max' },
    ]);
  });

  it('prefers a version-first Claude id over a later family segment', () => {
    expect(
      reasoningOptionsToVariantKeys(
        [{ type: 'effort', values: ['none', 'low', 'medium', 'high'] }],
        'anthropic',
        'anthropic/claude-3-7-sonnet-20250219'
      )
    ).toEqual([
      { key: 'high', effort: 'high' },
      { key: 'max', effort: 'max' },
    ]);
  });

  it('resolves always-on families without a version', () => {
    expect(
      reasoningOptionsToVariantKeys(
        [{ type: 'toggle' }],
        'anthropic',
        'anthropic/claude-mythos-preview'
      )
    ).toEqual([]);
    expect(
      reasoningOptionsToVariantKeys(
        [{ type: 'toggle' }],
        'anthropic',
        '~anthropic/claude-fable-latest'
      )
    ).toEqual([]);
    expect(
      reasoningOptionsToVariantKeys(
        [{ type: 'effort', values: ['none', 'high'] }],
        'anthropic',
        'anthropic/claude-fable-latest'
      )
    ).toEqual([{ key: 'high', effort: 'high' }]);
  });

  it('returns fresh entries on every call', () => {
    const first = reasoningOptionsToVariantKeys([{ type: 'toggle' }]);
    const second = reasoningOptionsToVariantKeys([{ type: 'toggle' }]);
    expect(first).toEqual(second);
    expect(first[0]).not.toBe(second[0]);
    expect(first[1]).not.toBe(second[1]);
  });

  it('leaves effort values alone without a model id to read Claude details from', () => {
    expect(
      reasoningOptionsToVariantKeys(
        [{ type: 'effort', values: ['low', 'high'] }],
        'anthropic',
        undefined
      )
    ).toEqual([
      { key: 'low', effort: 'low' },
      { key: 'high', effort: 'high' },
    ]);
  });
});

describe('reasoningOptionsToVariants', () => {
  it('builds one variant per effort', () => {
    expect(
      reasoningOptionsToVariants(
        [{ type: 'effort', values: ['none', 'low', 'high'] }],
        'openrouter'
      )
    ).toStrictEqual({ none: off, low: on('low'), high: on('high') });
  });

  it('turns a lone toggle into the v2 none and thinking variants', () => {
    expect(reasoningOptionsToVariants([{ type: 'toggle' }], 'anthropic')).toStrictEqual({
      none: off,
      thinking: on('high'),
    });
  });

  it('returns nothing for reasoning that is always on', () => {
    expect(reasoningOptionsToVariants([], undefined)).toBeUndefined();
  });

  it('returns nothing for a toggle on the openai protocol', () => {
    expect(reasoningOptionsToVariants([{ type: 'toggle' }], 'openai')).toBeUndefined();
  });
});

describe('getModelVariants', () => {
  it('derives variants from reasoning_options without explicit variants', () => {
    expect(getModelVariants({ reasoning_options: [{ type: 'toggle' }] })).toStrictEqual({
      none: off,
      thinking: on('high'),
    });
  });

  // Kilo v2 derives from reasoning_options and only reads explicit variants without them.
  it('prefers reasoning_options over explicit variants', () => {
    const variants = { deep: { reasoning: { effort: 'low' } } };
    expect(getModelVariants({ reasoning_options: [{ type: 'toggle' }], variants })).toStrictEqual({
      none: off,
      thinking: on('high'),
    });
    expect(findModelVariantKeys({ reasoning_options: [{ type: 'toggle' }], variants })).toEqual([
      'none',
      'thinking',
    ]);
  });

  it('keeps explicit variants when reasoning_options are absent', () => {
    const variants = { deep: { reasoning: { effort: 'high' } } };
    expect(getModelVariants({ variants })).toBe(variants);
    expect(findModelVariantKeys({ variants })).toEqual(['deep']);
  });

  it('keeps explicit variants when reasoning_options are malformed', () => {
    const variants = { deep: { reasoning: { effort: 'high' } } };
    expect(getModelVariants({ reasoning_options: null, variants })).toBe(variants);
    expect(findModelVariantKeys({ reasoning_options: null, variants })).toEqual(['deep']);
  });

  it('ignores explicit variants when reasoning_options offer none', () => {
    const variants = { deep: { reasoning: { effort: 'high' } } };
    expect(getModelVariants({ reasoning_options: [], variants })).toBeUndefined();
    expect(findModelVariantKeys({ reasoning_options: [], variants })).toBeUndefined();
  });

  it('reads Claude details from the model id', () => {
    expect(
      getModelVariantKeys(
        {
          ai_sdk_provider: 'anthropic',
          reasoning_options: [{ type: 'effort', values: ['none', 'low', 'medium', 'high'] }],
        },
        'anthropic/claude-sonnet-4-5'
      )
    ).toEqual(['high', 'max']);
  });

  it('returns nothing without settings', () => {
    expect(getModelVariants(undefined)).toBeUndefined();
    expect(getModelVariantKeys({})).toEqual([]);
    expect(findModelVariantKeys({})).toBeUndefined();
    expect(findModelVariantKeys({ variants: {} })).toEqual([]);
  });
});
