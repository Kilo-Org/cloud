import { errorExceptInTest, warnExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import { OPENROUTER } from './definitions/openrouter';
import type {
  GatewayGenerateContentRequest,
  OpenRouterChatCompletionRequest,
} from './openrouter/types';
import { MAX_UPSTREAM_STREAM_RESPONSE_BYTES, upstreamRequest } from './upstream-request';
import { MAX_JSON_RESPONSE_BYTES, UpstreamResponseTooLargeError } from '../processUsage.shared';

jest.mock('@sentry/nextjs', () => ({
  captureException: jest.fn(),
  captureMessage: jest.fn(),
}));

jest.mock('next/server', () => ({
  ...(jest.requireActual('next/server') as Record<string, unknown>),
  after: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/utils.server', () => ({
  ...(jest.requireActual('@kilocode/web-shared/lib/utils.server') as Record<string, unknown>),
  errorExceptInTest: jest.fn(),
  warnExceptInTest: jest.fn(),
}));

const originalFetch = global.fetch;

function request(stream: boolean) {
  const body: OpenRouterChatCompletionRequest = {
    model: 'test-model',
    messages: [{ role: 'user', content: 'test' }],
    stream,
  };
  return upstreamRequest({
    search: '',
    method: 'POST',
    request: { kind: 'chat_completions', body },
    extraHeaders: {},
    provider: OPENROUTER,
    vercelRequestId: 'iad1::request-id',
    reasoningEffort: null,
    durationBudgetMs: 60_000,
  });
}

describe('upstreamRequest response size limits', () => {
  beforeEach(() => {
    jest.mocked(errorExceptInTest).mockReset();
    jest.mocked(warnExceptInTest).mockReset();
    jest.spyOn(AbortSignal, 'timeout').mockReturnValue(new AbortController().signal);
  });

  afterEach(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  it('bounds a response whose declared length exceeds the JSON limit on the success path', async () => {
    const cancel = jest.fn();
    global.fetch = jest.fn(async () => {
      const body = new ReadableStream<Uint8Array>({
        cancel,
      });
      return new Response(body, {
        status: 200,
        headers: {
          'content-type': 'application/json',
          'content-length': String(MAX_JSON_RESPONSE_BYTES + 1),
        },
      });
    });

    const result = await request(false);

    if (result.type !== 'success') throw new Error('expected a successful response');
    expect(result.response.status).toBe(200);
    await expect(result.response.text()).rejects.toMatchObject({
      name: 'UpstreamResponseTooLargeError',
      message: `The upstream response exceeded the maximum allowed size of ${MAX_JSON_RESPONSE_BYTES} bytes.`,
    });
    await Promise.resolve();
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it('uses the stream limit for a streamed generate_content response without a content type', async () => {
    const encoder = new TextEncoder();
    global.fetch = jest.fn(async () => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode('{"ok":true}'));
          controller.close();
        },
      });
      return new Response(body, {
        status: 200,
        headers: { 'content-length': String(MAX_JSON_RESPONSE_BYTES + 1) },
      });
    });
    const requestBody: GatewayGenerateContentRequest = {
      model: 'test-model',
      stream: true,
      contents: [],
    };

    const result = await upstreamRequest({
      search: '?alt=sse',
      method: 'POST',
      request: { kind: 'generate_content', body: requestBody },
      extraHeaders: {},
      provider: OPENROUTER,
      vercelRequestId: 'iad1::request-id',
      reasoningEffort: null,
      durationBudgetMs: 60_000,
    });

    if (result.type !== 'success') throw new Error('expected a successful response');
    await expect(result.response.text()).resolves.toBe('{"ok":true}');
  });

  it('uses the stream limit for a non-JSON response type', async () => {
    const encoder = new TextEncoder();
    global.fetch = jest.fn(async () => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode('data: {"ok":true}\n\n'));
          controller.close();
        },
      });
      return new Response(body, {
        status: 200,
        headers: {
          'content-type': 'text/plain',
          'content-length': String(MAX_JSON_RESPONSE_BYTES + 1),
        },
      });
    });

    const result = await request(false);

    if (result.type !== 'success') throw new Error('expected a successful response');
    await expect(result.response.text()).resolves.toBe('data: {"ok":true}\n\n');
  });

  it('errors a streamed response once it exceeds the SSE limit and cancels the upstream reader', async () => {
    const chunk = new Uint8Array(1024 * 1024);
    let produced = 0;
    let cancelledWith: unknown;
    global.fetch = jest.fn(async () => {
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          produced += 1;
          controller.enqueue(chunk);
        },
        cancel(reason) {
          cancelledWith = reason;
        },
      });
      return new Response(body, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    });

    const result = await request(true);
    if (result.type !== 'success') throw new Error('expected a streaming response');
    const reader = result.response.body?.getReader();
    if (!reader) throw new Error('expected a response body');

    let readError: unknown;
    for (let i = 0; i < 100; i += 1) {
      try {
        const { done } = await reader.read();
        if (done) break;
      } catch (error) {
        readError = error;
        break;
      }
    }

    expect(readError).toBeInstanceOf(UpstreamResponseTooLargeError);
    expect((readError as Error).message).toContain(
      `maximum allowed size of ${MAX_UPSTREAM_STREAM_RESPONSE_BYTES} bytes`
    );
    expect(produced).toBeLessThanOrEqual(MAX_UPSTREAM_STREAM_RESPONSE_BYTES / chunk.byteLength + 2);
    await Promise.resolve();
    expect(cancelledWith).toBe(readError);
  });

  it('passes a normal response through with its status, headers, and body', async () => {
    global.fetch = jest.fn(
      async () =>
        new Response('{"ok":true}', {
          status: 200,
          headers: { 'content-type': 'application/json', 'x-upstream': 'kept' },
        })
    );

    const result = await request(false);

    if (result.type !== 'success') throw new Error('expected a successful response');
    expect(result.response.status).toBe(200);
    expect(result.response.headers.get('x-upstream')).toBe('kept');
    await expect(result.response.text()).resolves.toBe('{"ok":true}');
  });
});
