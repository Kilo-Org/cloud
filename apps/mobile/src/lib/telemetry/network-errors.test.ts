/* oxlint-disable max-lines -- one network-error suite; splitting the fetch and unit cases would duplicate the fake-sink scaffold */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SECURITY_SYNC_PRECONDITION_CODES } from '@kilocode/app-shared/security-agent';
import {
  setBreadcrumbSink,
  setTelemetrySink,
  type TelemetryBreadcrumb,
  type TelemetryEvent,
} from '@/lib/telemetry/error-sink';
import {
  createNetworkErrorFetch,
  flushPendingNetworkErrorReports,
  isAbortError,
  isTransportFailure,
  type NetworkErrorContext,
  normalizeUrlPath,
  readTrpcErrorContext,
  readTrpcResponseError,
  reportNetworkError,
  resetNetworkErrorReports,
  trpcProcedureFromUrl,
} from '@/lib/telemetry/network-errors';
import { NETWORK_BODY_CONTEXT } from '@/lib/telemetry/sentry-scrub';
import { scrubEvent } from '@/lib/telemetry/sentry-scrub.test-helpers';

let events: TelemetryEvent[] = [];
let breadcrumbs: TelemetryBreadcrumb[] = [];

beforeEach(() => {
  events = [];
  breadcrumbs = [];
  resetNetworkErrorReports();
  setTelemetrySink(event => {
    events.push(event);
  });
  setBreadcrumbSink(breadcrumb => {
    breadcrumbs.push(breadcrumb);
  });
});

afterEach(() => {
  setTelemetrySink(null);
  setBreadcrumbSink(null);
  resetNetworkErrorReports();
});

function reportedEvent(): TelemetryEvent | undefined {
  return events.at(-1);
}

function errorMessageOf(event: TelemetryEvent | undefined): string {
  const error = event?.error;
  return error instanceof Error ? error.message : '';
}

function namedError(name: string, message = name): Error {
  const error = new Error(message);
  error.name = name;
  return error;
}

function rejectingFetch(error: unknown): typeof fetch {
  const mock = vi.fn();
  mock.mockRejectedValue(error);
  return mock as unknown as typeof fetch;
}

function resolvingFetch(response: Response): typeof fetch {
  const mock = vi.fn();
  mock.mockResolvedValue(response);
  return mock as unknown as typeof fetch;
}

function batchErrorItem(httpStatus: number): { error: Record<string, unknown> } {
  return { error: { message: 'failed', code: -32_000, data: { httpStatus, path: 'user.getMe' } } };
}

function batchWithInnerStatus(httpStatus: number): Response {
  return Response.json([{ result: { data: 'ok' } }, batchErrorItem(httpStatus)], { status: 207 });
}

describe('normalizeUrlPath', () => {
  it('drops the scheme, host, and ephemeral port and keeps the path', () => {
    expect(normalizeUrlPath('http://127.0.0.1:10416/v1/latency')).toBe('/v1/latency');
    expect(normalizeUrlPath('http://127.0.0.1:10216/v1/latency')).toBe('/v1/latency');
    expect(normalizeUrlPath('https://api.example.com/api/trpc/session.list?batch=1')).toBe(
      '/api/trpc/session.list'
    );
  });

  it('keeps a path-only URL unchanged', () => {
    expect(normalizeUrlPath('/api/trpc/a.b')).toBe('/api/trpc/a.b');
  });

  it('keeps the path of a URL whose only suffix is a fragment', () => {
    expect(normalizeUrlPath('https://api.example.com/api/trpc/session.list#section')).toBe(
      '/api/trpc/session.list'
    );
  });

  it('returns / for an absolute URL with no path and empty for a non-string', () => {
    expect(normalizeUrlPath('https://api.example.com')).toBe('/');
    expect(normalizeUrlPath(undefined as unknown as string)).toBe('');
  });
});

describe('trpcProcedureFromUrl', () => {
  it('extracts the procedure with the query stripped', () => {
    expect(trpcProcedureFromUrl('https://example.com/api/trpc/session.list?batch=1')).toBe(
      'session.list'
    );
  });

  it('extracts a batched procedure list', () => {
    expect(trpcProcedureFromUrl('https://example.com/api/trpc/a.b,c.d?batch=1')).toBe('a.b,c.d');
  });

  it('returns undefined for a non-trpc URL', () => {
    expect(trpcProcedureFromUrl('https://example.com/health')).toBeUndefined();
  });
});

describe('readTrpcErrorContext', () => {
  it('reads direct data.* metadata without the free-text message', () => {
    const error = {
      data: {
        code: 'TIMEOUT',
        httpStatus: 504,
        path: 'session.list',
        message: 'alice@example.com',
      },
    };
    expect(readTrpcErrorContext(error)).toEqual({
      code: 'TIMEOUT',
      httpStatus: 504,
      path: 'session.list',
    });
  });

  it('reads shaped shape.data.* metadata without the free-text message', () => {
    const error = {
      shape: {
        data: {
          code: 'UNAUTHORIZED',
          httpStatus: 401,
          path: 'user.me',
          message: 'alice@example.com',
        },
      },
    };
    expect(readTrpcErrorContext(error)).toEqual({
      code: 'UNAUTHORIZED',
      httpStatus: 401,
      path: 'user.me',
    });
  });

  it('reads the top-level code and never the Error message', () => {
    expect(readTrpcErrorContext(namedError('Error', 'plain failure'))).toEqual({
      code: undefined,
      httpStatus: undefined,
      path: undefined,
    });
  });

  it('reads a top-level code only when it names a tRPC error code', () => {
    // The edge firewall's block page puts a status in `code`; a real tRPC body
    // puts one of tRPC's code names there.
    expect(readTrpcErrorContext({ code: '403' })).toEqual({
      code: undefined,
      httpStatus: undefined,
      path: undefined,
    });
    expect(readTrpcErrorContext({ code: 'FORBIDDEN' })).toEqual({
      code: 'FORBIDDEN',
      httpStatus: undefined,
      path: undefined,
    });
  });

  it('returns an empty context for an unrecognized value', () => {
    expect(readTrpcErrorContext('not an error')).toEqual({
      code: undefined,
      httpStatus: undefined,
      path: undefined,
    });
  });

  it('reads the failing field paths of a validation failure and not its messages', () => {
    // The server's formatter sends `z.flattenError` under `data.zodError`. The
    // messages beside each path are dropped: a Zod message can quote the input.
    const error = {
      data: {
        code: 'BAD_REQUEST',
        httpStatus: 400,
        path: 'organizations.cloudAgentNext.getSession',
        zodError: {
          formErrors: ['Unrecognized key: "extra"'],
          fieldErrors: {
            organizationId: ['Invalid UUID at "alice@example.com"'],
            cloudAgentSessionId: ['Invalid input: expected string, received undefined'],
          },
        },
      },
    };

    expect(readTrpcErrorContext(error)).toEqual({
      code: 'BAD_REQUEST',
      httpStatus: 400,
      path: 'organizations.cloudAgentNext.getSession',
      invalidFields: 'organizationId,cloudAgentSessionId',
      formErrorCount: 1,
    });
  });

  it('reads a whole-input failure with no field paths', () => {
    const error = {
      shape: {
        data: {
          code: 'BAD_REQUEST',
          httpStatus: 400,
          zodError: { formErrors: ['Prompt cannot be blank'], fieldErrors: {} },
        },
      },
    };

    expect(readTrpcErrorContext(error)).toEqual({
      code: 'BAD_REQUEST',
      httpStatus: 400,
      path: undefined,
      formErrorCount: 1,
    });
  });

  it('caps the field paths and the length of each one', () => {
    const longPath = `payload.${'a'.repeat(200)}`;
    const fieldErrors: Record<string, string[]> = {};
    for (let index = 0; index < 20; index += 1) {
      fieldErrors[index === 5 ? longPath : `payload.parts.${index}`] = ['invalid'];
    }

    const context = readTrpcErrorContext({
      data: { code: 'BAD_REQUEST', zodError: { fieldErrors } },
    });
    const fields = context.invalidFields?.split(',') ?? [];

    expect(fields).toHaveLength(12);
    expect(fields).toContain(`payload.${'a'.repeat(56)}`);
    expect(fields.every(field => field.length <= 64)).toBe(true);
  });

  it('ignores a zodError that is not the flattened form', () => {
    expect(
      readTrpcErrorContext({
        data: { code: 'BAD_REQUEST', httpStatus: 400, zodError: null },
      })
    ).toEqual({ code: 'BAD_REQUEST', httpStatus: 400, path: undefined });
    expect(
      readTrpcErrorContext({
        data: { code: 'BAD_REQUEST', zodError: 'issues' },
      })
    ).toEqual({ code: 'BAD_REQUEST', httpStatus: undefined, path: undefined });
  });
});

describe('readTrpcResponseError', () => {
  const batchError = {
    message: 'forbidden',
    code: -32_003,
    data: { code: 'FORBIDDEN', httpStatus: 403, path: 'session.list' },
  };

  it('returns the error item from a batched array without consuming the response', async () => {
    const body = [{ result: { data: 'ok' } }, { error: batchError }];
    const response = Response.json(body, { status: 207 });

    await expect(readTrpcResponseError(response)).resolves.toEqual(batchError);
    // The original body is still readable: only the clone was consumed.
    await expect(response.json()).resolves.toEqual(body);
  });

  it('returns a top-level error object', async () => {
    const response = Response.json({ error: batchError }, { status: 500 });

    await expect(readTrpcResponseError(response)).resolves.toEqual(batchError);
  });

  it('returns undefined for a success-only array', async () => {
    const response = Response.json([{ result: { data: 'ok' } }], { status: 200 });

    await expect(readTrpcResponseError(response)).resolves.toBeUndefined();
  });

  it('returns undefined for a non-JSON body', async () => {
    const response = new Response('<html>nope</html>', { status: 502 });

    await expect(readTrpcResponseError(response)).resolves.toBeUndefined();
  });

  it('returns undefined when clone() throws', async () => {
    const response = {
      clone() {
        throw new Error('body already consumed');
      },
    } as unknown as Response;

    await expect(readTrpcResponseError(response)).resolves.toBeUndefined();
  });
});

