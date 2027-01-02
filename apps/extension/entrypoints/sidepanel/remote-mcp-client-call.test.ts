/* eslint-disable max-lines, max-classes-per-file, vitest/max-expects, vitest/no-hooks -- shared-connect scenarios cover one pooled-session contract, and pool/mock resets must run before every test */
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

  return { callTool, close, connect };
});

// eslint-disable-next-line vitest/prefer-import-in-mock, jest/no-untyped-mock-factory
vi.mock('@modelcontextprotocol/sdk/client/index.js', () => {
  class Client {
    connect = mocks.connect;
    callTool = mocks.callTool;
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
      launchWebAuthFlow: ({ url }: { url: string }) => {
        const state = new URL(url).searchParams.get('state');
        // eslint-disable-next-line promise/prefer-await-to-then
        return Promise.resolve(
          `https://abc.chromiumapp.org/remote-mcp?code=x&state=${state ?? ''}`
        );
      },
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
import {
  callRemoteMcpTool,
  clearRemoteMcpSessionPool,
  invalidateRemoteMcpSession,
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
  });

  it('shares one connect and one client across concurrent calls', async () => {
    const result = { content: [{ text: 'shared', type: 'text' }], isError: false };
    const connectGate = Promise.withResolvers<void>();
    mocks.connect.mockReturnValueOnce(connectGate.promise);
    mocks.callTool.mockResolvedValue(result);

    const first = callRemoteMcpTool({ arguments: {}, fetch: noopFetch, route, server });
    const second = callRemoteMcpTool({ arguments: {}, fetch: noopFetch, route, server });
    await vi.waitFor(() => {
      // eslint-disable-next-line vitest/prefer-called-once -- explicit call count documents the shared handshake.
      expect(mocks.connect).toHaveBeenCalledTimes(1);
    });
    connectGate.resolve();

    await expect(Promise.all([first, second])).resolves.toStrictEqual([result, result]);
    // eslint-disable-next-line vitest/prefer-called-once -- explicit call count documents the shared handshake.
    expect(mocks.connect).toHaveBeenCalledTimes(1);
    expect(mocks.close).not.toHaveBeenCalled();
  });

  it('detaches an aborted caller without aborting a shared connect', async () => {
    const result = { content: [{ text: 'ok', type: 'text' }], isError: false };
    const connectGate = Promise.withResolvers<void>();
    mocks.connect.mockReturnValueOnce(connectGate.promise);
    mocks.callTool.mockResolvedValue(result);
    const controller = new AbortController();

    const aborted = callRemoteMcpTool({
      arguments: {},
      fetch: noopFetch,
      route,
      server,
      signal: controller.signal,
    });
    const surviving = callRemoteMcpTool({ arguments: {}, fetch: noopFetch, route, server });
    await vi.waitFor(() => {
      // eslint-disable-next-line vitest/prefer-called-once
      expect(mocks.connect).toHaveBeenCalledTimes(1);
    });
    controller.abort();
    await expect(aborted).resolves.toMatchObject({ isError: true });
    connectGate.resolve();

    await expect(surviving).resolves.toStrictEqual(result);
    // eslint-disable-next-line vitest/prefer-called-once
    expect(mocks.connect).toHaveBeenCalledTimes(1);
    expect(mocks.close).not.toHaveBeenCalled();
  });

  it('discards a broken session after a tool call error', async () => {
    const result = { content: [{ text: 'ok', type: 'text' }], isError: false };
    mocks.connect.mockResolvedValue();
    mocks.callTool.mockRejectedValueOnce(new Error('transport failed'));
    mocks.callTool.mockResolvedValueOnce(result);

    await expect(
      callRemoteMcpTool({ arguments: {}, fetch: noopFetch, route, server })
    ).resolves.toMatchObject({ isError: true });
    await expect(
      callRemoteMcpTool({ arguments: {}, fetch: noopFetch, route, server })
    ).resolves.toStrictEqual(result);

    expect(mocks.connect).toHaveBeenCalledTimes(2);
    // eslint-disable-next-line vitest/prefer-called-once
    expect(mocks.close).toHaveBeenCalledTimes(1);
  });

  it('keeps a shared session open for siblings when one call finds a stale 404', async () => {
    const result = { content: [{ text: 'ok', type: 'text' }], isError: false };
    const stale = Promise.withResolvers<unknown>();
    const siblingResult = Promise.withResolvers<unknown>();
    mocks.connect.mockResolvedValue();
    mocks.callTool.mockResolvedValueOnce(result);
    await callRemoteMcpTool({ arguments: {}, fetch: noopFetch, route, server });

    mocks.callTool.mockReturnValueOnce(stale.promise);
    mocks.callTool.mockReturnValueOnce(siblingResult.promise);
    mocks.callTool.mockResolvedValueOnce(result);
    const staleCall = callRemoteMcpTool({ arguments: {}, fetch: noopFetch, route, server });
    const sibling = callRemoteMcpTool({ arguments: {}, fetch: noopFetch, route, server });
    await vi.waitFor(() => {
      expect(mocks.callTool).toHaveBeenCalledTimes(3);
    });
    stale.reject(new StreamableHTTPError(404, 'Session not found'));

    await expect(staleCall).resolves.toStrictEqual(result);
    expect(mocks.close).not.toHaveBeenCalled();
    siblingResult.resolve(result);
    await expect(sibling).resolves.toStrictEqual(result);
    expect(mocks.connect).toHaveBeenCalledTimes(2);
    // eslint-disable-next-line vitest/prefer-called-once
    expect(mocks.close).toHaveBeenCalledTimes(1);
  });

  it('closes idle sessions when the pool is cleared', async () => {
    const result = { content: [{ text: 'ok', type: 'text' }], isError: false };
    mocks.connect.mockResolvedValue();
    mocks.callTool.mockResolvedValue(result);

    await callRemoteMcpTool({ arguments: {}, fetch: noopFetch, route, server });
    clearRemoteMcpSessionPool();
    // eslint-disable-next-line vitest/prefer-called-once
    expect(mocks.close).toHaveBeenCalledTimes(1);
    await callRemoteMcpTool({ arguments: {}, fetch: noopFetch, route, server });

    expect(mocks.connect).toHaveBeenCalledTimes(2);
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

  it('does not reconnect after a 404 when the session was invalidated in flight', async () => {
    const result = { content: [{ text: 'ok', type: 'text' }], isError: false };
    const stale = Promise.withResolvers<unknown>();
    mocks.connect.mockResolvedValue();
    mocks.callTool.mockResolvedValueOnce(result);
    await callRemoteMcpTool({ arguments: {}, fetch: noopFetch, route, server });

    mocks.callTool.mockReturnValueOnce(stale.promise);
    const pending = callRemoteMcpTool({ arguments: {}, fetch: noopFetch, route, server });
    await vi.waitFor(() => {
      expect(mocks.callTool).toHaveBeenCalledTimes(2);
    });
    invalidateRemoteMcpSession(server.id);
    stale.reject(new StreamableHTTPError(404, 'Session not found'));

    await expect(pending).resolves.toMatchObject({ isError: true });
    // eslint-disable-next-line vitest/prefer-called-once -- explicit call count documents the connect count.
    expect(mocks.connect).toHaveBeenCalledTimes(1);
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
