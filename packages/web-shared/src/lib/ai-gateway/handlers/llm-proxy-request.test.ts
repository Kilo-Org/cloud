import { beforeEach, describe, expect, test } from '@jest/globals';
import { reportCompatHack } from '@kilocode/web-shared/lib/ai-gateway/compat-hack-log';
import { parseLlmProxyPath, parseLlmProxyRequest, type LlmProxyPath } from './llm-proxy-request';

jest.mock('@kilocode/web-shared/lib/ai-gateway/compat-hack-log', () => ({
  reportCompatHack: jest.fn(),
}));

beforeEach(() => {
  jest.clearAllMocks();
});

function parse(pathAndQuery: string) {
  return parseLlmProxyPath(new URL(`http://localhost:3000${pathAndQuery}`));
}

describe('parseLlmProxyPath', () => {
  test.each([
    ['/api/v1/chat/completions', 'chat_completions'],
    ['/api/v1/responses', 'responses'],
    ['/api/v1/messages', 'messages'],
  ])('maps %s to %s', (path, kind) => {
    expect(parse(path)).toEqual({ kind });
  });

  test.each([
    ['/api/v1/models/gemini-4-argon:generateContent', 'gemini-4-argon', false],
    [
      '/api/v1/models/opencode-go/gemini-4-argon:generateContent',
      'opencode-go/gemini-4-argon',
      false,
    ],
    ['/api/v1/opencode-go/gemini-4-argon:generateContent', 'opencode-go/gemini-4-argon', false],
    [
      '/api/v1/models/opencode-go%2Fgemini-4-argon:generateContent',
      'opencode-go/gemini-4-argon',
      false,
    ],
    [
      '/api/v1/models/google/gemini-3.5-flash:streamGenerateContent?alt=sse',
      'google/gemini-3.5-flash',
      true,
    ],
    [
      '/api/v1/google/gemini-3.5-flash:streamGenerateContent?alt=sse&key=x',
      'google/gemini-3.5-flash',
      true,
    ],
    ['/api/v1/models/gemini-4-argon:generateContent?alt=sse', 'gemini-4-argon', false],
    ['/api/v1/models/vendor/model:free:generateContent', 'vendor/model:free', false],
    ['/api/v1beta/models/gemini-4-argon:generateContent', 'gemini-4-argon', false],
    [
      '/api/v1beta/models/opencode-go/gemini-4-argon:generateContent',
      'opencode-go/gemini-4-argon',
      false,
    ],
    ['/api/v1beta/opencode-go/gemini-4-argon:generateContent', 'opencode-go/gemini-4-argon', false],
    [
      '/api/v1beta/models/opencode-go%2Fgemini-4-argon:generateContent',
      'opencode-go/gemini-4-argon',
      false,
    ],
    [
      '/api/v1beta/models/google/gemini-3.5-flash:streamGenerateContent?alt=sse',
      'google/gemini-3.5-flash',
      true,
    ],
    ['/api/v1beta/models/vendor/model:free:generateContent', 'vendor/model:free', false],
    ['/api/v1/models/v1:generateContent', 'v1', false],
  ])('maps %s to a generate_content request', (path, model, stream) => {
    expect(parse(path)).toEqual({ kind: 'generate_content', model, stream });
  });

  test.each([
    '/api/v1/models/gemini-4-argon:streamGenerateContent',
    '/api/v1/models/gemini-4-argon:streamGenerateContent?alt=json',
    '/api/v1beta/models/gemini-4-argon:streamGenerateContent',
    '/api/v1beta/models/gemini-4-argon:streamGenerateContent?alt=json',
  ])('requires server-sent events to stream: %s', path => {
    expect(parse(path)).toBeNull();
  });

  test.each([
    '/api/v1/v1beta/models/gemini-4-argon:generateContent',
    '/api/v1/v1/models/gemini-4-argon:generateContent',
    '/api/v1/v1alpha/models/gemini-4-argon:generateContent',
    '/api/v1/v2beta1/models/gemini-4-argon:generateContent',
    '/api/v1/v1beta/gemini-4-argon:generateContent',
    '/api/v1/V1Beta/models/gemini-4-argon:generateContent',
    '/api/v1/%20v1beta/models/gemini-4-argon:generateContent',
    '/api/v1//v1beta/models/gemini-4-argon:generateContent',
    '/api/v1/v1beta%2Fmodels%2Fgemini-4-argon:generateContent',
    '/api/v1/v1beta/models/gemini-4-argon:streamGenerateContent?alt=sse',
    '/api/v1beta/v1beta/models/gemini-4-argon:generateContent',
    '/api/v1beta/v1/models/gemini-4-argon:generateContent',
    '/api/v1beta/v1beta/models/gemini-4-argon:streamGenerateContent?alt=sse',
  ])('rejects a model path that starts with an API version: %s', path => {
    expect(parse(path)).toBeNull();
  });

  test.each([
    '/api/v1beta/chat/completions',
    '/api/v1beta/responses',
    '/api/v1beta/messages',
    '/api/v1beta/unknown',
    '/api/v1beta/models/gemini-4-argon',
    '/api/v1beta/models/gemini-4-argon:embedContent',
    '/api/v1beta/models/gemini-4-argon:generateContent/extra',
    '/api/v1beta/:generateContent',
    '/api/v1beta/models/%E0%A4%A:generateContent',
    '/api/v1beta',
    '/api/v1betaX/models/gemini-4-argon:generateContent',
    '/v1beta/models/gemini-4-argon:generateContent',
    '/api/gateway/v1beta/models/gemini-4-argon:generateContent',
    '/api/openrouter/v1beta/models/gemini-4-argon:generateContent',
  ])('rejects %s', path => {
    expect(parse(path)).toBeNull();
  });

  test.each([
    '/api/v1/unknown',
    '/api/v1/models/gemini-4-argon',
    '/api/v1/models/gemini-4-argon:embedContent',
    '/api/v1/models/gemini-4-argon:generateContent/extra',
    '/api/v1/:generateContent',
    '/api/v1/models/%E0%A4%A:generateContent',
    '/v1/models/gemini-4-argon:generateContent',
    '/api/gateway/v1/chat/completions',
    '/api/openrouter/v1/models/gemini-4-argon:generateContent',
    '/api/v1/chat/completions/',
  ])('rejects %s', path => {
    expect(parse(path)).toBeNull();
  });
});

