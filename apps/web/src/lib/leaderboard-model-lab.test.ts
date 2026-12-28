import { describe, expect, test } from '@jest/globals';

import { isInfrastructureModel, resolveModelLab } from './leaderboard-model-lab';

describe('resolveModelLab', () => {
  test.each([
    ['anthropic/claude-opus-5.5', 'Anthropic', false],
    ['anthropic/claude-4.6-sonnet-20260217', 'Anthropic', false],
    ['gpt-6.1-sol', 'OpenAI', false],
    ['global.openai.gpt-6-luna', 'OpenAI', false],
    ['openai/gpt-oss-120b:free', 'OpenAI', true],
    ['google/gemini-3.8-flash', 'Google', false],
    ['google/gemma-4-26b-a4b-it', 'Google', true],
    ['x-ai/grok-code-fast-1:optimized:free', 'xAI', false],
    ['zai/glm-5.3-flash', 'Z.ai', true],
    ['zai/glm-5.3-flashx', 'Z.ai', false],
    ['qwen/qwen3-coder', 'Alibaba', true],
    ['alibaba/qwen3.8-max-0902', 'Alibaba', false],
    ['deepseek-v4-1-flash-1017', 'DeepSeek', true],
    ['nvidia/nemotron-3-ultra-550b-a55b:free', 'NVIDIA', true],
    ['stepfun/step-3.7-flash', 'StepFun', true],
    ['poolside/laguna-s-2.1:free', 'Poolside', true],
    ['baidu/ernie-5.5-flash-preview:free', 'Baidu', true],
    ['baidu/cobuddy-20260430:free', 'Baidu', false],
    ['meta/muse-spark-1.3-contributor', 'Meta', false],
    ['meta-models/muse-spark-open', 'Meta', true],
    ['reflection/beam-free', 'Reflection', true],
    ['dots-studio/dots-3-note-preview:free', 'Xiaohongshu', true],
    ['particle-ai/particle-1:free', 'Particle', false],
    ['LongCat-2.0', 'Meituan', true],
    ['tencent/hy3:free', 'Tencent', true],
    ['inclusionai/ling-3.0-flash:free', 'InclusionAI', true],
    ['openrouter/hunter-alpha', 'Xiaomi', true],
    ['stealth/space-bunny-alpha', 'Stealth', false],
    ['giga-potato-thinking', 'Stealth', false],
    ['code-supernova-1-million', 'Stealth', false],
    ['kilo-internal/nova', 'Stealth', false],
    ['kilo-internal/deepseek-v4.1-flash', 'DeepSeek', true],
    ['kilo-internal/gpt-5.6-sol', 'OpenAI', false],
    ['nvidia/some-future-model', 'NVIDIA', true],
    ['acme/unknown-model', 'other', false],
    ['writer/palmyra-x5', 'Writer', false],
    ['openrouter/quasar-alpha:free', 'Stealth', false],
    ['openrouter/sherlock-think-alpha', 'Stealth', false],
    ['openrouter/k3:free', 'MoonshotAI', true],
    ['qwen/qwen3-coder-plus', 'Alibaba', false],
    ['mistralai/mistral-medium-3.1', 'Mistral', false],
    ['mistralai/mistral-medium-3-5', 'Mistral', true],
    ['acme/kimi-lite', 'MoonshotAI', true],
  ])('%s -> %s (open weights: %s)', (model, provider, isOpenWeights) => {
    expect(resolveModelLab(model, null)).toEqual({ provider, isOpenWeights });
  });

  test.each(['constructor/custom-model', 'global.constructor.foo/bar', '__proto__/model'])(
    'ignores Object.prototype property names in vendor segments: %s',
    model => {
      expect(resolveModelLab(model, null)).toEqual({ provider: 'other', isOpenWeights: false });
    }
  );

  test('falls back to the requested model when the served model has a prototype vendor segment', () => {
    expect(resolveModelLab('constructor/custom-model', 'anthropic/claude-sonnet-5')).toEqual({
      provider: 'Anthropic',
      isOpenWeights: false,
    });
  });

  test('does not match lab names inside unrelated words', () => {
    expect(resolveModelLab('acme/footstep-7b', null).provider).toBe('other');
    expect(resolveModelLab('acme/stephen-agent', null).provider).toBe('other');
  });

  test('falls back to the requested model when the served model is missing or unknown', () => {
    expect(resolveModelLab(null, 'anthropic/claude-sonnet-5')).toEqual({
      provider: 'Anthropic',
      isOpenWeights: false,
    });
    expect(resolveModelLab('unknown', 'reflection/beam-free')).toEqual({
      provider: 'Reflection',
      isOpenWeights: true,
    });
  });

  test('prefers the served model over a router id', () => {
    expect(resolveModelLab('nvidia/nemotron-3.5-super-vl:free', 'openrouter/free')).toEqual({
      provider: 'NVIDIA',
      isOpenWeights: true,
    });
  });
});

describe('isInfrastructureModel', () => {
  test.each([
    ['s3://bucket/checkpoint', true],
    ['ckpt:abc123', true],
    ['AtlasForCausalLM', true],
    ['anthropic/claude-opus-5.5', false],
  ])('%s -> %s', (model, expected) => {
    expect(isInfrastructureModel(model)).toBe(expected);
  });
});
