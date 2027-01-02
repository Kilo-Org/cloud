/* eslint-disable max-lines -- remote MCP runtime tests share the storage, routing, and event fixtures across execution and revalidation coverage */
import { describe, expect, it, vi } from 'vitest';
import type { RemoteMcpServer } from '@/src/shared/remote-mcp';
import type { RemoteMcpStorageArea } from '@/src/shared/remote-mcp-storage';
import {
  REMOTE_MCP_STORAGE_KEY,
  REMOTE_MCP_TOOLS_STORAGE_KEY,
} from '@/src/shared/remote-mcp-storage';
import type { RemoteMcpToolRoute } from '@/src/shared/remote-mcp-tools';
import type { KiloGatewayToolCallRequest } from '@/src/shared/kilo-api-client';

const mocks = vi.hoisted(() => ({
  callRemoteMcpTool: vi.fn<(args: unknown) => Promise<unknown>>(),
}));

// eslint-disable-next-line vitest/prefer-import-in-mock, jest/no-untyped-mock-factory
vi.mock('./remote-mcp-client', () => ({ callRemoteMcpTool: mocks.callRemoteMcpTool }));

// eslint-disable-next-line import/first
import { executeRemoteMcpToolCall } from './agent-remote-mcp-tool-runtime';
// eslint-disable-next-line import/first
import { toToolCallEvents } from './agent-tool-call-events';
// eslint-disable-next-line import/first
import { createRemoteMcpToolCall } from '@/src/shared/agent-conversation';
// eslint-disable-next-line import/first
import { buildRemoteMcpToolDefinitions } from '@/src/shared/remote-mcp-tools';

const connectedServer = (overrides: Partial<RemoteMcpServer> = {}): RemoteMcpServer => ({
  allowInSafeMode: false,
  auth: { type: 'none' },
  cachedTools: [{ inputSchema: { type: 'object' }, name: 'search' }],
  displayName: 'Acme',
  enabled: true,
  id: 'server-1',
  slug: 'acme',
  status: 'connected',
  url: 'https://mcp.example.com/',
  ...overrides,
});

const routesFor = (servers: readonly RemoteMcpServer[]): ReadonlyMap<string, RemoteMcpToolRoute> =>
  buildRemoteMcpToolDefinitions({ mode: 'dangerous', servers }).routes;

// eslint-disable-next-line promise/prefer-await-to-then, @typescript-eslint/no-unsafe-type-assertion
const plainFetch = (() => Promise.resolve(new Response())) as unknown as typeof fetch;

const searchEvent = (
  name: `mcp_${string}` = 'mcp_acme_search'
): ReturnType<typeof createRemoteMcpToolCall> =>
  createRemoteMcpToolCall({
    arguments: { query: 'hi' },
    name,
    remoteToolName: 'search',
    serverId: 'server-1',
    serverName: 'Acme',
  });

const remoteMcpRouting = (routes: ReadonlyMap<string, RemoteMcpToolRoute>) => ({
  mode: 'dangerous' as const,
  remoteMcpRoutes: routes,
  selectedTabId: 7,
  webMcpRoutes: new Map(),
});

const createRemoteMcpStorage = (initialServers: readonly RemoteMcpServer[]) => {
  const values = new Map<string, unknown>();
  const setServers = (nextServers: readonly RemoteMcpServer[]): void => {
    values.set(REMOTE_MCP_STORAGE_KEY, {
      servers: nextServers.map(server => {
        const { cachedTools: _cachedTools, ...record } = server;
        return record;
      }),
    });
    values.set(REMOTE_MCP_TOOLS_STORAGE_KEY, {
      tools: Object.fromEntries(nextServers.map(server => [server.id, server.cachedTools])),
    });
  };
  setServers(initialServers);
  const area: RemoteMcpStorageArea = {
    getItem: key => values.get(key),
    setItem: (key, value) => {
      values.set(key, value);
    },
  };
  return { area, setServers };
};

const executeAgainstStorage = ({
  expectedServerUrls,
  mode,
  signal,
  snapshot = connectedServer(),
  stored,
  storageArea,
}: {
  readonly expectedServerUrls?: ReadonlyMap<string, string>;
  readonly mode?: 'dangerous' | 'safe';
  readonly signal?: AbortSignal;
  readonly snapshot?: RemoteMcpServer;
  readonly stored: readonly RemoteMcpServer[];
  readonly storageArea?: RemoteMcpStorageArea;
}) => {
  const storage = createRemoteMcpStorage(stored);
  return executeRemoteMcpToolCall({
    event: searchEvent(),
    expectedServerUrls,
    fetch: plainFetch,
    mode,
    routes: routesFor([snapshot]),
    servers: [snapshot],
    signal,
    storageArea: storageArea ?? storage.area,
  });
};