describe('parseLlmProxyRequest for generate_content', () => {
  const path: LlmProxyPath = {
    kind: 'generate_content',
    model: 'opencode-go/gemini-4-argon',
    stream: true,
  };
  const contents = [{ role: 'user', parts: [{ text: 'hi' }] }];

  function ok(body: unknown, requestPath = path) {
    const result = parseLlmProxyRequest(requestPath, JSON.stringify(body), '127.0.0.1');
    if (!result.ok) throw new Error('expected the request to be accepted');
    return result.request;
  }

  test('takes the model and streaming mode from the path, not the body', () => {
    expect(ok({ model: 'other/model', stream: false, contents })).toEqual({
      kind: 'generate_content',
      body: { model: 'opencode-go/gemini-4-argon', stream: true, contents },
    });
    expect(ok({ contents }, { ...path, stream: false }).body).toMatchObject({ stream: false });
  });

  test('does not add stream_options', () => {
    expect(ok({ contents }).body).not.toHaveProperty('stream_options');
  });

  test.each([
    ['missing', undefined],
    ['null', null],
    ['a string', 'hi'],
    ['a list with a non-object', [null]],
    ['a turn whose parts are a string', [{ role: 'user', parts: 'hi' }]],
    [
      'a function response whose parts are not objects',
      [{ role: 'user', parts: [{ functionResponse: { name: 'read', parts: ['x'] } }] }],
    ],
    ['a function call that is not an object', [{ role: 'model', parts: [{ functionCall: 'x' }] }]],
  ])('rejects contents that are %s', async (_name, value) => {
    const result = parseLlmProxyRequest(path, JSON.stringify({ contents: value }), '127.0.0.1');
    if (result.ok) throw new Error('expected the request to be rejected');
    expect(result.response.status).toBe(400);
  });

  test('accepts a single content object, as Google does', () => {
    expect(ok({ contents: { role: 'user', parts: { text: 'hi' } } }).body).toMatchObject({
      contents,
    });
  });

  test('reads snake_case fields, so the guardrails scan what the upstream receives', () => {
    expect(ok({ contents, system_instruction: { parts: [{ text: 'sys' }] } }).body).toEqual({
      model: 'opencode-go/gemini-4-argon',
      stream: true,
      contents,
      systemInstruction: { parts: [{ text: 'sys' }] },
    });
  });

  test.each([{ cachedContent: 'cachedContents/1' }, { cached_content: 'cachedContents/1' }])(
    'rejects a cached prompt, which the guardrails cannot scan',
    async body => {
      const result = parseLlmProxyRequest(path, JSON.stringify({ contents, ...body }), '127.0.0.1');
      if (result.ok) throw new Error('expected the request to be rejected');
      expect(result.response.status).toBe(400);
      expect(await result.response.json()).toMatchObject({ error_type: 'unsupported_field' });
    }
  );

  test('rejects malformed JSON', () => {
    const result = parseLlmProxyRequest(path, '{nope', '127.0.0.1');
    expect(result.ok).toBe(false);
  });

  test('does not require contents on other APIs', () => {
    const result = parseLlmProxyRequest(
      { kind: 'chat_completions' },
      JSON.stringify({ model: 'm', messages: [] }),
      '127.0.0.1'
    );
    expect(result.ok).toBe(true);
  });
});

