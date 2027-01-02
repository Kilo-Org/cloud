import { parseTraceContext } from '@kilocode/ai-gateway-secure-proxy-contracts';
import { errorExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import { OPENROUTER } from './definitions/openrouter';
import type { OpenRouterChatCompletionRequest } from './openrouter/types';
import {
  STREAM_HEADERS_TIMEOUT_MS,
  UPSTREAM_DURATION_BUDGET_MS,
  UpstreamTimeoutError,
  upstreamRequest,
} from './upstream-request';

jest.mock('@sentry/nextjs', () => ({
  captureException: jest.fn(),
  captureMessage: jest.fn(),
}));

// after() runs once the response is done; in these tests the response never
// finishes before a limit fires, so the timeout listeners must stay attached.
jest.mock('next/server', () => ({
  ...(jest.requireActual('next/server') as Record<string, unknown>),
  after: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/utils.server', () => ({
  ...(jest.requireActual('@kilocode/web-shared/lib/utils.server') as Record<string, unknown>),
  errorExceptInTest: jest.fn(),
}));

const mockErrorExceptInTest = jest.mocked(errorExceptInTest);
const originalFetch = global.fetch;
const encoder = new TextEncoder();
const TRACEPARENT = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
const TRACE_ID = '4bf92f3577b34da6a3ce929d0e0e4736';
const TRACESTATE = 'congo=t61rcWkgMzE,rojo=00f067aa0ba902b7';

function request(
  stream: boolean,
  durationBudgetMs = UPSTREAM_DURATION_BUDGET_MS,
  traceContext?: ReturnType<typeof parseTraceContext>
) {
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
    ...(traceContext ? { traceContext } : {}),
    reasoningEffort: null,
    durationBudgetMs,
  });
}

function signalFrom(init: RequestInit | undefined): AbortSignal {
  if (!init?.signal) throw new Error('expected a signal');
  return init.signal;
}

/**
 * Upstream that never sends headers; the fetch rejects with the abort reason. `fetchStarted`
 * settles once the fetch listens for the abort: the provider key is read first.
 */
function headersNeverArrive() {
  const fetchStarted = Promise.withResolvers<void>();
  global.fetch = jest.fn(
    (_input: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        const signal = signalFrom(init);
        signal.addEventListener('abort', () => reject(signal.reason));
        fetchStarted.resolve();
      })
  );
  return { fetchStarted: fetchStarted.promise };
}

/** Upstream that sends headers, then a chunk each time `push` is called; the body errors on abort. */
function streamingUpstream() {
  let push: (chunk: string) => void = () => {
    throw new Error('stream not started');
  };
  global.fetch = jest.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
    const signal = signalFrom(init);
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        push = chunk => controller.enqueue(encoder.encode(chunk));
        signal.addEventListener('abort', () => controller.error(signal.reason));
      },
    });
    return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
  });
  return { push: (chunk: string) => push(chunk) };
}

