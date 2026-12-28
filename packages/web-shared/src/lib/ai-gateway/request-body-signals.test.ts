import { describe, it, expect } from '@jest/globals';
import type { VercelProviderConfig } from './providers/openrouter/types';
import {
  extractReasoningSetting,
  extractInferenceRegion,
  lastUserPromptText,
  requestedLogprobs,
  requestedSamples,
} from './request-body-signals';

describe('extractInferenceRegion', () => {
  const body = (gateway?: VercelProviderConfig['gateway']) =>
    ({ model: 'anthropic/claude-haiku-4.5', messages: [], providerOptions: { gateway } }) as never;

  it('returns the pinned zone', () => {
    expect(
      extractInferenceRegion(body({ inferenceRegion: { scope: 'zone', geoRegion: 'eu' } }))
    ).toBe('eu');
  });

  it('returns null for global or unset regions', () => {
    expect(extractInferenceRegion(body({ inferenceRegion: { scope: 'global' } }))).toBeNull();
    expect(extractInferenceRegion(body({}))).toBeNull();
    expect(extractInferenceRegion({ model: 'x', messages: [] } as never)).toBeNull();
  });
});

describe('extractReasoningSetting', () => {
  it.each([
    ['chat_completions', 'effort:none'],
    ['responses', 'effort:none'],
    ['messages', 'effort:low'],
    ['generate_content', 'effort:medium'],
  ] as const)('uses only %s effort fields when the API kind is known', (kind, expected) => {
    const body = {
      reasoning: { effort: 'none' },
      reasoning_effort: 'high',
      output_config: { effort: 'low' },
      generationConfig: { thinkingConfig: { thinkingLevel: 'MEDIUM' } },
    };
    expect(extractReasoningSetting(body, kind)).toBe(expected);
  });

  it.each<{ name: string; body: unknown; expected: string | null }>([
    { name: 'absent fields', body: {}, expected: null },
    { name: 'null body', body: null, expected: null },
    { name: 'undefined body', body: undefined, expected: null },
    { name: 'primitive body', body: 'high', expected: null },
    { name: 'array body', body: [], expected: null },
    {
      name: 'enabled thinking',
      body: { thinking: { type: 'enabled' } },
      expected: 'thinking:enabled',
    },
    {
      name: 'adaptive thinking',
      body: { thinking: { type: 'adaptive' } },
      expected: 'thinking:adaptive',
    },
    {
      name: 'disabled thinking',
      body: { thinking: { type: 'disabled' } },
      expected: 'thinking:disabled',
    },
    ...[
      [0, 'le1k'],
      [1_000, 'le1k'],
      [1_001, 'le4k'],
      [4_000, 'le4k'],
      [4_001, 'le16k'],
      [16_000, 'le16k'],
      [16_001, 'le64k'],
      [32_000, 'le64k'],
      [64_000, 'le64k'],
      [64_001, 'gt64k'],
    ].flatMap(([budget, bucket]) => [
      {
        name: `thinking budget ${budget}`,
        body: { thinking: { type: 'enabled', budget_tokens: budget } },
        expected: `thinking:enabled:${bucket}`,
      },
      {
        name: `reasoning budget ${budget}`,
        body: { reasoning: { max_tokens: budget } },
        expected: `reasoning:budget:${bucket}`,
      },
    ]),
    ...['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].flatMap(effort => [
      {
        name: `chat effort ${effort}`,
        body: { reasoning_effort: effort },
        expected: `effort:${effort}`,
      },
      {
        name: `messages effort ${effort}`,
        body: { output_config: { effort } },
        expected: `effort:${effort}`,
      },
      {
        name: `responses effort ${effort}`,
        body: { reasoning: { effort } },
        expected: `effort:${effort}`,
      },
    ]),
    ...['HIGH', '', 'unbounded-client-label'.repeat(100)].flatMap(effort => [
      { name: 'unknown chat effort', body: { reasoning_effort: effort }, expected: 'effort:other' },
      {
        name: 'unknown messages effort',
        body: { output_config: { effort } },
        expected: 'effort:other',
      },
      {
        name: 'unknown reasoning effort',
        body: { reasoning: { effort } },
        expected: 'effort:other',
      },
    ]),
    {
      name: 'reasoning disabled',
      body: { reasoning: { enabled: false } },
      expected: 'reasoning:disabled',
    },
    { name: 'reasoning exclude ignored', body: { reasoning: { exclude: true } }, expected: null },
    { name: 'reasoning enabled ignored', body: { reasoning: { enabled: true } }, expected: null },
    {
      name: 'fixed label order',
      body: {
        reasoning: { effort: 'high', enabled: false, max_tokens: 4_000, exclude: true },
        thinking: { type: 'adaptive', budget_tokens: 32_000 },
      },
      expected: 'thinking:adaptive:le64k+effort:high+reasoning:disabled+reasoning:budget:le4k',
    },
    {
      name: 'effort alias precedence',
      body: {
        output_config: { effort: 'low' },
        reasoning_effort: 'medium',
        reasoning: { effort: 'high' },
      },
      expected: 'effort:low',
    },
    {
      name: 'chat effort alias precedence',
      body: {
        reasoning_effort: 'none',
        reasoning: { effort: 'high' },
      },
      expected: 'effort:high',
    },
    ...[
      { thinking: { type: 'client-supplied', budget_tokens: 32_000 } },
      { thinking: 'enabled', reasoning: 'high', output_config: 'high' },
      { thinking: [], reasoning: [], output_config: [] },
      { thinking: null, reasoning: null, output_config: null },
      { thinking: { type: 123 }, reasoning: { enabled: 'false', max_tokens: '1000' } },
      { reasoning_effort: 123, output_config: { effort: {} }, reasoning: { effort: false } },
      { reasoning: { max_tokens: NaN } },
      { reasoning: { max_tokens: Infinity } },
    ].map(body => ({ name: 'malformed input', body, expected: null })),
    {
      name: 'generateContent disabled thinking',
      body: { generationConfig: { thinkingConfig: { thinkingBudget: 0 } } },
      expected: 'thinking:disabled',
    },
    {
      name: 'generateContent dynamic thinking budget',
      body: { generationConfig: { thinkingConfig: { thinkingBudget: -1 } } },
      expected: 'thinking:enabled:dynamic',
    },
    {
      name: 'generateContent thinking level',
      body: { generationConfig: { thinkingConfig: { thinkingLevel: 'HIGH' } } },
      expected: 'effort:high',
    },
    {
      name: 'generateContent thinking budget and level',
      body: {
        generationConfig: { thinkingConfig: { thinkingBudget: 2_000, thinkingLevel: 'low' } },
      },
      expected: 'thinking:enabled:le4k+effort:low',
    },
    {
      name: 'generateContent thinking config without budget or level',
      body: { generationConfig: { thinkingConfig: { includeThoughts: true } } },
      expected: null,
    },
    {
      name: 'malformed generateContent thinking config',
      body: { generationConfig: { thinkingConfig: { thinkingLevel: 5 } } },
      expected: null,
    },
    {
      name: 'malformed budget does not discard known thinking type',
      body: { thinking: { type: 'enabled', budget_tokens: '32000' } },
      expected: 'thinking:enabled',
    },
  ])('$name', ({ body, expected }) => {
    expect(extractReasoningSetting(body)).toBe(expected);
  });
});

