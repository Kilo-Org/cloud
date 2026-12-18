/* eslint-disable max-classes-per-file, max-lines, vitest/no-hooks -- pool reset and mock reset must run before every test */
import { StreamableHTTPError } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { RemoteMcpServer } from '../../src/shared/remote-mcp';
import type { RemoteMcpToolRoute } from '../../src/shared/remote-mcp-tools';

interface CallToolArg0 {
  arguments: Record<string, unknown>;
  name: string;
}
interface CallToolArg2 {
  signal?: AbortSignal;
}

const mocks = vi.hoisted(() => {
  const connect = vi.fn<() => Promise<void>>();
  const callTool =
    vi.fn<
      (arg0: CallToolArg0, _compat: unknown, opts: CallToolArg2 | undefined) => Promise<unknown>
    >();
  const close = vi.fn<() => Promise<void>>();
  const clients: { onclose?: () => void }[] = [];

  return { callTool, clients, close, connect };
});

// eslint-disable-next-line vitest/prefer-import-in-mock, jest/no-untyped-mock-factory
vi.mock('@modelcontextprotocol/sdk/client/index.js', () => {
  class Client {
    connect = mocks.connect;
    callTool = mocks.callTool;
    close = mocks.close;
    onclose?: () => void;

    constructor() {
      mocks.clients.push(this);
    }
  }
  return { Client };
});

// Remote-mcp-client transitively imports the OAuth provider, which imports `browser`.
// eslint-disable-next-line vitest/prefer-import-in-mock, jest/no-untyped-mock-factory
vi.mock('#imports', () => ({
  browser: {
    identity: {
      getRedirectURL: () => 'https://abc.chromiumapp.org/remote-mcp',
      // eslint-disable-next-line promise/prefer-await-to-then
      launchWebAuthFlow: () => Promise.resolve('https://abc.chromiumapp.org/remote-mcp?code=x'),
    },
  },
}));

// eslint-disable-next-line vitest/prefer-import-in-mock, jest/no-untyped-mock-factory
vi.mock('@modelcontextprotocol/sdk/client/streamableHttp.js', () => {
  class StreamableHTTPClientTransport {
    readonly url: URL;
    constructor(url: URL, _opts?: unknown) {
      // Mock transport — no real connection needed in call tests
      this.url = url;
    }
  }
  class MockStreamableHTTPError extends Error {
    readonly code: number | undefined;
    constructor(code: number | undefined, message: string) {
      super(message);
      this.code = code;
    }
  }
  return { StreamableHTTPClientTransport, StreamableHTTPError: MockStreamableHTTPError };
});

// eslint-disable-next-line import/first
import { callRemoteMcpTool, clearRemoteMcpSessionPool } from './remote-mcp-client';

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

const route: RemoteMcpToolRoute = {
  gatewayToolName: 'mcp_test-server_get_weather',
  remoteToolName: 'get_weather',
  serverId: 'srv-1',
  serverName: 'Test Server',
};

const server = baseServer();