describe('remote MCP tool-call event converter', () => {
  it('builds serverId/serverName/remoteToolName from the matching route', () => {
    const routes = routesFor([connectedServer()]);
    const toolCall: KiloGatewayToolCallRequest = {
      arguments: { query: 'hi' },
      id: 'call-1',
      name: 'mcp_acme_search',
    };

    const [event] = toToolCallEvents([toolCall], remoteMcpRouting(routes));

    expect(event).toMatchObject({
      arguments: { query: 'hi' },
      name: 'mcp_acme_search',
      providerToolCallId: 'call-1',
      remoteToolName: 'search',
      serverId: 'server-1',
      serverName: 'Acme',
    });
  });

  it('emits an event with empty route fields when the route is gone', () => {
    const [event] = toToolCallEvents(
      [{ arguments: {}, id: 'call-x', name: 'mcp_gone_tool' }],
      remoteMcpRouting(new Map())
    );

    expect(event).toMatchObject({ name: 'mcp_gone_tool', serverId: '', serverName: '' });
  });

  it('drops non-mcp tool calls', () => {
    expect(
      toToolCallEvents(
        [
          {
            arguments: {},
            id: 'c',
            // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- fixture name outside the gateway tool union
            name: 'unknown_tool' as KiloGatewayToolCallRequest['name'],
          },
        ],
        remoteMcpRouting(new Map())
      )
    ).toHaveLength(0);
  });
});

describe('remote MCP tool executor', () => {
  it('returns ok:true with a capped value on success', async () => {
    mocks.callRemoteMcpTool.mockClear();
    mocks.callRemoteMcpTool.mockResolvedValueOnce({ content: [{ text: 'ok', type: 'text' }] });
    const server = connectedServer();

    const result = await executeRemoteMcpToolCall({
      event: searchEvent(),
      fetch: plainFetch,
      routes: routesFor([server]),
      servers: [server],
    });

    expect(result).toStrictEqual({ ok: true, value: { content: [{ text: 'ok', type: 'text' }] } });
  });

  it('caps oversized results', async () => {
    mocks.callRemoteMcpTool.mockClear();
    mocks.callRemoteMcpTool.mockResolvedValueOnce({ big: 'x'.repeat(70 * 1024) });
    const server = connectedServer();

    const result = await executeRemoteMcpToolCall({
      event: searchEvent(),
      fetch: plainFetch,
      routes: routesFor([server]),
      servers: [server],
    });

    expect(result).toMatchObject({ ok: true, value: { truncated: true } });
  });

  it('passes the supplied fetch through to callRemoteMcpTool', async () => {
    mocks.callRemoteMcpTool.mockClear();
    mocks.callRemoteMcpTool.mockResolvedValueOnce({ content: [] });
    const server = connectedServer();

    await executeRemoteMcpToolCall({
      event: searchEvent(),
      fetch: plainFetch,
      routes: routesFor([server]),
      servers: [server],
    });

    expect(mocks.callRemoteMcpTool).toHaveBeenCalledWith(
      expect.objectContaining({ fetch: plainFetch })
    );
  });

  it('returns a tool error and never calls the client for an unresolved route', async () => {
    mocks.callRemoteMcpTool.mockClear();

    const result = await executeRemoteMcpToolCall({
      event: searchEvent('mcp_gone_tool'),
      fetch: plainFetch,
      routes: new Map(),
      servers: [],
    });

    expect(result.ok).toBe(false);
    expect(mocks.callRemoteMcpTool).not.toHaveBeenCalled();
  });

  it('returns a tool error and never calls the client for a disabled server', async () => {
    mocks.callRemoteMcpTool.mockClear();
    const server = connectedServer();

    const result = await executeRemoteMcpToolCall({
      event: searchEvent(),
      fetch: plainFetch,
      routes: routesFor([server]),
      servers: [{ ...server, enabled: false }],
    });

    expect(result.ok).toBe(false);
    expect(mocks.callRemoteMcpTool).not.toHaveBeenCalled();
  });

  it('maps an isError MCP result to a tool error', async () => {
    mocks.callRemoteMcpTool.mockClear();
    mocks.callRemoteMcpTool.mockResolvedValueOnce({
      content: [{ text: 'boom', type: 'text' }],
      isError: true,
    });
    const server = connectedServer();

    const result = await executeRemoteMcpToolCall({
      event: searchEvent(),
      fetch: plainFetch,
      routes: routesFor([server]),
      servers: [server],
    });

    expect(result).toStrictEqual({ error: 'boom', ok: false });
  });

  it('caps an oversized isError message', async () => {
    mocks.callRemoteMcpTool.mockClear();
    mocks.callRemoteMcpTool.mockResolvedValueOnce({
      content: [{ text: 'x'.repeat(70 * 1024), type: 'text' }],
      isError: true,
    });
    const server = connectedServer();

    const result = await executeRemoteMcpToolCall({
      event: searchEvent(),
      fetch: plainFetch,
      routes: routesFor([server]),
      servers: [server],
    });

    expect(result).toStrictEqual({ error: 'x'.repeat(64 * 1024), ok: false });
  });
});

