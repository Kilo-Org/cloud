/* eslint-disable max-classes-per-file, max-lines, promise/avoid-new, vitest/max-expects, vitest/no-conditional-in-test, vitest/no-hooks, vitest/prefer-called-times, vitest/prefer-mock-return-shorthand -- deferred-promise fixtures, branch coverage of merge states, and shared setup need these patterns */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { accountStoreKey, scopedStoreKey, setAccountScope } from '../../src/shared/account-scope';
import type { RemoteMcpServer, RemoteMcpStore } from '../../src/shared/remote-mcp';
import {
  loadRemoteMcpStore,
  REMOTE_MCP_STORAGE_KEY,
  REMOTE_MCP_TOOLS_STORAGE_KEY,
  updateRemoteMcpOAuthState,
  updateRemoteMcpStore,
  upsertRemoteMcpServer,
} from '../../src/shared/remote-mcp-storage';
import type { RemoteMcpStorageArea } from '../../src/shared/remote-mcp-storage';

interface OAuthProviderStub {
  redirectToAuthorization?(url: URL): Promise<void>;
  saveTokens?(tokens: unknown): Promise<void>;
}

interface TransportOpts {
  authProvider?: OAuthProviderStub;
  fetch?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
}

const mocks = vi.hoisted(() => {
  const connect =
    vi.fn<
      (
        transport: { opts: TransportOpts; url: URL },
        opts: { signal?: AbortSignal }
      ) => Promise<void>
    >();
  const listTools = vi.fn<() => Promise<{ tools: unknown[] }>>();
  const close = vi.fn<() => Promise<void>>();
  const launchWebAuthFlow = vi.fn<() => Promise<string | undefined>>();
  return { close, connect, launchWebAuthFlow, listTools };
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
    readonly opts: TransportOpts;
    readonly url: URL;
    constructor(url: URL, opts: TransportOpts = {}) {
      this.url = url;
      this.opts = opts;
    }
  }
  return { StreamableHTTPClientTransport, StreamableHTTPError };
});

// eslint-disable-next-line import/first
import {
  REMOTE_MCP_MOUNT_REFRESH_CONCURRENCY,
  REMOTE_MCP_MOUNT_REFRESH_TTL_MS,
  callRemoteMcpTool,
  clearRemoteMcpSessionPool,
  connectAndPersistRemoteMcpServer,
  isRemoteMcpServerFresh,
  refreshRemoteMcpServersOnMount,
} from './remote-mcp-client';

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
  url: 'https://mcp.example.com/mcp',
  ...overrides,
});

const createStorage = (
  servers: readonly RemoteMcpServer[],
  extraScopedAccounts: readonly string[] = []
): RemoteMcpStorageArea & {
  readonly serverReads: number;
  readonly writes: string[];
} => {
  const values = new Map<string, unknown>();
  const seed = (serverKey: `local:${string}`, toolsKey: `local:${string}`) => {
    values.set(serverKey, { servers });
    values.set(toolsKey, { tools: {} });
  };
  seed(scopedStoreKey(REMOTE_MCP_STORAGE_KEY), scopedStoreKey(REMOTE_MCP_TOOLS_STORAGE_KEY));
  for (const account of extraScopedAccounts) {
    seed(
      accountStoreKey(REMOTE_MCP_STORAGE_KEY, account),
      accountStoreKey(REMOTE_MCP_TOOLS_STORAGE_KEY, account)
    );
  }
  const writes: string[] = [];
  let serverReads = 0;
  return {
    getItem: key => {
      if (key === REMOTE_MCP_STORAGE_KEY) {
        serverReads += 1;
      }
      return values.get(key);
    },
    get serverReads() {
      return serverReads;
    },
    setItem: (key, value) => {
      writes.push(key);
      values.set(key, value);
    },
    writes,
  };
};

const freshTimestamp = () => new Date(Date.now() - 1000).toISOString();
const staleTimestamp = () => new Date(Date.now() - 10 * 60_000).toISOString();

