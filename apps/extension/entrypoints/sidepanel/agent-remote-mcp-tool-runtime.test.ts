/* eslint-disable max-lines -- executor availability, credential freshness, and safe-mode routing cases share one mocked client and fixture. */
import { describe, expect, it, vi } from 'vitest';
import type { RemoteMcpServer } from '@/src/shared/remote-mcp';
import {
  REMOTE_MCP_STORAGE_KEY,
  REMOTE_MCP_TOOLS_STORAGE_KEY,
} from '@/src/shared/remote-mcp-storage';
import type { RemoteMcpStorageArea } from '@/src/shared/remote-mcp-storage';
import type { RemoteMcpToolRoute } from '@/src/shared/remote-mcp-tools';
import type { KiloGatewayToolCallRequest } from '@/src/shared/kilo-api-client';

const mocks = vi.hoisted(() => ({
  callRemoteMcpTool: vi.fn<(args: unknown) => Promise<unknown>>(),
}));

// eslint-disable-next-line vitest/prefer-import-in-mock, jest/no-untyped-mock-factory
vi.mock('./remote-mcp-client', () => ({ callRemoteMcpTool: mocks.callRemoteMcpTool }));

// eslint-disable-next-line import/first
import {
  executeRemoteMcpToolCall,
  selectVerifiedRemoteMcpServers,
} from './agent-remote-mcp-tool-runtime';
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
  url: 'https://mcp.example.com',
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

const createStorage = (
  servers: readonly RemoteMcpServer[],
  readError?: Error
): { readonly reads: string[]; readonly storage: RemoteMcpStorageArea } => {
  const values = new Map<string, unknown>([[REMOTE_MCP_STORAGE_KEY, { servers }]]);
  const reads: string[] = [];
  return {
    reads,
    storage: {
      getItem: key => {
        reads.push(key);
        if (readError !== undefined) {
          throw readError;
        }
        return values.get(key);
      },
      setItem: (key, value) => {
        values.set(key, value);
      },
    },
  };
};