describe('remote MCP tool executor revalidation', () => {
  const unavailable = {
    error: 'Remote MCP tool mcp_acme_search is no longer available.',
    ok: false,
  };

  it('refuses when the server was removed from storage after the turn snapshot', async () => {
    mocks.callRemoteMcpTool.mockClear();

    const result = await executeAgainstStorage({ stored: [] });

    expect(result).toStrictEqual(unavailable);
    expect(mocks.callRemoteMcpTool).not.toHaveBeenCalled();
  });

  it('refuses when the stored server is disabled or needs auth', async () => {
    mocks.callRemoteMcpTool.mockClear();

    const disabled = await executeAgainstStorage({
      stored: [connectedServer({ enabled: false })],
    });
    const needsAuth = await executeAgainstStorage({
      stored: [connectedServer({ status: 'needs_auth' })],
    });

    expect(disabled).toStrictEqual(unavailable);
    expect(needsAuth).toStrictEqual(unavailable);
    expect(mocks.callRemoteMcpTool).not.toHaveBeenCalled();
  });

  it('refuses when safe mode no longer allows the stored server', async () => {
    mocks.callRemoteMcpTool.mockClear();

    const result = await executeAgainstStorage({
      mode: 'safe',
      stored: [connectedServer()],
    });

    expect(result).toStrictEqual(unavailable);
    expect(mocks.callRemoteMcpTool).not.toHaveBeenCalled();
  });

  it('refuses when the stored slug or tool mapping no longer matches the route', async () => {
    mocks.callRemoteMcpTool.mockClear();

    const toolRemoved = await executeAgainstStorage({
      stored: [connectedServer({ cachedTools: [] })],
    });
    const slugChanged = await executeAgainstStorage({
      stored: [connectedServer({ slug: 'other' })],
    });

    expect(toolRemoved).toStrictEqual(unavailable);
    expect(slugChanged).toStrictEqual(unavailable);
    expect(mocks.callRemoteMcpTool).not.toHaveBeenCalled();
  });

  it('refuses when the route now resolves to a different server id', async () => {
    mocks.callRemoteMcpTool.mockClear();

    const result = await executeAgainstStorage({
      stored: [
        connectedServer({
          auth: { token: 'other-server-token', type: 'bearer' },
          id: 'server-2',
        }),
      ],
    });

    expect(result).toStrictEqual(unavailable);
    expect(mocks.callRemoteMcpTool).not.toHaveBeenCalled();
  });

  it('refuses when the stored URL differs from the expected turn URL', async () => {
    mocks.callRemoteMcpTool.mockClear();

    const result = await executeAgainstStorage({
      expectedServerUrls: new Map([['server-1', 'https://mcp.example.com/']]),
      stored: [connectedServer({ url: 'https://new.example.com/' })],
    });

    expect(result).toStrictEqual(unavailable);
    expect(mocks.callRemoteMcpTool).not.toHaveBeenCalled();
  });

  it('refuses when the stored URL differs from the turn snapshot without an expected map', async () => {
    mocks.callRemoteMcpTool.mockClear();

    const result = await executeAgainstStorage({
      stored: [connectedServer({ url: 'https://new.example.com/' })],
    });

    expect(result).toStrictEqual(unavailable);
    expect(mocks.callRemoteMcpTool).not.toHaveBeenCalled();
  });

  it('refuses when the route server is absent from the expected turn servers', async () => {
    mocks.callRemoteMcpTool.mockClear();

    const result = await executeAgainstStorage({
      expectedServerUrls: new Map(),
      stored: [connectedServer()],
    });

    expect(result).toStrictEqual(unavailable);
    expect(mocks.callRemoteMcpTool).not.toHaveBeenCalled();
  });

  it('refuses when the signal is aborted before reading storage', async () => {
    mocks.callRemoteMcpTool.mockClear();
    const abort = new AbortController();
    abort.abort();

    const result = await executeAgainstStorage({
      signal: abort.signal,
      stored: [connectedServer()],
    });

    expect(result).toStrictEqual(unavailable);
    expect(mocks.callRemoteMcpTool).not.toHaveBeenCalled();
  });

  it('refuses when the signal aborts while storage is being read', async () => {
    mocks.callRemoteMcpTool.mockClear();
    const abort = new AbortController();
    const deferred = Promise.withResolvers<void>();
    const result = executeAgainstStorage({
      signal: abort.signal,
      storageArea: {
        getItem: () => deferred.promise,
        setItem: () => {},
      },
      stored: [connectedServer()],
    });

    abort.abort();

    await expect(result).resolves.toStrictEqual(unavailable);
    deferred.resolve();
    await Promise.resolve();
    expect(mocks.callRemoteMcpTool).not.toHaveBeenCalled();
  });

  it('lets later storage reads proceed after an aborted read is left pending', async () => {
    mocks.callRemoteMcpTool.mockClear();
    mocks.callRemoteMcpTool.mockResolvedValueOnce({ content: [{ text: 'ok', type: 'text' }] });
    const abort = new AbortController();
    const deferred = Promise.withResolvers<void>();
    const aborted = executeAgainstStorage({
      signal: abort.signal,
      storageArea: {
        getItem: () => deferred.promise,
        setItem: () => {},
      },
      stored: [connectedServer()],
    });

    abort.abort();

    await expect(aborted).resolves.toStrictEqual(unavailable);
    const result = await executeAgainstStorage({ stored: [connectedServer()] });
    expect(result).toStrictEqual({ ok: true, value: { content: [{ text: 'ok', type: 'text' }] } });
    deferred.resolve();
    await Promise.resolve();
  });

  it('refuses when storage cannot be read', async () => {
    mocks.callRemoteMcpTool.mockClear();

    const result = await executeAgainstStorage({
      storageArea: {
        getItem: () => Promise.reject(new Error('storage unavailable')),
        setItem: () => {},
      },
      stored: [connectedServer()],
    });

    expect(result).toStrictEqual(unavailable);
    expect(mocks.callRemoteMcpTool).not.toHaveBeenCalled();
  });

  it('accepts the stored URL when it normalizes to the turn URL', async () => {
    mocks.callRemoteMcpTool.mockClear();
    mocks.callRemoteMcpTool.mockResolvedValueOnce({ content: [{ text: 'ok', type: 'text' }] });

    const result = await executeAgainstStorage({
      expectedServerUrls: new Map([['server-1', 'https://mcp.example.com/']]),
      stored: [connectedServer({ url: 'https://MCP.Example.com:443' })],
    });

    expect(result).toStrictEqual({ ok: true, value: { content: [{ text: 'ok', type: 'text' }] } });
  });

  it('refuses when the stored URL is not a supported remote MCP endpoint', async () => {
    mocks.callRemoteMcpTool.mockClear();

    const legacy = connectedServer({ url: 'http://mcp.example.com/' });
    const result = await executeAgainstStorage({
      expectedServerUrls: new Map([['server-1', legacy.url]]),
      snapshot: legacy,
      stored: [connectedServer({ url: legacy.url })],
    });

    expect(result).toStrictEqual(unavailable);
    expect(mocks.callRemoteMcpTool).not.toHaveBeenCalled();
  });

  it('passes rotated stored credentials to the client', async () => {
    mocks.callRemoteMcpTool.mockClear();
    mocks.callRemoteMcpTool.mockResolvedValueOnce({ content: [{ text: 'ok', type: 'text' }] });

    const snapshot = connectedServer({
      auth: { token: 'snapshot-token', type: 'bearer' },
    });
    const result = await executeAgainstStorage({
      expectedServerUrls: new Map([['server-1', snapshot.url]]),
      snapshot,
      stored: [
        connectedServer({
          auth: { token: 'rotated-token', type: 'bearer' },
        }),
      ],
    });

    expect(result).toStrictEqual({ ok: true, value: { content: [{ text: 'ok', type: 'text' }] } });
    expect(mocks.callRemoteMcpTool.mock.calls.at(-1)?.[0]).toMatchObject({
      server: { auth: { token: 'rotated-token', type: 'bearer' } },
    });
  });
});