const succeedingOutcome = () => {
  mocks.connect.mockResolvedValue();
  mocks.listTools.mockResolvedValue({ tools: [] });
  mocks.close.mockResolvedValue();
};

/** Moves a stored server to another URL, the way a settings edit does while a connect is in flight. */
const moveServer = async (storage: RemoteMcpStorageArea, serverId: string): Promise<void> => {
  await updateRemoteMcpStore(storage, store => {
    const current = store.servers.find(server => server.id === serverId);
    if (current === undefined) {
      return { result: undefined, store };
    }
    return {
      result: undefined,
      store: upsertRemoteMcpServer(store, {
        ...current,
        auth: { type: 'oauth' },
        url: 'https://moved.example.com/mcp',
      }),
    };
  });
};

describe('remote MCP connects against a server reconfigured mid-connect', () => {
  const oauthServer = baseServer({
    auth: { type: 'oauth' },
    id: 'oauth',
    url: 'https://oauth.example.com/mcp',
  });

  it('keeps an interactive connect from writing credentials or results to the new URL', async () => {
    const storage = createStorage([oauthServer]);
    mocks.connect.mockImplementation(async transport => {
      await moveServer(storage, oauthServer.id);
      await transport.opts.authProvider?.saveTokens?.({
        access_token: 'stale-token',
        token_type: 'Bearer',
      });
    });
    mocks.listTools.mockResolvedValue({
      tools: [{ inputSchema: { type: 'object' }, name: 'old_server_tool' }],
    });
    mocks.close.mockResolvedValue();

    const servers = await connectAndPersistRemoteMcpServer({
      fetch: noopFetch,
      server: oauthServer,
      storageArea: storage,
    });

    const loaded = await loadRemoteMcpStore(storage);
    const [saved] = loaded.servers;
    expect(saved?.url).toBe('https://moved.example.com/mcp');
    expect(saved?.auth).toStrictEqual({ type: 'oauth' });
    expect(saved?.cachedTools).toStrictEqual([]);
    expect(saved?.status).not.toBe('connected');
    expect(servers?.map(server => server.url)).toStrictEqual(['https://moved.example.com/mcp']);
  });

  it('keeps a tool call from writing credentials to the new URL', async () => {
    clearRemoteMcpSessionPool();
    const storage = createStorage([oauthServer]);
    mocks.connect.mockImplementation(async transport => {
      await moveServer(storage, oauthServer.id);
      await transport.opts.authProvider?.saveTokens?.({
        access_token: 'stale-token',
        token_type: 'Bearer',
      });
      throw new Error('connection refused');
    });
    mocks.close.mockResolvedValue();

    await callRemoteMcpTool({
      arguments: {},
      fetch: noopFetch,
      route: {
        gatewayToolName: 'mcp_test-server_read',
        remoteToolName: 'read',
        serverId: oauthServer.id,
        serverName: oauthServer.displayName,
      },
      server: oauthServer,
      storageArea: storage,
    });

    const loaded = await loadRemoteMcpStore(storage);
    expect(loaded.servers[0]?.url).toBe('https://moved.example.com/mcp');
    expect(loaded.servers[0]?.auth).toStrictEqual({ type: 'oauth' });
  });
});

