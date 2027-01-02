/* eslint-disable max-classes-per-file, max-lines, vitest/no-hooks -- pool reset and mock reset must run before every test */
import { UnauthorizedError } from '@modelcontextprotocol/sdk/client/auth.js';
// Static despite the vi.mock below: vitest applies the mock before these bindings are used.
import { StreamableHTTPError } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { RemoteMcpServer } from '../../src/shared/remote-mcp';
import {
  REMOTE_MCP_STORAGE_KEY,
  REMOTE_MCP_TOOLS_STORAGE_KEY,
  loadRemoteMcpStore,
} from '../../src/shared/remote-mcp-storage';
import type { RemoteMcpStorageArea } from '../../src/shared/remote-mcp-storage';
import type { RemoteMcpToolRoute } from '../../src/shared/remote-mcp-tools';

interface CapturedAuthProvider {
  redirectToAuthorization(url: URL): Promise<void>;
}

const mocks = vi.hoisted(() => {
  const connect = vi.fn<() => Promise<void>>();
  const callTool = vi.fn<() => Promise<unknown>>();
  const close = vi.fn<() => Promise<void>>();
  const launchWebAuthFlow =
    vi.fn<(details: { interactive: boolean; url: string }) => Promise<string>>();
  const transport: { authProvider: CapturedAuthProvider | undefined } = {
    authProvider: undefined,
  };

  return { callTool, close, connect, launchWebAuthFlow, transport };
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
  class StreamableHTTPClientTransport {
    readonly url: URL;
    constructor(url: URL, options?: { readonly authProvider?: CapturedAuthProvider | undefined }) {
      this.url = url;
      mocks.transport.authProvider = options?.authProvider;
    }
  }
  return {
    StreamableHTTPClientTransport,
    StreamableHTTPError: class MockStreamableHTTPError extends Error {
      readonly code: number | undefined;

      constructor(
        code: number | undefined,
        message: string,
        options?: { readonly cause?: unknown }
      ) {
        super(message, options);
        this.code = code;
      }
    },
  };
});

// eslint-disable-next-line import/first
import { getDefaultStore } from 'jotai';
// eslint-disable-next-line import/first
import { clearPerConversationAtoms, remoteMcpStoreAtom } from './agent-chat-atoms';
// eslint-disable-next-line import/first
import { callRemoteMcpTool, clearRemoteMcpSessionPool } from './remote-mcp-client';

// eslint-disable-next-line promise/prefer-await-to-then, @typescript-eslint/no-unsafe-type-assertion
const noopFetch = (() => Promise.resolve(new Response('{}'))) as unknown as typeof fetch;

const NEEDS_CREDENTIALS_MESSAGE =
  'This server needs credentials. Add a bearer token, a custom header, or OAuth in Edit.';

const oauthServer: RemoteMcpServer = {
  allowInSafeMode: false,
  auth: { type: 'oauth' },
  cachedTools: [],
  displayName: 'OAuth Server',
  enabled: true,
  id: 'srv-1',
  slug: 'oauth-server',
  status: 'connected',
  url: 'https://mcp.example.com/',
};

const route: RemoteMcpToolRoute = {
  gatewayToolName: 'mcp_oauth-server_get_weather',
  remoteToolName: 'get_weather',
  serverId: 'srv-1',
  serverName: 'OAuth Server',
};

const createStorage = (servers: readonly RemoteMcpServer[]): RemoteMcpStorageArea => {
  const values = new Map<string, unknown>([[REMOTE_MCP_STORAGE_KEY, { servers }]]);
  return {
    getItem: key => values.get(key),
    setItem: (key, next) => {
      values.set(key, next);
    },
  };
};

