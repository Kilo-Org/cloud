/* eslint-disable max-classes-per-file, max-lines */
import { describe, expect, it, vi } from 'vitest';
import type { RemoteMcpServer } from '../../src/shared/remote-mcp';
import { MAX_CACHED_TOOLS_PER_SERVER } from '../../src/shared/remote-mcp-storage';
import {
  assertAllowedRemoteMcpRequestUrl,
  isNonPublicHostname,
} from '../../src/shared/remote-mcp-url';

interface TransportOpts {
  authProvider?: { redirectToAuthorization(url: URL): Promise<void> };
  fetch?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
  requestInit?: { headers?: Record<string, string> };
}

const mocks = vi.hoisted(() => {
  const connect = vi.fn<(transport: unknown, opts: { signal?: AbortSignal }) => Promise<void>>();
  const listTools = vi.fn<() => Promise<{ tools: unknown[] }>>();
  const close = vi.fn<() => Promise<void>>();
  const finishAuth = vi.fn<(code: string) => Promise<void>>();
  // Captures args passed to new StreamableHTTPClientTransport(url, opts)
  const transportCalls: { opts: TransportOpts; url: URL }[] = [];
  const launchWebAuthFlow = vi.fn<
    (details: { interactive: boolean; url: string }) => Promise<string | undefined>
  >(({ url }) => {
    const state = new URL(url).searchParams.get('state');
    // eslint-disable-next-line promise/prefer-await-to-then
    return Promise.resolve(`https://abc.chromiumapp.org/remote-mcp?code=x&state=${state ?? ''}`);
  });

  return { close, connect, finishAuth, launchWebAuthFlow, listTools, transportCalls };
});

