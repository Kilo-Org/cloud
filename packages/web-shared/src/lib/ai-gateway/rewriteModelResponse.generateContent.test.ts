import { describe, test, expect, beforeEach } from '@jest/globals';
import { rewriteModelResponse_GenerateContent } from './rewriteModelResponse.generateContent';
import { logExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import type { RewriteResponseParams } from './rewriteModelResponse.shared';

jest.mock('@kilocode/web-shared/lib/utils.server', () => ({
  ...(jest.requireActual('@kilocode/web-shared/lib/utils.server') as Record<string, unknown>),
  logExceptInTest: jest.fn(),
}));

const mockedLog = jest.mocked(logExceptInTest);

const freeUsageContext = {
  requested_model: 'requested-model',
  provider: 'openrouter',
  is_free: true,
  pricing: null,
  user_byok: false,
  api_kind: 'generate_content',
} satisfies RewriteResponseParams['usageContext'];

const ignoredResponseIds = {
  usageId: '00000000-0000-7000-8000-000000000001',
  onUpstreamId: () => {},
} satisfies RewriteResponseParams['responseIds'];

beforeEach(() => {
  mockedLog.mockClear();
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function sseResponse(body: string, status = 200): Response {
  return new Response(body, { status, headers: { 'content-type': 'text/event-stream' } });
}

function hangingSseResponse(body: string): { response: Response; cancel: jest.Mock } {
  const encoder = new TextEncoder();
  const cancel = jest.fn();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(body));
    },
    cancel,
  });
  return {
    response: new Response(stream, { headers: { 'content-type': 'text/event-stream' } }),
    cancel,
  };
}

function failingResponse(failure: string, initialBody: string): Response {
  const encoder = new TextEncoder();
  let pullCount = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (pullCount++ === 0) {
        controller.enqueue(encoder.encode(initialBody));
        return;
      }
      const error = new Error(failure);
      error.name = failure;
      controller.error(error);
    },
  });
  return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
}

async function readOutputStream(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return '';
  const decoder = new TextDecoder();
  let out = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    out += typeof value === 'string' ? value : decoder.decode(value, { stream: true });
  }
  return out + decoder.decode();
}

function dataObjects(sse: string): unknown[] {
  return sse
    .split('\n\n')
    .map(block => block.split('\n').find(line => line.startsWith('data: ')))
    .filter((line): line is string => line !== undefined)
    .map(line => JSON.parse(line.slice('data: '.length)));
}

function makeStreamObserver() {
  return { onError: jest.fn(), onReadError: jest.fn(), onCancel: jest.fn() };
}

const rewrite = (response: Response, overrides: Partial<RewriteResponseParams> = {}) =>
  rewriteModelResponse_GenerateContent({
    responseIds: ignoredResponseIds,
    response,
    usageContext: freeUsageContext,
    capture: null,
    vercelRequestId: null,
    reasoningEffort: null,
    ...overrides,
  });

const upstreamBody = {
  createTime: '2026-12-11T10:46:51.232878Z',
  responseId: 'upstream-response-id',
  modelVersion: 'gemini-4-argon',
  candidates: [
    {
      finishReason: 'STOP',
      content: { role: 'model', parts: [{ text: 'Hello', thoughtSignature: 'AY8' }] },
    },
  ],
  usageMetadata: {
    candidatesTokenCount: 6,
    promptTokenCount: 40,
    totalTokenCount: 46,
    thoughtsTokenCount: 96,
    cachedContentTokenCount: 0,
    toolUsePromptTokenCount: 0,
    cost: 0.3,
  },
};