describe('isAbortError', () => {
  it('is true for an AbortError by name', () => {
    expect(isAbortError(namedError('AbortError'))).toBe(true);
  });

  it('is false for other errors and non-errors', () => {
    expect(isAbortError(new Error('nope'))).toBe(false);
    expect(isAbortError(undefined)).toBe(false);
  });

  it('is true for an Expo FetchError cancellation by message', () => {
    const error = new Error(
      'fetch failed: FetchRequestCanceledException: Fetch request has been canceled'
    );
    expect(error.name).toBe('Error');
    expect(isAbortError(error)).toBe(true);
  });

  it('is true for an expo-modules-core CodedError cancellation by code', () => {
    const error = {
      code: 'FetchRequestCanceledException',
      message: 'Fetch request has been canceled',
    };
    expect(isAbortError(error)).toBe(true);
  });

  it('is true for a raw FetchRequestCanceledException by name', () => {
    expect(isAbortError(namedError('FetchRequestCanceledException'))).toBe(true);
  });

  it('is true when the cancellation is nested one level under cause', () => {
    const cause = { code: 'FetchRequestCanceledException' };
    expect(isAbortError({ message: 'wrapped', cause })).toBe(true);
  });

  it('is true for the production FetchError message without the class name', () => {
    const error = new Error('fetch failed: Fetch request has been canceled');
    expect(error.name).toBe('Error');
    expect(isAbortError(error)).toBe(true);
  });

  it('is true for the production FetchError with a FetchRequestCanceledException cause', () => {
    const error = {
      message: 'fetch failed: Fetch request has been canceled',
      cause: { name: 'FetchRequestCanceledException' },
    };
    expect(isAbortError(error)).toBe(true);
  });

  it('is true for a value whose code is undefined and carries the production message', () => {
    const error = {
      message: 'fetch failed: Fetch request has been canceled',
      code: undefined,
    };
    expect(isAbortError(error)).toBe(true);
  });
});