describe('lastUserPromptText', () => {
  it('returns the last user message of a chat request', () => {
    expect(
      lastUserPromptText({
        kind: 'chat_completions',
        body: {
          messages: [
            { role: 'system', content: 'be terse' },
            { role: 'user', content: 'first' },
            { role: 'assistant', content: 'ok' },
            { role: 'user', content: 'second' },
          ],
        },
      })
    ).toBe('second');
  });

  it('joins the text parts of array content and ignores non-text parts', () => {
    expect(
      lastUserPromptText({
        kind: 'chat_completions',
        body: {
          messages: [
            {
              role: 'user',
              content: [
                { type: 'text', text: 'look at this' },
                { type: 'image_url', image_url: { url: 'https://example.com/a.png' } },
                { type: 'text', text: 'and this' },
              ],
            },
          ],
        },
      })
    ).toBe('look at this\nand this');
  });

  it('reads a responses input string', () => {
    expect(lastUserPromptText({ kind: 'responses', body: { input: 'plain prompt' } })).toBe(
      'plain prompt'
    );
  });

  it('reads the last user item of a responses input list, including input_text parts', () => {
    expect(
      lastUserPromptText({
        kind: 'responses',
        body: {
          input: [
            { role: 'user', content: [{ type: 'input_text', text: 'older' }] },
            { role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] },
            { role: 'user', content: [{ type: 'input_text', text: 'newest' }] },
          ],
        },
      })
    ).toBe('newest');
  });

  it('reads the last user content of a generateContent request', () => {
    expect(
      lastUserPromptText({
        kind: 'generate_content',
        body: {
          contents: [
            { role: 'user', parts: [{ text: 'older' }] },
            { role: 'model', parts: [{ text: 'ok' }] },
            {
              role: 'user',
              parts: [
                { text: 'look at this' },
                { inlineData: { mimeType: 'image/png', data: 'abc' } },
                { text: 'and this' },
              ],
            },
            { role: 'model', parts: [{ functionCall: { name: 'f' } }] },
          ],
        },
      })
    ).toBe('look at this\nand this');
  });

  it('reads a generateContent user turn that has no role as no user turn', () => {
    expect(
      lastUserPromptText({
        kind: 'generate_content',
        body: { contents: [{ parts: [{ text: 'no role' }] }] },
      })
    ).toBeNull();
    expect(lastUserPromptText({ kind: 'generate_content', body: {} })).toBeNull();
  });

  it('returns null when the request has no user turn', () => {
    expect(lastUserPromptText({ kind: 'chat_completions', body: { messages: [] } })).toBeNull();
    expect(lastUserPromptText({ kind: 'messages', body: {} })).toBeNull();
    expect(lastUserPromptText({ kind: 'responses', body: { input: 42 } })).toBeNull();
  });
});