describe('remote MCP tool call', () => {
  beforeEach(() => {
    clearRemoteMcpSessionPool();
    mocks.connect.mockReset();
    mocks.callTool.mockReset();
    mocks.close.mockReset();
    mocks.clients.length = 0;
  });

  it('reuses an idle session across serial calls including isError results', async () => {
    const firstResult = { content: [{ text: 'first', type: 'text' }], isError: false };
    const secondResult = { content: [{ text: 'second', type: 'text' }], isError: true };
    mocks.connect.mockResolvedValueOnce();
    mocks.callTool.mockResolvedValueOnce(firstResult);
    mocks.callTool.mockResolvedValueOnce(secondResult);

    const first = await callRemoteMcpTool({
      arguments: {},
      fetch: noopFetch,
      route,
      server,
    });
    const second = await callRemoteMcpTool({
      arguments: {},
      fetch: noopFetch,
      route,
      server,
    });

    expect(first).toStrictEqual(firstResult);
    expect(second).toStrictEqual(secondResult);
    // eslint-disable-next-line vitest/prefer-called-once -- explicit call count documents the connect count.
    expect(mocks.connect).toHaveBeenCalledTimes(1);
    expect(mocks.close).not.toHaveBeenCalled();
  });

  it('reconnects and retries once when a pooled session answers HTTP 404', async () => {
    const staleResult = { content: [{ text: 'after retry', type: 'text' }], isError: false };
    mocks.connect.mockResolvedValueOnce();
    mocks.callTool.mockResolvedValueOnce({
      content: [{ text: 'cached', type: 'text' }],
      isError: false,
    });
    mocks.callTool.mockRejectedValueOnce(new StreamableHTTPError(404, 'Session not found'));
    mocks.connect.mockResolvedValueOnce();
    mocks.callTool.mockResolvedValueOnce(staleResult);

    await callRemoteMcpTool({ arguments: {}, fetch: noopFetch, route, server });
    const retried = await callRemoteMcpTool({ arguments: {}, fetch: noopFetch, route, server });

    expect(retried).toStrictEqual(staleResult);
    expect(mocks.connect).toHaveBeenCalledTimes(2);
    // eslint-disable-next-line vitest/prefer-called-once
    expect(mocks.close).toHaveBeenCalledTimes(1);
  });

  it('does not retry a 401 on a reused non-OAuth session', async () => {
    const firstResult = { content: [{ text: 'first', type: 'text' }], isError: false };
    mocks.connect.mockResolvedValueOnce();
    mocks.callTool.mockResolvedValueOnce(firstResult);
    mocks.close.mockResolvedValue();

    await callRemoteMcpTool({ arguments: {}, fetch: noopFetch, route, server });
    mocks.callTool.mockRejectedValueOnce(new StreamableHTTPError(401, 'Unauthorized'));
    const result = await callRemoteMcpTool({ arguments: {}, fetch: noopFetch, route, server });

    expect(result).toMatchObject({ isError: true });
    expect(mocks.connect).toHaveBeenCalledOnce();
    expect(mocks.callTool).toHaveBeenCalledTimes(2);
  });

  it('drops an idle session closed by the client without closing it again', async () => {
    const sdkResult = { content: [{ text: 'ok', type: 'text' }], isError: false };
    mocks.connect.mockResolvedValue();
    mocks.callTool.mockResolvedValue(sdkResult);
    mocks.close.mockResolvedValue();

    await callRemoteMcpTool({ arguments: {}, fetch: noopFetch, route, server });
    mocks.clients[0]?.onclose?.();
    await callRemoteMcpTool({ arguments: {}, fetch: noopFetch, route, server });

    expect(mocks.connect).toHaveBeenCalledTimes(2);
    expect(mocks.close).not.toHaveBeenCalled();
  });

  it('purges expired idle sessions before evicting for the pool limit', async () => {
    const sdkResult = { content: [{ text: 'ok', type: 'text' }], isError: false };
    mocks.connect.mockResolvedValue();
    mocks.callTool.mockResolvedValue(sdkResult);
    mocks.close.mockResolvedValue();
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    try {
      for (let index = 0; index < 8; index += 1) {
        // eslint-disable-next-line no-await-in-loop -- fill the pool in deterministic order
        await callRemoteMcpTool({
          arguments: {},
          fetch: noopFetch,
          route,
          server: baseServer({
            id: `srv-${index}`,
            slug: `srv-${index}`,
            url: `https://mcp${index}.example.com/`,
          }),
        });
      }
      mocks.callTool.mockImplementationOnce(() => {
        now.mockReturnValue(1_000_000 + 60_000);
        return Promise.resolve(sdkResult);
      });
      await callRemoteMcpTool({
        arguments: {},
        fetch: noopFetch,
        route,
        server: baseServer({ id: 'srv-8', slug: 'srv-8', url: 'https://mcp8.example.com/' }),
      });

      expect(mocks.close).toHaveBeenCalledTimes(8);
    } finally {
      now.mockRestore();
    }
  });

  it('evicts the least recently used idle session when the pool is full', async () => {
    const sdkResult = { content: [{ text: 'ok', type: 'text' }], isError: false };
    mocks.connect.mockResolvedValue();
    mocks.callTool.mockResolvedValue(sdkResult);
    mocks.close.mockResolvedValue();
    const servers = Array.from({ length: 9 }, (_, index) =>
      baseServer({
        id: `srv-${index}`,
        slug: `srv-${index}`,
        url: `https://mcp${index}.example.com/`,
      })
    );

    for (const candidate of servers.slice(0, 8)) {
      // eslint-disable-next-line no-await-in-loop -- fill the pool in deterministic order
      await callRemoteMcpTool({ arguments: {}, fetch: noopFetch, route, server: candidate });
    }
    await callRemoteMcpTool({
      arguments: {},
      fetch: noopFetch,
      route,
      server: servers[8] ?? server,
    });

    expect(mocks.close).toHaveBeenCalledOnce();
    await callRemoteMcpTool({
      arguments: {},
      fetch: noopFetch,
      route,
      server: servers[1] ?? server,
    });
    expect(mocks.connect).toHaveBeenCalledTimes(9);
    await callRemoteMcpTool({
      arguments: {},
      fetch: noopFetch,
      route,
      server: servers[0] ?? server,
    });
    expect(mocks.connect).toHaveBeenCalledTimes(10);
  });

  it('reconnects after an idle session expires', async () => {
    const sdkResult = { content: [{ text: 'ok', type: 'text' }], isError: false };
    mocks.connect.mockResolvedValue();
    mocks.callTool.mockResolvedValue(sdkResult);
    mocks.close.mockResolvedValue();
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    try {
      await callRemoteMcpTool({ arguments: {}, fetch: noopFetch, route, server });
      now.mockReturnValue(1_000_000 + 60_000);
      await callRemoteMcpTool({ arguments: {}, fetch: noopFetch, route, server });

      expect(mocks.connect).toHaveBeenCalledTimes(2);
      expect(mocks.close).toHaveBeenCalledOnce();
    } finally {
      now.mockRestore();
    }
  });

  it('returns SDK result as-is on success', async () => {
    const sdkResult = {
      content: [{ text: '{"temp": 72}', type: 'text' }],
      isError: false,
    };
    mocks.connect.mockResolvedValueOnce();
    mocks.callTool.mockResolvedValueOnce(sdkResult);
    mocks.close.mockResolvedValueOnce();

    const result = await callRemoteMcpTool({
      arguments: { city: 'NYC' },
      fetch: noopFetch,
      route,
      server,
    });

    expect(result).toStrictEqual(sdkResult);
    const lastCall = mocks.callTool.mock.calls.at(-1);
    expect(lastCall?.[0]).toStrictEqual({ arguments: { city: 'NYC' }, name: 'get_weather' });
    expect(lastCall?.[2]?.signal).toBeInstanceOf(AbortSignal);
  });

  it('returns isError result on tool call failure', async () => {
    mocks.connect.mockResolvedValueOnce();
    mocks.callTool.mockRejectedValueOnce(new Error('tool exploded'));
    mocks.close.mockResolvedValueOnce();

    const result = await callRemoteMcpTool({
      arguments: {},
      fetch: noopFetch,
      route,
      server,
    });

    expect(result).toMatchObject({ isError: true });
    expect(JSON.stringify(result)).toContain('tool exploded');
  });

  it('returns isError result when connect fails', async () => {
    mocks.connect.mockRejectedValueOnce(new Error('connect failed'));
    mocks.close.mockResolvedValueOnce();

    const result = await callRemoteMcpTool({
      arguments: {},
      fetch: noopFetch,
      route,
      server,
    });

    expect(result).toMatchObject({ isError: true });
  });

  it('closes the client in finally even on error', async () => {
    mocks.close.mockClear();
    mocks.connect.mockRejectedValueOnce(new Error('connect failed'));
    mocks.close.mockResolvedValueOnce();

    await callRemoteMcpTool({ arguments: {}, fetch: noopFetch, route, server });

    // eslint-disable-next-line vitest/prefer-called-once
    expect(mocks.close).toHaveBeenCalledTimes(1);
  });

  it('passes caller abort signal as AbortSignal to callTool', async () => {
    const sdkResult = { content: [{ text: 'ok', type: 'text' }], isError: false };
    mocks.connect.mockResolvedValueOnce();
    mocks.callTool.mockResolvedValueOnce(sdkResult);
    mocks.close.mockResolvedValueOnce();

    const controller = new AbortController();
    await callRemoteMcpTool({
      arguments: {},
      fetch: noopFetch,
      route,
      server,
      signal: controller.signal,
    });

    expect(mocks.callTool.mock.calls.at(-1)?.[2]?.signal).toBeInstanceOf(AbortSignal);
  });

  it('returns tool-error object (does not throw) when callTool rejects with AbortError', async () => {
    const abortErr = Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });
    mocks.connect.mockResolvedValueOnce();
    mocks.callTool.mockRejectedValueOnce(abortErr);
    mocks.close.mockResolvedValueOnce();

    const controller = new AbortController();
    controller.abort();
    const result = await callRemoteMcpTool({
      arguments: {},
      fetch: noopFetch,
      route,
      server,
      signal: controller.signal,
    });

    expect(result).toMatchObject({ isError: true });
    expect(JSON.stringify(result)).toContain('operation was aborted');
  });

  it('returns tool-error object (does not throw) when connect rejects with AbortError (simulating timeout)', async () => {
    const timeoutErr = Object.assign(new Error('signal timed out'), { name: 'AbortError' });
    mocks.connect.mockRejectedValueOnce(timeoutErr);
    mocks.close.mockResolvedValueOnce();

    const result = await callRemoteMcpTool({
      arguments: {},
      fetch: noopFetch,
      route,
      server,
    });

    expect(result).toMatchObject({ isError: true });
    expect(JSON.stringify(result)).toContain('signal timed out');
  });
});