describe('rewriteModelResponse_GenerateContent JSON', () => {
  test('reports the public model version for a routed request', async () => {
    const result = await rewrite(jsonResponse(upstreamBody), {
      usageContext: { ...freeUsageContext, requested_model: '~google/gemini-latest' },
    });

    const json = await result.json();
    expect(json.modelVersion).toBe('google/gemini-4-argon');
    expect(json).not.toHaveProperty('model');
  });

  test('rewrites ids, model and cost and keeps everything else', async () => {
    const upstreamIds: string[] = [];
    const capture = {
      setGenerationId: jest.fn(),
      setBody: jest.fn(),
      setReadError: jest.fn(),
    };

    const result = await rewrite(jsonResponse(upstreamBody), {
      responseIds: { ...ignoredResponseIds, onUpstreamId: id => upstreamIds.push(id) },
      capture,
    });
    const json = await result.json();

    expect(json).toEqual({
      ...upstreamBody,
      responseId: ignoredResponseIds.usageId,
      modelVersion: 'requested-model',
      usageMetadata: { ...upstreamBody.usageMetadata, cost: 0, is_byok: false },
    });
    expect(upstreamIds).toEqual(['upstream-response-id']);
    expect(capture.setGenerationId).toHaveBeenCalledWith('upstream-response-id');
    expect(capture.setBody).toHaveBeenCalledWith(JSON.stringify(upstreamBody));
  });

  test('keeps the upstream cost for a paid request', async () => {
    const result = await rewrite(jsonResponse(upstreamBody), {
      usageContext: { ...freeUsageContext, is_free: false },
    });
    const json = await result.json();

    expect(json.usageMetadata.cost).toBe(0.3);
    expect(json.usageMetadata.is_byok).toBe(false);
    expect(json.usageMetadata.promptTokenCount).toBe(40);
  });

  test.each([
    { cost: 0.3, priced: false, expected: 0.3 },
    { cost: 0, priced: true, expected: 0 },
    { cost: undefined, priced: true, expected: 0.000432 },
  ])(
    'reports direct BYOK cost $expected with upstream cost $cost',
    async ({ cost, priced, expected }) => {
      const response = jsonResponse({
        ...upstreamBody,
        usageMetadata: {
          ...upstreamBody.usageMetadata,
          cachedContentTokenCount: 8,
          cost,
        },
      });
      const result = await rewrite(response, {
        usageContext: {
          ...freeUsageContext,
          is_free: false,
          provider: 'direct-byok',
          user_byok: true,
          pricing: priced
            ? [
                {
                  start_context_length: 0,
                  input: 1,
                  output: 2,
                  reasoning: 4,
                  cache_read: 0.5,
                },
              ]
            : null,
        },
      });
      expect((await result.json()).usageMetadata).toMatchObject({
        cost: 0,
        is_byok: true,
        cost_details: { upstream_inference_cost: expected },
      });
    }
  );

  test('passes an error body through unchanged', async () => {
    const error = { error: { code: 429, message: 'Quota exceeded', status: 'RESOURCE_EXHAUSTED' } };

    const result = await rewrite(jsonResponse(error, 429));

    expect(result.status).toBe(429);
    expect(await result.json()).toEqual(error);
  });

  test('passes invalid JSON bodies through unchanged', async () => {
    const result = await rewrite(
      new Response('}{', { status: 500, headers: { 'content-type': 'application/json' } })
    );

    expect(result.status).toBe(500);
    expect(await result.text()).toBe('}{');
  });
});