describe('requestedLogprobs', () => {
  it('is true for logprobs, top_logprobs, or a non-empty logit_bias', () => {
    expect(requestedLogprobs({ logprobs: true })).toBe(true);
    expect(requestedLogprobs({ top_logprobs: 5 })).toBe(true);
    expect(requestedLogprobs({ logit_bias: { '50256': -100 } })).toBe(true);
  });

  it('is true for responseLogprobs in a generateContent generationConfig', () => {
    expect(requestedLogprobs({ generationConfig: { responseLogprobs: true } })).toBe(true);
    expect(requestedLogprobs({ generationConfig: { responseLogprobs: false, logprobs: 3 } })).toBe(
      false
    );
    expect(requestedLogprobs({ generationConfig: 'x' })).toBe(false);
  });

  it('is false when the request asked for none of them', () => {
    expect(requestedLogprobs({})).toBe(false);
    expect(requestedLogprobs({ logprobs: false, top_logprobs: null, logit_bias: {} })).toBe(false);
  });
});

describe('requestedSamples', () => {
  it('returns the n sampling parameter, or null when it is absent', () => {
    expect(requestedSamples({ n: 3 })).toBe(3);
    expect(requestedSamples({})).toBeNull();
    expect(requestedSamples({ n: null })).toBeNull();
  });

  it("returns generateContent's candidateCount", () => {
    expect(requestedSamples({ generationConfig: { candidateCount: 2 } })).toBe(2);
    expect(requestedSamples({ generationConfig: {} })).toBeNull();
    expect(requestedSamples({ n: 4, generationConfig: { candidateCount: 2 } })).toBe(4);
  });
});
