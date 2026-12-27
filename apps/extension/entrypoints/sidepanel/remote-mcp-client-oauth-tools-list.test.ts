/* eslint-disable @typescript-eslint/no-unsafe-type-assertion, max-lines, vitest/max-expects, vitest/no-conditional-in-test -- real SDK OAuth wire fixture checks the full discovery, finishAuth, and reconnect flow */
import { describe, expect, it, vi } from 'vitest';
import type { RemoteMcpServer } from '../../src/shared/remote-mcp';
import { REMOTE_MCP_STORAGE_KEY } from '../../src/shared/remote-mcp-storage';
import type { RemoteMcpStorageArea } from '../../src/shared/remote-mcp-storage';

const mocks = vi.hoisted(() => {
  const launchWebAuthFlow = vi.fn<
    (details: { interactive: boolean; url: string }) => Promise<string | undefined>
  >(({ url }) => {
    const state = new URL(url).searchParams.get('state');
    // eslint-disable-next-line promise/prefer-await-to-then
    return Promise.resolve(
      `https://abc.chromiumapp.org/remote-mcp?code=auth-code-123&state=${state ?? ''}`
    );
  });
  return { launchWebAuthFlow };
});

// Remote-mcp-client transitively imports the OAuth provider, which imports `browser`.
// eslint-disable-next-line vitest/prefer-import-in-mock, jest/no-untyped-mock-factory
vi.mock('#imports', () => ({
  browser: {
    identity: {
      getRedirectURL: () => 'https://abc.chromiumapp.org/remote-mcp',
      launchWebAuthFlow: mocks.launchWebAuthFlow,
    },
  },
}));

// eslint-disable-next-line import/first
import { connectRemoteMcpServer } from './remote-mcp-client';

interface JsonRpcRequest {
  readonly id?: number | string;
  readonly method: string;
  readonly params?: Record<string, unknown>;
}

const ORIGIN = 'https://mcp.example.com';
const ACCESS_TOKEN = 'oauth-access-token-after-tools-list-401';

const oauthServer = (): RemoteMcpServer => ({
  allowInSafeMode: false,
  auth: { type: 'oauth' },
  cachedTools: [],
  displayName: 'Deferred Auth MCP',
  enabled: true,
  id: 'srv-oauth-tools-list',
  lastConnectedAt: undefined,
  lastError: undefined,
  slug: 'deferred-auth-mcp',
  status: 'untested',
  url: `${ORIGIN}/mcp`,
});

const createStorage = (server: RemoteMcpServer): RemoteMcpStorageArea => {
  const values = new Map<string, unknown>([[REMOTE_MCP_STORAGE_KEY, { servers: [server] }]]);
  return {
    getItem: key => values.get(key),
    setItem: (key, next) => {
      values.set(key, next);
    },
  };
};

const jsonResponse = (body: unknown, status = 200): Response =>
  Response.json(body, { headers: { 'Content-Type': 'application/json' }, status });

const toRequestUrl = (input: RequestInfo | URL): URL => {
  if (input instanceof URL) {
    return input;
  }
  return new URL(typeof input === 'string' ? input : input.url);
};

/*
 * Unmocked `@modelcontextprotocol/sdk` wire fixture for a server that allows
 * unauthenticated `initialize` and `notifications/initialized`, then challenges
 * `tools/list` with HTTP 401 and RFC 9728 protected-resource metadata.
 */
