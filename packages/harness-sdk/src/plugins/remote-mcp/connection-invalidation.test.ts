import { describe, expect, it } from 'vitest';
import { invalidateSessions } from './connection.js';
import { remoteMcpClient, type RemoteMcpClientDeps } from './index.js';
import { chartApp, deps, run, serve, serverFor, token } from './remote-mcp-fixture.js';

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

const withSession = async (response: Response, id: string): Promise<Response> => {
  const copy = new Response(await response.text(), {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
  copy.headers.set('mcp-session-id', id);
  return copy;
};

const expireOnReusedCall = (
  url: string,
  state: { invalidated: boolean },
  init: FetchInit
): Response | undefined => {
  if (
    methodOf(init) !== 'tools/call' ||
    headerOf(init, 'mcp-session-id') !== 'session-1' ||
    state.invalidated
  ) {
    return undefined;
  }
  state.invalidated = true;
  invalidateSessions(url);
  return new Response('{"error":"session expired"}', { status: 404 });
};

const invalidatingSessionFetch = (url: string) => {
  const base = deps();
  const state = { initializations: 0, invalidated: false };
  const fetch: RemoteMcpClientDeps['fetch'] = async (requestUrl, init) => {
    if (init?.method === 'DELETE') {
      return new Response();
    }
    const expired = expireOnReusedCall(url, state, init);
    if (expired !== undefined) {
      return expired;
    }
    const method = methodOf(init);
    if (method === 'initialize') {
      state.initializations += 1;
    }
    const response = await base.fetch(requestUrl, init);
    return method === 'initialize' ? withSession(response, 'session-1') : response;
  };
  return { fetch, state };
};

describe('reused sessions invalidated mid-request', () => {
  it('does not reconnect a reused session invalidated before it reports expiry', async () => {
    const served = await serve(chartApp);
    const { fetch, state } = invalidatingSessionFetch(served.url);
    const client = remoteMcpClient(serverFor('work', served.url, token), {
      ...deps(),
      fetch,
    });
    try {
      await run(client.tools);
      await expect(run(client.call('draw-chart', {}))).rejects.toThrow();
      expect(state.initializations).toBe(1);
    } finally {
      invalidateSessions(served.url);
    }
  });
});
