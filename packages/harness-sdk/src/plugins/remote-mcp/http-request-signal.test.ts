import { afterEach, describe, expect, it, vi } from 'vitest';
import { bounded, type Deadline, type RemoteMcpAbort, type RemoteMcpFetch } from './http.js';

interface ControllableSignal {
  readonly signal: RemoteMcpAbort;
  abort(): void;
  listenerCount(): number;
}

interface SharedDeadline extends ControllableSignal {
  readonly deadline: Deadline;
  linkedCount(): number;
}

interface BoundedCall {
  readonly response: Response;
  readonly signal: RemoteMcpAbort | undefined;
}

const controllableSignal = (): ControllableSignal => {
  const listeners = new Set<() => void>();
  let aborted = false;
  const signal: RemoteMcpAbort = {
    get aborted() {
      return aborted;
    },
    addEventListener: (_type, listener) => {
      listeners.add(listener);
    },
    removeEventListener: (_type, listener) => {
      listeners.delete(listener);
    },
  };
  const abort = (): void => {
    if (aborted) {
      return;
    }
    aborted = true;
    for (const listener of listeners) {
      listener();
    }
  };
  return { signal, abort, listenerCount: () => listeners.size };
};

const sharedDeadline = (): SharedDeadline => {
  const source = controllableSignal();
  const linked = new Set<RemoteMcpAbort>();
  const abort = (): void => {
    source.abort();
  };
  const deadline: Deadline = {
    signal: source.signal,
    abort,
    link: target => {
      if (linked.has(target)) {
        return;
      }
      linked.add(target);
      target.addEventListener?.('abort', abort);
      if (target.aborted) {
        abort();
      }
    },
    unlink: target => {
      linked.delete(target);
      target.removeEventListener?.('abort', abort);
    },
    stop: () => {
      for (const target of linked) {
        target.removeEventListener?.('abort', abort);
      }
      linked.clear();
    },
  };
  return {
    ...source,
    deadline,
    linkedCount: () => linked.size,
  };
};

const unlinkedDeadline = (): { readonly deadline: Deadline; readonly signal: RemoteMcpAbort } => {
  let aborted = false;
  const signal: RemoteMcpAbort = {
    get aborted() {
      return aborted;
    },
  };
  const deadline: Deadline = {
    signal,
    abort: () => {
      aborted = true;
    },
    link: () => {},
    unlink: () => {},
    stop: () => {},
  };
  return { deadline, signal };
};

const callBounded = async (
  deadline: Deadline,
  requestSignal: RemoteMcpAbort,
  reply: () => Response
): Promise<BoundedCall> => {
  const observed: { signal?: RemoteMcpAbort } = {};
  const fetch: RemoteMcpFetch = async (_url, init) => {
    const signal = init?.signal;
    if (signal) {
      observed.signal = signal;
    }
    return reply();
  };
  const response = await bounded({ fetch }, deadline)('https://example.test/mcp', {
    signal: requestSignal,
  });
  return { response, signal: observed.signal };
};

const expectDetached = (shared: SharedDeadline, request: ControllableSignal): void => {
  expect(request.listenerCount()).toBe(0);
  expect(shared.listenerCount()).toBe(0);
};

const expectReleased = (
  shared: SharedDeadline,
  request: ControllableSignal,
  signal: RemoteMcpAbort | undefined
): void => {
  expectDetached(shared, request);
  request.abort();
  expect(signal?.aborted).toBeFalsy();
  expect(shared.deadline.signal.aborted).toBeFalsy();
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('request isolation on a shared deadline', () => {
  it('cancels one request without aborting the shared deadline', async () => {
    const shared = sharedDeadline();
    const request = controllableSignal();
    const { response, signal } = await callBounded(
      shared.deadline,
      request.signal,
      () => new Response('{}', { status: 200 })
    );
    request.abort();
    expect(signal?.aborted).toBe(true);
    expect(shared.deadline.signal.aborted).toBeFalsy();
    await response.text();
    shared.deadline.stop();
  });

  it('keeps an active stream linked to its own request and the shared deadline', async () => {
    const shared = sharedDeadline();
    const request = controllableSignal();
    const { response, signal } = await callBounded(
      shared.deadline,
      request.signal,
      () => new Response(new ReadableStream<Uint8Array>({ start: () => {} }), { status: 200 })
    );
    shared.abort();
    expect(signal?.aborted).toBe(true);
    expect(request.signal.aborted).toBeFalsy();
    await response.body?.cancel();
    shared.deadline.stop();
  });

  it('keeps the shared deadline signal when the runtime cannot link listeners', async () => {
    const { deadline, signal } = unlinkedDeadline();
    const request = controllableSignal();
    const { response, signal: seen } = await callBounded(
      deadline,
      request.signal,
      () => new Response('{}', { status: 200 })
    );
    expect(seen).toBe(signal);
    deadline.abort();
    expect(seen?.aborted).toBe(true);
    expect(request.signal.aborted).toBeFalsy();
    expect(request.listenerCount()).toBe(0);
    await response.text();
  });
});

describe('releasing request signals after a reply', () => {
  it('unlinks a request signal after its reply body ends', async () => {
    const shared = sharedDeadline();
    const request = controllableSignal();
    const { response, signal } = await callBounded(
      shared.deadline,
      request.signal,
      () => new Response('{}', { status: 200 })
    );
    expect(shared.linkedCount()).toBe(0);
    await response.text();
    expectReleased(shared, request, signal);
    shared.deadline.stop();
  });

  it('releases the request deadline when the response has no stream body', async () => {
    const shared = sharedDeadline();
    const request = controllableSignal();
    const response = new Response('{}', { status: 200 });
    Object.defineProperty(response, 'body', { value: undefined });
    const { response: returned, signal } = await callBounded(
      shared.deadline,
      request.signal,
      () => response
    );
    expect(returned).toBe(response);
    expectReleased(shared, request, signal);
    shared.deadline.stop();
  });

  it('releases the request deadline when the runtime lacks ReadableStream', async () => {
    const shared = sharedDeadline();
    const request = controllableSignal();
    const response = new Response('{}', { status: 200 });
    vi.stubGlobal('ReadableStream', {});
    const { response: returned, signal } = await callBounded(
      shared.deadline,
      request.signal,
      () => response
    );
    expect(returned).toBe(response);
    expectReleased(shared, request, signal);
    shared.deadline.stop();
  });
});
