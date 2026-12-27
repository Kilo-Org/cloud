import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from '@jest/globals';
import { createServer, type Server } from 'node:http';
import { TRPCClientError } from '@trpc/client';
import { CONTROL_PLANE_DEADLINE_MS } from '@kilocode/event-service';
import { createConnectRetryFetch } from './connect-retry-fetch';
import {
  WORKER_CALL_REPLAY_DEADLINE_MS,
  withWorkerCallScope,
  type WorkerCallScope,
} from './worker-call-scope';

const READ_URL = 'http://cloud-agent-next.test/trpc/getWakeup?input=%7B%7D';

function connectFailure(code = 'UND_ERR_CONNECT_TIMEOUT') {
  return Object.assign(new TypeError('fetch failed'), {
    cause: Object.assign(new Error('Connect Timeout Error'), { code }),
  });
}

function scopeWith(overrides: Partial<WorkerCallScope> = {}): WorkerCallScope {
  return {
    destination: 'cloud-agent-next',
    procedure: 'getWakeup',
    budget: { replayDeadlineAt: Date.now() + WORKER_CALL_REPLAY_DEADLINE_MS },
    retryDispatched: false,
    ...overrides,
  };
}

describe('createConnectRetryFetch', () => {
  it('derives the replay cutoff from the shared control-plane deadline', async () => {
    expect(WORKER_CALL_REPLAY_DEADLINE_MS).toBe(CONTROL_PLANE_DEADLINE_MS);

    const overriddenDeadlineMs = CONTROL_PLANE_DEADLINE_MS + 1_000;
    let isolatedReplayDeadlineMs: number | undefined;
    await jest.isolateModulesAsync(async () => {
      try {
        jest.doMock('@kilocode/event-service', () => ({
          CONTROL_PLANE_DEADLINE_MS: overriddenDeadlineMs,
        }));
        const isolated = await import('./worker-call-scope');
        isolatedReplayDeadlineMs = isolated.WORKER_CALL_REPLAY_DEADLINE_MS;
      } finally {
        jest.dontMock('@kilocode/event-service');
      }
    });

    expect(isolatedReplayDeadlineMs).toBe(overriddenDeadlineMs);
  });

  let log: jest.SpiedFunction<typeof console.log>;

  beforeEach(() => {
    log = jest.spyOn(console, 'log').mockImplementation(() => undefined);
  });

  afterEach(() => {
    log.mockRestore();
    jest.restoreAllMocks();
  });

  function retryLines(): Array<Record<string, unknown>> {
    return log.mock.calls
      .map(call => {
        try {
          return JSON.parse(String(call[0])) as Record<string, unknown>;
        } catch {
          return undefined;
        }
      })
      .filter((line): line is Record<string, unknown> => line?.type === 'worker_connect_retry');
  }

  it('recovers a connect failure with one replay and a completed procedure', async () => {
    const scope = scopeWith();
    const response = new Response('{"wakeup":null}', { status: 200 });
    const fetchMock = jest
      .fn<typeof fetch>()
      .mockRejectedValueOnce(connectFailure())
      .mockResolvedValueOnce(response);
    const wrapped = createConnectRetryFetch(fetchMock);

    const result = await withWorkerCallScope(scope, () => wrapped(READ_URL, { method: 'GET' }));

    expect(result).toBe(response);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(scope.retryDispatched).toBe(true);
    expect(fetchMock.mock.calls[0]?.[0]).toBe(READ_URL);
    expect(fetchMock.mock.calls[1]?.[0]).toBe(READ_URL);
    expect(fetchMock.mock.calls[0]?.[1]).toHaveProperty('dispatcher');
    expect(fetchMock.mock.calls[0]?.[1]?.redirect).toBe('error');
    expect(retryLines()).toEqual([
      {
        type: 'worker_connect_retry',
        event: 'dispatch',
        destination: 'cloud-agent-next',
        procedure: 'getWakeup',
        attempt: 2,
      },
      {
        type: 'worker_connect_retry',
        event: 'transport',
        destination: 'cloud-agent-next',
        procedure: 'getWakeup',
        attempt: 2,
        outcome: 'response',
        statusClass: '2xx',
      },
      {
        type: 'worker_connect_retry',
        event: 'procedure',
        destination: 'cloud-agent-next',
        procedure: 'getWakeup',
        outcome: 'completed',
      },
    ]);
  });

  it('records a 503 replay as a tRPC procedure error, not a recovery', async () => {
    const scope = scopeWith();
    const response = new Response('unavailable', { status: 503 });
    const fetchMock = jest
      .fn<typeof fetch>()
      .mockRejectedValueOnce(connectFailure())
      .mockResolvedValueOnce(response);
    const wrapped = createConnectRetryFetch(fetchMock);
    const trpcError = Object.assign(new TRPCClientError('upstream unavailable'), {
      data: { httpStatus: 503, code: 'SERVICE_UNAVAILABLE' },
    });

    await expect(
      withWorkerCallScope(scope, async () => {
        await wrapped(READ_URL, { method: 'GET' });
        throw trpcError;
      })
    ).rejects.toBe(trpcError);

    expect(retryLines()).toEqual([
      {
        type: 'worker_connect_retry',
        event: 'dispatch',
        destination: 'cloud-agent-next',
        procedure: 'getWakeup',
        attempt: 2,
      },
      {
        type: 'worker_connect_retry',
        event: 'transport',
        destination: 'cloud-agent-next',
        procedure: 'getWakeup',
        attempt: 2,
        outcome: 'response',
        statusClass: '5xx',
      },
      {
        type: 'worker_connect_retry',
        event: 'procedure',
        destination: 'cloud-agent-next',
        procedure: 'getWakeup',
        outcome: 'error',
        errorKind: 'trpc',
        trpcCode: 'SERVICE_UNAVAILABLE',
        statusClass: '5xx',
      },
    ]);
    expect(JSON.stringify(retryLines())).not.toContain('recovered');
  });

  it('does not replay after the caller cancelled before the replay', async () => {
    const caller = new AbortController();
    const scope = scopeWith({
      budget: {
        signal: caller.signal,
        replayDeadlineAt: Date.now() + WORKER_CALL_REPLAY_DEADLINE_MS,
      },
    });
    const fetchMock = jest.fn<typeof fetch>(() => {
      caller.abort(new Error('caller cancelled'));
      return Promise.reject(connectFailure());
    });
    const wrapped = createConnectRetryFetch(fetchMock);

    await expect(
      withWorkerCallScope(scope, () => wrapped(READ_URL, { method: 'GET' }))
    ).rejects.toMatchObject({ cause: { code: 'UND_ERR_CONNECT_TIMEOUT' } });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(scope.retryDispatched).toBe(false);
    expect(retryLines()).toEqual([]);
  });

  it('accepts a fractional whole-call deadline without an out-of-range timeout', async () => {
    const scope = scopeWith({ budget: { deadlineAt: Date.now() + 100.5 } });
    const response = new Response('{}', { status: 200 });
    const fetchMock = jest.fn<typeof fetch>().mockResolvedValueOnce(response);
    const wrapped = createConnectRetryFetch(fetchMock);

    await expect(
      withWorkerCallScope(scope, () => wrapped(READ_URL, { method: 'GET' }))
    ).resolves.toBe(response);

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('rejects before fetch when the whole-call deadline is already spent', async () => {
    const scope = scopeWith({ budget: { deadlineAt: Date.now() - 1 } });
    const fetchMock = jest.fn<typeof fetch>();
    const wrapped = createConnectRetryFetch(fetchMock);

    const outcome = await withWorkerCallScope(scope, () =>
      wrapped(READ_URL, { method: 'GET' })
    ).catch((error: unknown) => error);

    expect(outcome).toBeInstanceOf(DOMException);
    expect((outcome as DOMException).name).toBe('TimeoutError');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(scope.retryDispatched).toBe(false);
  });

  it('records a deadline expiry, not a cancellation, when a caller signal is also present', async () => {
    const caller = new AbortController();
    const scope = scopeWith({
      budget: { signal: caller.signal, deadlineAt: Date.now() + 900 },
    });
    const fetchMock = jest
      .fn<typeof fetch>()
      .mockRejectedValueOnce(connectFailure())
      .mockImplementationOnce(
        (_input, init) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () =>
              reject(new DOMException('Aborted', 'AbortError'))
            );
          })
      );
    const wrapped = createConnectRetryFetch(fetchMock);

    const outcome = await withWorkerCallScope(scope, () =>
      wrapped(READ_URL, { method: 'GET' })
    ).catch((error: unknown) => error);

    expect(outcome).toBeInstanceOf(DOMException);
    expect(caller.signal.aborted).toBe(false);
    const lines = retryLines();
    expect(lines).toContainEqual(
      expect.objectContaining({ event: 'transport', outcome: 'expiry' })
    );
    expect(lines).toContainEqual(
      expect.objectContaining({ event: 'procedure', outcome: 'expiry' })
    );
    expect(JSON.stringify(lines)).not.toContain('cancellation');
  }, 5_000);

  it('records an expiry when the replay is cut by the caller deadline', async () => {
    const scope = scopeWith({ budget: { deadlineAt: Date.now() + 900 } });
    const fetchMock = jest
      .fn<typeof fetch>()
      .mockRejectedValueOnce(connectFailure())
      .mockImplementationOnce(
        (_input, init) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () =>
              reject(new DOMException('Aborted', 'AbortError'))
            );
          })
      );
    const wrapped = createConnectRetryFetch(fetchMock);

    const outcome = await withWorkerCallScope(scope, () =>
      wrapped(READ_URL, { method: 'GET' })
    ).catch((error: unknown) => error);

    expect(outcome).toBeInstanceOf(DOMException);
    expect(retryLines()).toEqual([
      {
        type: 'worker_connect_retry',
        event: 'dispatch',
        destination: 'cloud-agent-next',
        procedure: 'getWakeup',
        attempt: 2,
      },
      {
        type: 'worker_connect_retry',
        event: 'transport',
        destination: 'cloud-agent-next',
        procedure: 'getWakeup',
        attempt: 2,
        outcome: 'expiry',
      },
      {
        type: 'worker_connect_retry',
        event: 'procedure',
        destination: 'cloud-agent-next',
        procedure: 'getWakeup',
        outcome: 'expiry',
      },
    ]);
  }, 5_000);

  describe('with a real local server', () => {
    let server: Server;
    let url: string;

    beforeAll(async () => {
      server = createServer((_request, response) => {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.write('{"wakeup":');
        // Never finish the body: the response headers arrived, the body stalls.
      });
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
      const address = server.address();
      if (address === null || typeof address === 'string') throw new Error('no server port');
      url = `http://127.0.0.1:${address.port}/trpc/getWakeup`;
    });

    afterAll(async () => {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    });

    it('records a stalled response body as an expiry, never as recovered', async () => {
      const scope = scopeWith({ budget: { deadlineAt: Date.now() + 900 } });
      const realFetch: typeof fetch = (input, init) => fetch(input, init);
      const fetchMock = jest
        .fn<typeof fetch>()
        .mockRejectedValueOnce(connectFailure())
        .mockImplementationOnce(realFetch);
      const wrapped = createConnectRetryFetch(fetchMock);

      const outcome = await withWorkerCallScope(scope, async () => {
        const response = await wrapped(url, { method: 'GET' });
        return response.text();
      }).catch((error: unknown) => error);

      expect(outcome).toBeInstanceOf(DOMException);
      expect((outcome as DOMException).name).toBe('TimeoutError');
      const lines = retryLines();
      expect(lines[0]).toMatchObject({ event: 'dispatch', attempt: 2 });
      expect(lines[1]).toMatchObject({
        event: 'transport',
        outcome: 'response',
        statusClass: '2xx',
      });
      expect(lines[2]).toMatchObject({ event: 'procedure', outcome: 'expiry' });
      expect(JSON.stringify(lines)).not.toContain('recovered');
    }, 5_000);
  });

  it('does not replay a post-send socket failure', async () => {
    const scope = scopeWith();
    const socketFailure = connectFailure('UND_ERR_SOCKET');
    const fetchMock = jest.fn<typeof fetch>().mockRejectedValueOnce(socketFailure);
    const wrapped = createConnectRetryFetch(fetchMock);

    await expect(
      withWorkerCallScope(scope, () => wrapped(READ_URL, { method: 'GET' }))
    ).rejects.toBe(socketFailure);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(scope.retryDispatched).toBe(false);
    expect(retryLines()).toEqual([]);
  });

  it('does not replay a rejected redirect', async () => {
    const scope = scopeWith();
    const redirectFailure = new TypeError('fetch failed');
    const fetchMock = jest.fn<typeof fetch>().mockRejectedValueOnce(redirectFailure);
    const wrapped = createConnectRetryFetch(fetchMock);

    await expect(
      withWorkerCallScope(scope, () => wrapped(READ_URL, { method: 'GET', redirect: 'error' }))
    ).rejects.toBe(redirectFailure);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(retryLines()).toEqual([]);
  });

  it('leaves a call without a scope single-attempt and without the dispatcher', async () => {
    const response = new Response('{}', { status: 200 });
    const fetchMock = jest.fn<typeof fetch>().mockResolvedValueOnce(response);
    const wrapped = createConnectRetryFetch(fetchMock);

    await expect(wrapped(READ_URL, { method: 'GET' })).resolves.toBe(response);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[1] ?? {}).not.toHaveProperty('dispatcher');
    expect(fetchMock.mock.calls[0]?.[1]?.redirect).toBeUndefined();
    expect(retryLines()).toEqual([]);
  });
});