describe('remote MCP mount refresh freshness', () => {
  it('treats only recently connected enabled servers as fresh', () => {
    const now = Date.parse('2026-01-01T12:00:00.000Z');
    const fresh = {
      ...baseServer(),
      lastConnectedAt: new Date(now).toISOString(),
      status: 'connected' as const,
    };

    expect(isRemoteMcpServerFresh(fresh, now)).toBe(true);
    expect(
      isRemoteMcpServerFresh(
        {
          ...fresh,
          lastConnectedAt: new Date(now - REMOTE_MCP_MOUNT_REFRESH_TTL_MS + 1).toISOString(),
        },
        now
      )
    ).toBe(true);
    expect(
      isRemoteMcpServerFresh(
        {
          ...fresh,
          lastConnectedAt: new Date(now - REMOTE_MCP_MOUNT_REFRESH_TTL_MS).toISOString(),
        },
        now
      )
    ).toBe(false);
    expect(
      isRemoteMcpServerFresh({ ...fresh, lastConnectedAt: new Date(now + 1).toISOString() }, now)
    ).toBe(false);
    expect(isRemoteMcpServerFresh({ ...fresh, lastConnectedAt: 'not-a-date' }, now)).toBe(false);
    expect(isRemoteMcpServerFresh({ ...fresh, lastConnectedAt: undefined }, now)).toBe(false);
    for (const status of ['untested', 'needs_auth', 'unavailable'] as const) {
      expect(isRemoteMcpServerFresh({ ...fresh, status }, now)).toBe(false);
    }
  });

  it('performs no connects or storage writes when every enabled server is fresh', async () => {
    const storage = createStorage([
      baseServer({ id: 'fresh-1', lastConnectedAt: freshTimestamp(), status: 'connected' }),
      baseServer({
        enabled: false,
        id: 'disabled-stale',
        lastConnectedAt: staleTimestamp(),
        url: 'https://disabled.example.com/mcp',
      }),
    ]);

    const result = await refreshRemoteMcpServersOnMount({
      fetch: noopFetch,
      servers: [
        baseServer({ id: 'fresh-1', lastConnectedAt: freshTimestamp(), status: 'connected' }),
        baseServer({
          enabled: false,
          id: 'disabled-stale',
          lastConnectedAt: staleTimestamp(),
          url: 'https://disabled.example.com/mcp',
        }),
      ],
      storageArea: storage,
    });

    expect(result).toBeUndefined();
    expect(mocks.connect).not.toHaveBeenCalled();
    expect(storage.writes).toStrictEqual([]);
  });

  it('refreshes stale and non-connected servers only', async () => {
    succeedingOutcome();
    const servers = [
      baseServer({ id: 'fresh', lastConnectedAt: freshTimestamp(), status: 'connected' }),
      baseServer({
        id: 'stale',
        lastConnectedAt: staleTimestamp(),
        status: 'connected',
        url: 'https://stale.example.com/mcp',
      }),
      baseServer({
        id: 'untested',
        lastConnectedAt: freshTimestamp(),
        status: 'untested',
        url: 'https://untested.example.com/mcp',
      }),
      baseServer({
        id: 'needs-auth',
        lastConnectedAt: freshTimestamp(),
        status: 'needs_auth',
        url: 'https://auth.example.com/mcp',
      }),
      baseServer({
        id: 'unavailable',
        lastConnectedAt: freshTimestamp(),
        status: 'unavailable',
        url: 'https://down.example.com/mcp',
      }),
      baseServer({
        enabled: false,
        id: 'disabled',
        lastConnectedAt: staleTimestamp(),
        status: 'connected',
        url: 'https://disabled.example.com/mcp',
      }),
    ];
    const storage = createStorage(servers);

    await refreshRemoteMcpServersOnMount({
      fetch: noopFetch,
      servers,
      storageArea: storage,
    });

    const connectedUrls = mocks.connect.mock.calls
      .map(([transport]) => transport.url.href)
      .toSorted();
    expect(connectedUrls).toStrictEqual(
      [
        'https://auth.example.com/mcp',
        'https://down.example.com/mcp',
        'https://stale.example.com/mcp',
        'https://untested.example.com/mcp',
      ].toSorted()
    );
  });
});

