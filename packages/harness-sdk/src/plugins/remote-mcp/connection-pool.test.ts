import { Effect } from 'effect';
import { describe, expect, it, vi } from 'vitest';
import { invalidateSessions, withServer, type Connection } from './connection.js';
import { remoteMcpClient, type RemoteMcpClientDeps } from './index.js';
import { chartApp, deps, run, serve, serverFor, token } from './remote-mcp-fixture.js';

/**
 * Sequential operations against one server share its initialized MCP session,
 * so the handshake is paid once instead of once per operation.
 */

type FetchInit = Parameters<RemoteMcpClientDeps['fetch']>[1];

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

const headerOf = (init: FetchInit, name: string): string | undefined => {
  const headers = init?.headers;
  if (typeof headers !== 'object' || headers === null) {
    return undefined;
  }
  const getter: unknown = Reflect.get(headers, 'get');
  if (typeof getter !== 'function') {
    return undefined;
  }
  const value: unknown = Reflect.apply(getter, headers, [name]);
  return typeof value === 'string' ? value : undefined;
};

const recordingFetch = (events: string[]) => {
  const base = deps();
  return async (url: string | URL, init?: FetchInit): Promise<Response> => {
    const method = methodOf(init);
    if (method !== undefined) {
      events.push(method);
    }
    return base.fetch(url, init);
  };
};

const recordMethod = (events: string[], init: FetchInit): string | undefined => {
  if (init?.method === 'DELETE') {
    events.push('DELETE');
    return undefined;
  }
  const method = methodOf(init);
  if (method !== undefined) {
    events.push(method);
  }
  return method;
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

const sessionFetch = (events: string[]) => {
  const base = deps();
  let sessions = 0;
  return async (url: string | URL, init?: FetchInit): Promise<Response> => {
    const method = recordMethod(events, init);
    if (init?.method === 'DELETE') {
      return new Response();
    }
    if (method === 'tools/call' && headerOf(init, 'mcp-session-id') === 'session-1') {
      return new Response('{"error":"session expired"}', { status: 404 });
    }
    const response = await base.fetch(url, init);
    if (method !== 'initialize') {
      return response;
    }
    sessions += 1;
    return withSession(response, `session-${String(sessions)}`);
  };
};

describe('reusing a remote MCP session', () => {
  it('initializes once across sequential discovery, call, and resource operations', async () => {
    const served = await serve(chartApp);
    const methods: string[] = [];
    const client = remoteMcpClient(serverFor('work', served.url, token), {
      ...deps(),
      fetch: recordingFetch(methods),
    });
    await run(client.tools);
    await run(client.call('draw-chart', {}));
    await run(client.resource('ui://work/chart.html'));
    expect(methods).toEqual([
      'initialize',
      'notifications/initialized',
      'tools/list',
      'tools/call',
      'resources/read',
    ]);
    invalidateSessions(served.url);
  });
});

describe('stale remote MCP sessions', () => {
  it('reconnects once when a reused server session has expired', async () => {
    const served = await serve(chartApp);
    const methods: string[] = [];
    const client = remoteMcpClient(serverFor('work', served.url, token), {
      ...deps(),
      fetch: sessionFetch(methods),
    });
    try {
      await run(client.tools);
      const answered = await run(client.call('draw-chart', {}));
      expect(answered.text).toBe('chart drawn');
      expect(methods.filter(method => method === 'initialize')).toHaveLength(2);
    } finally {
      invalidateSessions(served.url);
    }
  });
});

describe('invalidated remote MCP sessions', () => {
  it('does not pool a session invalidated while it was checked out', async () => {
    const served = await serve(chartApp);
    const base = deps();
    let initializations = 0;
    let invalidated = false;
    const client = remoteMcpClient(serverFor('work', served.url, token), {
      ...base,
      fetch: async (url, init) => {
        const method = methodOf(init);
        if (method === 'initialize') {
          initializations += 1;
        }
        if (method === 'tools/list' && !invalidated) {
          invalidated = true;
          invalidateSessions(served.url);
        }
        return base.fetch(url, init);
      },
    });
    try {
      await run(client.tools);
      await run(client.tools);
      expect(initializations).toBe(2);
    } finally {
      invalidateSessions(served.url);
    }
  });
});

describe('idle remote MCP sessions', () => {
  it('serves transport requests while a session is idle in the pool', async () => {
    const served = await serve(chartApp);
    const transports: Connection['transport'][] = [];
    await run(
      withServer({
        server: serverFor('work', served.url, token),
        deps: deps(),
        use: connection =>
          Effect.sync(() => {
            transports.push(connection.transport);
          }),
      })
    );
    try {
      const sent = await Promise.all(
        transports.map(transport =>
          transport.send({ jsonrpc: '2.0', method: 'notifications/initialized' })
        )
      );
      expect(sent).toHaveLength(1);
    } finally {
      invalidateSessions(served.url);
    }
  });
});

describe('background streams in pooled sessions', () => {
  it('aborts a background stream when the idle session is dropped', async () => {
    const served = await serve(chartApp);
    const base = deps();
    const state = { started: false, aborted: false };
    const client = remoteMcpClient(serverFor('work', served.url, token), {
      ...base,
      fetch: async (url, init) => {
        if (init?.method !== 'GET') {
          return base.fetch(url, init);
        }
        state.started = true;
        const { signal } = init;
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
      },
    });
    await run(client.tools);
    await vi.waitFor(() => {
      expect(state.started).toBe(true);
    });
    invalidateSessions(served.url);
    await vi.waitFor(() => {
      expect(state.aborted).toBe(true);
    });
  });
});

describe('terminating pooled sessions', () => {
  it('terminates the server session when a pooled session is dropped', async () => {
    const served = await serve(chartApp);
    const events: string[] = [];
    const client = remoteMcpClient(serverFor('work', served.url, token), {
      ...deps(),
      fetch: sessionFetch(events),
    });
    await run(client.tools);
    invalidateSessions(served.url);
    await vi.waitFor(() => {
      expect(events).toContain('DELETE');
    });
  });
});
