import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import * as z from 'zod';
import { installAutoRoutingSender } from './auto-routing-sender';
import {
  createWorkerAdminFetch,
  workerAdminResponseInit,
  WORKER_ADMIN_TIMEOUT_MS,
} from './worker-admin-fetch';

const mockFetch = jest.fn();
global.fetch = mockFetch as unknown as typeof fetch;

const unconfiguredError = 'Worker is not configured';
const responseSchema = z.object({ ok: z.literal(true) });

function configuredFetch(workerUrl: string | undefined) {
  return createWorkerAdminFetch({ workerUrl, unconfiguredError });
}

describe('createWorkerAdminFetch', () => {
  beforeEach(() => {
    // Both receivers admit only their scoped STS token, so the sender supplies one.
    installAutoRoutingSender(async () => ({
      kind: 'sts',
      authorization: 'Bearer admin-test-sts',
    }));
    mockFetch.mockReset();
    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ ok: true }),
    });
  });

  afterEach(() => {
    globalThis.__kilocodeAutoRoutingSender = undefined;
    jest.restoreAllMocks();
  });

  test('sends an admin request to an https worker endpoint', async () => {
    const fetchAdmin = configuredFetch('https://worker.example.com');

    await expect(
      fetchAdmin('adminRead', '/admin/x', { method: 'GET' }, responseSchema)
    ).resolves.toEqual({
      status: 200,
      body: { ok: true },
    });

    expect(mockFetch).toHaveBeenCalledWith('https://worker.example.com/admin/x', {
      method: 'GET',
      signal: expect.any(AbortSignal),
      redirect: 'error',
      headers: { authorization: 'Bearer admin-test-sts' },
    });
  });

  test('sends an admin request to an https worker endpoint with a trailing slash', async () => {
    const fetchAdmin = configuredFetch('https://worker.example.com/');

    await expect(
      fetchAdmin('adminRead', '/admin/x', { method: 'GET' }, responseSchema)
    ).resolves.toEqual({
      status: 200,
      body: { ok: true },
    });

    expect(mockFetch).toHaveBeenCalledWith('https://worker.example.com/admin/x', {
      method: 'GET',
      signal: expect.any(AbortSignal),
      redirect: 'error',
      headers: { authorization: 'Bearer admin-test-sts' },
    });
  });

  test('sends an admin request to a loopback http worker endpoint', async () => {
    const fetchAdmin = configuredFetch('http://127.0.0.1:8799');

    await expect(
      fetchAdmin('adminRead', '/admin/x', { method: 'GET' }, responseSchema)
    ).resolves.toEqual({
      status: 200,
      body: { ok: true },
    });

    expect(mockFetch).toHaveBeenCalledWith('http://127.0.0.1:8799/admin/x', {
      method: 'GET',
      signal: expect.any(AbortSignal),
      redirect: 'error',
      headers: { authorization: 'Bearer admin-test-sts' },
    });
  });

  test.each(['http://worker.example.com', 'ftp://worker.example.com', undefined])(
    'keeps an endpoint outside the rule unconfigured',
    async workerUrl => {
      const fetchAdmin = configuredFetch(workerUrl);

      await expect(
        fetchAdmin('adminRead', '/admin/x', { method: 'GET' }, responseSchema)
      ).resolves.toEqual({
        status: 500,
        body: { error: unconfiguredError },
      });

      expect(mockFetch).not.toHaveBeenCalled();
    }
  );

  test('keeps the caller signal instead of the default deadline', async () => {
    const fetchAdmin = configuredFetch('https://worker.example.com');
    const signal = new AbortController().signal;

    await fetchAdmin('adminRead', '/admin/x', { method: 'GET', signal }, responseSchema);

    expect(mockFetch).toHaveBeenCalledWith(
      'https://worker.example.com/admin/x',
      expect.objectContaining({ signal })
    );
  });

  test('passes the worker error message through with its status', async () => {
    mockFetch.mockResolvedValue(
      Response.json(
        { error: 'Internal server error', message: 'D1 DB is overloaded' },
        { status: 500 }
      )
    );
    const fetchAdmin = configuredFetch('https://worker.example.com');

    await expect(
      fetchAdmin('adminRead', '/admin/x', { method: 'GET' }, responseSchema)
    ).resolves.toEqual({
      status: 500,
      body: { error: 'Internal server error', message: 'D1 DB is overloaded' },
    });
  });

  test('reports a non-JSON error body by its status', async () => {
    mockFetch.mockResolvedValue(new Response('<html>Bad gateway</html>', { status: 502 }));
    const fetchAdmin = configuredFetch('https://worker.example.com');

    await expect(
      fetchAdmin('adminRead', '/admin/x', { method: 'GET' }, responseSchema)
    ).resolves.toEqual({
      status: 502,
      body: { error: 'Request failed: 502' },
    });
  });

  test('reports a worker that misses the default deadline as a 504', async () => {
    const expired = AbortSignal.abort(new DOMException('The operation timed out.', 'TimeoutError'));
    const timeout = jest.spyOn(AbortSignal, 'timeout').mockReturnValue(expired);
    mockFetch.mockRejectedValue(expired.reason);
    const fetchAdmin = configuredFetch('https://worker.example.com');

    await expect(
      fetchAdmin('adminRead', '/admin/x', { method: 'GET' }, responseSchema)
    ).resolves.toEqual({
      status: 504,
      body: { error: 'Worker request timed out' },
    });
    expect(timeout).toHaveBeenCalledWith(WORKER_ADMIN_TIMEOUT_MS);
    timeout.mockRestore();
  });

  test.each([200, 500])(
    'reports a %i response whose body stalls past the default deadline as a 504',
    async status => {
      const deadline = new AbortController();
      const timeout = jest.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal);
      const reading = Promise.withResolvers<void>();
      const body = new ReadableStream<Uint8Array>({
        start(stream) {
          deadline.signal.addEventListener('abort', () => stream.error(deadline.signal.reason));
        },
        pull() {
          reading.resolve();
        },
      });
      mockFetch.mockResolvedValue(new Response(body, { status }));
      const fetchAdmin = configuredFetch('https://worker.example.com');

      const result = fetchAdmin('adminRead', '/admin/x', { method: 'GET' }, responseSchema);
      await reading.promise;
      deadline.abort(new DOMException('The operation timed out.', 'TimeoutError'));

      await expect(result).resolves.toEqual({
        status: 504,
        body: { error: 'Worker request timed out' },
      });
      timeout.mockRestore();
    }
  );

  test('rethrows when the caller signal aborts', async () => {
    const controller = new AbortController();
    controller.abort();
    mockFetch.mockRejectedValue(controller.signal.reason);
    const fetchAdmin = configuredFetch('https://worker.example.com');

    await expect(
      fetchAdmin(
        'adminRead',
        '/admin/x',
        { method: 'GET', signal: controller.signal },
        responseSchema
      )
    ).rejects.toBe(controller.signal.reason);
  });

  test('carries a valid Retry-After of an error reply', async () => {
    mockFetch.mockResolvedValue(
      Response.json(
        { error: 'Service temporarily overloaded' },
        { status: 503, headers: { 'Retry-After': '5' } }
      )
    );
    const fetchAdmin = configuredFetch('https://worker.example.com');

    await expect(
      fetchAdmin('adminRead', '/admin/x', { method: 'GET' }, responseSchema)
    ).resolves.toEqual({
      status: 503,
      body: { error: 'Service temporarily overloaded' },
      retryAfterSeconds: 5,
    });
  });

  test.each(['0', '3601', 'soon', '-3'])('ignores an invalid Retry-After of %s', async raw => {
    mockFetch.mockResolvedValue(
      Response.json({ error: 'busy' }, { status: 503, headers: { 'Retry-After': raw } })
    );
    const fetchAdmin = configuredFetch('https://worker.example.com');

    const result = await fetchAdmin('adminRead', '/admin/x', { method: 'GET' }, responseSchema);

    expect(result).toEqual({ status: 503, body: { error: 'busy' } });
  });
});

describe('workerAdminResponseInit', () => {
  test('forwards a validated Retry-After to the admin route response', () => {
    expect(workerAdminResponseInit({ status: 503, retryAfterSeconds: 5 })).toEqual({
      status: 503,
      headers: { 'retry-after': '5' },
    });
    expect(workerAdminResponseInit({ status: 200 })).toEqual({ status: 200 });
  });
});