const remoteMcpRouting = (routes: ReadonlyMap<string, RemoteMcpToolRoute>) => ({
  mode: 'dangerous' as const,
  remoteMcpRoutes: routes,
  selectedTabId: 7,
  webMcpRoutes: new Map(),
});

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
      mode: 'dangerous' as const,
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
      mode: 'dangerous' as const,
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
      mode: 'dangerous' as const,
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
      mode: 'dangerous' as const,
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
      mode: 'dangerous' as const,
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
      mode: 'dangerous' as const,
      routes: routesFor([server]),
      servers: [server],
    });

    expect(result).toStrictEqual({ error: 'boom', ok: false });
  });

  it('calls the tool with the fresh persisted server and reads only the server key', async () => {
    mocks.callRemoteMcpTool.mockClear();
    mocks.callRemoteMcpTool.mockResolvedValueOnce({ content: [{ text: 'ok', type: 'text' }] });
    const server = connectedServer();
    const freshServer = connectedServer({ lastConnectedAt: '2027-01-01T00:00:00.000Z' });
    const { reads, storage } = createStorage([freshServer]);

    const result = await executeRemoteMcpToolCall({
      event: searchEvent(),
      fetch: plainFetch,
      mode: 'dangerous' as const,
      routes: routesFor([server]),
      servers: [server],
      storageArea: storage,
    });

    expect(result).toStrictEqual({ ok: true, value: { content: [{ text: 'ok', type: 'text' }] } });
    expect(mocks.callRemoteMcpTool.mock.calls[0]?.[0]).toMatchObject({
      server: { lastConnectedAt: freshServer.lastConnectedAt, url: freshServer.url },
    });
    expect(reads).toStrictEqual([REMOTE_MCP_STORAGE_KEY]);
    expect(reads).not.toContain(REMOTE_MCP_TOOLS_STORAGE_KEY);
  });

  it('refuses a tool call after the server is removed from storage', async () => {
    mocks.callRemoteMcpTool.mockClear();
    const server = connectedServer();
    const { storage } = createStorage([]);

    const result = await executeRemoteMcpToolCall({
      event: searchEvent(),
      fetch: plainFetch,
      mode: 'dangerous' as const,
      routes: routesFor([server]),
      servers: [server],
      storageArea: storage,
    });

    expect(result).toStrictEqual({
      error: 'Remote MCP tool mcp_acme_search is no longer available.',
      ok: false,
    });
    expect(mocks.callRemoteMcpTool).not.toHaveBeenCalled();
  });

  it('refuses a tool call after the persisted server is disabled', async () => {
    mocks.callRemoteMcpTool.mockClear();
    const server = connectedServer();
    const disabled = createStorage([{ ...server, enabled: false }]).storage;

    const disabledResult = await executeRemoteMcpToolCall({
      event: searchEvent(),
      fetch: plainFetch,
      mode: 'dangerous' as const,
      routes: routesFor([server]),
      servers: [server],
      storageArea: disabled,
    });

    expect(disabledResult.ok).toBe(false);
    expect(mocks.callRemoteMcpTool).not.toHaveBeenCalled();
  });

  it('allows a live connected server whose persisted status lags a mount reconnect', async () => {
    mocks.callRemoteMcpTool.mockClear();
    mocks.callRemoteMcpTool.mockResolvedValueOnce({ content: [{ text: 'ok', type: 'text' }] });
    const server = connectedServer();
    const { storage } = createStorage([{ ...server, status: 'needs_auth' }]);

    const result = await executeRemoteMcpToolCall({
      event: searchEvent(),
      fetch: plainFetch,
      mode: 'dangerous' as const,
      routes: routesFor([server]),
      servers: [server],
      storageArea: storage,
    });

    expect(result.ok).toBe(true);
  });

  it('refuses a safe-mode tool call after the persisted server disables safe mode', async () => {
    mocks.callRemoteMcpTool.mockClear();
    const server = connectedServer({ allowInSafeMode: true });
    const { storage } = createStorage([{ ...server, allowInSafeMode: false }]);

    const result = await executeRemoteMcpToolCall({
      event: searchEvent(),
      fetch: plainFetch,
      mode: 'safe',
      routes: routesFor([server]),
      servers: [server],
      storageArea: storage,
    });

    expect(result).toStrictEqual({
      error: 'Remote MCP tool mcp_acme_search is no longer available.',
      ok: false,
    });
    expect(mocks.callRemoteMcpTool).not.toHaveBeenCalled();
  });

  it('refuses a safe-mode tool call when the live server does not allow safe mode', async () => {
    mocks.callRemoteMcpTool.mockClear();
    const server = connectedServer({ allowInSafeMode: false });

    const result = await executeRemoteMcpToolCall({
      event: searchEvent(),
      fetch: plainFetch,
      mode: 'safe',
      routes: routesFor([server]),
      servers: [server],
    });

    expect(result.ok).toBe(false);
    expect(mocks.callRemoteMcpTool).not.toHaveBeenCalled();
  });

  it('refuses a tool call after the persisted URL or non-OAuth credentials change', async () => {
    mocks.callRemoteMcpTool.mockClear();
    const server = connectedServer({
      auth: { headerName: 'X-Key', headerValue: 'old-value', type: 'header' },
    });

    const urlStorage = createStorage([{ ...server, url: 'https://other.example.com/' }]).storage;
    const urlResult = await executeRemoteMcpToolCall({
      event: searchEvent(),
      fetch: plainFetch,
      mode: 'dangerous' as const,
      routes: routesFor([server]),
      servers: [server],
      storageArea: urlStorage,
    });

    const authStorage = createStorage([
      { ...server, auth: { headerName: 'X-Key', headerValue: 'new-value', type: 'header' } },
    ]).storage;
    const authResult = await executeRemoteMcpToolCall({
      event: searchEvent(),
      fetch: plainFetch,
      mode: 'dangerous' as const,
      routes: routesFor([server]),
      servers: [server],
      storageArea: authStorage,
    });

    expect(urlResult.ok).toBe(false);
    expect(authResult.ok).toBe(false);
    expect(mocks.callRemoteMcpTool).not.toHaveBeenCalled();
  });

  it('fails closed when reading the persisted server fails', async () => {
    mocks.callRemoteMcpTool.mockClear();
    const server = connectedServer();
    const { storage } = createStorage([server], new Error('storage unavailable'));

    const result = await executeRemoteMcpToolCall({
      event: searchEvent(),
      fetch: plainFetch,
      mode: 'dangerous' as const,
      routes: routesFor([server]),
      servers: [server],
      storageArea: storage,
    });

    expect(result.ok).toBe(false);
    expect(mocks.callRemoteMcpTool).not.toHaveBeenCalled();
  });

  it('drops live servers whose URL or credentials changed or that left safe mode', () => {
    const safeServer = connectedServer({ allowInSafeMode: true });
    const reauth = connectedServer({
      auth: { headerName: 'X-Key', headerValue: 'new-value', type: 'header' },
    });
    const initial = [safeServer];
    const urlChanged = [{ ...safeServer, url: 'https://other.example.com' }];
    const modeDisabled = [{ ...safeServer, allowInSafeMode: false }];

    expect(
      selectVerifiedRemoteMcpServers({
        initialServers: initial,
        liveServers: [reauth],
        mode: 'dangerous',
      })
    ).toStrictEqual([]);
    expect(
      selectVerifiedRemoteMcpServers({
        initialServers: initial,
        liveServers: urlChanged,
        mode: 'dangerous',
      })
    ).toStrictEqual([]);
    expect(
      selectVerifiedRemoteMcpServers({
        initialServers: initial,
        liveServers: modeDisabled,
        mode: 'safe',
      })
    ).toStrictEqual([]);
    expect(
      selectVerifiedRemoteMcpServers({
        initialServers: initial,
        liveServers: modeDisabled,
        mode: 'dangerous',
      })
    ).toStrictEqual(modeDisabled);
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
      mode: 'dangerous' as const,
      routes: routesFor([server]),
      servers: [server],
    });

    expect(result).toStrictEqual({ error: 'x'.repeat(64 * 1024), ok: false });
  });
});