describe('rewriteModelResponse_GenerateContent stream', () => {
  const first = {
    responseId: 'upstream-response-id',
    modelVersion: 'gemini-4-argon',
    candidates: [{ content: { role: 'model', parts: [{ text: 'Hel' }] } }],
  };
  const last = {
    responseId: 'upstream-response-id',
    modelVersion: 'gemini-4-argon',
    candidates: [
      { finishReason: 'MAX_TOKENS', content: { role: 'model', parts: [{ text: 'lo' }] } },
    ],
    usageMetadata: { promptTokenCount: 40, candidatesTokenCount: 6, cost: 0.3 },
  };

  test('rewrites every event and the cost of the final chunk, without a [DONE]', async () => {
    const upstreamIds: string[] = [];
    const capture = { setGenerationId: jest.fn(), setBody: jest.fn(), setReadError: jest.fn() };
    const streamObserver = makeStreamObserver();
    const body = `data: ${JSON.stringify(first)}\r\n\r\ndata: ${JSON.stringify(last)}\r\n\r\n`;

    const result = await rewrite(sseResponse(body), {
      responseIds: { ...ignoredResponseIds, onUpstreamId: id => upstreamIds.push(id) },
      capture,
      streamObserver,
    });
    const sse = await readOutputStream(result);

    expect(dataObjects(sse)).toEqual([
      { ...first, responseId: ignoredResponseIds.usageId, modelVersion: 'requested-model' },
      {
        ...last,
        responseId: ignoredResponseIds.usageId,
        modelVersion: 'requested-model',
        usageMetadata: { ...last.usageMetadata, cost: 0, is_byok: false },
      },
    ]);
    expect(sse).not.toContain('[DONE]');
    expect(sse).not.toContain('event:');
    expect(upstreamIds).toEqual(['upstream-response-id', 'upstream-response-id']);
    expect(capture.setGenerationId).toHaveBeenCalledTimes(1);
    expect(capture.setGenerationId).toHaveBeenCalledWith('upstream-response-id');
    expect(capture.setBody).toHaveBeenCalledWith(body);
    expect(streamObserver.onError).not.toHaveBeenCalled();
    expect(streamObserver.onReadError).not.toHaveBeenCalled();
    expect(streamObserver.onCancel).not.toHaveBeenCalled();
  });

  test('normalizes routed versions per event and only replaces present fields', async () => {
    const requested = '~google/gemini-latest';
    const events = [{ modelVersion: 'gemini-4-argon' }, { modelVersion: '' }, { candidates: [] }];
    const result = await rewrite(
      sseResponse(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join('')),
      { usageContext: { ...freeUsageContext, requested_model: requested } }
    );

    expect(dataObjects(await readOutputStream(result))).toEqual([
      { modelVersion: 'google/gemini-4-argon' },
      { modelVersion: requested },
      { candidates: [] },
    ]);
  });

  test('forwards keep-alive comments', async () => {
    const result = await rewrite(sseResponse(`: ping\n\ndata: ${JSON.stringify(first)}\n\n`));

    const sse = await readOutputStream(result);

    expect(sse.startsWith(': KILO PROCESSING\n\n')).toBe(true);
    expect(dataObjects(sse)).toHaveLength(1);
  });

  test('reports an error event, cancels upstream, and closes', async () => {
    const error = { error: { code: 503, message: 'Overloaded', status: 'UNAVAILABLE' } };
    const body = `data: ${JSON.stringify(error)}\n\ndata: ${JSON.stringify(last)}\n\n`;
    const { response, cancel } = hangingSseResponse(body);
    const capture = { setGenerationId: jest.fn(), setBody: jest.fn(), setReadError: jest.fn() };
    const streamObserver = makeStreamObserver();

    const result = await rewrite(response, { capture, streamObserver });
    const sse = await readOutputStream(result);

    expect(dataObjects(sse)).toEqual([error]);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(capture.setReadError).not.toHaveBeenCalled();
    expect(streamObserver.onError).toHaveBeenCalledWith(error.error);
    expect(streamObserver.onReadError).not.toHaveBeenCalled();
    expect(streamObserver.onCancel).not.toHaveBeenCalled();
    expect(mockedLog).toHaveBeenCalledWith(
      '[rewriteModelResponse] received terminal stream event',
      {
        kind: 'generate_content',
        eventType: 'error',
        generationId: '<none>',
        vercelRequestId: '<none>',
      }
    );
  });

  test.each([
    ['ResponseAborted', 'upstream_disconnect'],
    ['TimeoutError', 'timeout'],
  ])('emits a Gemini error event for %s', async (errorName, errorType) => {
    const streamObserver = makeStreamObserver();
    const result = await rewrite(failingResponse(errorName, `data: ${JSON.stringify(first)}\n\n`), {
      streamObserver,
    });
    const events = dataObjects(await readOutputStream(result));

    expect(events).toEqual([
      { ...first, responseId: ignoredResponseIds.usageId, modelVersion: 'requested-model' },
      {
        error: {
          code: 503,
          message: expect.any(String),
          status: 'UNAVAILABLE',
          error_type: errorType,
        },
      },
    ]);
    expect(streamObserver.onReadError).toHaveBeenCalled();
    expect(streamObserver.onError).not.toHaveBeenCalled();
    expect(streamObserver.onCancel).not.toHaveBeenCalled();
  });
});