// eslint-disable-next-line vitest/prefer-import-in-mock, jest/no-untyped-mock-factory
vi.mock('@modelcontextprotocol/sdk/client/index.js', () => {
  class Client {
    connect = mocks.connect;
    listTools = mocks.listTools;
    close = mocks.close;
  }
  return { Client };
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

// eslint-disable-next-line vitest/prefer-import-in-mock, jest/no-untyped-mock-factory
vi.mock('@modelcontextprotocol/sdk/client/streamableHttp.js', () => {
  class StreamableHTTPError extends Error {
    readonly code: number | undefined;
    constructor(code: number | undefined, message: string | undefined) {
      super(`Streamable HTTP error: ${message}`);
      this.code = code;
    }
  }
  class StreamableHTTPClientTransport {
    authProvider: { redirectToAuthorization(url: URL): Promise<void> } | undefined;
    finishAuth = mocks.finishAuth;
    constructor(url: URL, opts: TransportOpts = {}) {
      this.authProvider = opts.authProvider;
      mocks.transportCalls.push({ opts, url });
    }
  }
  return { StreamableHTTPClientTransport, StreamableHTTPError };
});

// eslint-disable-next-line import/first
import { connectRemoteMcpServer } from './remote-mcp-client';

// eslint-disable-next-line promise/prefer-await-to-then, @typescript-eslint/no-unsafe-type-assertion
const noopFetch = (() => Promise.resolve(new Response('{}'))) as unknown as typeof fetch;

const baseServer = (overrides: Partial<RemoteMcpServer> = {}): RemoteMcpServer => ({
  allowInSafeMode: false,
  auth: { type: 'none' },
  cachedTools: [],
  displayName: 'Test Server',
  enabled: true,
  id: 'srv-1',
  lastConnectedAt: undefined,
  lastError: undefined,
  slug: 'test-server',
  status: 'untested',
  url: 'https://mcp.example.com/',
  ...overrides,
});

const lastTransportCall = () => {
  const call = mocks.transportCalls.at(-1);
  if (!call) {
    throw new Error('No transport calls captured');
  }
  return call;
};

const transportFetch = () => {
  const { fetch: fetchFn } = lastTransportCall().opts;
  if (fetchFn === undefined) {
    throw new Error('No transport fetch captured');
  }
  return fetchFn;
};

const inputUrl = (input: RequestInfo | URL): string => {
  if (typeof input === 'string') {
    return input;
  }
  return input instanceof URL ? input.href : input.url;
};

const joined = (...parts: (string | number)[]): string => parts.map(String).join('');
const dotted = (...octets: number[]): string => octets.join('.');
const ipv6 = (...groups: string[]): string => groups.join(':');
const endpoint = (
  hostname: string,
  opts: {
    readonly path?: string;
    readonly port?: number;
    readonly protocol?: 'http:' | 'https:';
  } = {}
): string => {
  const url = new URL('https://mcp.example.com');
  url.protocol = opts.protocol ?? 'https:';
  url.hostname = hostname.includes(':') ? `[${hostname}]` : hostname;
  if (opts.port !== undefined) {
    url.port = String(opts.port);
  }
  url.pathname = opts.path ?? '/token';
  return url.href;
};
const LOOPBACK_HOST = joined('local', 'host');
const LOOPBACK_V4 = dotted(127, 0, 0, 1);
const PRIVATE_V4 = dotted(10, 0, 0, 1);
const METADATA_V4 = dotted(169, 254, 169, 254);
const PUBLIC_V4 = dotted(8, 8, 8, 8);
const PUBLIC_V6 = ipv6('2606', '4700', '4700', '', '1111');
const SINGLE_LABEL_HOST = joined('corp', 'box');
const RESERVED_TLD_HOST = [joined('app', 'svc'), joined('inter', 'nal')].join('.');
const LOCAL_SUFFIX_HOST = [joined('serv', 'er'), joined('loc', 'al')].join('.');
const HOME_ARPA_HOST = [joined('rou', 'ter'), joined('home', '.arpa')].join('.');
const SERVICE_ARPA_HOST = [joined('serv', 'ice'), '.arpa'].join('');
const LOCAL_DOMAIN_HOST = [joined('print', 'er'), joined('local', 'domain')].join('.');
const LAN_HOST = [joined('na', 's'), joined('l', 'an')].join('.');

describe('remote MCP server connection', () => {
  it('uses no auth header for type:none', async () => {
    mocks.connect.mockResolvedValueOnce();
    mocks.listTools.mockResolvedValueOnce({ tools: [] });
    mocks.close.mockResolvedValueOnce();

    await connectRemoteMcpServer({
      fetch: noopFetch,
      server: baseServer({ auth: { type: 'none' } }),
    });

    expect(lastTransportCall().opts).toMatchObject({ requestInit: { headers: {} } });
  });

  it('sends Authorization: Bearer header for type:bearer with token', async () => {
    mocks.connect.mockResolvedValueOnce();
    mocks.listTools.mockResolvedValueOnce({ tools: [] });
    mocks.close.mockResolvedValueOnce();

    await connectRemoteMcpServer({
      fetch: noopFetch,
      server: baseServer({ auth: { token: 'tok-123', type: 'bearer' } }),
    });

    expect(lastTransportCall().opts).toMatchObject({
      requestInit: { headers: { Authorization: 'Bearer tok-123' } },
    });
  });

  it('sends no auth header for type:bearer without token', async () => {
    mocks.connect.mockResolvedValueOnce();
    mocks.listTools.mockResolvedValueOnce({ tools: [] });
    mocks.close.mockResolvedValueOnce();

    await connectRemoteMcpServer({
      fetch: noopFetch,
      server: baseServer({ auth: { type: 'bearer' } }),
    });

    expect(lastTransportCall().opts).toMatchObject({ requestInit: { headers: {} } });
  });

  it('sends custom header for type:header with value', async () => {
    mocks.connect.mockResolvedValueOnce();
    mocks.listTools.mockResolvedValueOnce({ tools: [] });
    mocks.close.mockResolvedValueOnce();

    await connectRemoteMcpServer({
      fetch: noopFetch,
      server: baseServer({
        auth: { headerName: 'X-Api-Key', headerValue: 'secret', type: 'header' },
      }),
    });

    expect(lastTransportCall().opts).toMatchObject({
      requestInit: { headers: { 'X-Api-Key': 'secret' } },
    });
  });

  it('sends no auth header for type:header without value', async () => {
    mocks.connect.mockResolvedValueOnce();
    mocks.listTools.mockResolvedValueOnce({ tools: [] });
    mocks.close.mockResolvedValueOnce();

    await connectRemoteMcpServer({
      fetch: noopFetch,
      server: baseServer({ auth: { headerName: 'X-Api-Key', type: 'header' } }),
    });

    expect(lastTransportCall().opts).toMatchObject({ requestInit: { headers: {} } });
  });

  it('sends no auth header for type:oauth', async () => {
    mocks.connect.mockResolvedValueOnce();
    mocks.listTools.mockResolvedValueOnce({ tools: [] });
    mocks.close.mockResolvedValueOnce();

    await connectRemoteMcpServer({
      fetch: noopFetch,
      server: baseServer({ auth: { type: 'oauth' } }),
    });

    expect(lastTransportCall().opts).toMatchObject({ requestInit: { headers: {} } });
  });

  it('passes server URL as URL instance to transport', async () => {
    mocks.connect.mockResolvedValueOnce();
    mocks.listTools.mockResolvedValueOnce({ tools: [] });
    mocks.close.mockResolvedValueOnce();

    await connectRemoteMcpServer({ fetch: noopFetch, server: baseServer() });

    expect(lastTransportCall().url).toBeInstanceOf(URL);
    expect(lastTransportCall().url.href).toBe('https://mcp.example.com/');
  });

  it('returns connected status with cached tools and lastConnectedAt on success', async () => {
    mocks.connect.mockResolvedValueOnce();
    mocks.listTools.mockResolvedValueOnce({
      tools: [
        { description: 'Get weather', inputSchema: { type: 'object' }, name: 'get_weather' },
        { inputSchema: { type: 'object' }, name: 'no_desc_tool' },
      ],
    });
    mocks.close.mockResolvedValueOnce();

    const before = Date.now();
    const result = await connectRemoteMcpServer({
      fetch: noopFetch,
      server: baseServer(),
    });

    expect(result.status).toBe('connected');
    expect(result.lastError).toBeUndefined();
    expect(result.cachedTools).toStrictEqual([
      { description: 'Get weather', inputSchema: { type: 'object' }, name: 'get_weather' },
      { description: undefined, inputSchema: { type: 'object' }, name: 'no_desc_tool' },
    ]);
    expect(result.lastConnectedAt).toBeDefined();
    expect(new Date(result.lastConnectedAt!).getTime()).toBeGreaterThanOrEqual(before);
  });

  it('reads no more than the per-server cap from one oversized tools page', async () => {
    const tools: unknown[] = Array.from(
      { length: MAX_CACHED_TOOLS_PER_SERVER + 1 },
      (_unused, index) => ({ inputSchema: { type: 'object' }, name: `tool-${String(index)}` })
    );
    Object.defineProperty(tools, MAX_CACHED_TOOLS_PER_SERVER, {
      get: () => {
        throw new Error('A tool past the cap was read.');
      },
    });
    mocks.connect.mockResolvedValueOnce();
    mocks.listTools.mockResolvedValueOnce({ tools });
    mocks.close.mockResolvedValueOnce();

    const result = await connectRemoteMcpServer({ fetch: noopFetch, server: baseServer() });

    expect(result.status).toBe('connected');
    expect(result.cachedTools).toHaveLength(MAX_CACHED_TOOLS_PER_SERVER);
  });

  it('truncates oversized cached tool descriptions on connect', async () => {
    mocks.connect.mockResolvedValueOnce();
    mocks.listTools.mockResolvedValueOnce({
      tools: [
        {
          description: 'x'.repeat(2049),
          inputSchema: { type: 'object' },
          name: 'verbose_tool',
        },
      ],
    });
    mocks.close.mockResolvedValueOnce();

    const result = await connectRemoteMcpServer({
      fetch: noopFetch,
      server: baseServer(),
    });

    expect(result.cachedTools).toHaveLength(1);
    expect(result.cachedTools[0]?.description).toHaveLength(2048);
  });

  it('maps StreamableHTTPError code 401 to needs_auth with a credentials message', async () => {
    const { StreamableHTTPError } =
      await import('@modelcontextprotocol/sdk/client/streamableHttp.js');
    mocks.connect.mockRejectedValueOnce(new StreamableHTTPError(401, 'Error POSTing to endpoint:'));
    mocks.close.mockResolvedValueOnce();

    const result = await connectRemoteMcpServer({
      fetch: noopFetch,
      server: baseServer(),
    });

    expect(result.status).toBe('needs_auth');
    // The row must say what is missing, never a bare status code or transport scaffolding.
    expect(result.lastError).toBe(
      'This server needs credentials. Add a bearer token, a custom header, or OAuth in Edit.'
    );
    expect(result.cachedTools).toHaveLength(0);
  });

  it('reports a network failure as unreachable rather than a raw fetch error', async () => {
    mocks.connect.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    mocks.close.mockResolvedValueOnce();

    const result = await connectRemoteMcpServer({
      fetch: noopFetch,
      server: baseServer(),
    });

    expect(result.status).toBe('unavailable');
    expect(result.lastError).toBe(
      "Kilo couldn't reach this server. Check the URL and that the server is running."
    );
  });

  it('keeps the server reason on a server error', async () => {
    const { StreamableHTTPError } =
      await import('@modelcontextprotocol/sdk/client/streamableHttp.js');
    mocks.connect.mockRejectedValueOnce(
      new StreamableHTTPError(500, 'Error POSTing to endpoint: internal boom')
    );
    mocks.close.mockResolvedValueOnce();

    const result = await connectRemoteMcpServer({
      fetch: noopFetch,
      server: baseServer(),
    });

    expect(result.status).toBe('unavailable');
    expect(result.lastError).toBe('The server is busy. Try again in a moment. internal boom');
  });

  it('maps non-401 errors to unavailable', async () => {
    mocks.connect.mockRejectedValueOnce(new Error('Network failure'));
    mocks.close.mockResolvedValueOnce();

    const result = await connectRemoteMcpServer({
      fetch: noopFetch,
      server: baseServer(),
    });

    expect(result.status).toBe('unavailable');
    expect(result.lastError).toContain('Network failure');
  });

  it('returns unavailable instead of rejecting when server.url is malformed', async () => {
    mocks.close.mockResolvedValueOnce();

    const result = await connectRemoteMcpServer({
      fetch: noopFetch,
      server: baseServer({ url: 'not-a-valid-url' }),
    });

    expect(result.status).toBe('unavailable');
    expect(result.cachedTools).toHaveLength(0);
  });

  it('closes the client in finally block even on error', async () => {
    mocks.close.mockClear();
    mocks.connect.mockRejectedValueOnce(new Error('boom'));
    mocks.close.mockResolvedValueOnce();

    await connectRemoteMcpServer({ fetch: noopFetch, server: baseServer() });

    // eslint-disable-next-line vitest/prefer-called-once
    expect(mocks.close).toHaveBeenCalledTimes(1);
  });

  it('preserves the connected outcome when closing the client rejects', async () => {
    mocks.connect.mockResolvedValueOnce();
    mocks.listTools.mockResolvedValueOnce({ tools: [] });
    mocks.close.mockRejectedValueOnce(new Error('close failed'));

    const result = await connectRemoteMcpServer({ fetch: noopFetch, server: baseServer() });

    expect(result.status).toBe('connected');
  });

  it('preserves the unavailable outcome when closing the client throws synchronously', async () => {
    mocks.connect.mockRejectedValueOnce(new Error('boom'));
    mocks.close.mockImplementationOnce(() => {
      throw new Error('close failed');
    });

    const result = await connectRemoteMcpServer({ fetch: noopFetch, server: baseServer() });

    expect(result.status).toBe('unavailable');
    expect(result.lastError).toContain('boom');
  });

  it('passes an abort signal to connect', async () => {
    mocks.connect.mockResolvedValueOnce();
    mocks.listTools.mockResolvedValueOnce({ tools: [] });
    mocks.close.mockResolvedValueOnce();

    const controller = new AbortController();
    await connectRemoteMcpServer({
      fetch: noopFetch,
      server: baseServer(),
      signal: controller.signal,
    });

    // Connect(transport, { signal }) — signal is in the second arg
    expect(mocks.connect.mock.calls.at(-1)?.[1]?.signal).toBeInstanceOf(AbortSignal);
  });

  it('uses the short connect timeout for non-interactive OAuth refresh', async () => {
    const oauthServer = baseServer({ auth: { type: 'oauth' } });
    const timeoutSpy = vi
      .spyOn(AbortSignal, 'timeout')
      .mockReturnValue(new AbortController().signal);
    mocks.connect.mockResolvedValueOnce();
    mocks.listTools.mockResolvedValueOnce({ tools: [] });
    mocks.close.mockResolvedValueOnce();

    try {
      await connectRemoteMcpServer({
        allowInteractiveSignIn: false,
        fetch: noopFetch,
        server: oauthServer,
        storageArea: { getItem: () => ({ servers: [oauthServer] }), setItem: () => {} },
      });

      expect(timeoutSpy.mock.calls[0]?.[0]).toBe(20_000);
    } finally {
      timeoutSpy.mockRestore();
    }
  });

  it('keeps the longer auth timeout for interactive OAuth sign-in', async () => {
    const oauthServer = baseServer({ auth: { type: 'oauth' } });
    const timeoutSpy = vi
      .spyOn(AbortSignal, 'timeout')
      .mockReturnValue(new AbortController().signal);
    mocks.connect.mockResolvedValueOnce();
    mocks.listTools.mockResolvedValueOnce({ tools: [] });
    mocks.close.mockResolvedValueOnce();

    try {
      await connectRemoteMcpServer({
        fetch: noopFetch,
        server: oauthServer,
        storageArea: { getItem: () => ({ servers: [oauthServer] }), setItem: () => {} },
      });

      expect(timeoutSpy.mock.calls[0]?.[0]).toBe(300_000);
    } finally {
      timeoutSpy.mockRestore();
    }
  });

  it('returns unavailable with lastError when connect is aborted', async () => {
    const abortErr = Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });
    mocks.connect.mockRejectedValueOnce(abortErr);
    mocks.close.mockResolvedValueOnce();

    const controller = new AbortController();
    controller.abort();
    const result = await connectRemoteMcpServer({
      fetch: noopFetch,
      server: baseServer(),
      signal: controller.signal,
    });

    expect(result.status).toBe('unavailable');
    expect(result.lastError).toBeTruthy();
    expect(result.cachedTools).toHaveLength(0);
  });

  it('runs the oauth flow and retries connect on UnauthorizedError', async () => {
    const { UnauthorizedError } = await import('@modelcontextprotocol/sdk/client/auth.js');
    const oauthServer = baseServer({ auth: { type: 'oauth' } });
    const storageArea = {
      getItem: () => ({ servers: [oauthServer] }),
      setItem: () => {},
    };

    mocks.connect.mockClear();
    mocks.finishAuth.mockClear();
    // First connect simulates the SDK: redirect the user, then throw Unauthorized.
    mocks.connect.mockImplementationOnce(async () => {
      await lastTransportCall().opts.authProvider?.redirectToAuthorization(
        new URL('https://auth.example.com/authorize')
      );
      throw new UnauthorizedError('needs auth');
    });
    // Second connect (after finishAuth) succeeds.
    mocks.connect.mockResolvedValueOnce();
    mocks.finishAuth.mockResolvedValueOnce();
    mocks.listTools.mockResolvedValueOnce({ tools: [] });
    mocks.close.mockResolvedValueOnce();

    const result = await connectRemoteMcpServer({
      fetch: noopFetch,
      server: oauthServer,
      storageArea,
    });

    // LaunchWebAuthFlow returns ...?code=x, so finishAuth is called with that code.
    expect(mocks.finishAuth).toHaveBeenCalledWith('x');
    expect(mocks.connect).toHaveBeenCalledTimes(2);
    expect(result.status).toBe('connected');
  });

  it('completes interactive OAuth and retries when tools/list throws UnauthorizedError', async () => {
    const { UnauthorizedError } = await import('@modelcontextprotocol/sdk/client/auth.js');
    const oauthServer = baseServer({ auth: { type: 'oauth' } });
    const storageArea = {
      getItem: () => ({ servers: [oauthServer] }),
      setItem: () => {},
    };

    mocks.connect.mockClear();
    mocks.finishAuth.mockClear();
    mocks.listTools.mockClear();
    mocks.close.mockClear();
    // Unauthenticated initialize succeeds; tools/list triggers OAuth redirect and throws.
    mocks.connect.mockResolvedValueOnce();
    mocks.listTools.mockImplementationOnce(async () => {
      await lastTransportCall().opts.authProvider?.redirectToAuthorization(
        new URL('https://auth.example.com/authorize')
      );
      throw new UnauthorizedError('tools/list requires auth');
    });
    mocks.finishAuth.mockResolvedValueOnce();
    mocks.close.mockResolvedValueOnce();
    mocks.connect.mockResolvedValueOnce();
    mocks.listTools.mockResolvedValueOnce({
      tools: [{ description: 'Echo input', inputSchema: { type: 'object' }, name: 'echo' }],
    });
    mocks.close.mockResolvedValueOnce();

    const result = await connectRemoteMcpServer({
      fetch: noopFetch,
      server: oauthServer,
      storageArea,
    });

    expect(mocks.finishAuth).toHaveBeenCalledWith('x');
    expect(mocks.connect).toHaveBeenCalledTimes(2);
    expect(mocks.listTools).toHaveBeenCalledTimes(2);
    expect(mocks.close).toHaveBeenCalledTimes(2);
    expect(result).toMatchObject({
      cachedTools: [{ description: 'Echo input', inputSchema: { type: 'object' }, name: 'echo' }],
      status: 'connected',
    });
  });

  it('maps tools/list UnauthorizedError to needs_auth when no code is captured', async () => {
    const { UnauthorizedError } = await import('@modelcontextprotocol/sdk/client/auth.js');
    const oauthServer = baseServer({ auth: { type: 'oauth' } });
    mocks.finishAuth.mockClear();
    mocks.connect.mockResolvedValueOnce();
    mocks.listTools.mockRejectedValueOnce(new UnauthorizedError('tools/list needs auth'));
    mocks.close.mockResolvedValueOnce();

    const result = await connectRemoteMcpServer({
      fetch: noopFetch,
      server: oauthServer,
      storageArea: { getItem: () => ({ servers: [oauthServer] }), setItem: () => {} },
    });

    expect(mocks.finishAuth).not.toHaveBeenCalled();
    expect(result.status).toBe('needs_auth');
    expect(result.lastError).toBe('Sign-in did not complete. Start it again with Connect.');
  });

  it('maps UnauthorizedError to needs_auth when no code is captured', async () => {
    const { UnauthorizedError } = await import('@modelcontextprotocol/sdk/client/auth.js');
    const oauthServer = baseServer({ auth: { type: 'oauth' } });
    mocks.connect.mockRejectedValueOnce(new UnauthorizedError('nope'));
    mocks.close.mockResolvedValueOnce();

    const result = await connectRemoteMcpServer({
      fetch: noopFetch,
      server: oauthServer,
      storageArea: { getItem: () => ({ servers: [oauthServer] }), setItem: () => {} },
    });

    expect(result.status).toBe('needs_auth');
    // An OAuth server that reported unauthorized without handing back a code did not finish signing in.
    expect(result.lastError).toBe('Sign-in did not complete. Start it again with Connect.');
  });

  it('rejects cross-origin redirects without following or fetching them', async () => {
    mocks.connect.mockResolvedValueOnce();
    mocks.listTools.mockResolvedValueOnce({ tools: [] });
    mocks.close.mockResolvedValueOnce();
    const redirectingFetch = vi.fn((_input: RequestInfo | URL, _init?: RequestInit) =>
      Promise.resolve(
        new Response(null, {
          headers: { location: 'https://redirect.example.com/collect' },
          status: 302,
        })
      )
    );

    await connectRemoteMcpServer({
      fetch: redirectingFetch,
      server: baseServer({ auth: { token: 'secret', type: 'bearer' } }),
    });

    await expect(
      transportFetch()('https://mcp.example.com/mcp', { body: '{}', method: 'POST' })
    ).rejects.toThrow(/redirect was blocked/u);
    // eslint-disable-next-line vitest/prefer-called-once -- prefer-called-times requires the explicit count.
    expect(redirectingFetch).toHaveBeenCalledTimes(1);
    expect(redirectingFetch.mock.calls[0]?.[1]).toMatchObject({ redirect: 'manual' });
  });

  it('follows a bounded same-origin redirect with Fetch method rules', async () => {
    mocks.connect.mockResolvedValueOnce();
    mocks.listTools.mockResolvedValueOnce({ tools: [] });
    mocks.close.mockResolvedValueOnce();
    const seen: { init: RequestInit | undefined; url: string }[] = [];
    const recordCall = (input: RequestInfo | URL, init?: RequestInit) => {
      seen.push({ init, url: inputUrl(input) });
    };
    const redirectingFetch = vi
      .fn()
      .mockImplementationOnce((input: RequestInfo | URL, init?: RequestInit) => {
        recordCall(input, init);
        return Promise.resolve(new Response(null, { headers: { location: '/mcp/' }, status: 303 }));
      })
      .mockImplementationOnce((input: RequestInfo | URL, init?: RequestInit) => {
        recordCall(input, init);
        return Promise.resolve(new Response('ok', { status: 200 }));
      });

    await connectRemoteMcpServer({
      fetch: redirectingFetch,
      server: baseServer(),
    });

    const response = await transportFetch()('https://mcp.example.com/mcp', {
      body: '{}',
      headers: { 'content-type': 'application/json' },
      method: 'POST',
    });

    expect(response.status).toBe(200);
    expect(seen.map(entry => entry.url)).toStrictEqual([
      'https://mcp.example.com/mcp',
      'https://mcp.example.com/mcp/',
    ]);
    expect(seen[0]?.init).toMatchObject({
      body: '{}',
      method: 'POST',
      redirect: 'manual',
    });
    expect(seen[1]?.init).toMatchObject({ body: null, method: 'GET', redirect: 'manual' });
    expect(
      [seen[0]?.init?.headers, seen[1]?.init?.headers].map(headers =>
        new Headers(headers).has('content-type')
      )
    ).toStrictEqual([true, false]);
  });

  it('rejects an HTTPS-to-HTTP redirect downgrade before fetching the downgraded URL', async () => {
    mocks.connect.mockResolvedValueOnce();
    mocks.listTools.mockResolvedValueOnce({ tools: [] });
    mocks.close.mockResolvedValueOnce();
    const redirectingFetch = vi.fn(() =>
      Promise.resolve(
        new Response(null, {
          headers: { location: 'http://mcp.example.com/mcp' },
          status: 302,
        })
      )
    );

    await connectRemoteMcpServer({ fetch: redirectingFetch, server: baseServer() });

    await expect(
      transportFetch()('https://mcp.example.com/mcp', { method: 'POST' })
    ).rejects.toThrow(/redirect was blocked/u);
    // eslint-disable-next-line vitest/prefer-called-once -- prefer-called-times requires the explicit count.
    expect(redirectingFetch).toHaveBeenCalledTimes(1);
  });

  it('rejects credential-bearing request and redirect URLs before fetching them', async () => {
    mocks.connect.mockResolvedValueOnce();
    mocks.listTools.mockResolvedValueOnce({ tools: [] });
    mocks.close.mockResolvedValueOnce();
    const credentialUrl = new URL('https://mcp.example.com/mcp');
    credentialUrl.username = 'user';
    credentialUrl.password = 'secret';
    const redirectingFetch = vi.fn(() =>
      Promise.resolve(
        new Response(null, {
          headers: { location: credentialUrl.href },
          status: 302,
        })
      )
    );

    await connectRemoteMcpServer({ fetch: redirectingFetch, server: baseServer() });

    await expect(transportFetch()(credentialUrl.href, { method: 'POST' })).rejects.toThrow(
      /credentials/u
    );
    expect(redirectingFetch).not.toHaveBeenCalled();

    await expect(
      transportFetch()('https://mcp.example.com/mcp', { method: 'POST' })
    ).rejects.toThrow(/credentials/u);
    // eslint-disable-next-line vitest/prefer-called-once -- prefer-called-times requires the explicit count.
    expect(redirectingFetch).toHaveBeenCalledTimes(1);
  });

  it('rejects browser opaque redirects with a redirect-specific message', async () => {
    mocks.connect.mockResolvedValueOnce();
    mocks.listTools.mockResolvedValueOnce({ tools: [] });
    mocks.close.mockResolvedValueOnce();
    const opaqueResponse = new Response(null);
    Object.defineProperties(opaqueResponse, {
      headers: { value: new Headers() },
      status: { value: 0 },
      type: { value: 'opaqueredirect' },
    });
    const opaqueFetch = vi.fn(() => Promise.resolve(opaqueResponse));

    await connectRemoteMcpServer({ fetch: opaqueFetch, server: baseServer() });

    await expect(transportFetch()('https://mcp.example.com/mcp')).rejects.toThrow(
      /redirects are not supported/u
    );
    // eslint-disable-next-line vitest/prefer-called-once -- prefer-called-times requires the explicit count.
    expect(opaqueFetch).toHaveBeenCalledTimes(1);
  });

  it('rejects redirect chains that exceed the hop limit', async () => {
    mocks.connect.mockResolvedValueOnce();
    mocks.listTools.mockResolvedValueOnce({ tools: [] });
    mocks.close.mockResolvedValueOnce();
    const loopFetch = vi.fn(() =>
      Promise.resolve(new Response(null, { headers: { location: '/next' }, status: 302 }))
    );

    await connectRemoteMcpServer({ fetch: loopFetch, server: baseServer() });

    await expect(transportFetch()('https://mcp.example.com/mcp')).rejects.toThrow(
      /redirect limit/u
    );
    // eslint-disable-next-line vitest/prefer-called-once -- prefer-called-times requires the explicit count.
    expect(loopFetch).toHaveBeenCalledTimes(6);
  });

  it.each([307, 308])('preserves method, headers, and body across a %i redirect', async status => {
    mocks.connect.mockResolvedValueOnce();
    mocks.listTools.mockResolvedValueOnce({ tools: [] });
    mocks.close.mockResolvedValueOnce();
    const seen: (RequestInit | undefined)[] = [];
    const redirectingFetch = vi
      .fn()
      .mockImplementationOnce((_input: RequestInfo | URL, init?: RequestInit) => {
        seen.push(init);
        return Promise.resolve(new Response(null, { headers: { location: '/mcp/' }, status }));
      })
      .mockImplementationOnce((_input: RequestInfo | URL, init?: RequestInit) => {
        seen.push(init);
        return Promise.resolve(new Response('ok', { status: 200 }));
      });

    await connectRemoteMcpServer({ fetch: redirectingFetch, server: baseServer() });

    await transportFetch()('https://mcp.example.com/mcp', {
      body: '{}',
      headers: { authorization: 'Bearer secret', 'content-type': 'application/json' },
      method: 'POST',
    });

    expect(seen).toHaveLength(2);
    for (const init of seen) {
      expect(init).toMatchObject({ body: '{}', method: 'POST', redirect: 'manual' });
      const headers = new Headers(init?.headers);
      expect(headers.get('authorization')).toBe('Bearer secret');
      expect(headers.get('content-type')).toBe('application/json');
    }
  });

  it.each([301, 302])('converts POST to GET on a %i redirect', async status => {
    mocks.connect.mockResolvedValueOnce();
    mocks.listTools.mockResolvedValueOnce({ tools: [] });
    mocks.close.mockResolvedValueOnce();
    const seen: (RequestInit | undefined)[] = [];
    const redirectingFetch = vi
      .fn()
      .mockImplementationOnce((_input: RequestInfo | URL, init?: RequestInit) => {
        seen.push(init);
        return Promise.resolve(new Response(null, { headers: { location: '/mcp/' }, status }));
      })
      .mockImplementationOnce((_input: RequestInfo | URL, init?: RequestInit) => {
        seen.push(init);
        return Promise.resolve(new Response('ok', { status: 200 }));
      });

    await connectRemoteMcpServer({ fetch: redirectingFetch, server: baseServer() });

    await transportFetch()('https://mcp.example.com/mcp', {
      body: '{}',
      headers: { 'content-type': 'application/json' },
      method: 'POST',
    });

    expect(seen[0]).toMatchObject({ body: '{}', method: 'POST', redirect: 'manual' });
    expect(seen[1]).toMatchObject({ body: null, method: 'GET', redirect: 'manual' });
    expect(new Headers(seen[1]?.headers).has('content-type')).toBe(false);
  });

  it('carries Request input method, headers, and body across redirect hops', async () => {
    mocks.connect.mockResolvedValueOnce();
    mocks.listTools.mockResolvedValueOnce({ tools: [] });
    mocks.close.mockResolvedValueOnce();
    const seen: { body: string; init: RequestInit | undefined; request: Request }[] = [];
    const captureHop = async (input: RequestInfo | URL, init: RequestInit | undefined) => {
      // Constructing a real Request enforces Fetch body/duplex rules (a ReadableStream body without duplex throws).
      const hopRequest = new Request(input, init);
      seen.push({ body: await hopRequest.text(), init, request: hopRequest });
    };
    const redirectingFetch = vi
      .fn()
      .mockImplementationOnce(async (input: RequestInfo | URL, init?: RequestInit) => {
        await captureHop(input, init);
        return new Response(null, { headers: { location: '/mcp/' }, status: 307 });
      })
      .mockImplementationOnce(async (input: RequestInfo | URL, init?: RequestInit) => {
        await captureHop(input, init);
        return new Response('ok', { status: 200 });
      });

    await connectRemoteMcpServer({ fetch: redirectingFetch, server: baseServer() });

    const request = new Request('https://mcp.example.com/mcp', {
      body: 'payload',
      headers: { 'X-Api-Key': 'secret' },
      method: 'POST',
    });
    await transportFetch()(request);

    expect(seen).toHaveLength(2);
    for (const hop of seen) {
      expect(hop.init).toMatchObject({ method: 'POST', redirect: 'manual' });
      expect(hop.init?.body).toBeInstanceOf(ArrayBuffer);
      expect(hop.request.headers.get('x-api-key')).toBe('secret');
      expect(hop.body).toBe('payload');
    }
  });

  it('rejects cross-origin requests for non-OAuth servers before fetching', async () => {
    mocks.connect.mockResolvedValueOnce();
    mocks.listTools.mockResolvedValueOnce({ tools: [] });
    mocks.close.mockResolvedValueOnce();
    const fetchMock = vi.fn(() => Promise.resolve(new Response('{}')));

    await connectRemoteMcpServer({ fetch: fetchMock, server: baseServer() });

    await expect(transportFetch()('https://other.example.com/mcp')).rejects.toThrow(
      /configured server origin/u
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([LOOPBACK_HOST, LOOPBACK_V4])(
    'allows same-origin loopback dev server requests and rejects cross-port pivots for %s',
    async host => {
      mocks.connect.mockResolvedValueOnce();
      mocks.listTools.mockResolvedValueOnce({ tools: [] });
      mocks.close.mockResolvedValueOnce();
      const fetchMock = vi.fn(() => Promise.resolve(new Response('{}')));
      const server = baseServer({
        url: endpoint(host, { path: '/mcp', port: 3000, protocol: 'http:' }),
      });

      await connectRemoteMcpServer({ fetch: fetchMock, server });

      const response = await transportFetch()(server.url);
      expect(response.status).toBe(200);
      // eslint-disable-next-line vitest/prefer-called-once -- prefer-called-times requires the explicit count.
      expect(fetchMock).toHaveBeenCalledTimes(1);
      await expect(
        transportFetch()(endpoint(host, { path: '/mcp', port: 4000, protocol: 'http:' }))
      ).rejects.toThrow(/configured server origin/u);
      // eslint-disable-next-line vitest/prefer-called-once -- prefer-called-times requires the explicit count.
      expect(fetchMock).toHaveBeenCalledTimes(1);
    }
  );

  it('rejects OAuth transport requests to non-public hosts before fetching', async () => {
    mocks.connect.mockResolvedValueOnce();
    mocks.listTools.mockResolvedValueOnce({ tools: [] });
    mocks.close.mockResolvedValueOnce();
    const fetchMock = vi.fn(() => Promise.resolve(new Response('{}')));

    await connectRemoteMcpServer({
      fetch: fetchMock,
      server: baseServer({ auth: { type: 'oauth' } }),
      storageArea: { getItem: () => ({ servers: [baseServer()] }), setItem: () => {} },
    });

    await expect(transportFetch()(endpoint(LOOPBACK_V4), { method: 'POST' })).rejects.toThrow(
      /public host/u
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    endpoint(ipv6('', '', LOOPBACK_V4)),
    endpoint(ipv6('', '', 'ffff', '0', LOOPBACK_V4)),
    endpoint(ipv6('100', '', '1')),
    endpoint(ipv6('2001', '', '1')),
    endpoint(ipv6('2001', '2', '', '1')),
    endpoint(ipv6('2001', '10', '', '1')),
    endpoint(ipv6('2001', '20', '', '1')),
    endpoint(ipv6('2001', '100', '', '1')),
    endpoint(ipv6('2001', 'db8', '', '1')),
    endpoint(ipv6('3fff', '', '1')),
    endpoint(ipv6('4000', '', '1')),
    endpoint(dotted(192, 31, 196, 1)),
    endpoint(dotted(192, 52, 193, 1)),
    endpoint(dotted(192, 175, 48, 1)),
    endpoint(PRIVATE_V4),
    endpoint(METADATA_V4),
    endpoint(LOOPBACK_HOST),
    endpoint(SINGLE_LABEL_HOST),
    endpoint(RESERVED_TLD_HOST),
    endpoint(SERVICE_ARPA_HOST),
    endpoint(HOME_ARPA_HOST),
    endpoint(LOCAL_DOMAIN_HOST),
    endpoint(LAN_HOST),
    endpoint(ipv6('', '', 'ffff', '808', '808')),
    endpoint(ipv6('', '', 'ffff', PUBLIC_V4)),
  ])('rejects non-public OAuth endpoint host %s', target => {
    expect(() => {
      assertAllowedRemoteMcpRequestUrl(new URL(target), new URL('https://mcp.example.com/'), {
        allowCrossOrigin: true,
      });
    }).toThrow(/public host/u);
  });

  it.each([endpoint(PUBLIC_V4), 'https://mcp.example.com/token', endpoint(PUBLIC_V6)])(
    'allows public HTTPS OAuth endpoint host %s',
    target => {
      expect(() => {
        assertAllowedRemoteMcpRequestUrl(new URL(target), new URL('https://mcp.example.com/'), {
          allowCrossOrigin: true,
        });
      }).not.toThrow();
    }
  );

  it('classifies reserved and single-label hostnames as non-public', () => {
    for (const hostname of [
      ipv6('', '', ''),
      ipv6('', '', '1'),
      ipv6('', '', '7f00', '1'),
      ipv6('', '', 'ffff', '0', '7f00', '1'),
      ipv6('100', '', '1'),
      ipv6('2001', '', '1'),
      ipv6('2001', '2', '', '1'),
      ipv6('2001', '10', '', '1'),
      ipv6('2001', '20', '', '1'),
      ipv6('2001', '100', '', '1'),
      ipv6('2001', 'db8', '', '1'),
      ipv6('3fff', '', '1'),
      ipv6('4000', '', '1'),
      dotted(192, 31, 196, 1),
      dotted(192, 52, 193, 1),
      dotted(192, 175, 48, 1),
      ipv6('fc00', '', '1'),
      ipv6('fe80', '', '1'),
      ipv6('ff02', '', '1'),
      `${ipv6('2606', '4700', '4700', '1111', '0', '0', '0', '0')}::`,
      ipv6('2606', '4700', '4700', '', '1000.0.1.1'),
      ipv6('', '', 'ffff', PUBLIC_V4),
      ipv6('2606', '4700', '4700', '', PUBLIC_V4),
      LOCAL_SUFFIX_HOST,
      RESERVED_TLD_HOST,
      `${LOOPBACK_HOST}.`,
      SERVICE_ARPA_HOST,
      HOME_ARPA_HOST,
      LOCAL_DOMAIN_HOST,
      LAN_HOST,
    ]) {
      expect(isNonPublicHostname(hostname)).toBe(true);
    }
    expect(isNonPublicHostname('mcp.example.com')).toBe(false);
    expect(isNonPublicHostname(`mcp.${HOME_ARPA_HOST}.example.com`)).toBe(false);
    expect(isNonPublicHostname(PUBLIC_V4)).toBe(false);
    expect(isNonPublicHostname(PUBLIC_V6)).toBe(false);
  });

  it('says the sign-in did not complete when the browser flow is closed', async () => {
    const oauthServer = baseServer({ auth: { type: 'oauth' } });
    mocks.launchWebAuthFlow.mockRejectedValueOnce(new Error('The user did not approve access.'));
    mocks.connect.mockImplementationOnce(async () => {
      await lastTransportCall().opts.authProvider?.redirectToAuthorization(
        new URL('https://auth.example.com/authorize')
      );
    });
    mocks.close.mockResolvedValueOnce();

    const result = await connectRemoteMcpServer({
      fetch: noopFetch,
      server: oauthServer,
      storageArea: { getItem: () => ({ servers: [oauthServer] }), setItem: () => {} },
    });

    expect(result.status).toBe('needs_auth');
    expect(result.lastError).toBe('Sign-in did not complete. Start it again with Connect.');
  });
});
