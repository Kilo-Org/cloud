import { captureException } from '@sentry/nextjs';
import { errorExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';
import { OPENROUTER } from './definitions/openrouter';
import type { OpenRouterChatCompletionRequest } from './openrouter/types';
import type { Provider } from './types';
import { upstreamRequest } from './upstream-request';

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
}));

const mockCaptureException = jest.mocked(captureException);
const mockErrorExceptInTest = jest.mocked(errorExceptInTest);
const originalFetch = global.fetch;

/** The reason Next.js aborts `request.signal` with when the client goes away. */
class ResponseAborted extends Error {
  override readonly name = 'ResponseAborted';
}

function request(signal: AbortSignal, provider: Provider = OPENROUTER) {
  const body: OpenRouterChatCompletionRequest = {
    model: 'test-model',
    messages: [{ role: 'user', content: 'test' }],
  };
  return upstreamRequest({
    search: '',
    method: 'POST',
    request: { kind: 'chat_completions', body },
    extraHeaders: {},
    provider,
    signal,
    vercelRequestId: 'iad1::request-id',
    reasoningEffort: null,
    durationBudgetMs: 60_000,
  });
}

/**
 * Upstream that never sends headers; like undici, the fetch rejects with the abort reason.
 * `fetchStarted` settles once the fetch listens for the abort: the provider key is read first.
 */
function headersNeverArrive() {
  const fetchStarted = Promise.withResolvers<void>();
  global.fetch = jest.fn(
    (_input: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        if (!signal) throw new Error('expected a signal');
        signal.addEventListener('abort', () => reject(signal.reason));
        fetchStarted.resolve();
      })
  );
  return { fetchStarted: fetchStarted.promise };
}

function expectUpstreamFailureLogged() {
  expect(mockErrorExceptInTest).toHaveBeenCalledWith(
    'AI gateway upstream fetch failed',
    expect.anything()
  );
  expect(mockCaptureException).toHaveBeenCalled();
}

function expectNoUpstreamFailureLogged() {
  expect(mockErrorExceptInTest).not.toHaveBeenCalledWith(
    'AI gateway upstream fetch failed',
    expect.anything()
  );
  expect(mockCaptureException).not.toHaveBeenCalled();
}

