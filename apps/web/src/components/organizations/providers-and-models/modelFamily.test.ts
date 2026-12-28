import { describe, expect, it } from '@jest/globals';
import { getModelFamily } from './modelFamily';

describe('getModelFamily', () => {
  it.each([
    ['anthropic/claude-opus-5.6', 'claude'],
    ['openai/text-embedding-3-small', 'openai'],
    ['meta-llama/llama-3.3-70b-instruct', 'meta'],
    ['meta/muse-spark-1.3', 'meta'],
    ['google/gemini-3.8-flash', 'gemini'],
    ['google/gemma-3-27b-it', 'google'],
    ['amazon/ergo-1.0', 'amazon'],
    ['cohere/embed-v4', 'cohere'],
    ['tencent/hy4-flash', 'tencent'],
    ['upstage/solar-mini-4-5', 'upstage'],
  ])('uses the author of %s', (modelId, family) => {
    expect(getModelFamily(modelId)).toBe(family);
  });

  it.each([
    ['~moonshotai/kimi-pro-latest', 'kimi'],
    ['~google/gemini-pro-latest', 'gemini'],
  ])('resolves the alias %s', (modelId, family) => {
    expect(getModelFamily(modelId)).toBe(family);
  });

  it.each([
    ['tngtech/deepseek-r1t2-chimera', 'deepseek'],
    ['cognitivecomputations/dolphin-mistral-24b-venice-edition', 'mistral'],
    ['aion-labs/aion-rp-llama-3.1-8b', 'meta'],
    ['someone/qwen3-coder', 'qwen'],
  ])('finds the family of %s in its name', (modelId, family) => {
    expect(getModelFamily(modelId)).toBe(family);
  });

  it('prefers a known author over another family in the name', () => {
    expect(getModelFamily('deepseek/deepseek-r1-distill-llama-70b')).toBe('deepseek');
    expect(getModelFamily('nvidia/llama-3.1-nemotron-70b-instruct')).toBe('nvidia');
  });

  it.each(['openrouter/auto', 'someone/grokking-1', 'constructor/x'])(
    'finds no family for %s',
    modelId => {
      expect(getModelFamily(modelId)).toBeUndefined();
    }
  );
});
