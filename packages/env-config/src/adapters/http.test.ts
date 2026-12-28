import { describe, expect, it, vi } from 'vitest';
import { fetchWithRetry, readJsonBody, remoteApiErrorFromResponse } from './http';

const sleep = async () => undefined;

describe('readJsonBody', () => {
  it('decodes JSON split inside a multi-byte character', async () => {
    const bytes = new TextEncoder().encode(JSON.stringify({ name: 'žao' }));
    const body = new ReadableStream<Uint8Array<ArrayBuffer>>({
      start(controller) {
        for (const byte of bytes) controller.enqueue(new Uint8Array([byte]));
        controller.close();
      },
    });
    await expect(readJsonBody(new Response(body))).resolves.toEqual({ name: 'žao' });
  });

  it('reads and bounds the text of a response without a body stream', async () => {
    const withoutStream = (text: string) => {
      const response = new Response(text);
      Object.defineProperty(response, 'body', { value: null });
      return response;
    };
    await expect(readJsonBody(withoutStream('{"name":"žao"}'))).resolves.toEqual({ name: 'žao' });
    // Fewer than 32 Mi characters, but more than 32 MiB of UTF-8.
    const oversized = JSON.stringify('€'.repeat(12 * 1024 * 1024));
    await expect(readJsonBody(withoutStream(oversized))).rejects.toMatchObject({
      name: 'RemoteApiError',
      retryable: false,
    });
  });

  it('releases the body after reading it', async () => {
    const response = new Response('{}');
    await readJsonBody(response);
    expect(response.body?.locked).toBe(false);
  });

  it('cancels a body that never ends', async () => {
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array<ArrayBuffer>>({
      pull(controller) {
        controller.enqueue(new Uint8Array(8 * 1024 * 1024));
      },
      cancel,
    });
    await expect(readJsonBody(new Response(body))).rejects.toMatchObject({
      name: 'RemoteApiError',
      retryable: false,
    });
    expect(cancel).toHaveBeenCalledTimes(1);
  });
});

describe('fetchWithRetry', () => {
  it('classifies failed responses with the same method-aware retry policy', async () => {
    expect(
      remoteApiErrorFromResponse('post failed', new Response(null, { status: 500 }), 'POST')
        .retryable
    ).toBe(false);
    expect(
      remoteApiErrorFromResponse('get timeout', new Response(null, { status: 408 }), 'GET')
        .retryable
    ).toBe(true);
    expect(
      remoteApiErrorFromResponse(
        'rate limited',
        new Response(null, { status: 403, headers: { 'x-ratelimit-remaining': '0' } }),
        'GET'
      ).retryable
    ).toBe(true);
    expect(
      remoteApiErrorFromResponse('forbidden', new Response(null, { status: 403 }), 'GET').retryable
    ).toBe(false);
    expect(
      remoteApiErrorFromResponse('post rate limited', new Response(null, { status: 403 }), 'POST')
        .retryable
    ).toBe(false);
    expect(
      remoteApiErrorFromResponse('post unavailable', new Response(null, { status: 503 }), 'POST')
        .retryable
    ).toBe(true);
  });

  it('classifies a failed response after fetchWithRetry cancelled its body', async () => {
    const cancel = vi.fn();
    const response = await fetchWithRetry(
      'https://provider.test',
      {},
      {
        maxAttempts: 1,
        sleep,
        fetch: async () =>
          new Response(new ReadableStream({ cancel }), {
            status: 403,
            headers: { 'retry-after': '0' },
          }),
      }
    );
    expect(cancel).toHaveBeenCalledTimes(1);
    const error = remoteApiErrorFromResponse('rate limited', response, 'GET');
    expect(error.status).toBe(403);
    expect(error.retryable).toBe(true);
  });

  it('gives each attempt its own deadline', async () => {
    const signals: unknown[] = [];
    await fetchWithRetry(
      'https://provider.test',
      {},
      {
        sleep,
        fetch: async (_url, init) => {
          signals.push(init?.signal);
          return new Response(null, { status: signals.length === 1 ? 503 : 200 });
        },
      }
    );
    expect(signals).toEqual([expect.any(AbortSignal), expect.any(AbortSignal)]);
    expect(signals[0]).not.toBe(signals[1]);
  });

  it('releases the body of a failed response', async () => {
    const cancel = vi.fn();
    const response = await fetchWithRetry(
      'https://provider.test',
      {},
      {
        sleep,
        fetch: async () => new Response(new ReadableStream({ cancel }), { status: 404 }),
      }
    );
    expect(response.status).toBe(404);
    expect(cancel).toHaveBeenCalledTimes(1);
  });
});
