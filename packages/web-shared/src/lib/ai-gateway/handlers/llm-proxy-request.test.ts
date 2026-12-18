import { describe, expect, test } from '@jest/globals';
import { parseLlmProxyPath, parseLlmProxyRequest, type LlmProxyPath } from './llm-proxy-request';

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

describe('parseLlmProxyRequest malformed client fields', () => {
  function expectRejected(path: LlmProxyPath, body: unknown) {
    const result = parseLlmProxyRequest(path, JSON.stringify(body), '127.0.0.1');
    if (result.ok) throw new Error('expected the request to be rejected');
    expect(result.response.status).toBe(400);
  }

  function expectAccepted(path: LlmProxyPath, body: unknown) {
    const result = parseLlmProxyRequest(path, JSON.stringify(body), '127.0.0.1');
    if (!result.ok) throw new Error('expected the request to be accepted');
    return result.request;
  }

  test.each([
    ['null', [null]],
    ['a string', ['hello']],
    ['a number', [1]],
  ])('rejects a Responses input array containing %s', (_name, input) => {
    expectRejected({ kind: 'responses' }, { model: 'm', input });
  });

  test.each([
    ['non-array tools', { tools: { type: 'function' }, messages: [] }],
    ['non-array tool_calls', { messages: [{ role: 'assistant', tool_calls: {} }] }],
    ['non-array tool content', { messages: [{ role: 'tool', tool_call_id: 'c', content: 1 }] }],
    ['non-string message content', { messages: [{ role: 'user', content: 1 }] }],
    [
      'function tool call missing tool.function',
      { messages: [{ role: 'assistant', content: null, tool_calls: [{ type: 'function' }] }] },
    ],
    [
      'custom tool call missing tool.custom',
      { messages: [{ role: 'assistant', content: null, tool_calls: [{ type: 'custom' }] }] },
    ],
    ['function tool missing tool.function', { tools: [{ type: 'function' }], messages: [] }],
    ['custom tool missing tool.custom', { tools: [{ type: 'custom' }], messages: [] }],
  ])('rejects Chat Completions request with %s', (_name, overrides) => {
    expectRejected({ kind: 'chat_completions' }, { model: 'm', ...overrides });
  });

  test.each([
    ['non-array tools', { tools: 'nope', messages: [] }],
    ['non-array tool_calls', { messages: [{ role: 'assistant', content: [], tool_calls: {} }] }],
    ['null message content', { messages: [{ role: 'user', content: null }] }],
    ['null tool message content', { messages: [{ role: 'tool', content: null }] }],
    ['omitted tool message content', { messages: [{ role: 'tool' }] }],
    ['numeric message content', { messages: [{ role: 'user', content: 1 }] }],
    ['a non-object message content block', { messages: [{ role: 'user', content: [null] }] }],
    [
      'non-string tool_result content',
      { messages: [{ role: 'user', content: [{ type: 'tool_result', content: 1 }] }] },
    ],
  ])('rejects Messages request with %s', (_name, overrides) => {
    expectRejected({ kind: 'messages' }, { model: 'm', ...overrides });
  });

  test('rejects a Responses request with non-array tools', () => {
    expectRejected({ kind: 'responses' }, { model: 'm', tools: { type: 'function' } });
  });

  test.each([
    [
      'a namespace tool without a tools array',
      { type: 'namespace', name: 'ns', description: 'tools' },
    ],
    [
      'a namespace tool with a non-object nested tool',
      { type: 'namespace', name: 'ns', description: 'tools', tools: [null] },
    ],
  ])('rejects a Responses request with %s', (_name, tool) => {
    expectRejected({ kind: 'responses' }, { model: 'm', tools: [tool] });
  });

  test.each([
    ['null message content', { type: 'message', role: 'user', content: null }],
    ['a non-object message content part', { type: 'message', role: 'user', content: [null] }],
    [
      'null function_call_output output',
      { type: 'function_call_output', call_id: 'c', output: null },
    ],
    [
      'null custom_tool_call_output output',
      { type: 'custom_tool_call_output', call_id: 'c', output: null },
    ],
  ])('rejects a Responses input item with %s', (_name, item) => {
    expectRejected({ kind: 'responses' }, { model: 'm', input: [item] });
  });

  test('accepts valid Responses message and tool output content shapes', () => {
    expectAccepted(
      { kind: 'responses' },
      {
        model: 'm',
        input: [
          { type: 'message', role: 'user', content: 'hello' },
          { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }] },
          { type: 'function_call_output', call_id: 'c1', output: 'ok' },
          {
            type: 'custom_tool_call_output',
            call_id: 'c2',
            output: [{ type: 'input_text', text: 'ok' }],
          },
        ],
      }
    );
  });

  test('still accepts null or omitted optional tool fields', () => {
    expectAccepted(
      { kind: 'chat_completions' },
      {
        model: 'm',
        tools: null,
        messages: [
          { role: 'assistant', content: null, tool_calls: null },
          { role: 'tool', tool_call_id: 'c', content: null },
          {
            role: 'assistant',
            content: null,
            tool_calls: [
              { id: 'c1', type: 'function', function: { name: 'f', arguments: '{}' } },
              { id: 'c2', type: 'custom', custom: { name: 'g', input: '{}' } },
            ],
          },
        ],
      }
    );
    expectAccepted({ kind: 'responses' }, { model: 'm', tools: null, input: null });
    expectAccepted({ kind: 'messages' }, { model: 'm', tools: null, messages: [] });
  });
});