describe('upstreamRequest duration budget', () => {
  // Stands in for the 1600s AbortSignal.timeout timer so each test decides when
  // the budget runs out.
  let budgetTimer: AbortController;

  beforeEach(() => {
    mockErrorExceptInTest.mockReset();
    budgetTimer = new AbortController();
    jest.spyOn(AbortSignal, 'timeout').mockReturnValue(budgetTimer.signal);
  });

  afterEach(() => {
    global.fetch = originalFetch;
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('logs the header message when the budget runs out before the headers arrive', async () => {
    const upstream = headersNeverArrive();

    const pending = request(false);
    await upstream.fetchStarted;
    budgetTimer.abort();
    const result = await pending;

    // The only timer here is the total budget; streamed requests also arm their own header timer.
    expect(AbortSignal.timeout).toHaveBeenCalledTimes(1);
    expect(AbortSignal.timeout).toHaveBeenCalledWith(UPSTREAM_DURATION_BUDGET_MS);
    expect(mockErrorExceptInTest).toHaveBeenCalledWith(
      '[upstreamRequest] gateway timeout after 1600000ms waiting for upstream response headers',
      { vercelRequestId: 'iad1::request-id', phase: 'headers' }
    );
    expect(mockErrorExceptInTest).toHaveBeenCalledWith(
      'AI gateway upstream fetch failed',
      expect.objectContaining({ failureFamily: 'request_timeout', errorName: 'Error' })
    );
    if (result.type !== 'error') throw new Error('expected an error result');
    expect(result.response.status).toBe(503);
    await expect(result.response.json()).resolves.toMatchObject({
      error_type: 'upstream_disconnect',
      message:
        'The upstream provider did not send response headers before the gateway timeout. (request id: iad1::request-id)',
    });
  });

  it('logs traceId when the header budget runs out with a trace context', async () => {
    const traceContext = parseTraceContext(
      new Headers({ traceparent: TRACEPARENT, tracestate: TRACESTATE })
    );
    const upstream = headersNeverArrive();

    const pending = request(false, UPSTREAM_DURATION_BUDGET_MS, traceContext);
    await upstream.fetchStarted;
    budgetTimer.abort();
    const result = await pending;

    expect(mockErrorExceptInTest).toHaveBeenCalledWith(
      '[upstreamRequest] gateway timeout after 1600000ms waiting for upstream response headers',
      { vercelRequestId: 'iad1::request-id', phase: 'headers', traceId: TRACE_ID }
    );
    expect(mockErrorExceptInTest).toHaveBeenCalledWith(
      'AI gateway upstream fetch failed',
      expect.objectContaining({
        failureFamily: 'request_timeout',
        errorName: 'Error',
        traceId: TRACE_ID,
      })
    );
    const logged = JSON.stringify(mockErrorExceptInTest.mock.calls);
    expect(logged).not.toContain(TRACESTATE);
    if (result.type !== 'error') throw new Error('expected an error result');
    expect(result.response.status).toBe(503);
  });

  it('logs the stream message with traceId when a traced stream outlives the budget', async () => {
    const traceContext = parseTraceContext(
      new Headers({ traceparent: TRACEPARENT, tracestate: TRACESTATE })
    );
    const upstream = streamingUpstream();
    // The request starts at 1s and its headers arrive at 6s.
    jest.spyOn(performance, 'now').mockReturnValueOnce(1_000).mockReturnValueOnce(6_000);

    const result = await request(true, UPSTREAM_DURATION_BUDGET_MS, traceContext);
    if (result.type !== 'success') throw new Error('expected a streaming response');
    const reader = result.response.body?.getReader();
    if (!reader) throw new Error('expected a response body');

    upstream.push('data: {"choices":[]}\n\n');
    await expect(reader.read()).resolves.toMatchObject({ done: false });
    expect(mockErrorExceptInTest).not.toHaveBeenCalled();

    budgetTimer.abort();
    const readError = await reader.read().catch((error: unknown) => error);

    expect(readError).toBeInstanceOf(UpstreamTimeoutError);
    expect(mockErrorExceptInTest).toHaveBeenCalledTimes(1);
    expect(mockErrorExceptInTest).toHaveBeenCalledWith(
      '[upstreamRequest] upstream stream exceeded the gateway duration budget after 1600s (headers at 5s)',
      { vercelRequestId: 'iad1::request-id', phase: 'stream', traceId: TRACE_ID }
    );
    const logged = JSON.stringify(mockErrorExceptInTest.mock.calls);
    expect(logged).not.toContain(TRACESTATE);
  });

  it('logs the stream message when a stream outlives the budget after its headers arrived', async () => {
    const upstream = streamingUpstream();
    // The request starts at 1s and its headers arrive at 6s.
    jest.spyOn(performance, 'now').mockReturnValueOnce(1_000).mockReturnValueOnce(6_000);

    const result = await request(true);
    if (result.type !== 'success') throw new Error('expected a streaming response');
    const reader = result.response.body?.getReader();
    if (!reader) throw new Error('expected a response body');

    upstream.push('data: {"choices":[]}\n\n');
    await expect(reader.read()).resolves.toMatchObject({ done: false });
    expect(mockErrorExceptInTest).not.toHaveBeenCalled();

    budgetTimer.abort();
    const readError = await reader.read().catch((error: unknown) => error);

    expect(readError).toBeInstanceOf(UpstreamTimeoutError);
    expect(readError).toMatchObject({
      name: 'TimeoutError',
      limitMs: UPSTREAM_DURATION_BUDGET_MS,
      headersReceivedAfterMs: 5_000,
    });
    expect(mockErrorExceptInTest).toHaveBeenCalledTimes(1);
    expect(mockErrorExceptInTest).toHaveBeenCalledWith(
      '[upstreamRequest] upstream stream exceeded the gateway duration budget after 1600s (headers at 5s)',
      { vercelRequestId: 'iad1::request-id', phase: 'stream' }
    );
  });

  it('classifies an undici pooled headers timeout as a header timeout', async () => {
    global.fetch = jest.fn(async () => {
      const cause = Object.assign(new Error('Headers Timeout Error'), {
        code: 'UND_ERR_HEADERS_TIMEOUT',
      });
      throw new TypeError('fetch failed', { cause });
    });

    const result = await request(false);

    expect(mockErrorExceptInTest).toHaveBeenCalledWith(
      'AI gateway upstream fetch failed',
      expect.objectContaining({ failureFamily: 'headers_timeout', errorName: 'Error' })
    );
    if (result.type !== 'error') throw new Error('expected an error result');
    expect(result.response.status).toBe(503);
    expect(result.fetchFailure).toEqual({ timedOut: true });
    await expect(result.response.json()).resolves.toMatchObject({
      error_type: 'upstream_disconnect',
      message:
        'The upstream provider did not send response headers before the gateway timeout. (request id: iad1::request-id)',
    });
  });

  it('allows a non-streamed request whose headers arrive after the stream header timeout', async () => {
    jest.useFakeTimers();
    const fetchStarted = Promise.withResolvers<void>();
    const fetchResult = Promise.withResolvers<Response>();
    global.fetch = jest.fn(() => {
      fetchStarted.resolve();
      return fetchResult.promise;
    });

    const pending = request(false);
    await fetchStarted.promise;
    await jest.advanceTimersByTimeAsync(STREAM_HEADERS_TIMEOUT_MS + 5_000);
    expect(mockErrorExceptInTest).not.toHaveBeenCalled();
    fetchResult.resolve(new Response('{}', { status: 200 }));

    const result = await pending;
    expect(result.type).toBe('success');
  });

  it('aborts a streamed request with no headers after the stream header timeout', async () => {
    jest.useFakeTimers();
    const fetchStarted = Promise.withResolvers<void>();
    global.fetch = jest.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      const fetchResult = Promise.withResolvers<Response>();
      const signal = signalFrom(init);
      signal.addEventListener('abort', () => fetchResult.reject(signal.reason), { once: true });
      fetchStarted.resolve();
      return fetchResult.promise;
    });

    const pending = request(true);
    await fetchStarted.promise;
    await jest.advanceTimersByTimeAsync(STREAM_HEADERS_TIMEOUT_MS);
    const result = await pending;

    expect(mockErrorExceptInTest).toHaveBeenCalledWith(
      '[upstreamRequest] gateway timeout after 90000ms waiting for upstream response headers',
      { vercelRequestId: 'iad1::request-id', phase: 'headers' }
    );
    expect(mockErrorExceptInTest).toHaveBeenCalledWith(
      'AI gateway upstream fetch failed',
      expect.objectContaining({ failureFamily: 'headers_timeout' })
    );
    if (result.type !== 'error') throw new Error('expected an error result');
    expect(result.response.status).toBe(503);
    expect(result.fetchFailure).toEqual({ timedOut: true });
  });

  it('clears the stream header timer once headers arrive', async () => {
    jest.useFakeTimers();
    const fetchStarted = Promise.withResolvers<void>();
    const fetchResult = Promise.withResolvers<Response>();
    global.fetch = jest.fn(() => {
      fetchStarted.resolve();
      return fetchResult.promise;
    });

    const pending = request(true);
    await fetchStarted.promise;
    await jest.advanceTimersByTimeAsync(10_000);
    fetchResult.resolve(new Response('{}', { status: 200 }));
    const result = await pending;
    expect(result.type).toBe('success');

    await jest.advanceTimersByTimeAsync(STREAM_HEADERS_TIMEOUT_MS * 2);
    expect(mockErrorExceptInTest).not.toHaveBeenCalled();
  });

  it('resets the stream header timer per attempt across claude-billing 503 retries', async () => {
    jest.useFakeTimers();
    const attempt1Started = Promise.withResolvers<void>();
    const attempt1Result = Promise.withResolvers<Response>();
    const attempt2Started = Promise.withResolvers<void>();
    const attempt2Result = Promise.withResolvers<Response>();
    let call = 0;
    global.fetch = jest.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      call += 1;
      const sig = signalFrom(init);
      const { promise, resolve, reject } = Promise.withResolvers<Response>();
      sig.addEventListener('abort', () => reject(sig.reason));
      if (call === 1) {
        attempt1Started.resolve();
        void attempt1Result.promise.then(resolve, reject);
      } else {
        attempt2Started.resolve();
        void attempt2Result.promise.then(resolve, reject);
      }
      return promise;
    });

    const pending = upstreamRequest({
      search: '',
      method: 'POST',
      request: {
        kind: 'chat_completions',
        body: {
          model: 'test-model',
          messages: [{ role: 'user', content: 'test' }],
          stream: true,
        },
      },
      extraHeaders: {},
      provider: { ...OPENROUTER, type: 'claude-billing' },
      vercelRequestId: 'iad1::request-id',
      reasoningEffort: null,
      durationBudgetMs: UPSTREAM_DURATION_BUDGET_MS,
    });

    await attempt1Started.promise;
    await jest.advanceTimersByTimeAsync(STREAM_HEADERS_TIMEOUT_MS - 5_000);
    attempt1Result.resolve(new Response('overloaded', { status: 503 }));

    await jest.advanceTimersByTimeAsync(500);
    await attempt2Started.promise;
    // Past the first attempt's original 90s deadline, attempt 2 still has its own fresh 90s header budget.
    await jest.advanceTimersByTimeAsync(20_000);
    attempt2Result.resolve(new Response('{}', { status: 200 }));

    const result = await pending;
    expect(result.type).toBe('success');
    expect(call).toBe(2);
    expect(mockErrorExceptInTest).not.toHaveBeenCalled();
  });

  it('aborts at a smaller budget an earlier attempt left', async () => {
    const upstream = headersNeverArrive();

    const pending = request(false, 90_000);
    await upstream.fetchStarted;
    budgetTimer.abort();
    const result = await pending;

    expect(AbortSignal.timeout).toHaveBeenCalledTimes(1);
    expect(AbortSignal.timeout).toHaveBeenCalledWith(90_000);
    expect(mockErrorExceptInTest).toHaveBeenCalledWith(
      '[upstreamRequest] gateway timeout after 90000ms waiting for upstream response headers',
      { vercelRequestId: 'iad1::request-id', phase: 'headers' }
    );
    if (result.type !== 'error') throw new Error('expected an error result');
    expect(result.response.status).toBe(503);
  });
});
