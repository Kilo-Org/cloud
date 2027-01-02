import { Effect } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { closeConnection } from './connection-close.js';
import { invalidateSessions, withServer } from './connection.js';
import { makeDeadline, type RemoteMcpAbort } from './http.js';
import { remoteMcpClient, type RemoteMcpClientDeps, type RemoteMcpServer } from './index.js';
import { chartApp, deps, run, serve, serverFor, token } from './remote-mcp-fixture.js';

type FetchInit = Parameters<RemoteMcpClientDeps['fetch']>[1];

interface HangingState {
  started: boolean;
  aborted: boolean;
  deleteAttempted: boolean;
}

const methodOf = (init: FetchInit): string | undefined => {
  const body = init?.body;
  if (typeof body !== 'string') {
    return undefined;
  }
  try {
    const held: unknown = JSON.parse(body);
    if (typeof held !== 'object' || held === null || !('method' in held)) {
      return undefined;
    }
    return typeof held.method === 'string' ? held.method : undefined;
  } catch {
    return undefined;
  }
};

const withSession = async (response: Response, id: string): Promise<Response> => {
  const copy = new Response(await response.text(), {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
  copy.headers.set('mcp-session-id', id);
  return copy;
};

const until = (ready: () => boolean, timeout = 1_000): Promise<void> =>
  vi.waitFor(
    () => {
      expect(ready()).toBe(true);
    },
    { timeout }
  );

const controllableSignal = () => {
  let aborted = false;
  const listeners = new Set<() => void>();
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
  return { signal, abort };
};

const backgroundResponse = (init: FetchInit, state: HangingState): Response => {
  const signal = init?.signal;
  const markAborted = (): void => {
    state.aborted = true;
  };
  if (signal?.aborted === true) {
    markAborted();
  } else {
    signal?.addEventListener?.('abort', markAborted);
  }
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      signal?.addEventListener?.('abort', () => {
        controller.close();
      });
    },
  });
  return new Response(body, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
};

interface ProtocolRequest {
  readonly base: RemoteMcpClientDeps;
  readonly session: { initialized: boolean };
  readonly url: string | URL;
  readonly init: FetchInit;
}

const protocolResponse = async ({
  base,
  session,
  url,
  init,
}: ProtocolRequest): Promise<Response> => {
  const response = await base.fetch(url, init);
  if (methodOf(init) !== 'initialize' || session.initialized) {
    return response;
  }
  session.initialized = true;
  return withSession(response, 'session-hanging');
};

const hangingFetch =
  (
    base: RemoteMcpClientDeps,
    state: HangingState,
    session: { initialized: boolean }
  ): RemoteMcpClientDeps['fetch'] =>
  async (url, init) => {
    if (init?.method === 'DELETE') {
      state.deleteAttempted = true;
      return Promise.withResolvers<Response>().promise;
    }
    if (init?.method === 'GET') {
      state.started = true;
      return backgroundResponse(init, state);
    }
    return protocolResponse({ base, session, url, init });
  };

const hangingClient = (url: string, state: HangingState) => {
  const base = deps();
  const session = { initialized: false };
  return remoteMcpClient(serverFor('work', url, token), {
    ...base,
    fetch: hangingFetch(base, state, session),
  });
};

const countingFetch =
  (base: RemoteMcpClientDeps, count: { value: number }): RemoteMcpClientDeps['fetch'] =>
  async (url, init) => {
    if (methodOf(init) === 'initialize') {
      count.value += 1;
    }
    return base.fetch(url, init);
  };

interface AbortedRequest {
  readonly server: RemoteMcpServer;
  readonly base: RemoteMcpClientDeps;
  readonly caller: ReturnType<typeof controllableSignal>;
  readonly fetch: RemoteMcpClientDeps['fetch'];
}

const runAborted = async ({ server, base, caller, fetch }: AbortedRequest): Promise<void> => {
  await run(
    withServer({
      server,
      deps: { ...base, fetch, signal: caller.signal },
      use: () =>
        Effect.sync(() => {
          caller.abort();
          return 'done';
        }),
    })
  );
};

describe('closing pooled sessions', () => {
  it('aborts background streams when the server never answers termination', async () => {
    const served = await serve(chartApp);
    const state: HangingState = { started: false, aborted: false, deleteAttempted: false };
    const client = hangingClient(served.url, state);
    await run(client.tools);
    await until(() => state.started);
    invalidateSessions(served.url);
    await until(() => state.deleteAttempted);
    await vi.waitFor(
      () => {
        expect(state.aborted).toBe(true);
      },
      { timeout: 3_000 }
    );
  });
});

describe('aborted operations', () => {
  it('terminates the server session even when the caller already cancelled', async () => {
    const served = await serve(chartApp);
    const base = deps();
    const caller = controllableSignal();
    const events: string[] = [];
    const fetch: RemoteMcpClientDeps['fetch'] = async (url, init) => {
      if (init?.signal?.aborted === true) {
        throw new Error('request was aborted');
      }
      if (init?.method === 'DELETE') {
        events.push('DELETE');
        return new Response();
      }
      const response = await base.fetch(url, init);
      return methodOf(init) === 'initialize'
        ? withSession(response, 'session-cancelled')
        : response;
    };
    const server = serverFor('work', served.url, token);
    try {
      await runAborted({ server, base, caller, fetch });
      await vi.waitFor(() => {
        expect(events).toContain('DELETE');
      });
    } finally {
      invalidateSessions(served.url);
    }
  });

  it('does not reuse a connection whose operation was aborted', async () => {
    const served = await serve(chartApp);
    const base = deps();
    const caller = controllableSignal();
    const count = { value: 0 };
    const fetch = countingFetch(base, count);
    const server = serverFor('work', served.url, token);
    await runAborted({ server, base, caller, fetch });
    await run(remoteMcpClient(server, { ...base, fetch }).tools);
    expect(count.value).toBe(2);
    invalidateSessions(served.url);
  });
});

class SignalWithoutListeners {
  aborted = false;
}

class ControllerWithoutListeners {
  readonly signal = new SignalWithoutListeners();
  abort(): void {
    this.signal.aborted = true;
  }
}

const startClosing = (
  terminate: () => Promise<void>,
  close: () => Promise<void>
): ReturnType<typeof makeDeadline> => {
  const lifetime = makeDeadline();
  closeConnection({
    connection: { client: { close } },
    terminate,
    lifetime,
    closed: false,
  });
  return lifetime;
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('bounded connection shutdown', () => {
  it('finishes shutdown when the runtime signal has no event listeners', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('AbortController', ControllerWithoutListeners);
    const close = vi.fn(() => Promise.resolve());
    const terminate = vi.fn(() => Promise.withResolvers<void>().promise);
    const lifetime = startClosing(terminate, close);
    await vi.runAllTimersAsync();
    expect(terminate.mock.calls.length).toBe(1);
    expect(close.mock.calls.length).toBe(1);
    expect(lifetime.signal.aborted).toBe(true);
  });

  it('aborts the lifetime when client.close never settles', async () => {
    vi.useFakeTimers();
    const close = vi.fn(() => Promise.withResolvers<void>().promise);
    const terminate = vi.fn(() => Promise.resolve());
    const lifetime = startClosing(terminate, close);
    await vi.runAllTimersAsync();
    expect(terminate.mock.calls.length).toBe(1);
    expect(close.mock.calls.length).toBe(1);
    expect(lifetime.signal.aborted).toBe(true);
  });
});
