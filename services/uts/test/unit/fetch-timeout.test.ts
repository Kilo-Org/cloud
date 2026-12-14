import { fetchWithTimeout } from '@kilocode/worker-utils';
import { describe, expect, it } from 'vitest';
import { readBoundedJson } from '../../src/request-body';

/**
 * The clearable fetch/body deadlines (`@kilocode/worker-utils`, src/request-body.ts) in
 * workerd: a fast answer never waits out its bound, an unread body cancels its source, and a
 * stalled peer still times out by the same bound `AbortSignal.timeout` enforced. The two stall
 * cases use short real deadlines (10–20 ms): deterministic fake timers cannot drive the
 * platform fetch/stream machinery these helpers wrap.
 */

function delayedResponse(ms: number, body: string): typeof fetch {
  return async (_input, init) => {
    await new Promise<void>((resolve, reject) => {
      const signal = init?.signal;
      if (signal?.aborted) {
        reject(signal.reason ?? new DOMException('The operation was aborted.', 'AbortError'));
        return;
      }
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      function onAbort() {
        clearTimeout(timer);
        reject(signal?.reason ?? new DOMException('The operation was aborted.', 'AbortError'));
      }
      signal?.addEventListener('abort', onAbort, { once: true });
    });
    return new Response(body, { status: 200 });
  };
}

describe('fetchWithTimeout', () => {
  it('reads a fast body and clears its timer', async () => {
    const response = await fetchWithTimeout(
      delayedResponse(1, '{"ok":true}'),
      'https://example.test/x',
      { method: 'GET' },
      10_000
    );
    await expect(response.json()).resolves.toEqual({ ok: true });
  });

  it('times out a stalled fetch as TimeoutError', async () => {
    await expect(
      fetchWithTimeout(delayedResponse(60, '{}'), 'https://example.test/x', {}, 10)
    ).rejects.toMatchObject({ name: 'TimeoutError' });
  });

  it('cancelling an unread body cancels the source stream', async () => {
    let cancelled = false;
    const source = new ReadableStream<Uint8Array>({
      pull() {
        // Never yields: the caller decides by status alone and cancels.
      },
      cancel() {
        cancelled = true;
      },
    });
    const fetcher: typeof fetch = async () => new Response(source, { status: 200 });
    const response = await fetchWithTimeout(fetcher, 'https://example.test/x', {}, 10_000);
    await response.body?.cancel();
    expect(cancelled).toBe(true);
  });

  it('cancelling never waits on a source whose own cancel never settles', async () => {
    let cancelled = false;
    const source = new ReadableStream<Uint8Array>({
      pull() {
        // Never yields.
      },
      cancel() {
        cancelled = true;
        // Stuck in its own cancel: awaiting it would hang this test until its timeout.
        return Promise.withResolvers<void>().promise;
      },
    });
    const fetcher: typeof fetch = async () => new Response(source, { status: 200 });
    const response = await fetchWithTimeout(fetcher, 'https://example.test/x', {}, 10_000);
    await response.body?.cancel();
    expect(cancelled).toBe(true);
  });
});

describe('readBoundedJson deadline', () => {
  it('parses a fast body', async () => {
    const request = new Request('https://example.test/x', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"a":1}',
    });
    await expect(readBoundedJson(request, 1024, 10_000)).resolves.toEqual({ a: 1 });
  });

  it('gives up a stalled body at the deadline', async () => {
    const stalled = new ReadableStream<Uint8Array>({
      pull() {
        // Never yields.
      },
    });
    const request = new Request('https://example.test/x', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: stalled,
    });
    await expect(readBoundedJson(request, 1024, 20)).resolves.toBeNull();
  });
});