const createDeferredAuthMcpFetch = (
  options: {
    readonly rejectAuthenticatedToolsList?: boolean;
    readonly rejectGetWith401?: boolean;
  } = {}
) => {
  const seen: {
    readonly auth: string | null;
    readonly method: string;
    readonly path: string;
    readonly rpc?: string;
  }[] = [];

  const handleRequest = (input: RequestInfo | URL, init?: RequestInit): Response => {
    const url = toRequestUrl(input);
    const headers = new Headers(init?.headers);
    const auth = headers.get('authorization');

    if (
      url.pathname === '/.well-known/oauth-protected-resource/mcp' ||
      url.pathname === '/.well-known/oauth-protected-resource'
    ) {
      seen.push({ auth, method: 'GET', path: url.pathname });
      return jsonResponse({
        authorization_servers: [ORIGIN],
        resource: `${ORIGIN}/mcp`,
      });
    }

    if (url.pathname === '/.well-known/oauth-authorization-server') {
      seen.push({ auth, method: 'GET', path: url.pathname });
      return jsonResponse({
        authorization_endpoint: `${ORIGIN}/authorize`,
        code_challenge_methods_supported: ['S256'],
        grant_types_supported: ['authorization_code'],
        issuer: ORIGIN,
        registration_endpoint: `${ORIGIN}/register`,
        response_types_supported: ['code'],
        token_endpoint: `${ORIGIN}/token`,
        token_endpoint_auth_methods_supported: ['none'],
      });
    }

    if (url.pathname === '/register') {
      seen.push({ auth, method: 'POST', path: url.pathname });
      return jsonResponse(
        {
          client_id: 'registered-client-1',
          redirect_uris: ['https://abc.chromiumapp.org/remote-mcp'],
          token_endpoint_auth_method: 'none',
        },
        201
      );
    }

    if (url.pathname === '/token') {
      seen.push({ auth, method: 'POST', path: url.pathname });
      return jsonResponse({
        access_token: ACCESS_TOKEN,
        expires_in: 3600,
        token_type: 'Bearer',
      });
    }

    if (url.pathname !== '/mcp') {
      return new Response('not found', { status: 404 });
    }

    if ((init?.method ?? 'GET') === 'GET') {
      if (options.rejectGetWith401 === true && auth !== `Bearer ${ACCESS_TOKEN}`) {
        seen.push({ auth, method: 'GET', path: url.pathname });
        return Response.json(
          { error: 'unauthorized' },
          {
            headers: {
              'WWW-Authenticate': `Bearer resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp"`,
            },
            status: 401,
          }
        );
      }
      return new Response(null, { status: 405 });
    }

    const bodyText = typeof init?.body === 'string' ? init.body : '';
    const rpc = JSON.parse(bodyText) as JsonRpcRequest;
    seen.push({ auth, method: 'POST', path: url.pathname, rpc: rpc.method });

    if (rpc.method === 'initialize') {
      const requestedVersion = rpc.params?.['protocolVersion'];
      return jsonResponse({
        id: rpc.id,
        jsonrpc: '2.0',
        result: {
          capabilities: { tools: {} },
          protocolVersion: typeof requestedVersion === 'string' ? requestedVersion : '2025-06-18',
          serverInfo: { name: 'deferred-auth-mcp', version: '1.0.0' },
        },
      });
    }

    if (rpc.method === 'notifications/initialized') {
      return new Response(null, { status: 202 });
    }

    if (rpc.method === 'tools/list') {
      if (auth !== `Bearer ${ACCESS_TOKEN}` || options.rejectAuthenticatedToolsList === true) {
        return Response.json(
          { error: 'unauthorized' },
          {
            headers: {
              'WWW-Authenticate': `Bearer resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp"`,
            },
            status: 401,
          }
        );
      }
      return jsonResponse({
        id: rpc.id,
        jsonrpc: '2.0',
        result: {
          tools: [
            {
              description: 'Read protected issues',
              inputSchema: { type: 'object' },
              name: 'list_issues',
            },
          ],
        },
      });
    }

    return new Response('unexpected rpc', { status: 400 });
  };

  const fetchFn = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> =>
    // eslint-disable-next-line promise/prefer-await-to-then -- synchronous wire fixture returns a resolved Response.
    Promise.resolve(handleRequest(input, init));

  return { fetchFn: fetchFn as unknown as typeof fetch, seen };
};