describe('remote MCP mount refresh batching', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setAccountScope(null);
  });

  it('uses plain fetch, bounds concurrency, and writes once for all outcomes', async () => {
    const servers = Array.from({ length: 5 }, (_unused, index) =>
      baseServer({
        id: `srv-${index}`,
        lastConnectedAt: staleTimestamp(),
        status: 'connected',
        url: `https://mcp-${index}.example.com/mcp`,
      })
    );
    const storage = createStorage(servers);
    const pending: (() => void)[] = [];
    mocks.connect.mockImplementation(
      () =>
        new Promise<void>(resolve => {
          pending.push(resolve);
        })
    );
    mocks.listTools.mockResolvedValue({ tools: [] });
    mocks.close.mockResolvedValue();

    const refresh = refreshRemoteMcpServersOnMount({
      fetch: noopFetch,
      servers,
      storageArea: storage,
    });

    await vi.waitFor(() => {
      expect(mocks.connect).toHaveBeenCalledTimes(REMOTE_MCP_MOUNT_REFRESH_CONCURRENCY);
    });
    pending.splice(0).forEach(resolve => {
      resolve();
    });
    await vi.waitFor(() => {
      expect(mocks.connect).toHaveBeenCalledTimes(5);
    });
    pending.splice(0).forEach(resolve => {
      resolve();
    });
    const result = await refresh;

    expect(result).toHaveLength(5);
    expect(storage.serverReads).toBe(1);
    expect(storage.writes.filter(key => key === REMOTE_MCP_STORAGE_KEY)).toHaveLength(1);
    const transports = vi.mocked(mocks.connect).mock.calls.map(([transport]) => transport);
    expect(new Set(transports.map(transport => transport.url.href)).size).toBe(5);
    expect(
      transports.every(
        transport =>
          typeof transport.opts.fetch === 'function' && transport.opts.fetch !== noopFetch
      )
    ).toBe(true);
  });

  it('merges onto latest records, preserving OAuth tokens and edits while skipping changed servers', async () => {
    const oauthServer = baseServer({
      auth: { type: 'oauth' },
      displayName: 'OAuth Server',
      id: 'oauth',
      lastConnectedAt: staleTimestamp(),
      status: 'connected',
      url: 'https://oauth.example.com/mcp',
    });
    const reconfigured = baseServer({
      auth: { token: 'original', type: 'bearer' },
      id: 'reconfigured',
      lastConnectedAt: staleTimestamp(),
      status: 'connected',
      url: 'https://reconfigured.example.com/mcp',
    });
    const deleted = baseServer({
      id: 'deleted',
      lastConnectedAt: staleTimestamp(),
      status: 'connected',
      url: 'https://deleted.example.com/mcp',
    });
    const storage = createStorage([oauthServer, reconfigured, deleted]);
    let mutated = false;
    mocks.connect.mockResolvedValue();
    mocks.close.mockResolvedValue();
    mocks.listTools.mockImplementation(async () => {
      if (!mutated) {
        mutated = true;
        await updateRemoteMcpStore(storage, store => {
          const remaining = {
            servers: store.servers.filter(server => server.id !== 'deleted'),
          };
          return {
            result: undefined,
            store: remaining.servers.reduce<RemoteMcpStore>(
              (next, server) =>
                upsertRemoteMcpServer(
                  next,
                  server.id === 'oauth'
                    ? { ...server, displayName: 'User Renamed' }
                    : { ...server, url: 'https://moved.example.com/mcp' }
                ),
              remaining
            ),
          };
        });
        await updateRemoteMcpOAuthState(storage, 'oauth', {
          tokens: { access_token: 'fresh-token', token_type: 'Bearer' },
        });
      }
      return { tools: [] };
    });

    const result = await refreshRemoteMcpServersOnMount({
      fetch: noopFetch,
      servers: [oauthServer, reconfigured, deleted],
      storageArea: storage,
    });

    expect(result?.map(server => server.id)).toStrictEqual(['oauth', 'reconfigured']);
    const oauth = result?.find(server => server.id === 'oauth');
    expect(oauth?.displayName).toBe('User Renamed');
    expect(oauth?.status).toBe('connected');
    expect(oauth?.auth).toMatchObject({
      oauth: { tokens: { access_token: 'fresh-token', token_type: 'Bearer' } },
      type: 'oauth',
    });
    const moved = result?.find(server => server.id === 'reconfigured');
    expect(moved?.url).toBe('https://moved.example.com/mcp');
    expect(moved?.status).toBe('untested');
  });

  it('drops aborted in-flight results without writing storage', async () => {
    const storage = createStorage([
      baseServer({
        id: 'slow',
        lastConnectedAt: staleTimestamp(),
        status: 'connected',
      }),
    ]);
    mocks.connect.mockImplementation(
      (_transport, opts) =>
        new Promise<void>((_resolve, reject) => {
          const abort = () => {
            reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
          };
          if (opts.signal?.aborted === true) {
            abort();
            return;
          }
          opts.signal?.addEventListener('abort', abort, { once: true });
        })
    );
    mocks.close.mockResolvedValue();
    const controller = new AbortController();

    const refresh = refreshRemoteMcpServersOnMount({
      fetch: noopFetch,
      servers: [baseServer({ id: 'slow', lastConnectedAt: staleTimestamp(), status: 'connected' })],
      signal: controller.signal,
      storageArea: storage,
    });
    await vi.waitFor(() => {
      expect(mocks.connect).toHaveBeenCalledOnce();
    });
    controller.abort();

    await expect(refresh).resolves.toBeUndefined();
    expect(storage.writes).toStrictEqual([]);
  });

  it('drops results when the account scope changes mid-refresh', async () => {
    setAccountScope('account-a');
    const server = baseServer({
      id: 'srv-1',
      lastConnectedAt: staleTimestamp(),
      status: 'connected',
    });
    const storage = createStorage([server], ['account-b']);
    // eslint-disable-next-line init-declarations -- assigned inside the deferred connect promise
    let resolveConnect: (() => void) | undefined;
    mocks.connect.mockImplementation(
      () =>
        new Promise<void>(resolve => {
          resolveConnect = resolve;
        })
    );
    mocks.listTools.mockResolvedValue({ tools: [] });
    mocks.close.mockResolvedValue();

    const refresh = refreshRemoteMcpServersOnMount({
      fetch: noopFetch,
      servers: [server],
      storageArea: storage,
    });
    await vi.waitFor(() => {
      expect(resolveConnect).toBeDefined();
    });
    setAccountScope('account-b');
    resolveConnect?.();

    await expect(refresh).resolves.toBeUndefined();
    expect(storage.writes).toStrictEqual([]);
    setAccountScope(null);
  });

  it('drops mid-connect OAuth writes when the account scope changes', async () => {
    setAccountScope('account-a');
    const oauthServer = baseServer({
      auth: { type: 'oauth' },
      id: 'oauth',
      lastConnectedAt: staleTimestamp(),
      status: 'connected',
      url: 'https://oauth.example.com/mcp',
    });
    const storage = createStorage([oauthServer], ['account-b']);
    // eslint-disable-next-line init-declarations -- assigned inside the deferred connect promise
    let resolveConnect: (() => void) | undefined;
    mocks.connect.mockImplementation(async transport => {
      await new Promise<void>(resolve => {
        resolveConnect = resolve;
      });
      await transport.opts.authProvider?.saveTokens?.({
        access_token: 'stale-token',
        token_type: 'Bearer',
      });
    });
    mocks.listTools.mockResolvedValue({ tools: [] });
    mocks.close.mockResolvedValue();

    const refresh = refreshRemoteMcpServersOnMount({
      fetch: noopFetch,
      servers: [oauthServer],
      storageArea: storage,
    });
    await vi.waitFor(() => {
      expect(resolveConnect).toBeDefined();
    });
    setAccountScope('account-b');
    resolveConnect?.();

    await expect(refresh).resolves.toBeUndefined();
    expect(storage.writes).toStrictEqual([]);
    const accountBStore = await loadRemoteMcpStore(storage);
    expect(accountBStore.servers.find(server => server.id === oauthServer.id)?.auth).toStrictEqual({
      type: 'oauth',
    });
    setAccountScope(null);
  });

  it('does not start interactive OAuth sign-in during mount refresh', async () => {
    const { UnauthorizedError } = await import('@modelcontextprotocol/sdk/client/auth.js');
    const oauthServer = baseServer({
      auth: { type: 'oauth' },
      id: 'oauth',
      lastConnectedAt: staleTimestamp(),
      status: 'needs_auth',
      url: 'https://oauth.example.com/mcp',
    });
    const storage = createStorage([oauthServer]);
    mocks.connect.mockImplementation(async transport => {
      await transport.opts.authProvider?.redirectToAuthorization?.(
        new URL('https://auth.example.com/authorize')
      );
      throw new UnauthorizedError('needs auth');
    });
    mocks.close.mockResolvedValue();

    const result = await refreshRemoteMcpServersOnMount({
      fetch: noopFetch,
      servers: [oauthServer],
      storageArea: storage,
    });

    expect(mocks.launchWebAuthFlow).not.toHaveBeenCalled();
    expect(result?.find(server => server.id === 'oauth')?.status).toBe('needs_auth');
  });

  it('ignores mid-connect OAuth writes after the server URL changes', async () => {
    const oauthServer = baseServer({
      auth: { type: 'oauth' },
      id: 'oauth',
      lastConnectedAt: staleTimestamp(),
      status: 'connected',
      url: 'https://oauth.example.com/mcp',
    });
    const storage = createStorage([oauthServer]);
    mocks.connect.mockImplementation(async transport => {
      await updateRemoteMcpStore(storage, store => {
        const current = store.servers.find(server => server.id === oauthServer.id);
        if (current === undefined) {
          return { result: undefined, store };
        }
        return {
          result: undefined,
          store: upsertRemoteMcpServer(store, {
            ...current,
            auth: { type: 'oauth' },
            url: 'https://moved.example.com/mcp',
          }),
        };
      });
      await transport.opts.authProvider?.saveTokens?.({
        access_token: 'stale-token',
        token_type: 'Bearer',
      });
    });
    mocks.listTools.mockResolvedValue({ tools: [] });
    mocks.close.mockResolvedValue();

    const result = await refreshRemoteMcpServersOnMount({
      fetch: noopFetch,
      servers: [oauthServer],
      storageArea: storage,
    });

    expect(result).toBeUndefined();
    const loaded = await loadRemoteMcpStore(storage);
    const saved = loaded.servers.find(server => server.id === oauthServer.id);
    expect(saved?.url).toBe('https://moved.example.com/mcp');
    expect(saved?.auth).toStrictEqual({ type: 'oauth' });
  });

  it('ignores mid-connect OAuth writes after auth switches away from OAuth', async () => {
    const oauthServer = baseServer({
      auth: { type: 'oauth' },
      id: 'oauth',
      lastConnectedAt: staleTimestamp(),
      status: 'connected',
      url: 'https://oauth.example.com/mcp',
    });
    const storage = createStorage([oauthServer]);
    mocks.connect.mockImplementation(async transport => {
      await updateRemoteMcpStore(storage, store => {
        const current = store.servers.find(server => server.id === oauthServer.id);
        if (current === undefined) {
          return { result: undefined, store };
        }
        return {
          result: undefined,
          store: upsertRemoteMcpServer(store, {
            ...current,
            auth: { token: 'user-token', type: 'bearer' },
          }),
        };
      });
      await transport.opts.authProvider?.saveTokens?.({
        access_token: 'stale-token',
        token_type: 'Bearer',
      });
    });
    mocks.listTools.mockResolvedValue({ tools: [] });
    mocks.close.mockResolvedValue();

    const result = await refreshRemoteMcpServersOnMount({
      fetch: noopFetch,
      servers: [oauthServer],
      storageArea: storage,
    });

    expect(result).toBeUndefined();
    const loaded = await loadRemoteMcpStore(storage);
    const saved = loaded.servers.find(server => server.id === oauthServer.id);
    expect(saved?.auth).toStrictEqual({ token: 'user-token', type: 'bearer' });
  });

  it('exposes a completed server to the panel while another remains pending and starts queued work', async () => {
    const slow = baseServer({
      id: 'slow',
      lastConnectedAt: staleTimestamp(),
      status: 'connected',
      url: 'https://slow.example.com/mcp',
    });
    const fast = [0, 1, 2, 3].map(index =>
      baseServer({
        id: `fast-${index}`,
        lastConnectedAt: staleTimestamp(),
        status: 'connected',
        url: `https://fast-${index}.example.com/mcp`,
      })
    );
    const servers = [slow, ...fast];
    const storage = createStorage(servers);
    const pending = new Map<string, () => void>();
    mocks.connect.mockImplementation(
      transport =>
        new Promise<void>(resolve => {
          pending.set(transport.url.href, resolve);
        })
    );
    mocks.listTools.mockResolvedValue({
      tools: [{ inputSchema: { type: 'object' }, name: 'refreshed-tool' }],
    });
    mocks.close.mockResolvedValue();
    let panelStore: RemoteMcpStore = { servers };
    let progressCount = 0;
    const fastReady = () =>
      fast.every(server =>
        panelStore.servers.some(
          current =>
            current.id === server.id &&
            current.status === 'connected' &&
            current.cachedTools.some(tool => tool.name === 'refreshed-tool')
        )
      );

    const refresh = refreshRemoteMcpServersOnMount({
      fetch: noopFetch,
      onProgress: update => {
        progressCount += 1;
        panelStore = update(panelStore);
      },
      servers,
      storageArea: storage,
    });

    await vi.waitFor(() => {
      expect(mocks.connect).toHaveBeenCalledTimes(REMOTE_MCP_MOUNT_REFRESH_CONCURRENCY);
    });
    expect(pending.has('https://slow.example.com/mcp')).toBe(true);
    expect(pending.has('https://fast-0.example.com/mcp')).toBe(true);
    expect(pending.has('https://fast-3.example.com/mcp')).toBe(false);

    pending.get('https://fast-0.example.com/mcp')?.();
    await vi.waitFor(() => {
      expect(progressCount).toBe(1);
    });
    expect(
      panelStore.servers
        .find(server => server.id === 'fast-0')
        ?.cachedTools.some(tool => tool.name === 'refreshed-tool')
    ).toBe(true);
    expect(storage.writes).toStrictEqual([]);
    await vi.waitFor(() => {
      expect(mocks.connect).toHaveBeenCalledTimes(5);
    });
    expect(pending.has('https://fast-3.example.com/mcp')).toBe(true);
    expect(pending.has(slow.url)).toBe(true);

    const waitForProgress = async (target: number) => {
      await vi.waitFor(() => {
        expect(progressCount).toBe(target);
      });
    };
    for (const [index, server] of fast.slice(1).entries()) {
      pending.get(server.url)?.();
      // eslint-disable-next-line no-await-in-loop -- each completion is released in order so progress is asserted between pending connects
      await waitForProgress(index + 2);
    }
    await vi.waitFor(() => {
      expect(fastReady()).toBe(true);
    });
    expect(storage.writes).toStrictEqual([]);
    pending.get(slow.url)?.();
    const result = await refresh;

    expect(result).toHaveLength(5);
    expect(progressCount).toBe(5);
    expect(storage.serverReads).toBe(1);
    expect(storage.writes.filter(key => key === REMOTE_MCP_STORAGE_KEY)).toHaveLength(1);
    const attemptedUrls = mocks.connect.mock.calls.map(([transport]) => transport.url.href);
    expect(new Set(attemptedUrls).size).toBe(5);
  });

  it('ignores progress for servers deleted or reconfigured and preserves concurrent edits', async () => {
    const first = baseServer({
      id: 'first',
      lastConnectedAt: staleTimestamp(),
      status: 'connected',
      url: 'https://first.example.com/mcp',
    });
    const second = baseServer({
      id: 'second',
      lastConnectedAt: staleTimestamp(),
      status: 'connected',
      url: 'https://second.example.com/mcp',
    });
    succeedingOutcome();
    const updates: ((store: RemoteMcpStore) => RemoteMcpStore)[] = [];
    const storage = createStorage([first, second]);

    await refreshRemoteMcpServersOnMount({
      fetch: noopFetch,
      onProgress: update => {
        updates.push(update);
      },
      servers: [first, second],
      storageArea: storage,
    });

    expect(updates).toHaveLength(2);
    const removed: RemoteMcpStore = { servers: [] };
    const moved: RemoteMcpStore = {
      servers: [
        { ...first, url: 'https://moved.example.com/mcp' },
        { ...second, url: 'https://moved-second.example.com/mcp' },
      ],
    };
    for (const update of updates) {
      expect(update(removed)).toBe(removed);
      expect(update(moved)).toBe(moved);
    }

    const renamed: RemoteMcpStore = {
      servers: [
        { ...first, displayName: 'Renamed' },
        { ...second, displayName: 'Renamed Second' },
      ],
    };
    const changed = updates.reduce((store, update) => update(store), renamed);
    const updatedFirst = changed.servers.find(server => server.id === first.id);
    const updatedSecond = changed.servers.find(server => server.id === second.id);
    expect(updatedFirst?.displayName).toBe('Renamed');
    expect(updatedSecond?.displayName).toBe('Renamed Second');
    expect(updatedFirst?.status).toBe('connected');
    expect(updatedSecond?.status).toBe('connected');
  });

  it('publishes progress for mixed success and failure outcomes', async () => {
    const ok = baseServer({
      id: 'ok',
      lastConnectedAt: staleTimestamp(),
      status: 'connected',
      url: 'https://ok.example.com/mcp',
    });
    const broken = baseServer({
      id: 'broken',
      lastConnectedAt: staleTimestamp(),
      status: 'connected',
      url: 'https://broken.example.com/mcp',
    });
    const storage = createStorage([ok, broken]);
    mocks.connect.mockImplementation(transport => {
      if (transport.url.href === broken.url) {
        return Promise.reject(new Error('connection failed'));
      }
      return Promise.resolve();
    });
    mocks.listTools.mockResolvedValue({ tools: [] });
    mocks.close.mockResolvedValue();
    const progress: RemoteMcpStore[] = [];
    let panelStore: RemoteMcpStore = { servers: [ok, broken] };

    const result = await refreshRemoteMcpServersOnMount({
      fetch: noopFetch,
      onProgress: update => {
        panelStore = update(panelStore);
        progress.push(panelStore);
      },
      servers: [ok, broken],
      storageArea: storage,
    });

    expect(progress).toHaveLength(2);
    expect(panelStore.servers.find(server => server.id === ok.id)?.status).toBe('connected');
    expect(panelStore.servers.find(server => server.id === broken.id)?.status).toBe('unavailable');
    expect(result).toHaveLength(2);
    expect(result?.find(server => server.id === broken.id)?.status).toBe('unavailable');
    expect(storage.writes.filter(key => key === REMOTE_MCP_STORAGE_KEY)).toHaveLength(1);
  });

  it('drops progress and queued work when aborted', async () => {
    const servers = Array.from({ length: 5 }, (_unused, index) =>
      baseServer({
        id: `srv-${index}`,
        lastConnectedAt: staleTimestamp(),
        status: 'connected',
        url: `https://abort-${index}.example.com/mcp`,
      })
    );
    const storage = createStorage(servers);
    mocks.connect.mockImplementation(
      (_transport, opts) =>
        new Promise<void>((_resolve, reject) => {
          const abort = () => {
            reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
          };
          if (opts.signal?.aborted === true) {
            abort();
            return;
          }
          opts.signal?.addEventListener('abort', abort, { once: true });
        })
    );
    mocks.close.mockResolvedValue();
    const controller = new AbortController();
    let progressCount = 0;

    const refresh = refreshRemoteMcpServersOnMount({
      fetch: noopFetch,
      onProgress: () => {
        progressCount += 1;
      },
      servers,
      signal: controller.signal,
      storageArea: storage,
    });
    await vi.waitFor(() => {
      expect(mocks.connect).toHaveBeenCalledTimes(REMOTE_MCP_MOUNT_REFRESH_CONCURRENCY);
    });
    controller.abort();

    await expect(refresh).resolves.toBeUndefined();
    expect(mocks.connect).toHaveBeenCalledTimes(REMOTE_MCP_MOUNT_REFRESH_CONCURRENCY);
    expect(progressCount).toBe(0);
    expect(storage.writes).toStrictEqual([]);
  });
});