describe('upstreamRequest client disconnects', () => {
  let budgetTimer: AbortController;

  beforeEach(() => {
    jest.clearAllMocks();
    budgetTimer = new AbortController();
    jest.spyOn(AbortSignal, 'timeout').mockReturnValue(budgetTimer.signal);
  });

  afterEach(() => {
    global.fetch = originalFetch;
    globalThis.__kilocodeServerSecretRead = undefined;
    jest.restoreAllMocks();
  });

  it('answers 499 when Next.js aborts the request signal with ResponseAborted', async () => {
    const upstream = headersNeverArrive();
    const client = new AbortController();

    const pending = request(client.signal);
    await upstream.fetchStarted;
    client.abort(new ResponseAborted());
    const result = await pending;

    if (result.type !== 'error') throw new Error('expected an error result');
    expect(result.response.status).toBe(499);
    await expect(result.response.json()).resolves.toMatchObject({
      error_type: 'client_disconnect',
    });
    expect(result.fetchFailure).toEqual({ timedOut: false });
    expectNoUpstreamFailureLogged();
  });

  it('answers 499 when the client leaves before the duration budget runs out', async () => {
    const upstream = headersNeverArrive();
    const client = new AbortController();

    const pending = request(client.signal);
    await upstream.fetchStarted;
    client.abort(new ResponseAborted());
    budgetTimer.abort();
    const result = await pending;

    if (result.type !== 'error') throw new Error('expected an error result');
    expect(result.response.status).toBe(499);
    expectNoUpstreamFailureLogged();
  });

  it('keeps a timeout when the client leaves after the duration budget ran out', async () => {
    const upstream = headersNeverArrive();
    const client = new AbortController();

    const pending = request(client.signal);
    await upstream.fetchStarted;
    budgetTimer.abort();
    client.abort(new ResponseAborted());
    const result = await pending;

    if (result.type !== 'error') throw new Error('expected an error result');
    expect(result.response.status).toBe(503);
    await expect(result.response.json()).resolves.toMatchObject({
      error_type: 'upstream_disconnect',
      message:
        'The upstream provider did not send response headers before the gateway timeout. (request id: iad1::request-id)',
    });
    expect(result.fetchFailure).toEqual({ timedOut: true });
    expect(mockErrorExceptInTest).toHaveBeenCalledWith(
      'AI gateway upstream fetch failed',
      expect.objectContaining({ failureFamily: 'request_timeout', errorName: 'Error' })
    );
    expectUpstreamFailureLogged();
  });

  it('detaches the deadline when the client leaves during key resolution', async () => {
    const key = Promise.withResolvers<string>();
    const readSecret = jest.fn(() => key.promise);
    installServerSecretRead(Object.assign(readSecret, { fromSts: () => true }));
    global.fetch = jest.fn(async () => new Response('{}'));
    const client = new AbortController();

    const pending = request(client.signal);
    expect(readSecret).toHaveBeenCalledTimes(1);
    client.abort(new ResponseAborted());
    const result = await pending;
    budgetTimer.abort();
    key.resolve('synthetic-key');
    await key.promise;

    if (result.type !== 'error') throw new Error('expected an error result');
    expect(result).toMatchObject({ notInvoked: true, response: { status: 499 } });
    expect(result.fetchFailure).toBeUndefined();
    expect(global.fetch).not.toHaveBeenCalled();
    expect(mockErrorExceptInTest).not.toHaveBeenCalled();
    expect(mockCaptureException).not.toHaveBeenCalled();
  });

  it('returns a pre-dial timeout when the key is still pending at the deadline', async () => {
    const key = Promise.withResolvers<string>();
    const readSecret = jest.fn(() => key.promise);
    installServerSecretRead(Object.assign(readSecret, { fromSts: () => true }));
    global.fetch = jest.fn(async () => new Response('{}'));

    const pending = request(new AbortController().signal);
    expect(readSecret).toHaveBeenCalledTimes(1);
    budgetTimer.abort();
    const result = await pending;
    key.resolve('synthetic-key');
    await key.promise;

    if (result.type !== 'error') throw new Error('expected an error result');
    expect(result).toMatchObject({ notInvoked: true, response: { status: 503 } });
    expect(result.fetchFailure).toBeUndefined();
    expect(global.fetch).not.toHaveBeenCalled();
    expectNoUpstreamFailureLogged();
  });

  it('refuses a malformed key before invoking fetch or reporting the credential', async () => {
    const readSecret = async () => 'synthetic-credential-marker\r\ninvalid';
    installServerSecretRead(Object.assign(readSecret, { fromSts: () => true }));
    global.fetch = jest.fn(async () => new Response('{}'));

    const result = await request(new AbortController().signal);

    if (result.type !== 'error') throw new Error('expected an error result');
    expect(result).toMatchObject({ notInvoked: true, response: { status: 503 } });
    expect(await result.response.text()).not.toContain('synthetic-credential-marker');
    expect(global.fetch).not.toHaveBeenCalled();
    expect(mockErrorExceptInTest).not.toHaveBeenCalled();
    expect(mockCaptureException).not.toHaveBeenCalled();
  });

  it('redacts OpenRouter transport errors without losing failure classification', async () => {
    const marker = 'synthetic-credential-marker';
    global.fetch = jest.fn(async () => {
      throw new TypeError(marker, {
        cause: Object.assign(new Error(marker), { code: 'ECONNRESET' }),
      });
    });

    const result = await request(new AbortController().signal);

    if (result.type !== 'error') throw new Error('expected an error result');
    expect(result.notInvoked).toBeUndefined();
    expect(await result.response.text()).not.toContain(marker);
    expect(mockErrorExceptInTest).toHaveBeenCalledWith(
      'AI gateway upstream fetch failed',
      expect.objectContaining({
        failureFamily: 'conn_reset',
        errorMessage: 'OpenRouter upstream request failed',
      })
    );
    expect(JSON.stringify(mockErrorExceptInTest.mock.calls)).not.toContain(marker);
    expect(mockCaptureException).toHaveBeenCalledTimes(1);
    expect(mockCaptureException).toHaveBeenCalledWith(
      new Error('OpenRouter upstream request failed'),
      expect.anything()
    );
    for (const [reported, context] of mockCaptureException.mock.calls) {
      expect(reported).not.toHaveProperty('cause');
      expect(JSON.stringify(context)).not.toContain(marker);
    }
  });

  it('keeps an upstream failure when the client leaves after the connection broke', async () => {
    const client = new AbortController();
    global.fetch = jest.fn(async () => {
      client.abort(new ResponseAborted());
      throw new TypeError('fetch failed', {
        cause: Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }),
      });
    });

    const result = await request(client.signal);

    if (result.type !== 'error') throw new Error('expected an error result');
    expect(result.response.status).toBe(503);
    expect(mockErrorExceptInTest).toHaveBeenCalledWith(
      'AI gateway upstream fetch failed',
      expect.objectContaining({ failureFamily: 'conn_reset' })
    );
    expectUpstreamFailureLogged();
  });
});

