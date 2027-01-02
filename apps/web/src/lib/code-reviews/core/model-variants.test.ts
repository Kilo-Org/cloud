import { describe, expect, it } from '@jest/globals';
import { getModelVariants, resolveThinkingEffort, thinkingEffortLabel } from './model-variants';

const modelOptions = [
  { id: 'anthropic/claude-sonnet-4', variants: ['low', 'high'] },
  { id: 'openai/gpt-5', variants: [] },
];

describe('model-variants', () => {
  it('returns the variants of a known model and [] for unknown or unset models', () => {
    expect(getModelVariants(modelOptions, 'anthropic/claude-sonnet-4')).toEqual(['low', 'high']);
    expect(getModelVariants(modelOptions, 'openai/gpt-5')).toEqual([]);
    expect(getModelVariants(modelOptions, 'missing/model')).toEqual([]);
    expect(getModelVariants(modelOptions, null)).toEqual([]);
  });

  it('keeps a saved effort while the catalog has not loaded, even with no model options', () => {
    expect(
      resolveThinkingEffort({
        thinkingEffort: 'high',
        modelSlug: 'anthropic/claude-sonnet-4',
        modelOptions: [],
        catalogLoaded: false,
      })
    ).toBe('high');
  });

  it('prunes an effort the loaded model no longer offers', () => {
    expect(
      resolveThinkingEffort({
        thinkingEffort: 'max',
        modelSlug: 'anthropic/claude-sonnet-4',
        modelOptions,
        catalogLoaded: true,
      })
    ).toBeNull();
  });

  it('prunes an effort when the loaded catalog lacks the model', () => {
    expect(
      resolveThinkingEffort({
        thinkingEffort: 'high',
        modelSlug: 'missing/model',
        modelOptions,
        catalogLoaded: true,
      })
    ).toBeNull();
  });

  it('keeps a valid effort once the catalog is loaded', () => {
    expect(
      resolveThinkingEffort({
        thinkingEffort: 'high',
        modelSlug: 'anthropic/claude-sonnet-4',
        modelOptions,
        catalogLoaded: true,
      })
    ).toBe('high');
  });

  it('normalizes an unset effort to null in every catalog state', () => {
    for (const catalogLoaded of [false, true]) {
      expect(
        resolveThinkingEffort({
          thinkingEffort: undefined,
          modelSlug: 'anthropic/claude-sonnet-4',
          modelOptions,
          catalogLoaded,
        })
      ).toBeNull();
    }
  });

  it('normalizes an empty-string effort to null in every catalog state', () => {
    for (const catalogLoaded of [false, true]) {
      expect(
        resolveThinkingEffort({
          thinkingEffort: '',
          modelSlug: 'anthropic/claude-sonnet-4',
          modelOptions,
          catalogLoaded,
        })
      ).toBeNull();
    }
  });

  it('labels known and unknown variants', () => {
    expect(thinkingEffortLabel('xhigh')).toBe('Extra High');
    expect(thinkingEffortLabel('high')).toBe('High');
  });
});
