import {
  createServer,
  type IncomingMessage,
  type RequestListener,
  type Server,
  type ServerResponse,
} from 'node:http';
import { CLOUD_AGENT_INSUFFICIENT_CREDITS_MESSAGE } from '@kilocode/app-shared/cloud-agent';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BACKEND_ADMISSION_FAILED_LOG_TAG,
  BACKEND_ADMISSION_TIMEOUT_MS,
  postBackendAdmission,
} from './backend-admission.js';

const BEARER = 'grant-secret-token';
const UNAVAILABLE = 'Cloud Agent write admission is unavailable';

function admissionParams(overrides: { path?: string; bearer?: string } = {}) {
  return {
    backendBaseUrl: 'https://backend.test',
    path: overrides.path ?? '/api/cloud-agent-next/write-admission',
    bearer: overrides.bearer ?? BEARER,
    body: { cloudAgentSessionId: 'workspace_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
    unavailableMessage: UNAVAILABLE,
    denied: { status: 403 as const, message: 'Cloud Agent write access denied' },
  };
}

const servers = new Set<Server>();

async function startStubServer(listener: RequestListener): Promise<string> {
  const server = createServer(listener);
  servers.add(server);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Expected a TCP stub address');
  }
  return `http://127.0.0.1:${address.port}`;
}

