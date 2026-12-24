import { describe, expect, it, vi } from 'vitest';
import { fetchWithRetry, readJsonBody } from './http';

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
