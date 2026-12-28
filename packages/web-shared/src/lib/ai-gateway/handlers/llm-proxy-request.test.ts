import { describe, expect, test } from '@jest/globals';
import {
  createFailoverRequestCloner,
  parseLlmProxyPath,
  parseLlmProxyRequestBody,
  parseLlmProxyRequest,
  readLlmProxyHeaders,
  type LlmProxyPath,
} from './llm-proxy-request';

describe('readLlmProxyHeaders trace context', () => {
  const traceparent = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';

  function headers(values: Record<string, string>) {
    return readLlmProxyHeaders({
      headers: {
        get: (name: string) => values[name] ?? null,
      },
    } as never);
  }

  test('validates incoming trace context', () => {
    expect(headers({ traceparent, tracestate: 'congo=t61rcWkgMzE' }).traceContext).toEqual({
      traceparent,
      tracestate: 'congo=t61rcWkgMzE',
      traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
    });
  });

  test('drops a malformed tracestate while keeping a valid traceparent', () => {
    expect(headers({ traceparent, tracestate: 'evil=1\r\nX-Injected: yes' }).traceContext).toEqual({
      traceparent,
      traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
    });
  });

  test.each([
    ['version ff', 'ff-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01'],
    ['an all-zero trace id', '00-00000000000000000000000000000000-00f067aa0ba902b7-01'],
    ['an all-zero parent id', '00-4bf92f3577b34da6a3ce929d0e0e4736-0000000000000000-01'],
    ['malformed input', 'not-a-traceparent'],
  ])('drops the whole context for %s', (_description, value) => {
    expect(
      headers({ traceparent: value, tracestate: 'congo=t61rcWkgMzE' }).traceContext
    ).toBeUndefined();
  });

  test('returns no trace context when traceparent is absent', () => {
    expect(headers({ tracestate: 'congo=t61rcWkgMzE' }).traceContext).toBeUndefined();
  });
});

