import { describe, expect, test } from '@jest/globals';
import type { GatewayRequest } from './openrouter/types';
import {
  generateContentMethod,
  getChatApiBody,
  getChatApiPath,
  getChatApiSearch,
} from './chat-api-paths';
import { AI_SDK_PROVIDER_FOR_CHAT_API, getChatApiForAiSdkProvider } from './types';

function generateContent(model: string, stream?: boolean): GatewayRequest {
  return { kind: 'generate_content', body: { model, stream, contents: [] } };
}

describe('generateContentMethod', () => {
  test.each([
    [true, 'streamGenerateContent'],
    [false, 'generateContent'],
    [undefined, 'generateContent'],
  ])('maps stream %s to %s', (stream, method) => {
    expect(generateContentMethod(stream)).toBe(method);
  });
});

describe('getChatApiPath', () => {
  test.each([
    ['chat_completions', '/chat/completions'],
    ['responses', '/responses'],
    ['messages', '/messages'],
  ] as const)('uses the fixed path of %s', (kind, path) => {
    expect(getChatApiPath({ kind, body: { model: 'm' } } as GatewayRequest)).toBe(path);
  });

  test.each([
    ['gemini-4-argon', false, '/models/gemini-4-argon:generateContent'],
    ['gemini-4-argon', true, '/models/gemini-4-argon:streamGenerateContent'],
    ['gemini-4-argon', undefined, '/models/gemini-4-argon:generateContent'],
    [
      'publishers/google/models/gemini-3.5-flash',
      false,
      '/publishers/google/models/gemini-3.5-flash:generateContent',
    ],
    ['models/gemini-4-argon', true, '/models/gemini-4-argon:streamGenerateContent'],
    ['gemini 4/arg?on', false, '/gemini%204/arg%3Fon:generateContent'],
  ])('puts model %s (stream: %s) in the path as %s', (model, stream, path) => {
    expect(getChatApiPath(generateContent(model, stream))).toBe(path);
  });

  test.each([
    'a/../b',
    './model',
    'a//b',
    '/a',
    'a/',
    '..',
    'a/./b',
    'a/%2e%2e/b'.replace('%2e%2e', '..'),
  ])('rejects the model path %s', model => {
    expect(() => getChatApiPath(generateContent(model))).toThrow(
      'Invalid generateContent model path'
    );
  });

  test('rejects an empty model', () => {
    expect(() => getChatApiPath(generateContent(''))).toThrow('Invalid generateContent model path');
  });
});

describe('getChatApiSearch', () => {
  test('sends none of the client query on generateContent, so no `key` credential leaves', () => {
    expect(getChatApiSearch(generateContent('m', true), '')).toBe('?alt=sse');
    expect(getChatApiSearch(generateContent('m', true), '?key=1&alt=json')).toBe('?alt=sse');
    expect(getChatApiSearch(generateContent('m', false), '?key=1&fields=candidates')).toBe('');
    expect(getChatApiSearch(generateContent('m'), '')).toBe('');
  });

  test.each(['chat_completions', 'responses', 'messages'] as const)(
    'strips the client query on %s',
    kind => {
      const request = { kind, body: { model: 'm', stream: true } } as GatewayRequest;
      expect(getChatApiSearch(request, '?alt=json&x=1&api-key=secret')).toBe('');
      expect(getChatApiSearch(request, '')).toBe('');
    }
  );
});

describe('getChatApiBody', () => {
  test('moves the model and streaming mode of generateContent into the URL', () => {
    const request: GatewayRequest = {
      kind: 'generate_content',
      body: {
        model: 'm',
        stream: true,
        contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
        generationConfig: { maxOutputTokens: 5 },
      },
    };

    expect(getChatApiBody(request)).toEqual({
      contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
      generationConfig: { maxOutputTokens: 5 },
    });
    expect(request.body.model).toBe('m');
  });

  test('sends the body of other requests as is', () => {
    const request: GatewayRequest = {
      kind: 'chat_completions',
      body: { model: 'm', stream: true, messages: [] },
    };

    expect(getChatApiBody(request)).toBe(request.body);
  });
});

describe('getChatApiForAiSdkProvider', () => {
  test.each([
    [undefined, 'chat_completions'],
    ['openrouter', 'chat_completions'],
    ['anthropic', 'messages'],
    ['openai', 'responses'],
    ['google', 'generate_content'],
  ] as const)('maps %s to %s, the inverse of AI_SDK_PROVIDER_FOR_CHAT_API', (provider, api) => {
    expect(getChatApiForAiSdkProvider(provider)).toBe(api);
    expect(AI_SDK_PROVIDER_FOR_CHAT_API[api] ?? undefined).toBe(
      provider === 'openrouter' ? undefined : provider
    );
  });
});