describe('upstreamRequest provider key read', () => {
  let budgetTimer: AbortController;
  let keyRead: PromiseWithResolvers<string>;

  beforeEach(() => {
    jest.clearAllMocks();
    budgetTimer = new AbortController();
    jest.spyOn(AbortSignal, 'timeout').mockReturnValue(budgetTimer.signal);
    keyRead = Promise.withResolvers<string>();
    installServerSecretRead(async name => {
      if (name !== 'OPENROUTER_API_KEY') throw new Error(`unexpected secret ${name}`);
      return keyRead.promise;
    });
    global.fetch = jest.fn(async () => new Response('{}'));
  });

  afterEach(() => {
    globalThis.__kilocodeServerSecretRead = undefined;
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  it('does not start a key read or fetch when the client is already gone', async () => {
    const read = jest.fn(async () => 'test-gateway-key');
    installServerSecretRead(read);
    const client = new AbortController();
    client.abort(new ResponseAborted());

    const result = await request(client.signal);

    if (result.type !== 'error') throw new Error('expected an error result');
    expect(result.response.status).toBe(499);
    expect(result.notInvoked).toBe(true);
    expect(result.fetchFailure).toBeUndefined();
    expect(read).not.toHaveBeenCalled();
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('answers 499 without dialling when the client leaves during the key read', async () => {
    const client = new AbortController();

    const pending = request(client.signal);
    client.abort(new ResponseAborted());
    const result = await pending;
    keyRead.resolve('test-gateway-key');

    if (result.type !== 'error') throw new Error('expected an error result');
    expect(result.response.status).toBe(499);
    expect(result.notInvoked).toBe(true);
    expect(result.fetchFailure).toBeUndefined();
    expect(global.fetch).not.toHaveBeenCalled();
    expectNoUpstreamFailureLogged();
  });

  it('answers a timeout without dialling when the budget runs out during the key read', async () => {
    const client = new AbortController();

    const pending = request(client.signal);
    budgetTimer.abort();
    client.abort(new ResponseAborted());
    const result = await pending;
    keyRead.resolve('test-gateway-key');

    if (result.type !== 'error') throw new Error('expected an error result');
    expect(result.response.status).toBe(503);
    await expect(result.response.json()).resolves.toMatchObject({
      error_type: 'upstream_disconnect',
    });
    expect(result.notInvoked).toBe(true);
    expect(global.fetch).not.toHaveBeenCalled();
    expect(mockErrorExceptInTest).toHaveBeenCalledWith(
      '[upstreamRequest] gateway timeout after 60000ms waiting for upstream response headers',
      { vercelRequestId: 'iad1::request-id', phase: 'headers' }
    );
  });

  it('answers 503 without dialling when the key read fails', async () => {
    const pending = request(new AbortController().signal);
    keyRead.reject(new Error('sts read failed'));
    const result = await pending;

    if (result.type !== 'error') throw new Error('expected an error result');
    expect(result.response.status).toBe(503);
    await expect(result.response.json()).resolves.toMatchObject({
      error_type: 'temporarily_unavailable',
    });
    expect(result.notInvoked).toBe(true);
    expect(global.fetch).not.toHaveBeenCalled();
    expectNoUpstreamFailureLogged();
  });

  it('rejects a multiline provider key without exposing it', async () => {
    const pending = request(new AbortController().signal);
    keyRead.resolve('fixture-first-line\r\nfixture-second-line');
    const result = await pending;

    if (result.type !== 'error') throw new Error('expected an error result');
    expect(result.response.status).toBe(503);
    expect(result.notInvoked).toBe(true);
    const body = await result.response.text();
    expect(body).toContain('temporarily_unavailable');
    expect(body).not.toMatch(/fixture-(first|second)-line/);
    expect(global.fetch).not.toHaveBeenCalled();
    expectNoUpstreamFailureLogged();
  });

  it.each([
    [null, 'Authorization', 'Bearer MiXeD-Key_+'],
    ['x-api-key', 'x-api-key', 'MiXeD-Key_+'],
  ] as const)(
    'sends the selected key without changing its bytes (%s)',
    async (apiKeyHeader, name, value) => {
      const pending = request(new AbortController().signal, { ...OPENROUTER, apiKeyHeader });
      keyRead.resolve('MiXeD-Key_+');
      const result = await pending;

      expect(result.type).toBe('success');
      expect(global.fetch).toHaveBeenCalledTimes(1);
      const init = jest.mocked(global.fetch).mock.calls[0]?.[1];
      expect(new Headers(init?.headers).get(name)).toBe(value);
    }
  );
});