async function withDeadline<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  void promise.catch(() => {});
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Timed out after ${ms}ms`)), ms);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function streamingResponse(status: number) {
  const cancel = vi.fn(async () => {});
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('unread upstream body'));
    },
    cancel,
  });
  // 204 cannot carry a body in the Response constructor, so stub it directly.
  const response =
    status === 204
      ? ({ status, body: stream } as unknown as Response)
      : new Response(stream, { status });
  return { response, cancel };
}

const INJECTED_FAULTS = [
  'rate_limited_429',
  'bad_gateway_502',
  'timeout',
  'socket_crash',
  'truncated_stream',
] as const;

type InjectedFault = (typeof INJECTED_FAULTS)[number];

function seededShuffle<T>(items: readonly T[], seed: number): T[] {
  const shuffled = [...items];
  let state = seed >>> 0;
  const next = () => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return state / 0x1_0000_0000;
  };
  for (let index = shuffled.length - 1; index > 0; index -= 1) {
    const swapIndex = Math.floor(next() * (index + 1));
    const current = shuffled[index];
    shuffled[index] = shuffled[swapIndex];
    shuffled[swapIndex] = current;
  }
  return shuffled;
}

function injectFault(request: IncomingMessage, response: ServerResponse) {
  const fault = request.url?.split('/').at(-1);
  switch (fault) {
    case 'rate_limited_429':
      response.writeHead(429, { 'content-type': 'text/plain' });
      response.end('rate limited');
      return;
    case 'bad_gateway_502':
      response.writeHead(502, { 'content-type': 'text/event-stream' });
      response.write('data: upstream failure\n\n');
      return;
    case 'truncated_stream':
      response.writeHead(502, {
        'content-type': 'text/event-stream',
        'content-length': '128',
      });
      response.flushHeaders();
      response.end('data: partial\n\n');
      return;
    case 'socket_crash':
      response.destroy();
      return;
    case 'timeout':
      return;
    default:
      response.writeHead(404);
      response.end();
  }
}

function captureLogs() {
  const records: Record<string, unknown>[] = [];
  const spy = vi.spyOn(console, 'log').mockImplementation((...args) => {
    const line = args[0];
    if (line && typeof line === 'object') {
      records.push(line as Record<string, unknown>);
      return;
    }
    if (typeof line !== 'string') return;
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === 'object') records.push(parsed);
    } catch {
      // Ignore non-JSON console output from unrelated code.
    }
  });
  return {
    records,
    errors: () => records.filter(record => record.level === 'error'),
    spy,
  };
}

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await Promise.all(
    [...servers].map(
      server =>
        new Promise<void>(resolve => {
          server.closeAllConnections();
          server.close(() => resolve());
        })
    )
  );
  servers.clear();
});

describe('postBackendAdmission observability', () => {
  it('logs fetch transport rejections with attributed fields and returns 503', async () => {
    const logs = captureLogs();
    const http = vi.fn(async () => {
      throw new Error(`connect ECONNREFUSED while sending ${BEARER}`);
    });
    vi.stubGlobal('fetch', http);

    await expect(postBackendAdmission(admissionParams())).resolves.toEqual({
      success: false,
      status: 503,
      message: UNAVAILABLE,
    });

    expect(http).toHaveBeenCalledWith(
      new URL('https://backend.test/api/cloud-agent-next/write-admission'),
      expect.objectContaining({
        method: 'POST',
        redirect: 'manual',
        headers: expect.objectContaining({ Authorization: `Bearer ${BEARER}` }),
        signal: expect.any(AbortSignal),
      })
    );
    const errors = logs.errors();
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({
      logTag: BACKEND_ADMISSION_FAILED_LOG_TAG,
      path: '/api/cloud-agent-next/write-admission',
      error: 'connect ECONNREFUSED while sending [redacted]',
    });
    expect(JSON.stringify(errors[0])).not.toContain(BEARER);
  });

  it('logs redirect responses with their bounded HTTP status and fails closed on 503', async () => {
    const logs = captureLogs();
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(null, { status: 302, headers: { Location: 'https://elsewhere.test/' } })
      )
    );

    await expect(
      postBackendAdmission(admissionParams({ path: '/api/cloud-agent-next/balance' }))
    ).resolves.toEqual({ success: false, status: 503, message: UNAVAILABLE });

    const errors = logs.errors();
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({
      logTag: BACKEND_ADMISSION_FAILED_LOG_TAG,
      path: '/api/cloud-agent-next/balance',
      httpStatus: 302,
    });
  });

  it('logs unexpected backend statuses with their bounded HTTP status and returns 503', async () => {
    const logs = captureLogs();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('upstream failure detail', { status: 500 }))
    );

    await expect(postBackendAdmission(admissionParams())).resolves.toEqual({
      success: false,
      status: 503,
      message: UNAVAILABLE,
    });

    const errors = logs.errors();
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({
      logTag: BACKEND_ADMISSION_FAILED_LOG_TAG,
      path: '/api/cloud-agent-next/write-admission',
      httpStatus: 500,
    });
    expect(JSON.stringify(errors[0])).not.toContain('upstream failure detail');
  });

  it('does not emit an error log for admitted or contractually handled responses', async () => {
    const logs = captureLogs();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(null, { status: 403 }))
    );

    await expect(postBackendAdmission(admissionParams())).resolves.toEqual({
      success: false,
      status: 403,
      message: 'Cloud Agent write access denied',
    });
    expect(logs.errors()).toHaveLength(0);
  });
});

describe('postBackendAdmission fault injection', () => {
  it('aborts a hanging backend with the bounded timeout and returns 503', async () => {
    const logs = captureLogs();
    const baseUrl = await startStubServer(() => {
      // Hold the connection open without sending response headers.
    });

    const outcome = await withDeadline(
      postBackendAdmission({
        ...admissionParams(),
        backendBaseUrl: baseUrl,
        timeoutMs: 150,
      }),
      2_000
    );

    expect(outcome).toEqual({ success: false, status: 503, message: UNAVAILABLE });
    const errors = logs.errors();
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({
      logTag: BACKEND_ADMISSION_FAILED_LOG_TAG,
      path: '/api/cloud-agent-next/write-admission',
    });
    expect(JSON.stringify(errors[0])).not.toContain(BEARER);
  });

  it('clears a cancellable bounded timeout on fast responses and honors timeout overrides', async () => {
    expect(BACKEND_ADMISSION_TIMEOUT_MS).toBeGreaterThan(0);
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout');
    const http = vi.fn(async () => new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', http);

    await expect(postBackendAdmission(admissionParams())).resolves.toEqual({ success: true });
    const defaultTimerIndex = setTimeoutSpy.mock.calls.findIndex(
      call => call[1] === BACKEND_ADMISSION_TIMEOUT_MS
    );
    expect(defaultTimerIndex).toBeGreaterThanOrEqual(0);
    expect(clearTimeoutSpy).toHaveBeenCalledWith(
      setTimeoutSpy.mock.results[defaultTimerIndex]?.value
    );

    await expect(postBackendAdmission({ ...admissionParams(), timeoutMs: 123 })).resolves.toEqual({
      success: true,
    });
    const overrideTimerIndex = setTimeoutSpy.mock.calls.findIndex(call => call[1] === 123);
    expect(overrideTimerIndex).toBeGreaterThanOrEqual(0);
    expect(clearTimeoutSpy).toHaveBeenCalledWith(
      setTimeoutSpy.mock.results[overrideTimerIndex]?.value
    );

    expect(http).toHaveBeenCalledWith(
      new URL('https://backend.test/api/cloud-agent-next/write-admission'),
      expect.objectContaining({ signal: expect.any(AbortSignal) })
    );
  });

  it('cancels streaming error responses so upstream connections close promptly', async () => {
    const logs = captureLogs();
    const closed = Promise.withResolvers<void>();
    const baseUrl = await startStubServer((_request, response) => {
      response.writeHead(502, { 'content-type': 'text/event-stream' });
      response.write('data: upstream failure\n\n');
      response.once('close', () => closed.resolve());
    });

    await expect(
      postBackendAdmission({
        ...admissionParams(),
        backendBaseUrl: baseUrl,
        timeoutMs: 500,
      })
    ).resolves.toEqual({ success: false, status: 503, message: UNAVAILABLE });

    await withDeadline(closed.promise, 1_000);
    expect(logs.errors()).toHaveLength(1);
    expect(logs.errors()[0]).toMatchObject({ httpStatus: 502 });
  });

  it.each([
    ['redirect', 302, { success: false, status: 503, message: UNAVAILABLE }],
    [
      'insufficient credits',
      402,
      { success: false, status: 402, message: CLOUD_AGENT_INSUFFICIENT_CREDITS_MESSAGE },
    ],
    [
      'unauthorized',
      401,
      { success: false, status: 403, message: 'Cloud Agent write access denied' },
    ],
    ['forbidden', 403, { success: false, status: 403, message: 'Cloud Agent write access denied' }],
    ['rate limited', 429, { success: false, status: 503, message: UNAVAILABLE }],
    ['bad gateway', 502, { success: false, status: 503, message: UNAVAILABLE }],
    ['no content', 204, { success: true }],
  ] as const)('cancels unread response bodies for %s (%i)', async (_label, status, expected) => {
    const { response, cancel } = streamingResponse(status);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => response)
    );

    await expect(postBackendAdmission(admissionParams())).resolves.toEqual(expected);
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it.each([204, 502] as const)(
    'does not stall admission when unread body cancellation never settles (%i)',
    async status => {
      const cancel = vi.fn(() => new Promise<void>(() => {}));
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('unread upstream body'));
        },
        cancel,
      });
      const response =
        status === 204
          ? ({ status, body: stream } as unknown as Response)
          : new Response(stream, { status });
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => response)
      );

      const outcome = await withDeadline(
        postBackendAdmission({ ...admissionParams(), timeoutMs: 500 }),
        1_000
      );

      expect(outcome).toEqual(
        status === 204 ? { success: true } : { success: false, status: 503, message: UNAVAILABLE }
      );
      expect(cancel).toHaveBeenCalledTimes(1);
    }
  );

  it('ignores body cancellation failures without changing status classification', async () => {
    const logs = captureLogs();
    const cancel = vi.fn(async () => {
      throw new Error('cancel teardown failed');
    });
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('partial upstream failure'));
      },
      cancel,
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(stream, { status: 502 }))
    );

    await expect(postBackendAdmission(admissionParams())).resolves.toEqual({
      success: false,
      status: 503,
      message: UNAVAILABLE,
    });

    expect(cancel).toHaveBeenCalledTimes(1);
    expect(logs.errors()).toHaveLength(1);
    expect(logs.errors()[0]).toMatchObject({ httpStatus: 502 });
  });

  it('fails closed under seeded concurrent backend faults', async () => {
    const logs = captureLogs();
    const order = seededShuffle<InjectedFault>(INJECTED_FAULTS, 0x5eed);
    const baseUrl = await startStubServer(injectFault);

    const outcomes = await withDeadline(
      Promise.all(
        order.map(fault =>
          postBackendAdmission({
            ...admissionParams({ path: `/fault/${fault}` }),
            backendBaseUrl: baseUrl,
            // Only the hanging backend takes the short timeout budget; a busy
            // worker must not turn an immediate response into a transport timeout.
            timeoutMs: fault === 'timeout' ? 150 : BACKEND_ADMISSION_TIMEOUT_MS,
          })
        )
      ),
      8_000
    );

    expect(outcomes).toEqual(
      order.map(() => ({ success: false, status: 503, message: UNAVAILABLE }))
    );
    const errors = logs.errors();
    expect(errors).toHaveLength(order.length);
    expect(
      errors
        .map(record => record.httpStatus)
        .filter((status): status is number => typeof status === 'number')
        .sort((left, right) => left - right)
    ).toEqual([429, 502, 502]);
    for (const error of errors) {
      expect(JSON.stringify(error)).not.toContain(BEARER);
    }
  });
});