describe('remote MCP OAuth completion on tools/list 401 (real MCP SDK)', () => {
  it('completes interactive OAuth, closes the unauthenticated client, reconnects, and caches tools', async () => {
    mocks.launchWebAuthFlow.mockClear();
    const server = oauthServer();
    const storageArea = createStorage(server);
    const { fetchFn, seen } = createDeferredAuthMcpFetch();

    const result = await connectRemoteMcpServer({
      fetch: fetchFn,
      server,
      storageArea,
    });

    expect(result.status).toBe('connected');
    expect(result.lastError).toBeUndefined();
    expect(result.cachedTools).toStrictEqual([
      {
        description: 'Read protected issues',
        inputSchema: { type: 'object' },
        name: 'list_issues',
      },
    ]);
    // eslint-disable-next-line vitest/prefer-called-once -- prefer-called-times requires the explicit count.
    expect(mocks.launchWebAuthFlow).toHaveBeenCalledTimes(1);
    const rpcCalls = seen.filter(entry => entry.rpc !== undefined);
    expect(rpcCalls).toStrictEqual([
      { auth: null, method: 'POST', path: '/mcp', rpc: 'initialize' },
      { auth: null, method: 'POST', path: '/mcp', rpc: 'notifications/initialized' },
      { auth: null, method: 'POST', path: '/mcp', rpc: 'tools/list' },
      { auth: `Bearer ${ACCESS_TOKEN}`, method: 'POST', path: '/mcp', rpc: 'initialize' },
      {
        auth: `Bearer ${ACCESS_TOKEN}`,
        method: 'POST',
        path: '/mcp',
        rpc: 'notifications/initialized',
      },
      { auth: `Bearer ${ACCESS_TOKEN}`, method: 'POST', path: '/mcp', rpc: 'tools/list' },
    ]);
  });

  it('marks the server needs_auth without launching sign-in during background refresh', async () => {
    mocks.launchWebAuthFlow.mockClear();
    const server = oauthServer();
    const storageArea = createStorage(server);
    const { fetchFn } = createDeferredAuthMcpFetch();

    const result = await connectRemoteMcpServer({
      allowInteractiveSignIn: false,
      fetch: fetchFn,
      server,
      storageArea,
    });

    expect(mocks.launchWebAuthFlow).not.toHaveBeenCalled();
    expect(result.status).toBe('needs_auth');
    expect(result.cachedTools).toHaveLength(0);
  });

  it('bounds interactive OAuth to a single retry when tools/list still rejects after finishAuth', async () => {
    mocks.launchWebAuthFlow.mockClear();
    const server = oauthServer();
    const storageArea = createStorage(server);
    const { fetchFn } = createDeferredAuthMcpFetch({ rejectAuthenticatedToolsList: true });

    const result = await connectRemoteMcpServer({
      fetch: fetchFn,
      server,
      storageArea,
    });

    // eslint-disable-next-line vitest/prefer-called-once -- prefer-called-times requires the explicit count.
    expect(mocks.launchWebAuthFlow).toHaveBeenCalledTimes(1);
    expect(result.status).toBe('needs_auth');
    expect(result.cachedTools).toHaveLength(0);
  });

  it('does not race a second sign-in when the server would challenge GET /mcp with 401', async () => {
    mocks.launchWebAuthFlow.mockClear();
    const server = oauthServer();
    const storageArea = createStorage(server);
    const { fetchFn, seen } = createDeferredAuthMcpFetch({ rejectGetWith401: true });

    const result = await connectRemoteMcpServer({
      fetch: fetchFn,
      server,
      storageArea,
    });

    // eslint-disable-next-line vitest/prefer-called-once -- prefer-called-times requires the explicit count.
    expect(mocks.launchWebAuthFlow).toHaveBeenCalledTimes(1);
    expect(seen.some(entry => entry.method === 'GET' && entry.path === '/mcp')).toBe(false);
    expect(result.status).toBe('connected');
    expect(result.cachedTools).toHaveLength(1);
  });

  it('allows interactive OAuth on tools/list to take longer than the 60s SDK default request timeout', async () => {
    vi.useFakeTimers();
    try {
      mocks.launchWebAuthFlow.mockClear();
      const authStarted = Promise.withResolvers<string>();
      const authFinished = Promise.withResolvers<string | undefined>();
      mocks.launchWebAuthFlow.mockImplementationOnce(({ url }) => {
        authStarted.resolve(new URL(url).searchParams.get('state') ?? '');
        return authFinished.promise;
      });
      const server = oauthServer();
      const storageArea = createStorage(server);
      const { fetchFn } = createDeferredAuthMcpFetch();

      const connectPromise = connectRemoteMcpServer({
        fetch: fetchFn,
        server,
        storageArea,
      });

      const state = await authStarted.promise;
      await vi.advanceTimersByTimeAsync(90_000);
      authFinished.resolve(
        `https://abc.chromiumapp.org/remote-mcp?code=slow-auth-code&state=${state}`
      );
      const result = await connectPromise;

      expect(result.status).toBe('connected');
      expect(result.cachedTools).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('classifies an access_denied OAuth callback as needs_auth and clears cached tools', async () => {
    mocks.launchWebAuthFlow.mockClear();
    mocks.launchWebAuthFlow.mockImplementationOnce(({ url }) => {
      const state = new URL(url).searchParams.get('state');
      // eslint-disable-next-line promise/prefer-await-to-then -- synchronous mock callback response.
      return Promise.resolve(
        `https://abc.chromiumapp.org/remote-mcp?error=access_denied&error_description=User+denied&state=${state ?? ''}`
      );
    });
    const server: RemoteMcpServer = {
      ...oauthServer(),
      cachedTools: [{ inputSchema: { type: 'object' }, name: 'stale_tool' }],
      status: 'connected',
    };
    const storageArea = createStorage(server);
    const { fetchFn } = createDeferredAuthMcpFetch();

    const result = await connectRemoteMcpServer({
      fetch: fetchFn,
      server,
      storageArea,
    });

    expect(result.status).toBe('needs_auth');
    expect(result.lastError).toBe('Sign-in did not complete. Start it again with Connect.');
    expect(result.cachedTools).toStrictEqual([]);
  });

  it('forwards Last-Event-ID GET requests when resuming a closed tools/list SSE stream', async () => {
    const server: RemoteMcpServer = { ...oauthServer(), auth: { type: 'none' } };
    let pendingListId: number | string | undefined = undefined;
    const resumedIds: (string | null)[] = [];

    const handleResumable = (init?: RequestInit): Response => {
      const headers = new Headers(init?.headers);
      if ((init?.method ?? 'GET') === 'GET') {
        const lastEventId = headers.get('last-event-id');
        resumedIds.push(lastEventId);
        if (lastEventId === 'evt-1') {
          const payload = JSON.stringify({
            id: pendingListId,
            jsonrpc: '2.0',
            result: {
              tools: [
                {
                  description: 'Delivered on resumed SSE',
                  inputSchema: { type: 'object' },
                  name: 'resumed_tool',
                },
              ],
            },
          });
          return new Response(`id: evt-2\ndata: ${payload}\n\n`, {
            headers: { 'Content-Type': 'text/event-stream' },
            status: 200,
          });
        }
        return new Response(null, { status: 405 });
      }

      const bodyText = typeof init?.body === 'string' ? init.body : '';
      const rpc = JSON.parse(bodyText) as JsonRpcRequest;
      if (rpc.method === 'initialize') {
        const requestedVersion = rpc.params?.['protocolVersion'];
        return jsonResponse({
          id: rpc.id,
          jsonrpc: '2.0',
          result: {
            capabilities: { tools: {} },
            protocolVersion: typeof requestedVersion === 'string' ? requestedVersion : '2025-06-18',
            serverInfo: { name: 'resumable-mcp', version: '1.0.0' },
          },
        });
      }
      if (rpc.method === 'notifications/initialized') {
        return new Response(null, { status: 202 });
      }
      if (rpc.method === 'tools/list') {
        pendingListId = rpc.id;
        return new Response('id: evt-1\nretry: 5\ndata: \n\n', {
          headers: { 'Content-Type': 'text/event-stream' },
          status: 200,
        });
      }
      return new Response('unexpected rpc', { status: 400 });
    };

    const resumableFetch = ((_input: RequestInfo | URL, init?: RequestInit): Promise<Response> =>
      // eslint-disable-next-line promise/prefer-await-to-then -- synchronous wire fixture returns a resolved Response.
      Promise.resolve(handleResumable(init))) as unknown as typeof fetch;

    const result = await connectRemoteMcpServer({ fetch: resumableFetch, server });

    expect(resumedIds).toStrictEqual(['evt-1']);
    expect(result.status).toBe('connected');
    expect(result.cachedTools).toStrictEqual([
      {
        description: 'Delivered on resumed SSE',
        inputSchema: { type: 'object' },
        name: 'resumed_tool',
      },
    ]);
  });
});