describe('createNetworkErrorFetch', () => {
  // KILO-APP-B1, 2PD, CQ and ~190 siblings: a request with no HTTP response is
  // the device losing its network, not an app defect. It is a breadcrumb that
  // rides on the next real event, never an event of its own.
  it.each([
    'fetch failed: java.net.UnknownHostException: Unable to resolve host "api.kilo.ai": No address associated with hostname',
    'fetch failed: The network connection was lost.',
    'fetch failed: javax.net.ssl.SSLHandshakeException: Connection reset by peer',
    'fetch failed: java.net.ConnectException: Failed to connect to api.kilo.ai/104.18.0.1:443',
    'fetch failed: java.net.SocketException: Software caused connection abort',
  ])(
    '(a) leaves one breadcrumb and no event for a transport failure and re-throws it: %s',
    async message => {
      const original = new Error(message);
      const wrapped = createNetworkErrorFetch(rejectingFetch(original), { source: 'trpc' });

      await expect(wrapped('https://example.com/api/trpc/session.list?batch=1')).rejects.toBe(
        original
      );

      // The rejection carries the marker a query catch-all reads, so the same
      // failure is not filed a second time as an app error.
      expect(isTransportFailure(original)).toBe(true);
      expect(isTransportFailure({ message: message })).toBe(false);
      expect(events).toHaveLength(0);
      expect(breadcrumbs).toEqual([
        {
          category: 'network',
          level: 'warning',
          message: 'GET /api/trpc/session.list failed',
          data: {
            source: 'trpc',
            method: 'GET',
            path: '/api/trpc/session.list',
            outcome: 'failed',
            durationMs: expect.any(Number),
          },
        },
      ]);
    }
  );

  it('(b) does not report an aborted request and re-throws it', async () => {
    const abort = namedError('AbortError');
    const wrapped = createNetworkErrorFetch(rejectingFetch(abort));

    await expect(wrapped('https://example.com/api/trpc/session.list')).rejects.toBe(abort);

    // An abort is the caller cancelling, not a transport failure: nothing was
    // recorded for it, so it carries no marker.
    expect(isTransportFailure(abort)).toBe(false);
    expect(events).toHaveLength(0);
    expect(breadcrumbs).toHaveLength(0);
  });

  it('(b2) does not report an Expo FetchRequestCanceledException and re-throws it', async () => {
    const cancel = new Error(
      'fetch failed: FetchRequestCanceledException: Fetch request has been canceled'
    );
    const wrapped = createNetworkErrorFetch(rejectingFetch(cancel), { source: 'trpc' });

    await expect(wrapped('https://example.com/api/trpc/session.list')).rejects.toBe(cancel);

    expect(events).toHaveLength(0);
  });

  // The shapes the store build reports as KILO-APP-GX; they must not emit a
  // warning event.
  it('(b3) does not report the production FetchError message and re-throws it', async () => {
    const cancel = new Error('fetch failed: Fetch request has been canceled');
    const wrapped = createNetworkErrorFetch(rejectingFetch(cancel), { source: 'trpc' });

    await expect(wrapped('https://example.com/api/trpc/session.list')).rejects.toBe(cancel);

    expect(events).toHaveLength(0);
    expect(breadcrumbs).toHaveLength(0);
  });

  it('(b4) does not report the production FetchError with a FetchRequestCanceledException cause', async () => {
    const cancel = {
      message: 'fetch failed: Fetch request has been canceled',
      cause: { name: 'FetchRequestCanceledException' },
    };
    const wrapped = createNetworkErrorFetch(rejectingFetch(cancel), { source: 'trpc' });

    await expect(wrapped('https://example.com/api/trpc/session.list')).rejects.toBe(cancel);

    expect(events).toHaveLength(0);
  });

  it('(b5) does not report the production FetchError with an undefined code and re-throws it', async () => {
    const cancel = {
      message: 'fetch failed: Fetch request has been canceled',
      code: undefined,
    };
    const wrapped = createNetworkErrorFetch(rejectingFetch(cancel), { source: 'trpc' });

    await expect(wrapped('https://example.com/api/trpc/session.list')).rejects.toBe(cancel);

    expect(events).toHaveLength(0);
  });

  it('(c) leaves a timeout breadcrumb and no event for a RequestDeadlineError', async () => {
    const deadline = namedError('RequestDeadlineError', 'Request timed out after 15000ms');
    const wrapped = createNetworkErrorFetch(rejectingFetch(deadline), { source: 'trpc' });

    await expect(
      wrapped('https://example.com/api/trpc/session.list', { method: 'POST' })
    ).rejects.toBe(deadline);

    expect(events).toHaveLength(0);
    expect(breadcrumbs).toHaveLength(1);
    expect(breadcrumbs[0]).toMatchObject({
      category: 'network',
      message: 'POST /api/trpc/session.list timeout',
      data: { method: 'POST', path: '/api/trpc/session.list', outcome: 'timeout' },
    });
  });

  it('(d) reports a 500 response and returns the same response unchanged', async () => {
    const response = new Response('server error', {
      status: 500,
      statusText: 'Internal Server Error',
    });
    const wrapped = createNetworkErrorFetch(resolvingFetch(response), { source: 'trpc' });

    const result = await wrapped('https://example.com/api/trpc/session.list');

    expect(result).toBe(response);
    expect(events).toHaveLength(1);
    expect(breadcrumbs).toHaveLength(0);
    const event = reportedEvent();
    expect(event?.level).toBe('warning');
    expect(event?.tags).toMatchObject({
      'error.subsystem': 'network',
      'error.source': 'trpc',
      'http.status': 500,
      'http.status_class': '5xx',
      'network.outcome': 'http_error',
      'trpc.procedure': 'session.list',
    });
    expect(event?.contexts?.network).toMatchObject({
      url: 'https://example.com/api/trpc/session.list',
      status: 500,
      statusText: 'Internal Server Error',
      outcome: 'http_error',
    });
    expect(event?.fingerprint).toEqual(['network-error', 'trpc', 'session.list', 'http.500']);
    expect(event?.error).toBeInstanceOf(Error);
  });

  it('(d2) reports a 412 with a synthesized <METHOD> <path> -> <status> error', async () => {
    const response = new Response('stale', { status: 412, statusText: 'Precondition Failed' });
    const wrapped = createNetworkErrorFetch(resolvingFetch(response));

    await wrapped('https://example.com/api/trpc/a.b', { method: 'POST' });

    const event = reportedEvent();
    expect(event?.tags).toMatchObject({
      'http.method': 'POST',
      'http.status': 412,
      'http.status_class': '4xx',
      'network.outcome': 'http_error',
    });
    expect(event?.fingerprint).toEqual(['network-error', 'fetch', 'a.b', 'http.412']);
    // The message drops the scheme, host, and port so it is stable across
    // environments and worktrees.
    expect(errorMessageOf(event)).toBe('POST /api/trpc/a.b -> 412');
  });

  it('(d3) keeps the network path as origin and path', async () => {
    const response = new Response('stale', { status: 412 });
    const wrapped = createNetworkErrorFetch(resolvingFetch(response));

    await wrapped('https://example.com/api/trpc/a.b#abcdefghijklmnopqrst', {
      method: 'POST',
    });

    const event = reportedEvent();
    expect(event?.contexts?.network).toMatchObject({ url: 'https://example.com/api/trpc/a.b' });
    expect(errorMessageOf(event)).toBe('POST /api/trpc/a.b -> 412');
    expect(JSON.stringify(event)).not.toContain('abcdefghijklmnopqrst');
    expect(JSON.stringify(event?.fingerprint)).not.toContain('access_token');
  });

  it('(d4) leaves a breadcrumb and no event for a 403 carrying the blocked-account marker', async () => {
    // The blocked-account refusal is the state the app renders deliberately
    // (the blocked-account explanation): before the dedicated error shape it
    // answered 401, which EXPECTED_HTTP_STATUSES already exempted. A 403
    // without the marker still reports — see (d6).
    const response = Response.json(
      {
        error: {
          code: -32_600,
          data: { code: 'FORBIDDEN', httpStatus: 403, accountBlocked: true },
        },
      },
      { status: 403, statusText: 'Forbidden' }
    );
    const wrapped = createNetworkErrorFetch(resolvingFetch(response), {
      source: 'trpc',
      readResponseError: readTrpcResponseError,
    });

    const result = await wrapped('https://example.com/api/trpc/user.getMe');
    await flushPendingNetworkErrorReports();

    expect(result).toBe(response);
    expect(events).toHaveLength(0);
    expect(breadcrumbs).toHaveLength(1);
    expect(breadcrumbs[0]).toMatchObject({
      category: 'network',
      message: 'GET /api/trpc/user.getMe -> 403',
    });
  });

  it('(d6) still reports a 403 whose body names no blocked-account marker', async () => {
    const response = Response.json(
      { error: { code: -32_600, data: { code: 'FORBIDDEN', httpStatus: 403 } } },
      { status: 403, statusText: 'Forbidden' }
    );
    const wrapped = createNetworkErrorFetch(resolvingFetch(response), {
      source: 'trpc',
      readResponseError: readTrpcResponseError,
    });

    await wrapped('https://example.com/api/trpc/session.list');
    await flushPendingNetworkErrorReports();

    expect(events).toHaveLength(1);
    expect(breadcrumbs).toHaveLength(0);
    expect(reportedEvent()?.fingerprint).toEqual([
      'network-error',
      'trpc',
      'session.list',
      'http.403',
    ]);
  });

  it('(d7) returns the response before a pending readResponseError resolves', async () => {
    const response = new Response('server error', { status: 500 });
    let resolveRead: (value: undefined) => void = () => undefined;
    const pendingRead = new Promise<undefined>(resolve => {
      resolveRead = resolve;
    });
    const readResponseError = vi.fn(() => pendingRead);
    const wrapped = createNetworkErrorFetch(resolvingFetch(response), {
      source: 'trpc',
      readResponseError,
    });

    const result = await wrapped('https://example.com/api/trpc/session.list');

    expect(result).toBe(response);
    expect(readResponseError).toHaveBeenCalledWith(response);
    expect(response.bodyUsed).toBe(false);
    expect(events).toHaveLength(0);

    resolveRead(undefined);
    await flushPendingNetworkErrorReports();

    expect(events).toHaveLength(1);
    expect(breadcrumbs).toHaveLength(0);
  });

  it('(d8) lets the caller consume the response immediately while telemetry parses its clone', async () => {
    const body = [
      { result: { data: 'ok' } },
      {
        error: {
          message: 'boom',
          code: -32_600,
          data: { code: 'INTERNAL_SERVER_ERROR', httpStatus: 500, path: 'session.list' },
        },
      },
    ];
    const response = Response.json(body, { status: 207, statusText: 'Multi-Status' });
    const wrapped = createNetworkErrorFetch(resolvingFetch(response), {
      source: 'trpc',
      isResponseError: status => status >= 400 || status === 207,
      readResponseError: readTrpcResponseError,
    });

    const result = await wrapped('https://example.com/api/trpc/session.list?batch=1');

    expect(result).toBe(response);
    expect(response.bodyUsed).toBe(false);
    await expect(result.json()).resolves.toEqual(body);

    await flushPendingNetworkErrorReports();
    expect(events).toHaveLength(1);
    expect(errorMessageOf(reportedEvent())).toBe('GET /api/trpc/session.list -> 500');
  });

  it('(d9) ignores synchronous throws and rejections from readResponseError', async () => {
    const response1 = new Response('server error', { status: 500 });
    const throwing = createNetworkErrorFetch(resolvingFetch(response1), {
      source: 'trpc',
      readResponseError: () => {
        throw new Error('reader failed');
      },
    });
    await expect(throwing('https://example.com/api/trpc/a.b')).resolves.toBe(response1);
    await flushPendingNetworkErrorReports();
    expect(events).toHaveLength(1);

    resetNetworkErrorReports();
    const response2 = new Response('server error', { status: 500 });
    const rejecting = createNetworkErrorFetch(resolvingFetch(response2), {
      source: 'trpc',
      readResponseError: () => Promise.reject(new Error('reader failed')),
    });
    await expect(rejecting('https://example.com/api/trpc/c.d')).resolves.toBe(response2);
    await flushPendingNetworkErrorReports();
    expect(events).toHaveLength(2);
  });

  it('(d10) captures durationMs when the response arrives, not after deferred telemetry', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1000);
    try {
      const response = new Response('server error', { status: 500 });
      let resolveRead: (value: undefined) => void = () => undefined;
      const pendingRead = new Promise<undefined>(resolve => {
        resolveRead = resolve;
      });
      const wrapped = createNetworkErrorFetch(resolvingFetch(response), {
        source: 'trpc',
        readResponseError: () => pendingRead,
      });

      await wrapped('https://example.com/api/trpc/session.list');
      now.mockReturnValue(9000);
      resolveRead(undefined);
      await flushPendingNetworkErrorReports();

      expect(reportedEvent()?.contexts?.network).toMatchObject({ durationMs: 0 });
    } finally {
      now.mockRestore();
    }
  });

  it('(d11) resetNetworkErrorReports drops an in-flight observation from before the reset', async () => {
    const response = new Response('server error', { status: 500 });
    let resolveRead: (value: undefined) => void = () => undefined;
    const pendingRead = new Promise<undefined>(resolve => {
      resolveRead = resolve;
    });
    const wrapped = createNetworkErrorFetch(resolvingFetch(response), {
      source: 'trpc',
      readResponseError: () => pendingRead,
    });

    await wrapped('https://example.com/api/trpc/session.list');
    resetNetworkErrorReports();
    resolveRead(undefined);
    await flushPendingNetworkErrorReports();

    expect(events).toHaveLength(0);
    expect(breadcrumbs).toHaveLength(0);
  });

  it('(d12) bounds pending observations by abandoning the oldest past the cap', async () => {
    const response = new Response('server error', { status: 500 });
    let resolveRead: (value: undefined) => void = () => undefined;
    const pendingRead = new Promise<undefined>(resolve => {
      resolveRead = resolve;
    });
    const wrapped = createNetworkErrorFetch(resolvingFetch(response), {
      source: 'trpc',
      readResponseError: () => pendingRead,
    });
    const count = 100;
    for (let index = 0; index < count; index += 1) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- the observation order under test is the call order
      await wrapped(`https://example.com/api/trpc/proc${index}`);
    }

    resolveRead(undefined);
    await flushPendingNetworkErrorReports();

    const procedures = events.map(event => event.fingerprint?.[2]);
    expect(events.length).toBeGreaterThan(0);
    expect(events.length).toBeLessThan(count);
    expect(procedures).not.toContain('proc0');
    expect(procedures).toContain(`proc${count - 1}`);
  });

  it('(d13) abandons a stalled observation after its TTL and records nothing', async () => {
    vi.useFakeTimers();
    try {
      const response = new Response('server error', { status: 500 });
      let resolveRead: (value: undefined) => void = () => undefined;
      const pendingRead = new Promise<undefined>(resolve => {
        resolveRead = resolve;
      });
      const wrapped = createNetworkErrorFetch(resolvingFetch(response), {
        source: 'trpc',
        readResponseError: () => pendingRead,
      });

      await wrapped('https://example.com/api/trpc/session.list');
      await vi.advanceTimersByTimeAsync(30_000);

      // Resolve the reader after the TTL so a missing abandonment timer records
      // the observation and fails immediately instead of stalling the flush.
      resolveRead(undefined);
      await flushPendingNetworkErrorReports();
      expect(events).toHaveLength(0);
      expect(breadcrumbs).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('(d14) records an observation that settles before the TTL', async () => {
    vi.useFakeTimers();
    try {
      const response = new Response('server error', { status: 500 });
      let resolveRead: (value: undefined) => void = () => undefined;
      const pendingRead = new Promise<undefined>(resolve => {
        resolveRead = resolve;
      });
      const wrapped = createNetworkErrorFetch(resolvingFetch(response), {
        source: 'trpc',
        readResponseError: () => pendingRead,
      });

      await wrapped('https://example.com/api/trpc/session.list');
      await vi.advanceTimersByTimeAsync(29_999);

      resolveRead(undefined);
      await flushPendingNetworkErrorReports();
      expect(events).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('(e) does not report a 200 response', async () => {
    const response = new Response('ok', { status: 200 });
    const wrapped = createNetworkErrorFetch(resolvingFetch(response));

    const result = await wrapped('https://example.com/api/trpc/a.b');

    expect(result).toBe(response);
    expect(events).toHaveLength(0);
  });

  it('(f) does not report a non-http URL', async () => {
    const error = new Error('nope');
    const wrapped = createNetworkErrorFetch(rejectingFetch(error));

    await expect(wrapped('file:///tmp/data')).rejects.toBe(error);

    expect(events).toHaveLength(0);
    expect(breadcrumbs).toHaveLength(0);
  });

  it('respects a shouldReport predicate that declines the URL', async () => {
    const error = new Error('nope');
    const wrapped = createNetworkErrorFetch(rejectingFetch(error), {
      shouldReport: () => false,
    });

    await expect(wrapped('https://example.com/api/trpc/a.b')).rejects.toBe(error);

    expect(events).toHaveLength(0);
    expect(breadcrumbs).toHaveLength(0);
  });

  it('(h) never includes the query string in any reported field', async () => {
    const url =
      'https://example.com/api/trpc/session.list?batch=1&input=%7B%22token%22%3A%22supersecret%22%7D';
    const error = new Error('failed');
    const wrapped = createNetworkErrorFetch(rejectingFetch(error), { source: 'trpc' });

    await expect(wrapped(url)).rejects.toBe(error);

    const serialized = JSON.stringify(breadcrumbs);
    expect(serialized).not.toContain('supersecret');
    expect(serialized).not.toContain('input=');
    expect(serialized).not.toContain('batch=1');
    expect(serialized).not.toContain('example.com');
    expect(breadcrumbs[0]?.data?.path).toBe('/api/trpc/session.list');
  });

  it('(i) reports one warning for a 207 batch with the parsed error and keeps the response', async () => {
    const batchError = {
      message: 'bad request',
      code: -32_600,
      data: { code: 'BAD_REQUEST', httpStatus: 400, path: 'session.list' },
    };
    const body = [{ result: { data: 'ok' } }, { error: batchError }];
    const response = Response.json(body, {
      status: 207,
      statusText: 'Multi-Status',
    });
    const wrapped = createNetworkErrorFetch(resolvingFetch(response), {
      source: 'trpc',
      isResponseError: status => status >= 400 || status === 207,
      readResponseError: readTrpcResponseError,
    });

    const result = await wrapped('https://example.com/api/trpc/session.list?batch=1');
    await flushPendingNetworkErrorReports();

    expect(result).toBe(response);
    expect(events).toHaveLength(1);
    const event = reportedEvent();
    expect(event?.level).toBe('warning');
    expect(event?.tags).toMatchObject({
      'error.subsystem': 'network',
      'error.source': 'trpc',
      'http.status': 207,
      'network.outcome': 'http_error',
      'trpc.procedure': 'session.list',
      'trpc.code': 'BAD_REQUEST',
    });
    expect(event?.contexts?.network).toMatchObject({
      url: 'https://example.com/api/trpc/session.list',
      status: 207,
      statusText: 'Multi-Status',
      outcome: 'http_error',
      trpcCode: 'BAD_REQUEST',
    });
    // The parsed tRPC error is not passed to `captureException` (Sentry would
    // title the issue from an SDK frame): a real Error carries the stable
    // message and the body contributes only its metadata to the payload
    // context `scrubEvent` limits to the same fields.
    expect(event?.error).toBeInstanceOf(Error);
    expect(errorMessageOf(event)).toBe('GET /api/trpc/session.list -> 400');
    expect(event?.contexts?.[NETWORK_BODY_CONTEXT]).toEqual({
      code: 'BAD_REQUEST',
      httpStatus: 400,
      path: 'session.list',
    });
    // Keyed away from the synthesized exception name: that context is owned by
    // `extraErrorDataIntegration`, which would overwrite it with `{}`.
    expect(event?.contexts?.NetworkError).toBeUndefined();
    // The inner status names the defect; the 207 envelope only says the body
    // is a batch, so keying on it would merge a 400 and a 500 of one procedure.
    expect(event?.fingerprint).toEqual(['network-error', 'trpc', 'session.list', 'http.400']);
  });

  it('(j) reports the failing field paths of a validation failure and no message', async () => {
    const value = 'alice@example.com';
    const batchError = {
      message: 'bad request',
      code: -32_600,
      data: {
        code: 'BAD_REQUEST',
        httpStatus: 400,
        path: 'organizations.cloudAgentNext.getSession',
        zodError: {
          formErrors: [],
          fieldErrors: {
            organizationId: [`Invalid UUID at "${value}"`],
            cloudAgentSessionId: ['Invalid input: expected string, received undefined'],
          },
        },
      },
    };
    const response = Response.json([{ error: batchError }], {
      status: 207,
      statusText: 'Multi-Status',
    });
    const wrapped = createNetworkErrorFetch(resolvingFetch(response), {
      source: 'trpc',
      isResponseError: status => status >= 400 || status === 207,
      readResponseError: readTrpcResponseError,
    });

    await wrapped('https://example.com/api/trpc/organizations.cloudAgentNext.getSession?batch=1');
    await flushPendingNetworkErrorReports();

    const event = reportedEvent();
    expect(event?.contexts?.[NETWORK_BODY_CONTEXT]).toEqual({
      code: 'BAD_REQUEST',
      httpStatus: 400,
      path: 'organizations.cloudAgentNext.getSession',
      invalidFields: 'organizationId,cloudAgentSessionId',
    });
    // The path names the defect; the Zod message beside it can quote the input.
    const serialized = JSON.stringify(event);
    expect(serialized).not.toContain(value);
    expect(serialized).not.toContain('Invalid UUID');
    // The scrubbed event the transport sends keeps the paths.
    expect(scrubEvent(event)?.contexts?.[NETWORK_BODY_CONTEXT]).toEqual({
      code: 'BAD_REQUEST',
      httpStatus: 400,
      path: 'organizations.cloudAgentNext.getSession',
      invalidFields: 'organizationId,cloudAgentSessionId',
    });
  });

  it('(i2) keys a 207 batch on the parsed inner status, not the envelope', async () => {
    const report = async (httpStatus: number | undefined, code: string) => {
      const body = [
        { result: { data: 'ok' } },
        {
          error: {
            message: 'failed',
            code: -32_000,
            data: {
              code,
              ...(httpStatus === undefined ? {} : { httpStatus }),
              path: 'session.list',
            },
          },
        },
      ];
      const response = Response.json(body, { status: 207, statusText: 'Multi-Status' });
      const wrapped = createNetworkErrorFetch(resolvingFetch(response), {
        source: 'trpc',
        isResponseError: status => status >= 400 || status === 207,
        readResponseError: readTrpcResponseError,
      });

      await wrapped('https://example.com/api/trpc/session.list?batch=1');
      await flushPendingNetworkErrorReports();
      return reportedEvent();
    };

    const badRequest = await report(400, 'BAD_REQUEST');
    const serverError = await report(500, 'INTERNAL_SERVER_ERROR');
    // With no inner status the tRPC code keys the group, never the envelope.
    const noInnerStatus = await report(undefined, 'TOO_MANY_REQUESTS');

    expect(badRequest?.fingerprint).toEqual(['network-error', 'trpc', 'session.list', 'http.400']);
    expect(serverError?.fingerprint).toEqual(['network-error', 'trpc', 'session.list', 'http.500']);
    expect(noInnerStatus?.fingerprint).toEqual([
      'network-error',
      'trpc',
      'session.list',
      'TOO_MANY_REQUESTS',
    ]);
    expect(serverError?.fingerprint).not.toEqual(badRequest?.fingerprint);
    expect(errorMessageOf(badRequest)).toBe('GET /api/trpc/session.list -> 400');
    expect(errorMessageOf(serverError)).toBe('GET /api/trpc/session.list -> 500');
  });

  it('(i3) keys a batch on the procedure its body names, not the batch URL remainder', async () => {
    const response = Response.json(
      [
        { result: { data: 'ok' } },
        {
          error: {
            message: 'failed',
            code: -32_000,
            data: { code: 'INTERNAL_SERVER_ERROR', httpStatus: 500, path: 'orgs.listMembers' },
          },
        },
      ],
      { status: 207, statusText: 'Multi-Status' }
    );
    const report = async (procedures: string) => {
      const wrapped = createNetworkErrorFetch(resolvingFetch(response), {
        source: 'trpc',
        isResponseError: status => status >= 400 || status === 207,
        readResponseError: readTrpcResponseError,
      });
      await wrapped(`https://example.com/api/trpc/${procedures}?batch=1`, { method: 'POST' });
      await flushPendingNetworkErrorReports();
      return reportedEvent();
    };

    // One procedure failing inside two different batch combinations is one
    // defect, so the two reports share a key.
    const alone = await report('orgs.list,orgs.listMembers');
    const grouped = await report('billing.getPlan,orgs.list,orgs.listMembers');

    expect(alone?.tags).toMatchObject({ 'trpc.procedure': 'orgs.listMembers' });
    expect(alone?.contexts?.network).toMatchObject({ procedure: 'orgs.listMembers' });
    expect(alone?.fingerprint).toEqual(['network-error', 'trpc', 'orgs.listMembers', 'http.500']);
    expect(grouped?.fingerprint).toEqual(alone?.fingerprint);
    expect(errorMessageOf(alone)).toBe('POST /api/trpc/orgs.listMembers -> 500');
    // The context URL still names the whole request, for diagnosis.
    expect(alone?.contexts?.network).toMatchObject({
      url: 'https://example.com/api/trpc/orgs.list,orgs.listMembers',
    });
  });

  it('(i4) names a batch whose body names no item once, not after its procedures', async () => {
    const response = Response.json([{ error: { data: { code: 'TIMEOUT', path: '' } } }], {
      status: 207,
    });
    const report = async (procedures: string) => {
      const wrapped = createNetworkErrorFetch(resolvingFetch(response), {
        source: 'trpc',
        isResponseError: status => status >= 400 || status === 207,
        readResponseError: readTrpcResponseError,
      });
      await wrapped(`https://example.com/api/trpc/${procedures}?batch=1`, { method: 'POST' });
      await flushPendingNetworkErrorReports();
      return reportedEvent();
    };

    const first = await report('a.b,c.d');
    // Each shape is another process's first report of this outcome.
    resetNetworkErrorReports();
    const second = await report('b.e,c.d,d.f');

    expect(first?.tags).toMatchObject({ 'trpc.procedure': '<batch>' });
    expect(first?.fingerprint).toEqual(['network-error', 'trpc', '<batch>', 'TIMEOUT']);
    expect(errorMessageOf(first)).toBe('POST /api/trpc/<batch> -> TIMEOUT');
    // The procedures a batch carries are its composition, not the defect: the
    // same outcome from another combination is the same issue.
    expect(second?.fingerprint).toEqual(first?.fingerprint);
  });

  it('(j) ignores a 207 when no options opt it in', async () => {
    const body = [{ result: { data: 'ok' } }, { error: { data: { code: 'FORBIDDEN' } } }];
    const response = Response.json(body, { status: 207 });
    const wrapped = createNetworkErrorFetch(resolvingFetch(response));

    const result = await wrapped('https://example.com/api/trpc/session.list?batch=1');

    expect(result).toBe(response);
    expect(events).toHaveLength(0);
  });

  // A batch envelope only says the body is a batch. With no tRPC error item in
  // it nothing failed, so the response records neither an event nor a
  // breadcrumb: these are the shapes that produced synthetic `failed` events.
  const trpcBatchOptions = {
    source: 'trpc',
    isResponseError: (status: number) => status >= 400 || status === 207,
    readResponseError: readTrpcResponseError,
  } as const;

  it('(k) records nothing for an all-success 207 batch', async () => {
    const response = Response.json([{ result: { data: 'ok' } }], { status: 207 });
    const wrapped = createNetworkErrorFetch(resolvingFetch(response), trpcBatchOptions);

    const result = await wrapped('https://example.com/api/trpc/session.list?batch=1');
    await flushPendingNetworkErrorReports();

    expect(result).toBe(response);
    expect(events).toHaveLength(0);
    expect(breadcrumbs).toHaveLength(0);
  });

  it('(k2) records nothing for a 207 batch whose body cannot be read', async () => {
    const response = new Response('<html>not json</html>', { status: 207 });
    const wrapped = createNetworkErrorFetch(resolvingFetch(response), trpcBatchOptions);

    const result = await wrapped('https://example.com/api/trpc/session.list?batch=1');
    await flushPendingNetworkErrorReports();

    expect(result).toBe(response);
    expect(events).toHaveLength(0);
    expect(breadcrumbs).toHaveLength(0);
  });

  it('(k3) records nothing for a 207 batch error item with no status or code', async () => {
    const body = [{ result: { data: 'ok' } }, { error: { message: 'unreadable detail' } }];
    const response = Response.json(body, { status: 207 });
    const wrapped = createNetworkErrorFetch(resolvingFetch(response), trpcBatchOptions);

    await wrapped('https://example.com/api/trpc/session.list?batch=1');
    await flushPendingNetworkErrorReports();

    expect(events).toHaveLength(0);
    expect(breadcrumbs).toHaveLength(0);
  });

  it('(k4) still reports a 207 batch whose error item is a 500', async () => {
    const response = Response.json(
      [
        { result: { data: 'ok' } },
        {
          error: {
            message: 'boom',
            code: -32_600,
            data: { code: 'INTERNAL_SERVER_ERROR', httpStatus: 500 },
          },
        },
      ],
      { status: 207 }
    );
    const wrapped = createNetworkErrorFetch(resolvingFetch(response), trpcBatchOptions);

    await wrapped('https://example.com/api/trpc/session.list?batch=1');
    await flushPendingNetworkErrorReports();

    const event = reportedEvent();
    expect(events).toHaveLength(1);
    expect(breadcrumbs).toHaveLength(0);
    expect(errorMessageOf(event)).toBe('GET /api/trpc/session.list -> 500');
    expect(event?.fingerprint).toEqual(['network-error', 'trpc', 'session.list', 'http.500']);
  });

  // A code this app does not know yet must not cost the item's status and path:
  // reading the code permissively is what keeps the failure reportable when tRPC
  // adds a name.
  it('(k5) keeps a 207 batch item’s status and path when its code is unknown', async () => {
    const response = Response.json(
      [
        { result: { data: 'ok' } },
        {
          error: {
            message: 'boom',
            code: -32_000,
            data: { code: 'SOMETHING_NEW', httpStatus: 422, path: 'user.getMe' },
          },
        },
      ],
      { status: 207 }
    );
    const wrapped = createNetworkErrorFetch(resolvingFetch(response), trpcBatchOptions);

    await wrapped('https://example.com/api/trpc/a.b,c.d?batch=1', { method: 'POST' });
    await flushPendingNetworkErrorReports();

    const event = reportedEvent();
    expect(events).toHaveLength(1);
    expect(breadcrumbs).toHaveLength(0);
    expect(errorMessageOf(event)).toBe('POST /api/trpc/user.getMe -> 422');
    expect(event?.tags).toMatchObject({ 'http.status': 207, 'trpc.procedure': 'user.getMe' });
    expect(event?.fingerprint).toEqual(['network-error', 'trpc', 'user.getMe', 'http.422']);
    expect(event?.contexts?.[NETWORK_BODY_CONTEXT]).toEqual({
      httpStatus: 422,
      path: 'user.getMe',
    });
  });
});

describe('createNetworkErrorFetch status policy', () => {
  const trpcOptions = {
    source: 'trpc',
    isResponseError: (status: number) => status >= 400 || status === 207,
    readResponseError: readTrpcResponseError,
  } as const;

  async function respond(url: string, response: Response, trpc = true): Promise<void> {
    const wrapped = createNetworkErrorFetch(resolvingFetch(response), trpc ? trpcOptions : {});
    await wrapped(url, { method: 'POST' });
    await flushPendingNetworkErrorReports();
  }

  it.each([401, 402, 403, 404, 409, 429])(
    'records a %i as a breadcrumb and files no issue',
    async status => {
      await respond(
        'https://example.com/api/trpc/user.getMe?batch=1',
        new Response('', { status })
      );

      expect(events).toHaveLength(0);
      expect(breadcrumbs).toEqual([
        {
          category: 'network',
          level: 'warning',
          message: `POST /api/trpc/user.getMe -> ${status}`,
          data: expect.objectContaining({
            'error.source': 'trpc',
            'http.status': status,
            'network.outcome': 'http_error',
            'trpc.procedure': 'user.getMe',
          }),
        },
      ]);
    }
  );

  it.each([401, 402, 404, 409, 429])(
    'records a 207 batch whose inner status is %i as a breadcrumb',
    async status => {
      await respond(
        'https://example.com/api/trpc/user.getMe?batch=1',
        batchWithInnerStatus(status)
      );

      expect(events).toHaveLength(0);
      expect(breadcrumbs).toHaveLength(1);
      expect(breadcrumbs[0]?.message).toBe(`POST /api/trpc/user.getMe -> ${status}`);
    }
  );

  it('records an edge-firewall 403 as a breadcrumb', async () => {
    await respond(
      'https://example.com/api/trpc/user.getMe?batch=1',
      Response.json({ code: '403', id: 'arn1::abc', message: 'Forbidden' }, { status: 403 })
    );

    expect(events).toHaveLength(0);
    expect(breadcrumbs.map(breadcrumb => breadcrumb.message)).toEqual([
      'POST /api/trpc/user.getMe -> 403',
    ]);
  });

  it('leaves an edge-firewall 403 whose body wraps a status in `code` as a breadcrumb', async () => {
    // KILO-APP-3E5 and its siblings: the firewall answers a blocked region with
    // this body, and "403" is a status, not a tRPC code, so no app code failed.
    await respond(
      'https://example.com/api/trpc/user.getMe,user.getSettings?batch=1',
      Response.json({ error: { code: '403' } }, { status: 403 })
    );

    expect(events).toHaveLength(0);
    expect(breadcrumbs.map(breadcrumb => breadcrumb.message)).toEqual([
      'POST /api/trpc/<batch> -> 403',
    ]);
  });

  it('reports a 403 whose body carries a tRPC error code', async () => {
    await respond(
      'https://example.com/api/trpc/user.getMe?batch=1',
      Response.json({ error: { code: 'FORBIDDEN' } }, { status: 403 })
    );

    expect(events.map(event => event.fingerprint)).toEqual([
      ['network-error', 'trpc', 'user.getMe', 'http.403'],
    ]);
    expect(breadcrumbs).toHaveLength(0);
  });

  it('reports a 403 that a tRPC procedure returned, direct or batched', async () => {
    const forbidden = {
      error: {
        message: 'denied',
        code: -32_003,
        data: { code: 'FORBIDDEN', httpStatus: 403, path: 'user.getMe' },
      },
    };
    await respond(
      'https://example.com/api/trpc/user.getMe',
      Response.json(forbidden, { status: 403 })
    );
    // Each shape is another process's first report of this endpoint and
    // outcome; the claim is proved by the reporter cases.
    resetNetworkErrorReports();
    await respond(
      'https://example.com/api/trpc/user.getMe?batch=1',
      Response.json([batchErrorItem(404), forbidden], { status: 207 })
    );

    expect(events.map(event => event.fingerprint)).toEqual([
      ['network-error', 'trpc', 'user.getMe', 'http.403'],
      ['network-error', 'trpc', 'user.getMe', 'http.403'],
    ]);
    expect(breadcrumbs).toHaveLength(0);
  });

  it('records the repository-refused FORBIDDEN on the personal branch listing as a breadcrumb', async () => {
    // The provider installation no longer grants the repository. The screen
    // names that answer and offers no retry, so it is the app's expected
    // outcome, not a defect to file.
    const procedure = 'cloudAgentNext.listRepositoryBranches';
    await respond(
      `https://example.com/api/trpc/${procedure}`,
      Response.json(
        {
          error: {
            message: 'denied',
            code: -32_003,
            data: { code: 'FORBIDDEN', httpStatus: 403, path: procedure },
          },
        },
        { status: 403 }
      )
    );

    expect(events).toHaveLength(0);
    expect(breadcrumbs.map(breadcrumb => breadcrumb.message)).toEqual([
      `POST /api/trpc/${procedure} -> 403`,
    ]);
  });

  it.each([
    'organizations.cloudAgentNext.getAttachmentUploadUrl',
    'organizations.cloudAgentNext.listRepositoryBranches',
  ])('still reports an organization FORBIDDEN on %s in a batch', async procedure => {
    // Organization access middleware also answers FORBIDDEN for a transient
    // support-access lookup failure, so these refusals stay reportable.
    await respond(
      `https://example.com/api/trpc/${procedure},user.getMe?batch=1`,
      Response.json(
        [
          {
            error: {
              message: 'denied',
              code: -32_003,
              data: { code: 'FORBIDDEN', httpStatus: 403, path: procedure },
            },
          },
        ],
        { status: 207 }
      )
    );

    expect(events.map(event => event.fingerprint)).toEqual([
      ['network-error', 'trpc', procedure, 'http.403'],
    ]);
  });

  it('treats the guardrails feature-gating refusal as expected but reports another FORBIDDEN on the same procedure', async () => {
    const procedure = 'organizations.guardrails.get';
    const responseBody = (message: string) => ({
      error: {
        message,
        code: -32_003,
        data: { code: 'FORBIDDEN', httpStatus: 403, path: procedure },
      },
    });

    await respond(
      `https://example.com/api/trpc/${procedure}`,
      Response.json(responseBody('AI Guardrails is not available for this organization.'), {
        status: 403,
      })
    );
    expect(events).toHaveLength(0);
    expect(breadcrumbs.map(breadcrumb => breadcrumb.message)).toEqual([
      `POST /api/trpc/${procedure} -> 403`,
    ]);

    events = [];
    breadcrumbs = [];
    resetNetworkErrorReports();
    await respond(
      `https://example.com/api/trpc/${procedure}`,
      Response.json(responseBody('denied'), { status: 403 })
    );
    expect(events.map(event => event.fingerprint)).toEqual([
      ['network-error', 'trpc', procedure, 'http.403'],
    ]);
  });

  it.each([
    'cloudAgentNext.sendMessage',
    'organizations.cloudAgentNext.sendMessage',
    'organizations.reviewAgent.toggleReviewAgent',
    'organizations.reviewAgent.patchReviewConfig',
    'organizations.securityAgent.saveConfig',
    'codeReviews.get',
    'githubPrReview.listChecks',
  ])('records a caller-rendered FORBIDDEN on %s as a breadcrumb', async procedure => {
    // Each named screen presents this refusal itself (a failed-send
    // indicator, a permission state, or terminal save copy), so the network
    // report would only restate an answer the person already read.
    await respond(
      `https://example.com/api/trpc/${procedure}`,
      Response.json(
        {
          error: {
            message: 'denied',
            code: -32_003,
            data: { code: 'FORBIDDEN', httpStatus: 403, path: procedure },
          },
        },
        { status: 403 }
      )
    );

    expect(events).toHaveLength(0);
    expect(breadcrumbs.map(breadcrumb => breadcrumb.message)).toEqual([
      `POST /api/trpc/${procedure} -> 403`,
    ]);
  });

  it.each([
    'githubPrReview.listInbox',
    'githubPrReview.getPullRequest',
    'providerReview.listInbox',
  ])('records a rendered PRECONDITION_FAILED on %s as a breadcrumb', async procedure => {
    await respond(
      `https://example.com/api/trpc/${procedure}`,
      Response.json(
        {
          error: {
            message: 'precondition failed',
            code: -32_012,
            data: { code: 'PRECONDITION_FAILED', httpStatus: 412, path: procedure },
          },
        },
        { status: 412 }
      )
    );

    expect(events).toHaveLength(0);
    expect(breadcrumbs.map(breadcrumb => breadcrumb.message)).toEqual([
      `POST /api/trpc/${procedure} -> 412`,
    ]);
  });

  it.each(Object.values(SECURITY_SYNC_PRECONDITION_CODES))(
    'records a handled sync precondition (%s) on triggerSync as a breadcrumb',
    async upstreamCode => {
      await Promise.all(
        ['securityAgent.triggerSync', 'organizations.securityAgent.triggerSync'].map(procedure =>
          respond(
            `https://example.com/api/trpc/${procedure}`,
            Response.json(
              {
                error: {
                  message: 'precondition failed',
                  code: -32_012,
                  data: {
                    code: 'PRECONDITION_FAILED',
                    httpStatus: 412,
                    path: procedure,
                    upstreamCode,
                  },
                },
              },
              { status: 412 }
            )
          )
        )
      );

      expect(events).toHaveLength(0);
      expect(breadcrumbs.map(breadcrumb => breadcrumb.message)).toEqual([
        'POST /api/trpc/securityAgent.triggerSync -> 412',
        'POST /api/trpc/organizations.securityAgent.triggerSync -> 412',
      ]);
    }
  );

  it.each([
    'SECURITY_SERVICE_NOT_CONFIGURED',
    'SECURITY_SERVICE_UNAVAILABLE',
    'some_unknown_upstream_code',
    'constructor',
    'toString',
    '__proto__',
    undefined,
  ])('still reports a triggerSync 412 whose upstreamCode is %s', async upstreamCode => {
    const procedure = 'securityAgent.triggerSync';
    await respond(
      `https://example.com/api/trpc/${procedure}`,
      Response.json(
        {
          error: {
            message: 'precondition failed',
            code: -32_012,
            data: {
              code: 'PRECONDITION_FAILED',
              httpStatus: 412,
              path: procedure,
              ...(upstreamCode === undefined ? {} : { upstreamCode }),
            },
          },
        },
        { status: 412 }
      )
    );

    expect(events.map(event => event.fingerprint)).toEqual([
      ['network-error', 'trpc', procedure, 'http.412'],
    ]);
    expect(breadcrumbs).toHaveLength(0);
  });

  it('still reports a 412 PRECONDITION_FAILED from an unlisted procedure', async () => {
    const procedure = 'user.getMe';
    await respond(
      `https://example.com/api/trpc/${procedure}`,
      Response.json(
        {
          error: {
            message: 'precondition failed',
            code: -32_012,
            data: { code: 'PRECONDITION_FAILED', httpStatus: 412, path: procedure },
          },
        },
        { status: 412 }
      )
    );

    expect(events.map(event => event.fingerprint)).toEqual([
      ['network-error', 'trpc', procedure, 'http.412'],
    ]);
    expect(breadcrumbs).toHaveLength(0);
  });

  it('still reports a 412 without the PRECONDITION_FAILED code on a listed procedure', async () => {
    const procedure = 'githubPrReview.listInbox';
    await respond(
      `https://example.com/api/trpc/${procedure}`,
      Response.json(
        {
          error: {
            message: 'boom',
            code: -32_603,
            data: { code: 'INTERNAL_SERVER_ERROR', httpStatus: 412, path: procedure },
          },
        },
        { status: 412 }
      )
    );

    expect(events.map(event => event.fingerprint)).toEqual([
      ['network-error', 'trpc', procedure, 'http.412'],
    ]);
    expect(breadcrumbs).toHaveLength(0);
  });

  it('still reports a 500 from a procedure whose FORBIDDEN is rendered', async () => {
    const procedure = 'organizations.reviewAgent.toggleReviewAgent';
    await respond(
      `https://example.com/api/trpc/${procedure}`,
      Response.json(
        {
          error: {
            message: 'boom',
            code: -32_603,
            data: { code: 'INTERNAL_SERVER_ERROR', httpStatus: 500, path: procedure },
          },
        },
        { status: 500 }
      )
    );

    expect(events.map(event => event.fingerprint)).toEqual([
      ['network-error', 'trpc', procedure, 'http.500'],
    ]);
    expect(breadcrumbs).toHaveLength(0);
  });

  it.each([
    'cloudAgentNext.sendMessage',
    'cloudAgentNext.prepareSession',
    'organizations.cloudAgentNext.prepareSession',
    'cloudAgentNext.getSandboxStatus',
  ])('still reports a business BAD_REQUEST on %s', async procedure => {
    // No typed field separates this from a validation failure on every
    // route — a worker-rethrown validation arrives with its Zod context
    // nulled — so a rendered 400 stays reported rather than hiding a
    // contract defect behind the flows that render their refusals.
    await respond(
      `https://example.com/api/trpc/${procedure}`,
      Response.json(
        {
          error: {
            message: 'not allowed',
            code: -32_600,
            data: { code: 'BAD_REQUEST', httpStatus: 400, path: procedure },
          },
        },
        { status: 400 }
      )
    );

    expect(events.map(event => event.fingerprint)).toEqual([
      ['network-error', 'trpc', procedure, 'http.400'],
    ]);
    expect(breadcrumbs).toHaveLength(0);
  });

  it('still reports a validation BAD_REQUEST carrying its Zod context', async () => {
    const procedure = 'cloudAgentNext.prepareSession';
    await respond(
      `https://example.com/api/trpc/${procedure}`,
      Response.json(
        {
          error: {
            message: 'bad input',
            code: -32_600,
            data: {
              code: 'BAD_REQUEST',
              httpStatus: 400,
              path: procedure,
              zodError: { fieldErrors: { mode: ['Required'] }, formErrors: [] },
            },
          },
        },
        { status: 400 }
      )
    );

    expect(events.map(event => event.fingerprint)).toEqual([
      ['network-error', 'trpc', procedure, 'http.400'],
    ]);
    expect(breadcrumbs).toHaveLength(0);
  });

  it('still reports a support-grant lookup failure on an allowlisted procedure', async () => {
    // The lookup outage answers FORBIDDEN like an access decision, but its
    // typed reason (`data.supportAccessReason`, copied by the server
    // formatter) names it as neither: the server never learned the caller's
    // access, so the refusal the screen renders is not the answer.
    const procedure = 'organizations.reviewAgent.toggleReviewAgent';
    await respond(
      `https://example.com/api/trpc/${procedure}`,
      Response.json(
        {
          error: {
            message: 'denied',
            code: -32_003,
            data: {
              code: 'FORBIDDEN',
              httpStatus: 403,
              path: procedure,
              supportAccessReason: 'support_grant_lookup_failed',
            },
          },
        },
        { status: 403 }
      )
    );

    expect(events.map(event => event.fingerprint)).toEqual([
      ['network-error', 'trpc', procedure, 'http.403'],
    ]);
    expect(breadcrumbs).toHaveLength(0);
  });

  it('records another support-access refusal on an allowlisted procedure as a breadcrumb', async () => {
    const procedure = 'organizations.reviewAgent.toggleReviewAgent';
    await respond(
      `https://example.com/api/trpc/${procedure}`,
      Response.json(
        {
          error: {
            message: 'denied',
            code: -32_003,
            data: {
              code: 'FORBIDDEN',
              httpStatus: 403,
              path: procedure,
              supportAccessReason: 'support_grant_required',
            },
          },
        },
        { status: 403 }
      )
    );

    expect(events).toHaveLength(0);
    expect(breadcrumbs.map(breadcrumb => breadcrumb.message)).toEqual([
      `POST /api/trpc/${procedure} -> 403`,
    ]);
  });

  it('reports a 410 from any path like every other failure', async () => {
    await respond('https://example.com/api/other', new Response('', { status: 410 }), false);

    expect(events.map(event => event.fingerprint)).toEqual([
      ['network-error', 'fetch', '/api/other', 'http.410'],
    ]);
  });

  it.each([400, 500])('still reports a %i exactly once', async status => {
    await respond('https://example.com/api/trpc/user.getMe', new Response('', { status }));
    // The direct body and the batch item are two processes' first report of
    // this endpoint and outcome; the claim is proved by the reporter cases.
    resetNetworkErrorReports();
    await respond('https://example.com/api/trpc/user.getMe?batch=1', batchWithInnerStatus(status));

    expect(events.map(event => event.fingerprint)).toEqual([
      ['network-error', 'trpc', 'user.getMe', `http.${status}`],
      ['network-error', 'trpc', 'user.getMe', `http.${status}`],
    ]);
    expect(breadcrumbs).toHaveLength(0);
  });

  it('reports a batch whose expected error comes before a real failure', async () => {
    await respond(
      'https://example.com/api/trpc/user.getMe,a.b?batch=1',
      Response.json([batchErrorItem(404), batchErrorItem(500)], { status: 207 })
    );
    await respond(
      'https://example.com/api/trpc/user.getMe,a.b?batch=1',
      Response.json([batchErrorItem(404), batchErrorItem(409)], { status: 207 })
    );

    expect(events.map(event => event.fingerprint)).toEqual([
      ['network-error', 'trpc', 'user.getMe', 'http.500'],
    ]);
    expect(breadcrumbs.map(breadcrumb => breadcrumb.message)).toEqual([
      'POST /api/trpc/user.getMe -> 404',
    ]);
  });

  it('leaves a terminal refusal on a sign-in route to the auth layer', async () => {
    await respond(
      'https://example.com/api/auth/native/token',
      new Response('', { status: 400 }),
      false
    );
    await respond(
      'https://example.com/api/auth/native/otp',
      new Response('', { status: 412 }),
      false
    );

    expect(events).toHaveLength(0);
    expect(breadcrumbs.map(breadcrumb => breadcrumb.message)).toEqual([
      'POST /api/auth/native/token -> 400',
      'POST /api/auth/native/otp -> 412',
    ]);
  });

  it('still reports a retryable sign-in failure and a 400 on a route the auth layer does not own', async () => {
    await respond(
      'https://example.com/api/auth/native/token',
      new Response('', { status: 500 }),
      false
    );
    await respond(
      'https://example.com/api/auth/native/exchange',
      new Response('', { status: 400 }),
      false
    );

    expect(events.map(event => event.fingerprint)).toEqual([
      ['network-error', 'fetch', '/api/auth/native/token', 'http.500'],
      ['network-error', 'fetch', '/api/auth/native/exchange', 'http.400'],
    ]);
    expect(breadcrumbs).toHaveLength(0);
  });

  it('records one breadcrumb for repeated expected answers of one endpoint', async () => {
    // A screen polling a refused endpoint gets the same answer on every
    // request; only the first one leaves a breadcrumb. The wrapper is built
    // once and called repeatedly, as a polling screen does.
    const wrapped = createNetworkErrorFetch(resolvingFetch(new Response('', { status: 404 })));
    await Promise.all(
      Array.from({ length: 4 }, () =>
        wrapped('https://example.com/api/trpc/user.getMe?batch=1', { method: 'POST' })
      )
    );

    expect(events).toHaveLength(0);
    expect(breadcrumbs).toHaveLength(1);
    expect(breadcrumbs[0]?.message).toBe('POST /api/trpc/user.getMe -> 404');
  });

  it('records a breadcrumb for each expected status of one endpoint', async () => {
    // The status is part of the fingerprint, so a 429 and a 404 are two
    // answers, not a repeat.
    await respond(
      'https://example.com/api/trpc/user.getMe?batch=1',
      new Response('', { status: 429 })
    );
    await respond(
      'https://example.com/api/trpc/user.getMe?batch=1',
      new Response('', { status: 404 })
    );

    expect(events).toHaveLength(0);
    expect(breadcrumbs.map(breadcrumb => breadcrumb.message)).toEqual([
      'POST /api/trpc/user.getMe -> 429',
      'POST /api/trpc/user.getMe -> 404',
    ]);
  });

  it('leaves the event claim unspent for an expected answer', async () => {
    // The screen saw the 404 first; the later real failure for the same
    // endpoint still files its event.
    await respond('https://example.com/api/trpc/user.getMe', new Response('', { status: 404 }));
    await respond('https://example.com/api/trpc/user.getMe', new Response('', { status: 500 }));

    expect(events.map(event => event.fingerprint)).toEqual([
      ['network-error', 'trpc', 'user.getMe', 'http.500'],
    ]);
    expect(breadcrumbs).toHaveLength(1);
  });

  it('leaves the claim unspent when the expected answer shares its fingerprint with a later report', async () => {
    // The 404 and the 500 above are different fingerprints, so they cannot show
    // that the expected answer left the claim alone. Here both answers are one
    // fingerprint: the same URL, source, status and outcome. A caller's own
    // expected-answer rule marks the first; the same answer without that rule
    // must still file the single event.
    const url = 'https://example.com/mcp';
    const wrappedExpected = createNetworkErrorFetch(
      resolvingFetch(new Response('', { status: 405 })),
      {
        isExpectedAnswer: () => true,
      }
    );
    await wrappedExpected(url, { method: 'GET' });

    expect(events).toHaveLength(0);
    expect(breadcrumbs).toHaveLength(1);

    // The same fingerprint, this time a real answer: the event must still file.
    // This is the decisive step — a latch that spent the claim would record
    // nothing here.
    const wrappedReal = createNetworkErrorFetch(resolvingFetch(new Response('', { status: 405 })));
    await wrappedReal(url, { method: 'GET' });

    expect(events.map(event => event.fingerprint)).toEqual([
      ['network-error', 'fetch', '/mcp', 'http.405'],
    ]);
    // The first report leaves no breadcrumb; the trail already holds the
    // expected answer's one.
    expect(breadcrumbs).toHaveLength(1);

    // The next repeat leaves the single breadcrumb the report claim allows, and
    // the one after that records nothing.
    await wrappedReal(url, { method: 'GET' });
    expect(breadcrumbs).toHaveLength(2);
    await wrappedReal(url, { method: 'GET' });
    expect(breadcrumbs).toHaveLength(2);
  });

  it('bounds the expected-answer latch and refreshes a fingerprint that keeps answering', async () => {
    const answer = (index: number) =>
      respond(`https://example.com/v1/files/${String(index)}`, new Response('', { status: 404 }));
    const breadcrumbsFor = (index: number) =>
      breadcrumbs.filter(
        breadcrumb => breadcrumb.message === `POST /v1/files/${String(index)} -> 404`
      ).length;

    // A dynamic path segment forces one fingerprint per object id, as in the
    // report claim; the latch remembers the 200 most recently answered ones.
    // The calls must run in order because the order is what the cap evicts by,
    // so they cannot be parallelised.
    for (let index = 0; index < 200; index += 1) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- the eviction order under test is the call order
      await answer(index);
    }
    expect(breadcrumbs).toHaveLength(200);

    // The still-answering fingerprint is refreshed, so the next new path
    // releases another one instead of it.
    await answer(0);
    await answer(200);
    await answer(0);

    expect(breadcrumbs).toHaveLength(201);
    expect(breadcrumbsFor(0)).toBe(1);
    expect(breadcrumbs.at(-1)?.message).toBe('POST /v1/files/200 -> 404');

    // A released fingerprint records once more instead of the map growing.
    await answer(1);
    expect(breadcrumbs).toHaveLength(202);
    expect(breadcrumbs.at(-1)?.message).toBe('POST /v1/files/1 -> 404');
  });

  it('clears the expected-answer latch in `resetNetworkErrorReports`', async () => {
    await respond('https://example.com/api/trpc/user.getMe', new Response('', { status: 404 }));
    resetNetworkErrorReports();
    await respond('https://example.com/api/trpc/user.getMe', new Response('', { status: 404 }));

    expect(breadcrumbs).toHaveLength(2);
    expect(breadcrumbs.map(breadcrumb => breadcrumb.message)).toEqual([
      'POST /api/trpc/user.getMe -> 404',
      'POST /api/trpc/user.getMe -> 404',
    ]);
  });
});

describe('reportNetworkError', () => {
  it('files one event per process for a repeated failure of one endpoint', () => {
    const context: NetworkErrorContext = {
      source: 'fetch',
      url: 'https://example.com/api/trpc/a.b?input=secret',
      method: 'POST',
      durationMs: 3,
      error: new Error('failed'),
    };

    reportNetworkError(context);
    reportNetworkError(context);
    reportNetworkError(context);

    expect(events).toHaveLength(1);
    expect(events[0]?.fingerprint).toEqual(['network-error', 'fetch', 'a.b', 'failed']);
    // The first repeat explains the next real event; a later one adds nothing,
    // so a polling loop cannot flush the breadcrumb trail.
    expect(breadcrumbs).toHaveLength(1);
    expect(breadcrumbs[0]).toMatchObject({
      category: 'network',
      level: 'warning',
      message: 'POST /api/trpc/a.b failed',
      data: { 'error.source': 'fetch', 'network.outcome': 'failed', durationMs: 3 },
    });
  });

  it('files its own event for a different status of the same procedure', () => {
    const report = (status: number) => {
      reportNetworkError({
        source: 'trpc',
        url: 'http://127.0.0.1:10416/api/trpc/activeSessions.createWebTicket',
        method: 'POST',
        status,
        durationMs: 6,
      });
    };

    report(401);
    report(401);
    report(500);
    report(500);

    expect(events.map(event => event.fingerprint)).toEqual([
      ['network-error', 'trpc', 'activeSessions.createWebTicket', 'http.401'],
      ['network-error', 'trpc', 'activeSessions.createWebTicket', 'http.500'],
    ]);
    expect(events.map(event => event.tags?.['http.status'])).toEqual([401, 500]);
  });

  it('files its own event for a different procedure at the same status', () => {
    const report = (procedure: string) => {
      reportNetworkError({
        source: 'trpc',
        url: `http://127.0.0.1:10416/api/trpc/${procedure}`,
        method: 'POST',
        status: 500,
        durationMs: 5,
      });
    };

    report('session.list');
    report('session.list');
    report('user.me');
    report('user.me');

    expect(events.map(event => event.fingerprint)).toEqual([
      ['network-error', 'trpc', 'session.list', 'http.500'],
      ['network-error', 'trpc', 'user.me', 'http.500'],
    ]);
    expect(breadcrumbs).toHaveLength(2);
  });

  it('bounds the claim set and refreshes a fingerprint that keeps failing', () => {
    const report = (index: number) => {
      reportNetworkError({
        source: 'fetch',
        url: `https://example.com/v1/files/${String(index)}`,
        durationMs: 2,
      });
    };
    const filedFor = (index: number) =>
      events.filter(event => event.fingerprint?.[2] === `/v1/files/${String(index)}`).length;

    // A dynamic path segment forces one fingerprint per object id; the map
    // remembers the 200 most recently reported.
    for (let index = 0; index < 200; index += 1) {
      report(index);
    }
    expect(events).toHaveLength(200);

    // The still-failing fingerprint is refreshed, so the next new path releases
    // another one instead of it.
    report(0);
    report(200);
    report(0);

    expect(events).toHaveLength(201);
    expect(filedFor(0)).toBe(1);
    expect(breadcrumbs).toHaveLength(1);

    // A released fingerprint files once more instead of the map growing.
    report(1);
    expect(events).toHaveLength(202);
    expect(events.at(-1)?.fingerprint).toEqual(['network-error', 'fetch', '/v1/files/1', 'failed']);
  });

  it('synthesizes a failure message without a status', () => {
    reportNetworkError({
      source: 'fetch',
      url: 'https://example.com/health',
      method: 'GET',
      durationMs: 1234,
    });

    const event = reportedEvent();
    expect(errorMessageOf(event)).toBe('GET /health failed');
    expect(event?.contexts?.network).toMatchObject({
      url: 'https://example.com/health',
      method: 'GET',
      durationMs: 1234,
      outcome: 'failed',
    });
    expect(event?.fingerprint).toEqual(['network-error', 'fetch', '/health', 'failed']);
  });

  it('emits nothing for a batch envelope with no error item', () => {
    reportNetworkError({
      source: 'trpc',
      url: 'https://example.com/api/trpc/a.b?batch=1',
      method: 'POST',
      status: 207,
      durationMs: 5,
    });

    expect(events).toHaveLength(0);
    expect(breadcrumbs).toHaveLength(0);
  });

  it('groups one defect across the ephemeral dev port', () => {
    const report = (port: number) => {
      reportNetworkError({
        source: 'fetch',
        url: `http://127.0.0.1:${port}/v1/latency`,
        method: 'POST',
        status: 401,
        durationMs: 4,
      });
      // The two ports are two processes' first reports, which is what groups
      // them: one process files one event for both (see the claim case above).
      resetNetworkErrorReports();
      return reportedEvent();
    };

    const first = report(10_416);
    const second = report(10_216);

    expect(first?.fingerprint).toEqual(['network-error', 'fetch', '/v1/latency', 'http.401']);
    expect(second?.fingerprint).toEqual(first?.fingerprint);
    expect(errorMessageOf(second)).toBe(errorMessageOf(first));
    expect(errorMessageOf(first)).toBe('POST /v1/latency -> 401');
  });

  it('separates two outcomes of one procedure (401 against 412)', () => {
    const report = (status: number) => {
      reportNetworkError({
        source: 'trpc',
        url: 'http://127.0.0.1:10416/api/trpc/activeSessions.createWebTicket',
        method: 'POST',
        status,
        durationMs: 6,
      });
      return reportedEvent();
    };

    const unauthorized = report(401);
    const precondition = report(412);

    expect(unauthorized?.fingerprint).toEqual([
      'network-error',
      'trpc',
      'activeSessions.createWebTicket',
      'http.401',
    ]);
    expect(precondition?.fingerprint).toEqual([
      'network-error',
      'trpc',
      'activeSessions.createWebTicket',
      'http.412',
    ]);
  });

  it('keys on the tRPC code when no HTTP status is set', () => {
    reportNetworkError({
      source: 'trpc',
      url: 'https://example.com/api/trpc/session.list',
      method: 'POST',
      durationMs: 5,
      error: { data: { code: 'UNAUTHORIZED', path: 'session.list' } },
    });

    const event = reportedEvent();
    expect(event?.error).toBeInstanceOf(Error);
    expect(errorMessageOf(event)).toBe('POST /api/trpc/session.list -> UNAUTHORIZED');
    expect(event?.fingerprint).toEqual(['network-error', 'trpc', 'session.list', 'UNAUTHORIZED']);
  });

  it('keeps a real Error and carries a non-Error context as metadata only', () => {
    const original = new Error('socket closed');
    reportNetworkError({
      source: 'fetch',
      url: 'https://example.com/health',
      durationMs: 4,
      error: original,
    });

    expect(reportedEvent()?.error).toBe(original);
    expect(reportedEvent()?.contexts?.[NETWORK_BODY_CONTEXT]).toBeUndefined();

    const body = { data: { code: 'FORBIDDEN' }, message: 'no' };
    reportNetworkError({
      source: 'trpc',
      url: 'https://example.com/api/trpc/a.b',
      durationMs: 4,
      error: body,
    });

    const event = reportedEvent();
    expect(event?.error).toBeInstanceOf(Error);
    expect(event?.error).not.toBe(body);
    expect(event?.contexts?.[NETWORK_BODY_CONTEXT]).toEqual({ code: 'FORBIDDEN' });
    // The extra-error-data integration owns `contexts[error.name]` and would
    // replace anything stored there with the error's own (empty) properties.
    expect(event?.contexts?.NetworkError).toBeUndefined();
    expect(event?.fingerprint).toEqual(['network-error', 'trpc', 'a.b', 'FORBIDDEN']);
  });

  it('carries no payload context for a body without tRPC metadata', () => {
    reportNetworkError({
      source: 'trpc',
      url: 'https://example.com/api/trpc/a.b',
      durationMs: 4,
      error: { message: 'upstream said no' },
    });

    const event = reportedEvent();
    expect(event?.contexts?.[NETWORK_BODY_CONTEXT]).toBeUndefined();
    expect(JSON.stringify(event)).not.toContain('upstream said no');
  });

  it('reads shaped server error metadata into the trpc.code tag', () => {
    reportNetworkError({
      source: 'trpc',
      url: 'https://example.com/api/trpc/user.me?input=secret',
      durationMs: 5,
      error: { shape: { data: { code: 'UNAUTHORIZED', httpStatus: 401, path: 'user.me' } } },
    });

    const event = reportedEvent();
    expect(event?.tags).toMatchObject({
      'trpc.procedure': 'user.me',
      'trpc.code': 'UNAUTHORIZED',
    });
    expect(event?.contexts?.network).toMatchObject({
      procedure: 'user.me',
      trpcCode: 'UNAUTHORIZED',
    });
  });

  it('redacts a token-shaped run in the procedure the body names', () => {
    reportNetworkError({
      source: 'trpc',
      url: 'https://example.com/api/trpc/session.list?input=secret',
      method: 'POST',
      status: 500,
      durationMs: 4,
      error: { data: { httpStatus: 500, path: 'session.list.abcdefghijklmnopqrst' } },
    });

    const event = reportedEvent();
    expect(event?.tags).toMatchObject({ 'trpc.procedure': 'session.list.[redacted]' });
    expect(errorMessageOf(event)).toBe('POST /api/trpc/session.list.[redacted] -> 500');
    // The app-set fingerprint is never walked by `scrubEvent`, so the producer
    // is the only redactor.
    expect(JSON.stringify(event?.fingerprint)).not.toContain('abcdefghijklmnopqrst');
  });

  it('names a body procedure on a non-tRPC endpoint without the tRPC path', () => {
    reportNetworkError({
      source: 'fetch',
      url: 'https://example.com/v1/relay',
      method: 'POST',
      status: 502,
      durationMs: 3,
      error: { data: { code: 'BAD_GATEWAY', httpStatus: 502, path: 'relay.forward' } },
    });

    const event = reportedEvent();
    expect(errorMessageOf(event)).toBe('POST relay.forward -> 502');
    expect(event?.fingerprint).toEqual(['network-error', 'fetch', 'relay.forward', 'http.502']);
  });

  it('uses one origin-and-path form for the context, title and fingerprint', () => {
    reportNetworkError({
      source: 'fetch',
      url: 'https://example.com/oauth/callback/abcdefghijklmnopqrst',
      method: 'POST',
      status: 500,
      durationMs: 7,
    });

    const event = reportedEvent();

    // The context, the title, and the fingerprint key all name the endpoint in
    // the same form.
    expect(event?.contexts?.network).toMatchObject({
      url: 'https://example.com/oauth/callback/[redacted]',
    });
    expect(errorMessageOf(event)).toBe('POST /oauth/callback/[redacted] -> 500');
    expect(event?.fingerprint).toEqual([
      'network-error',
      'fetch',
      '/oauth/callback/[redacted]',
      'http.500',
    ]);
    expect(JSON.stringify(event)).not.toContain('abcdefghijklmnopqrst');
  });

  it('uses the origin-and-path form in a transport-failure breadcrumb', async () => {
    const wrapped = createNetworkErrorFetch(rejectingFetch(new Error('socket closed')));

    await expect(
      wrapped('https://example.com/oauth/callback/abcdefghijklmnopqrst')
    ).rejects.toThrow('socket closed');

    expect(breadcrumbs).toHaveLength(1);
    expect(breadcrumbs[0]).toMatchObject({
      message: 'GET /oauth/callback/[redacted] failed',
      data: { path: '/oauth/callback/[redacted]' },
    });
    expect(JSON.stringify(breadcrumbs)).not.toContain('abcdefghijklmnopqrst');
  });

  it('uses the origin-and-path form in an expected-response breadcrumb', async () => {
    const wrapped = createNetworkErrorFetch(resolvingFetch(new Response('gone', { status: 404 })));

    await wrapped('https://example.com/oauth/callback/abcdefghijklmnopqrst');

    expect(breadcrumbs).toHaveLength(1);
    expect(breadcrumbs[0]).toMatchObject({
      message: 'GET /oauth/callback/[redacted] -> 404',
    });
    expect(JSON.stringify(breadcrumbs)).not.toContain('abcdefghijklmnopqrst');
  });

  it('redacts word-shaped path credentials in an artifact download URL', () => {
    reportNetworkError({
      source: 'fetch',
      url: 'https://cdn.example.com/artifacts/my-super-secret-prod-token/download',
      method: 'GET',
      status: 500,
      durationMs: 4,
    });

    const event = reportedEvent();
    expect(event?.contexts?.network).toMatchObject({
      url: 'https://cdn.example.com/artifacts/[redacted]/download',
    });
    expect(errorMessageOf(event)).toBe('GET /artifacts/[redacted]/download -> 500');
    expect(event?.fingerprint).toEqual([
      'network-error',
      'fetch',
      '/artifacts/[redacted]/download',
      'http.500',
    ]);
    expect(JSON.stringify(event)).not.toContain('my-super-secret-prod-token');
  });

  it('keeps dotted tRPC body procedures readable and redacts word-shaped or path values', () => {
    reportNetworkError({
      source: 'trpc',
      url: 'https://example.com/api/trpc/session.list',
      method: 'POST',
      status: 500,
      durationMs: 4,
      error: {
        data: { httpStatus: 500, path: 'cliSessionsV2.getSessionMessagesPage' },
      },
    });

    expect(reportedEvent()?.tags).toMatchObject({
      'trpc.procedure': 'cliSessionsV2.getSessionMessagesPage',
    });

    resetNetworkErrorReports();
    events = [];
    reportNetworkError({
      source: 'trpc',
      url: 'https://example.com/api/trpc/session.list',
      method: 'POST',
      status: 500,
      durationMs: 4,
      error: {
        data: {
          httpStatus: 500,
          path: 'https://cdn.example.com/artifacts/my-super-secret-prod-token/download',
        },
      },
    });

    const event = reportedEvent();
    expect(event?.tags).toMatchObject({
      'trpc.procedure': 'https://cdn.example.com/artifacts/[redacted]/download',
    });
    expect(JSON.stringify(event)).not.toContain('my-super-secret-prod-token');
  });

  it.each([
    'https://example.com/api/trpc/my-long-descriptive-path-value',
    'https://example.com/proxy/api/trpc/my-long-descriptive-path-value',
  ])('scrubs a word-shaped tRPC URL procedure across the event for %s', url => {
    reportNetworkError({
      source: 'trpc',
      url,
      method: 'POST',
      status: 500,
      durationMs: 4,
    });

    const event = reportedEvent();
    expect(event?.tags).toMatchObject({ 'trpc.procedure': '[redacted]' });
    expect(event?.contexts?.network).toMatchObject({ procedure: '[redacted]' });
    expect(event?.fingerprint).toEqual(['network-error', 'trpc', '[redacted]', 'http.500']);
    expect(JSON.stringify(event)).not.toContain('my-long-descriptive-path-value');
  });
});

describe('network error telemetry egress', () => {
  it('never sends a response body address to the captured event', async () => {
    const address = 'alice@example.com';
    const body = [
      { result: { data: 'ok' } },
      {
        error: {
          message: `no account for ${address}`,
          code: -32_600,
          data: {
            code: 'BAD_REQUEST',
            httpStatus: 400,
            path: 'session.list',
            email: address,
            note: `contact ${address}`,
          },
        },
      },
    ];
    const response = Response.json(body, { status: 207, statusText: 'Multi-Status' });
    const wrapped = createNetworkErrorFetch(resolvingFetch(response), {
      source: 'trpc',
      isResponseError: status => status >= 400 || status === 207,
      readResponseError: readTrpcResponseError,
    });

    await wrapped('https://example.com/api/trpc/session.list?batch=1');
    await flushPendingNetworkErrorReports();

    const event = reportedEvent();
    if (event === undefined) {
      throw new Error('expected one reported event');
    }
    const scrubbed = scrubEvent(event);
    const captured = JSON.stringify({
      ...scrubbed,
      error: scrubbed.error instanceof Error ? scrubbed.error.message : scrubbed.error,
    });
    expect(captured).not.toContain(address);
    expect(captured).not.toContain('no account for');
    expect(event.contexts?.[NETWORK_BODY_CONTEXT]).toEqual({
      code: 'BAD_REQUEST',
      httpStatus: 400,
      path: 'session.list',
    });
  });
});