describe('parseLlmProxyRequest compat hack reports', () => {
  const chat = { kind: 'chat_completions' } as const;

  function parseChat(body: object) {
    return parseLlmProxyRequest(
      chat,
      JSON.stringify({ model: 'm', messages: [], ...body }),
      '1.1.1.1'
    );
  }

  test('reports an injected stream_options.include_usage', () => {
    parseChat({ stream: true });
    expect(reportCompatHack).toHaveBeenCalledTimes(1);
    expect(reportCompatHack).toHaveBeenCalledWith('stream-options-include-usage-injected', {
      model: 'm',
    });
  });

  test('does not report when the client already asked for usage', () => {
    parseChat({ stream: true, stream_options: { include_usage: true } });
    expect(reportCompatHack).not.toHaveBeenCalled();
  });

  test('does not report a non-streaming request', () => {
    parseChat({ stream: false });
    expect(reportCompatHack).not.toHaveBeenCalled();
  });

  test('reports a truthy non-boolean stream coerced to true', () => {
    parseChat({ stream: 'true', stream_options: { include_usage: true } });
    expect(reportCompatHack).toHaveBeenCalledTimes(1);
    expect(reportCompatHack).toHaveBeenCalledWith('stream-coerced-to-true', {
      apiKind: 'chat_completions',
      streamType: 'string',
    });
  });

  test('reports a normalized generateContent body', () => {
    const path: LlmProxyPath = { kind: 'generate_content', model: 'gemini-x', stream: false };
    parseLlmProxyRequest(
      path,
      JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
        system_instruction: {},
      }),
      '1.1.1.1'
    );
    expect(reportCompatHack).toHaveBeenCalledTimes(1);
    expect(reportCompatHack).toHaveBeenCalledWith('generate-content-body-normalized', {
      model: 'gemini-x',
    });
  });

  test('does not report an already canonical generateContent body', () => {
    const path: LlmProxyPath = { kind: 'generate_content', model: 'gemini-x', stream: true };
    parseLlmProxyRequest(
      path,
      JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }),
      '1.1.1.1'
    );
    expect(reportCompatHack).not.toHaveBeenCalled();
  });
});
