import { describe, expect, test } from '@jest/globals';

import {
  getFallbackReasoningOptions,
  REASONING_TOGGLE,
} from '@kilocode/web-shared/lib/ai-gateway/providers/reasoning-options';
import { toLegacyVariants } from '@kilocode/web-shared/lib/ai-gateway/providers/legacy-variants';

describe('getFallbackReasoningOptions', () => {
  test.each([
    'google/gemma-4-26b-a4b-it',
    'vendor/longcat-preview',
    'poolside/laguna-s-2.1:free',
    'inclusionai/ling-3.1-flash',
    'minimax/minimax-m3',
    'xiaomi/mimo-v2.6-pro',
    'mistralai/mistral-medium-4',
  ])('returns a toggle for %s', model => {
    expect(getFallbackReasoningOptions(model)).toBe(REASONING_TOGGLE);
  });

  test.each([
    ['anthropic/claude-opus-5', ['none', 'low', 'medium', 'high', 'xhigh', 'max']],
    ['deepseek/deepseek-v4', ['none', 'low', 'high', 'max']],
    ['google/gemini-3.1-pro-preview', ['minimal', 'low', 'medium', 'high']],
    ['z-ai/glm-5.2', ['none', 'high', 'xhigh']],
    ['synthetic/hf:zai-org/glm-5.3-flash', ['low', 'high', 'max']],
    ['morph-byok/morph-glm53flash', ['low', 'high', 'max']],
    ['morph-byok/morph-glm52-744b', ['none', 'high', 'xhigh']],
    ['z-ai/glm-5.4', ['low', 'high', 'max']],
    ['minimax/minimax-m3.1-flash', ['low', 'medium', 'high', 'xhigh', 'max']],
    ['minimax/minimax-m4', ['low', 'medium', 'high', 'xhigh', 'max']],
    ['mistralai/mistral-5-flash', ['low', 'high', 'max']],
    ['xai/grok-4.5', ['low', 'medium', 'high']],
    ['moonshotai/kimi-k3', ['low', 'high', 'max']],
    ['meta/muse-1', ['minimal', 'low', 'medium', 'high', 'xhigh']],
    ['nvidia/nemotron-3-super-120b-a12b:free', ['none', 'medium', 'high']],
    ['openai/gpt-5.6-sol', ['none', 'low', 'medium', 'high', 'xhigh', 'max']],
    ['qwen/qwen3.8', ['minimal', 'low', 'medium', 'high', 'xhigh']],
    ['stepfun/step-5-preview', ['low', 'medium', 'high']],
  ])('lists %s efforts from least to most intensive', (model, values) => {
    expect(getFallbackReasoningOptions(model)).toEqual([{ type: 'effort', values }]);
  });

  test.each(['meta/muse-ember-1.1:free', 'meta/muse-spark-1.3', 'meta/muse-wonder'])(
    'offers no way to disable mandatory reasoning for %s',
    model => {
      const options = getFallbackReasoningOptions(model);

      expect(options).toEqual([
        { type: 'effort', values: ['minimal', 'low', 'medium', 'high', 'xhigh'] },
      ]);
      expect(Object.keys(toLegacyVariants(options, 'openai') ?? {})).toEqual([
        'minimal',
        'low',
        'medium',
        'high',
        'xhigh',
      ]);
    }
  );

  test('returns nothing for unknown models', () => {
    expect(getFallbackReasoningOptions('vendor/unknown')).toBeUndefined();
  });
});