describe('readLlmProxyHeaders session id fallback', () => {
  function sessionId(values: Record<string, string>) {
    return readLlmProxyHeaders({
      headers: {
        get: (name: string) => values[name] ?? null,
      },
    } as never).sessionId;
  }

  test.each<[string, Record<string, string>, string]>([
    [
      'the Kilo task id over both session headers',
      {
        'x-kilocode-taskid': 'task-1',
        'x-kilo-session': 'kilo-session-1',
        'x-session-id': 'session-1',
      },
      'task-1',
    ],
    [
      'x-kilo-session over x-session-id',
      { 'x-kilo-session': 'kilo-session-1', 'x-session-id': 'session-1' },
      'kilo-session-1',
    ],
    ['x-session-id without a Kilo session header', { 'x-session-id': 'session-1' }, 'session-1'],
  ])('prefers %s', (_description, headerValues, expected) => {
    expect(sessionId(headerValues)).toBe(expected);
  });

  test('leaves the session id unset when no session header is present', () => {
    expect(sessionId({})).toBeNull();
  });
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

describe('client model ids', () => {
  function parseModel(model: string) {
    return parseLlmProxyRequest(
      { kind: 'chat_completions' },
      JSON.stringify({ model, messages: [] }),
      '127.0.0.1'
    );
  }

  test.each([
    ['a line break', 'vendor/model\n[unknownModelResponse] forged log line'],
    ['a terminal escape', 'vendor/model\u001b[31m'],
    ['a Unicode line separator', 'vendor/model\u2028forged log line'],
    ['a Unicode paragraph separator', 'vendor/model\u2029forged log line'],
    ['a bidirectional override', 'vendor/\u202eledom'],
    ['an oversized id', `vendor/${'m'.repeat(600)}`],
  ])('answers 404 for %s without echoing it', async (_name, model) => {
    const parsed = parseModel(model);

    if (parsed.ok) throw new Error('Expected the model id to be refused');
    expect(parsed.response.status).toBe(404);
    expect(JSON.stringify(await parsed.response.json())).not.toContain('vendor/');
  });

  test('trims surrounding whitespace from an ordinary id', () => {
    expect(parseModel(' vendor/model:free\n')).toMatchObject({
      ok: true,
      request: { body: { model: 'vendor/model:free' } },
    });
  });
});

describe('parseLlmProxyRequestBody', () => {
  test('normalizes an already-parsed body identically to the text parser', () => {
    const path: LlmProxyPath = { kind: 'chat_completions' };
    const body = {
      model: '  openai/gpt-4o  ',
      stream: 'yes',
      messages: [{ role: 'user', content: 'hi' }],
    };
    const fromText = parseLlmProxyRequest(path, JSON.stringify(body), '127.0.0.1');
    const fromBody = parseLlmProxyRequestBody(path, structuredClone(body), '127.0.0.1');

    expect(fromText.ok && fromText.request.body).toEqual({
      model: 'openai/gpt-4o',
      stream: true,
      stream_options: { include_usage: true },
      messages: [{ role: 'user', content: 'hi' }],
    });
    expect(fromBody.ok && fromBody.request.body).toEqual(
      fromText.ok ? fromText.request.body : undefined
    );
  });

  test('applies generate_content normalization and validation', () => {
    const path: LlmProxyPath = {
      kind: 'generate_content',
      model: 'opencode-go/gemini-4-argon',
      stream: true,
    };
    const body = {
      contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
      system_instruction: { parts: [{ text: 'sys' }] },
    };
    const fromText = parseLlmProxyRequest(path, JSON.stringify(body), '127.0.0.1');
    const fromBody = parseLlmProxyRequestBody(path, structuredClone(body), '127.0.0.1');

    expect(fromBody).toEqual(fromText);

    const invalid = parseLlmProxyRequestBody(path, { contents: 'nope' }, '127.0.0.1');
    if (invalid.ok) throw new Error('expected the request to be rejected');
    expect(invalid.response.status).toBe(400);
  });

  test('rejects a missing client IP with the same response as the text parser', async () => {
    const path: LlmProxyPath = { kind: 'responses' };
    const body = { model: 'openai/gpt-4o', input: 'hi' };
    const fromText = parseLlmProxyRequest(path, JSON.stringify(body), undefined);
    const fromBody = parseLlmProxyRequestBody(path, body, undefined);

    if (fromText.ok || fromBody.ok) throw new Error('expected the request to be rejected');
    expect(fromBody.response.status).toBe(fromText.response.status);
    await expect(fromBody.response.json()).resolves.toEqual(await fromText.response.json());
  });
});

describe('createFailoverRequestCloner', () => {
  function accepted(path: LlmProxyPath, bodyText: string) {
    const result = parseLlmProxyRequest(path, bodyText, '127.0.0.1');
    if (!result.ok) throw new Error('expected the request to be accepted');
    return result.request;
  }

  function mutableBody(request: ReturnType<typeof accepted>) {
    return request.body as unknown as Record<string, unknown>;
  }

  test('reproduces chat_completions overrides and parse normalizations without sharing state', () => {
    const path: LlmProxyPath = { kind: 'chat_completions' };
    const bodyText = JSON.stringify({
      model: '  kilo-auto/balanced  ',
      stream: 'yes',
      provider: { only: ['openai'] },
      reasoning_effort: 'high',
      messages: [{ role: 'user', content: 'hi' }],
    });
    const request = accepted(path, bodyText);
    const body = mutableBody(request);
    body.model = 'openai/gpt-4o';
    body.provider = { only: ['openai'], zdr: true };
    body.reasoning = { enabled: true, effort: 'high' };
    delete body.reasoning_effort;
    body.verbosity = 'high';

    const cloneRequest = createFailoverRequestCloner(path, bodyText, request);
    // Provider transforms mutate the request they send in place.
    body.messages = [{ role: 'user', content: 'mutated' }];

    const expected = {
      model: 'openai/gpt-4o',
      stream: true,
      stream_options: { include_usage: true },
      provider: { only: ['openai'], zdr: true },
      reasoning: { enabled: true, effort: 'high' },
      verbosity: 'high',
      messages: [{ role: 'user', content: 'hi' }],
    };
    const cloned = cloneRequest();
    expect(cloned.body).toEqual(expected);
    expect(cloned.body).not.toHaveProperty('reasoning_effort');

    const clonedBody = cloned.body as unknown as {
      reasoning: { enabled: boolean };
      messages: unknown[];
    };
    clonedBody.reasoning.enabled = false;
    clonedBody.messages.push({ role: 'assistant', content: 'later' });
    expect(cloneRequest().body).toEqual(expected);
  });

  test('reproduces responses overrides', () => {
    const path: LlmProxyPath = { kind: 'responses' };
    const bodyText = JSON.stringify({ model: 'kilo-auto/free', input: 'hi' });
    const request = accepted(path, bodyText);
    const body = mutableBody(request);
    body.model = 'openai/gpt-5';
    body.reasoning = { enabled: true, effort: 'medium' };
    body.text = { verbosity: 'high' };

    const cloned = createFailoverRequestCloner(path, bodyText, request)();
    expect(cloned.body).toEqual({
      model: 'openai/gpt-5',
      input: 'hi',
      reasoning: { enabled: true, effort: 'medium' },
      text: { verbosity: 'high' },
    });
  });

  test('reproduces messages overrides', () => {
    const path: LlmProxyPath = { kind: 'messages' };
    const bodyText = JSON.stringify({
      model: 'user/kilo-auto/balanced',
      max_tokens: 64,
      messages: [{ role: 'user', content: 'hi' }],
    });
    const request = accepted(path, bodyText);
    const body = mutableBody(request);
    body.model = 'anthropic/claude-sonnet-4';
    body.thinking = { type: 'adaptive' };
    body.output_config = { effort: 'high' };

    const cloned = createFailoverRequestCloner(path, bodyText, request)();
    expect(cloned.body).toEqual({
      model: 'anthropic/claude-sonnet-4',
      max_tokens: 64,
      messages: [{ role: 'user', content: 'hi' }],
      thinking: { type: 'adaptive' },
      output_config: { effort: 'high' },
    });
  });

  test('reproduces generate_content overrides and snake_case normalization', () => {
    const path: LlmProxyPath = {
      kind: 'generate_content',
      model: 'gemini-4-argon',
      stream: true,
    };
    const contents = [{ role: 'user', parts: [{ text: 'hi' }] }];
    const bodyText = JSON.stringify({
      contents,
      generation_config: { temperature: 0.2 },
    });
    const request = accepted(path, bodyText);
    const body = mutableBody(request);
    body.model = 'resolved/gemini-4-argon';
    body.generationConfig = {
      ...(body.generationConfig as Record<string, unknown>),
      thinkingConfig: { thinkingBudget: 0 },
    };

    const cloned = createFailoverRequestCloner(path, bodyText, request)();
    expect(cloned.body).toEqual({
      model: 'resolved/gemini-4-argon',
      stream: true,
      contents,
      generationConfig: { temperature: 0.2, thinkingConfig: { thinkingBudget: 0 } },
    });
  });

  test('snapshots an already-parsed body before the provider mutates it in place', () => {
    const path: LlmProxyPath = { kind: 'chat_completions' };
    const rawBody = {
      model: '  kilo-auto/balanced  ',
      stream: true,
      messages: [{ role: 'user', content: 'hi' }],
    };
    const parsed = parseLlmProxyRequestBody(path, rawBody, '127.0.0.1');
    if (!parsed.ok) throw new Error('expected the request to be accepted');
    const request = parsed.request;
    const body = mutableBody(request);
    body.model = 'openai/gpt-4o';
    body.provider = { only: ['openai'] };

    const cloneRequest = createFailoverRequestCloner(path, undefined, request, rawBody);
    // Provider transforms mutate the live request during the first upstream attempt.
    body.messages = [{ role: 'user', content: 'mutated' }];

    const expected = {
      model: 'openai/gpt-4o',
      stream: true,
      stream_options: { include_usage: true },
      provider: { only: ['openai'] },
      messages: [{ role: 'user', content: 'hi' }],
    };
    const cloned = cloneRequest();
    expect(cloned.body).toEqual(expected);

    const clonedBody = cloned.body as unknown as { messages: unknown[] };
    clonedBody.messages.push({ role: 'assistant', content: 'later' });
    expect(cloneRequest().body).toEqual(expected);
  });
});

describe('readLlmProxyHeaders session id fallback', () => {
  function sessionId(values: Record<string, string>) {
    return readLlmProxyHeaders({
      headers: {
        get: (name: string) => values[name] ?? null,
      },
    } as Parameters<typeof readLlmProxyHeaders>[0]).sessionId;
  }

  test.each<[string, Record<string, string>, string]>([
    [
      'x-kilocode-taskid over all fallback headers',
      {
        'x-kilocode-taskid': 'task-1',
        'x-kilo-session': 'kilo-1',
        'x-session-id': 'sess-1',
        'x-session-affinity': 'aff-1',
        'x-claude-code-session-id': 'cc-1',
      },
      'task-1',
    ],
    [
      'x-kilo-session over x-session-id',
      { 'x-kilo-session': 'kilo-1', 'x-session-id': 'sess-1' },
      'kilo-1',
    ],
    [
      'x-session-id over x-session-affinity',
      { 'x-session-id': 'sess-1', 'x-session-affinity': 'aff-1' },
      'sess-1',
    ],
    [
      'x-session-affinity over x-claude-code-session-id',
      { 'x-session-affinity': 'aff-1', 'x-claude-code-session-id': 'cc-1' },
      'aff-1',
    ],
    ['x-claude-code-session-id alone', { 'x-claude-code-session-id': 'cc-1' }, 'cc-1'],
  ])('prefers %s', (_desc, values, expected) => {
    expect(sessionId(values)).toBe(expected);
  });

  test('returns null when no session header is present', () => {
    expect(sessionId({})).toBeNull();
  });
});
