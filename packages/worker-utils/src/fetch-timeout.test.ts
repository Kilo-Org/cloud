import { afterEach, describe, expect, it, vi } from 'vitest';
import { createTimeoutSignal, fetchWithTimeout, withTimeoutSignal } from './fetch-timeout';

afterEach(() => {
  vi.restoreAllMocks();
});

/** A fetch double that rejects with the signal's reason when the signal aborts. */
const abortRejectingFetch: typeof fetch = async (_input: unknown, init?: RequestInit) => {
  const signal = init?.signal;
  const pending = Promise.withResolvers<Response>();
  signal?.addEventListener('abort', () => pending.reject(signal.reason), { once: true });
  return pending.promise;
};

function respondWith(response: Response): typeof fetch {
  return async () => response;
}

describe('createTimeoutSignal', () => {
  it('aborts with a TimeoutError once the budget runs out', async () => {
    vi.useFakeTimers();
    try {
      const timeout = createTimeoutSignal(10);
      await vi.advanceTimersByTimeAsync(10);
      expect(timeout.signal.aborted).toBe(true);
      expect(timeout.signal.reason).toMatchObject({ name: 'TimeoutError' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('clears its timer and detaches its outer listener', async () => {
    vi.useFakeTimers();
    try {
      const outer = new AbortController();
      const timeout = createTimeoutSignal(10, outer.signal);
      timeout.clear();
      await vi.advanceTimersByTimeAsync(10);
      outer.abort();
      expect(timeout.signal.aborted).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('withTimeoutSignal', () => {
  it('clears its timer when the work resolves', async () => {
    const clear = vi.spyOn(globalThis, 'clearTimeout');
    await expect(withTimeoutSignal(1_000, async () => 'done')).resolves.toBe('done');
    expect(clear).toHaveBeenCalled();
  });

  it('clears its timer when the work rejects, preserving the rejection', async () => {
    const clear = vi.spyOn(globalThis, 'clearTimeout');
    const failure = new Error('boom');
    await expect(
      withTimeoutSignal(1_000, async () => {
        throw failure;
      })
    ).rejects.toBe(failure);
    expect(clear).toHaveBeenCalled();
  });

  it('aborts with a TimeoutError when the budget runs out', async () => {
    const attempt = (signal: AbortSignal) => {
      const pending = Promise.withResolvers<never>();
      signal.addEventListener('abort', () => pending.reject(signal.reason), { once: true });
      return pending.promise;
    };
    await expect(withTimeoutSignal(10, attempt)).rejects.toMatchObject({
      name: 'TimeoutError',
    });
  });

  it('forwards an outer abort and stops forwarding once settled', async () => {
    const outer = new AbortController();
    let inner: AbortSignal | undefined;
    const result = withTimeoutSignal(
      1_000,
      async signal => {
        inner = signal;
        const pending = Promise.withResolvers<never>();
        signal.addEventListener('abort', () => pending.reject(signal.reason), { once: true });
        return pending.promise;
      },
      outer.signal
    );
    outer.abort(new Error('outer stopped'));
    await expect(result).rejects.toMatchObject({ message: 'outer stopped' });
    expect(inner?.aborted).toBe(true);
    // A settled call removed its outer listener: aborting again cannot touch the result.
    outer.abort();
    await expect(result).rejects.toMatchObject({ message: 'outer stopped' });
  });

  it('removes the outer listener after a resolve, so a later outer abort is ignored', async () => {
    const outer = new AbortController();
    let inner: AbortSignal | undefined;
    await withTimeoutSignal(
      1_000,
      async signal => {
        inner = signal;
        return 'done';
      },
      outer.signal
    );
    outer.abort();
    expect(inner?.aborted).toBe(false);
  });

  it('rejects at once for an already-aborted outer signal', async () => {
    const outer = new AbortController();
    outer.abort(new Error('already stopped'));
    const attempt = (signal: AbortSignal) => {
      const pending = Promise.withResolvers<never>();
      if (signal.aborted) pending.reject(signal.reason);
      return pending.promise;
    };
    await expect(withTimeoutSignal(1_000, attempt, outer.signal)).rejects.toMatchObject({
      message: 'already stopped',
    });
  });
});

describe('fetchWithTimeout', () => {
  it('clears its timer and unlocks the source only after a fast body is consumed', async () => {
    const clear = vi.spyOn(globalThis, 'clearTimeout');
    const upstream = new Response('hello');
    const response = await fetchWithTimeout(
      respondWith(upstream),
      'https://example.invalid/data',
      undefined,
      1_000
    );
    expect(clear).not.toHaveBeenCalled();
    await expect(response.text()).resolves.toBe('hello');
    expect(clear).toHaveBeenCalled();
    expect(upstream.body?.locked).toBe(false);
  });

  it('clears its timer when the response body is cancelled', async () => {
    const clear = vi.spyOn(globalThis, 'clearTimeout');
    const response = await fetchWithTimeout(
      respondWith(new Response('hello')),
      'https://example.invalid/data',
      undefined,
      1_000
    );
    await response.body?.cancel();
    expect(clear).toHaveBeenCalled();
  });

  it('cancels without waiting on a source whose cancel never settles', async () => {
    let cancelReason: unknown;
    const upstream = new Response(
      new ReadableStream<Uint8Array>({
        pull() {
          // Never yields: the caller decides by status alone and cancels.
        },
        cancel(reason) {
          cancelReason = reason;
          // A source stuck in its own cancel: the promise never settles.
          return Promise.withResolvers<void>().promise;
        },
      })
    );
    const clear = vi.spyOn(globalThis, 'clearTimeout');
    const response = await fetchWithTimeout(
      respondWith(upstream),
      'https://example.invalid/stuck',
      undefined,
      10_000
    );
    // Awaiting the source's cancel would hang here until the test times out.
    await response.body?.cancel('caller done');
    expect(cancelReason).toBe('caller done');
    expect(clear).toHaveBeenCalled();
    expect(upstream.body?.locked).toBe(false);
  });

  it('clears its timer at once for a bodyless response', async () => {
    const clear = vi.spyOn(globalThis, 'clearTimeout');
    const response = await fetchWithTimeout(
      respondWith(new Response(null, { status: 204 })),
      'https://example.invalid/data',
      undefined,
      1_000
    );
    expect(response.status).toBe(204);
    expect(clear).toHaveBeenCalled();
  });

  it('rejects with a TimeoutError when the request stalls, and clears its timer', async () => {
    const clear = vi.spyOn(globalThis, 'clearTimeout');
    await expect(
      fetchWithTimeout(abortRejectingFetch, 'https://example.invalid/slow', undefined, 10)
    ).rejects.toMatchObject({ name: 'TimeoutError' });
    expect(clear).toHaveBeenCalled();
  });

  it('times out a stalled response body, not only the headers', async () => {
    const stalled: typeof fetch = async (_input: unknown, init?: RequestInit) => {
      const signal = init?.signal;
      const body = new ReadableStream<Uint8Array>({
        start(streamController) {
          signal?.addEventListener('abort', () => streamController.error(signal.reason), {
            once: true,
          });
        },
      });
      return new Response(body, { status: 200 });
    };
    const response = await fetchWithTimeout(
      stalled,
      'https://example.invalid/slow-body',
      undefined,
      15
    );
    await expect(response.text()).rejects.toMatchObject({ name: 'TimeoutError' });
  });

  it('preserves status and headers across the body wrap', async () => {
    const response = await fetchWithTimeout(
      respondWith(
        new Response('{"ok":true}', {
          status: 201,
          headers: { 'content-type': 'application/json', 'x-test': 'kept' },
        })
      ),
      'https://example.invalid/data',
      undefined,
      1_000
    );
    expect(response.status).toBe(201);
    expect(response.headers.get('x-test')).toBe('kept');
    await expect(response.json()).resolves.toEqual({ ok: true });
  });

  it('forwards an outer signal passed as init.signal', async () => {
    const outer = new AbortController();
    const pending = fetchWithTimeout(
      abortRejectingFetch,
      'https://example.invalid/slow',
      { signal: outer.signal },
      1_000
    );
    outer.abort(new Error('caller gave up'));
    await expect(pending).rejects.toMatchObject({ message: 'caller gave up' });
  });

  it('forwards Request.signal when input is a Request', async () => {
    const reqAbort = new AbortController();
    const request = new Request('https://example.invalid/req', { signal: reqAbort.signal });
    const pending = fetchWithTimeout(abortRejectingFetch, request, undefined, 1_000);
    reqAbort.abort(new Error('request aborted'));
    await expect(pending).rejects.toMatchObject({ message: 'request aborted' });
  });

  it('forwards both init.signal and outerSignal when both are supplied', async () => {
    const initAbort = new AbortController();
    const outerAbort = new AbortController();
    const removeInit = vi.spyOn(initAbort.signal, 'removeEventListener');
    const removeOuter = vi.spyOn(outerAbort.signal, 'removeEventListener');
    const pending = fetchWithTimeout(
      abortRejectingFetch,
      'https://example.invalid/dual',
      { signal: initAbort.signal },
      1_000,
      outerAbort.signal
    );
    initAbort.abort(new Error('init aborted'));
    await expect(pending).rejects.toMatchObject({ message: 'init aborted' });
    expect(removeInit).toHaveBeenCalledTimes(1);
    expect(removeOuter).toHaveBeenCalledTimes(1);
  });
});