describe('remote MCP tool call against an OAuth server', () => {
  beforeEach(() => {
    clearPerConversationAtoms();
    clearRemoteMcpSessionPool();
    mocks.connect.mockReset();
    mocks.callTool.mockReset();
    mocks.close.mockReset();
    mocks.launchWebAuthFlow.mockReset();
    mocks.transport.authProvider = undefined;
  });

  it('returns a needs-sign-in tool error without starting the browser flow', async () => {
    mocks.launchWebAuthFlow.mockReset();
    mocks.close.mockResolvedValue();
    mocks.callTool.mockReset();
    /* A 401 makes the SDK ask the provider to sign in; the tool path must refuse. */
    mocks.connect.mockImplementationOnce(async () => {
      await mocks.transport.authProvider?.redirectToAuthorization(
        new URL('https://auth.example.com/authorize')
      );
    });
    const storage = createStorage([oauthServer]);

    const result = await callRemoteMcpTool({
      arguments: {},
      fetch: noopFetch,
      route,
      server: oauthServer,
      storageArea: storage,
    });

    expect(mocks.launchWebAuthFlow).not.toHaveBeenCalled();
    expect(mocks.callTool).not.toHaveBeenCalled();
    expect(result).toMatchObject({ isError: true });
    expect(JSON.stringify(result)).toContain('This server needs credentials.');

    const stored = await loadRemoteMcpStore(storage);
    expect(stored.servers.find(server => server.id === 'srv-1')).toMatchObject({
      lastError: NEEDS_CREDENTIALS_MESSAGE,
      status: 'needs_auth',
    });
  });

  it('leaves an unrelated server status untouched when the store no longer has it', async () => {
    mocks.launchWebAuthFlow.mockReset();
    mocks.close.mockResolvedValue();
    mocks.connect.mockRejectedValueOnce(new UnauthorizedError('needs sign-in'));
    const otherServer: RemoteMcpServer = {
      ...oauthServer,
      displayName: 'Other Server',
      id: 'srv-2',
      slug: 'other-server',
      url: 'https://other.example.com/',
    };
    const storage = createStorage([otherServer]);

    const result = await callRemoteMcpTool({
      arguments: {},
      fetch: noopFetch,
      route,
      server: oauthServer,
      storageArea: storage,
    });

    expect(result).toMatchObject({ isError: true });
    expect(JSON.stringify(result)).toContain('This server needs credentials.');

    const stored = await loadRemoteMcpStore(storage);
    expect(stored.servers.map(server => [server.id, server.status])).toStrictEqual([
      ['srv-2', 'connected'],
    ]);
  });

  it('keeps the stored status unchanged for a failure that is not a sign-in need', async () => {
    mocks.launchWebAuthFlow.mockReset();
    mocks.close.mockResolvedValue();
    mocks.callTool.mockReset();
    mocks.connect.mockRejectedValueOnce(new Error('boom'));
    const storage = createStorage([oauthServer]);

    const result = await callRemoteMcpTool({
      arguments: {},
      fetch: noopFetch,
      route,
      server: oauthServer,
      storageArea: storage,
    });

    expect(result).toMatchObject({ isError: true });

    const stored = await loadRemoteMcpStore(storage);
    expect(stored.servers.find(server => server.id === 'srv-1')?.status).toBe('connected');
  });

  it('records needs_auth without reading the cached tools key', async () => {
    mocks.launchWebAuthFlow.mockReset();
    mocks.close.mockResolvedValue();
    mocks.callTool.mockReset();
    mocks.connect.mockRejectedValueOnce(new StreamableHTTPError(401, 'Unauthorized'));
    const values = new Map<string, unknown>([
      [REMOTE_MCP_STORAGE_KEY, { servers: [oauthServer] }],
      [REMOTE_MCP_TOOLS_STORAGE_KEY, { tools: { [oauthServer.id]: [] } }],
    ]);
    const accesses: string[] = [];
    const storage: RemoteMcpStorageArea = {
      getItem: key => {
        accesses.push(`get:${key}`);
        return values.get(key);
      },
      setItem: (key, next) => {
        accesses.push(`set:${key}`);
        values.set(key, next);
      },
    };

    const result = await callRemoteMcpTool({
      arguments: {},
      fetch: noopFetch,
      route,
      server: oauthServer,
      storageArea: storage,
    });

    expect(result).toMatchObject({ isError: true });
    expect(accesses).not.toContain(`get:${REMOTE_MCP_TOOLS_STORAGE_KEY}`);
    expect(accesses).toContain(`set:${REMOTE_MCP_STORAGE_KEY}`);
    const stored = await loadRemoteMcpStore(storage);
    expect(stored.servers.find(server => server.id === 'srv-1')).toMatchObject({
      lastError: NEEDS_CREDENTIALS_MESSAGE,
      status: 'needs_auth',
    });
  });

  it('invalidates the pooled session on needs_auth so the next call reconnects', async () => {
    mocks.close.mockResolvedValue();
    const okResult = { content: [{ text: 'ok', type: 'text' }], isError: false };
    mocks.connect.mockResolvedValue();
    mocks.callTool.mockResolvedValueOnce(okResult);
    mocks.callTool.mockRejectedValueOnce(new StreamableHTTPError(401, 'Unauthorized'));
    mocks.callTool.mockResolvedValueOnce(okResult);

    await expect(
      callRemoteMcpTool({ arguments: {}, fetch: noopFetch, route, server: oauthServer })
    ).resolves.toStrictEqual(okResult);
    await expect(
      callRemoteMcpTool({ arguments: {}, fetch: noopFetch, route, server: oauthServer })
    ).resolves.toMatchObject({ isError: true });
    await expect(
      callRemoteMcpTool({ arguments: {}, fetch: noopFetch, route, server: oauthServer })
    ).resolves.toStrictEqual(okResult);

    expect(mocks.connect).toHaveBeenCalledTimes(2);
    // eslint-disable-next-line vitest/prefer-called-once
    expect(mocks.close).toHaveBeenCalledTimes(1);
  });

  it('records needs_auth when connect rejects with a 401 transport error', async () => {
    mocks.launchWebAuthFlow.mockReset();
    mocks.close.mockResolvedValue();
    mocks.callTool.mockReset();
    mocks.connect.mockRejectedValueOnce(new StreamableHTTPError(401, 'Unauthorized'));
    const storage = createStorage([oauthServer]);

    const result = await callRemoteMcpTool({
      arguments: {},
      fetch: noopFetch,
      route,
      server: oauthServer,
      storageArea: storage,
    });

    expect(result).toMatchObject({ isError: true });
    expect(JSON.stringify(result)).toContain('This server needs credentials.');

    const stored = await loadRemoteMcpStore(storage);
    expect(stored.servers.find(server => server.id === 'srv-1')).toMatchObject({
      lastError: NEEDS_CREDENTIALS_MESSAGE,
      status: 'needs_auth',
    });
  });

  it('publishes needs_auth into the shared remote MCP store', async () => {
    mocks.connect.mockRejectedValueOnce(new UnauthorizedError('needs sign-in'));
    const storage = createStorage([oauthServer]);
    const store = getDefaultStore();
    store.set(remoteMcpStoreAtom, { servers: [oauthServer] });

    const result = await callRemoteMcpTool({
      arguments: {},
      fetch: noopFetch,
      route,
      server: oauthServer,
      storageArea: storage,
    });

    expect(result).toMatchObject({ isError: true });
    expect(store.get(remoteMcpStoreAtom).servers).toStrictEqual([
      { ...oauthServer, lastError: NEEDS_CREDENTIALS_MESSAGE, status: 'needs_auth' },
    ]);
  });
});
