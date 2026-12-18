/* eslint-disable max-lines, vitest/max-expects -- cache tests assert read counts and state across repeated reads */
import { describe, expect, it, vi } from 'vitest';
import { setAccountScope } from '../../src/shared/account-scope';
import type { RemoteMcpOAuthState, RemoteMcpServer } from '../../src/shared/remote-mcp';
import type { RemoteMcpStorageArea } from '../../src/shared/remote-mcp-storage';
import { REMOTE_MCP_STORAGE_KEY } from '../../src/shared/remote-mcp-storage';

const mocks = vi.hoisted(() => ({
  getRedirectURL: vi.fn<(path?: string) => string>(),
  launchWebAuthFlow: vi.fn<(details: { interactive: boolean; url: string }) => Promise<string>>(),
}));

// eslint-disable-next-line vitest/prefer-import-in-mock, jest/no-untyped-mock-factory
vi.mock('#imports', () => ({
  browser: {
    identity: {
      getRedirectURL: mocks.getRedirectURL,
      launchWebAuthFlow: mocks.launchWebAuthFlow,
    },
  },
}));

// eslint-disable-next-line import/first
import { createRemoteMcpOAuthProvider } from './remote-mcp-oauth-provider';

const baseServer = (overrides: Partial<RemoteMcpServer> = {}): RemoteMcpServer => ({
  allowInSafeMode: false,
  auth: { type: 'oauth' },
  cachedTools: [],
  displayName: 'Test Server',
  enabled: true,
  id: 'srv-1',
  slug: 'test-server',
  status: 'untested',
  url: 'https://mcp.example.com/',
  ...overrides,
});

const createStorage = (server: RemoteMcpServer): RemoteMcpStorageArea => {
  let value: unknown = { servers: [server] };
  return {
    getItem: key => {
      expect(key).toBe(REMOTE_MCP_STORAGE_KEY);
      return value;
    },
    setItem: (key, next) => {
      expect(key).toBe(REMOTE_MCP_STORAGE_KEY);
      value = next;
    },
  };
};

const storedOAuthServer = (oauth: RemoteMcpOAuthState): RemoteMcpServer =>
  baseServer({ auth: { oauth, type: 'oauth' } });

const createCountingStorage = (server: RemoteMcpServer) => {
  let value: unknown = { servers: [server] };
  let reads = 0;
  const storage: RemoteMcpStorageArea = {
    getItem: key => {
      expect(key).toBe(REMOTE_MCP_STORAGE_KEY);
      reads += 1;
      return value;
    },
    setItem: (key, next) => {
      expect(key).toBe(REMOTE_MCP_STORAGE_KEY);
      value = next;
    },
  };
  return {
    readCount: () => reads,
    setRaw: (next: unknown) => {
      value = next;
    },
    storage,
  };
};

const createReadFailOnceStorage = (server: RemoteMcpServer) => {
  let attempts = 0;
  const storage: RemoteMcpStorageArea = {
    getItem: () => {
      attempts += 1;
      if (attempts === 1) {
        throw new Error('storage read failed');
      }
      return { servers: [server] };
    },
    setItem: () => {},
  };
  return { attempts: () => attempts, storage };
};

const setupMocks = () => {
  mocks.getRedirectURL.mockReset();
  mocks.launchWebAuthFlow.mockReset();
  mocks.getRedirectURL.mockReturnValue('https://abc.chromiumapp.org/remote-mcp');
};

describe('oauth provider creation', () => {
  it('reports the browser redirect URL and public client metadata', () => {
    setupMocks();
    const provider = createRemoteMcpOAuthProvider({
      server: baseServer(),
      storageArea: createStorage(baseServer()),
    });

    expect(mocks.getRedirectURL).toHaveBeenCalledWith('remote-mcp');
    expect(provider.redirectUrl).toBe('https://abc.chromiumapp.org/remote-mcp');
    expect(provider.clientMetadata.token_endpoint_auth_method).toBe('none');
    expect(provider.clientMetadata.redirect_uris).toStrictEqual([
      'https://abc.chromiumapp.org/remote-mcp',
    ]);
  });

  it('persists client information and reads it back', async () => {
    setupMocks();
    const storage = createStorage(baseServer());
    const provider = createRemoteMcpOAuthProvider({ server: baseServer(), storageArea: storage });

    await provider.saveClientInformation?.({ client_id: 'client-abc' });

    const reloaded = createRemoteMcpOAuthProvider({
      server: baseServer(),
      storageArea: storage,
    });
    await expect(reloaded.clientInformation()).resolves.toMatchObject({ client_id: 'client-abc' });
  });

  it('persists tokens and reads them back', async () => {
    setupMocks();
    const storage = createStorage(baseServer());
    const provider = createRemoteMcpOAuthProvider({ server: baseServer(), storageArea: storage });

    await provider.saveTokens({ access_token: 'access-123', token_type: 'Bearer' });

    const reloaded = createRemoteMcpOAuthProvider({
      server: baseServer(),
      storageArea: storage,
    });
    await expect(reloaded.tokens()).resolves.toMatchObject({ access_token: 'access-123' });
  });

  it('persists the code verifier and reads it back', async () => {
    setupMocks();
    const storage = createStorage(baseServer());
    const provider = createRemoteMcpOAuthProvider({ server: baseServer(), storageArea: storage });

    await provider.saveCodeVerifier('verifier-xyz');

    const reloaded = createRemoteMcpOAuthProvider({
      server: baseServer(),
      storageArea: storage,
    });
    await expect(reloaded.codeVerifier()).resolves.toBe('verifier-xyz');
  });

  it('launches the web auth flow with the authorization URL', async () => {
    setupMocks();
    mocks.launchWebAuthFlow.mockResolvedValueOnce(
      'https://abc.chromiumapp.org/remote-mcp?code=the-code&state=the-state'
    );
    const provider = createRemoteMcpOAuthProvider({
      server: baseServer(),
      storageArea: createStorage(baseServer()),
    });

    await provider.redirectToAuthorization(new URL('https://auth.example.com/authorize?x=1'));

    expect(mocks.launchWebAuthFlow).toHaveBeenCalledWith({
      interactive: true,
      url: 'https://auth.example.com/authorize?x=1',
    });
    expect(provider.takeAuthorizationCode()).toBe('the-code');
  });

  it('clears tokens and verifier when invalidating', async () => {
    setupMocks();
    const storage = createStorage(baseServer());
    const provider = createRemoteMcpOAuthProvider({ server: baseServer(), storageArea: storage });
    await provider.saveTokens({ access_token: 'access-123', token_type: 'Bearer' });
    await provider.saveClientInformation?.({ client_id: 'client-abc' });

    await provider.invalidateCredentials?.('all');

    const reloaded = createRemoteMcpOAuthProvider({ server: baseServer(), storageArea: storage });
    await expect(reloaded.tokens()).resolves.toBeUndefined();
    await expect(reloaded.clientInformation()).resolves.toBeUndefined();
  });

  it('caches loaded OAuth state across repeated reads without pre-seeding from the server snapshot', async () => {
    setupMocks();
    const stored: RemoteMcpOAuthState = {
      clientInformation: { client_id: 'client-stored' },
      tokens: { access_token: 'stored-token', token_type: 'Bearer' },
    };
    const { readCount, storage } = createCountingStorage(storedOAuthServer(stored));
    const provider = createRemoteMcpOAuthProvider({
      server: baseServer({
        auth: {
          oauth: { tokens: { access_token: 'snapshot-token', token_type: 'Bearer' } },
          type: 'oauth',
        },
      }),
      storageArea: storage,
    });

    await expect(provider.tokens()).resolves.toStrictEqual(stored.tokens);
    await expect(provider.tokens()).resolves.toStrictEqual(stored.tokens);
    await expect(provider.clientInformation()).resolves.toStrictEqual(stored.clientInformation);
    expect(readCount()).toBe(1);
  });

  it('coalesces concurrent OAuth state reads', async () => {
    setupMocks();
    const stored: RemoteMcpOAuthState = {
      clientInformation: { client_id: 'client-stored' },
      tokens: { access_token: 'stored-token', token_type: 'Bearer' },
    };
    const { readCount, storage } = createCountingStorage(storedOAuthServer(stored));
    const provider = createRemoteMcpOAuthProvider({ server: baseServer(), storageArea: storage });

    const [tokens, clientInformation] = await Promise.all([
      provider.tokens(),
      provider.clientInformation(),
    ]);

    expect(tokens).toStrictEqual(stored.tokens);
    expect(clientInformation).toStrictEqual(stored.clientInformation);
    expect(readCount()).toBe(1);
  });

  it('reloads cached OAuth state after the cache TTL expires', async () => {
    setupMocks();
    const { readCount, setRaw, storage } = createCountingStorage(
      storedOAuthServer({ tokens: { access_token: 'first-token', token_type: 'Bearer' } })
    );
    const provider = createRemoteMcpOAuthProvider({ server: baseServer(), storageArea: storage });
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    try {
      await expect(provider.tokens()).resolves.toMatchObject({ access_token: 'first-token' });
      setRaw({
        servers: [
          storedOAuthServer({ tokens: { access_token: 'second-token', token_type: 'Bearer' } }),
        ],
      });
      now.mockReturnValue(1_000_000 + 59_999);
      await expect(provider.tokens()).resolves.toMatchObject({ access_token: 'first-token' });
      now.mockReturnValue(1_000_000 + 60_000);
      await expect(provider.tokens()).resolves.toMatchObject({ access_token: 'second-token' });
      expect(readCount()).toBe(2);
    } finally {
      now.mockRestore();
    }
  });

  it('invalidates cached state when the provider mutates OAuth state', async () => {
    setupMocks();
    const { readCount, storage } = createCountingStorage(storedOAuthServer({}));
    const provider = createRemoteMcpOAuthProvider({ server: baseServer(), storageArea: storage });

    await expect(provider.tokens()).resolves.toBeUndefined();
    await provider.saveTokens({ access_token: 'new-token', token_type: 'Bearer' });
    await expect(provider.tokens()).resolves.toMatchObject({ access_token: 'new-token' });
    await provider.saveClientInformation?.({ client_id: 'client-new' });
    await expect(provider.clientInformation()).resolves.toMatchObject({ client_id: 'client-new' });
    await provider.saveCodeVerifier('verifier-new');
    await expect(provider.codeVerifier()).resolves.toBe('verifier-new');
    await provider.invalidateCredentials?.('tokens');
    await expect(provider.tokens()).resolves.toBeUndefined();
    expect(readCount()).toBe(9);
  });

  it('invalidates cached state when another provider writes OAuth state', async () => {
    setupMocks();
    const { readCount, storage } = createCountingStorage(
      storedOAuthServer({ tokens: { access_token: 'old-token', token_type: 'Bearer' } })
    );
    const reader = createRemoteMcpOAuthProvider({ server: baseServer(), storageArea: storage });
    const writer = createRemoteMcpOAuthProvider({ server: baseServer(), storageArea: storage });

    await expect(reader.tokens()).resolves.toMatchObject({ access_token: 'old-token' });
    await writer.saveTokens({ access_token: 'rotated-token', token_type: 'Bearer' });
    await expect(reader.tokens()).resolves.toMatchObject({ access_token: 'rotated-token' });
    expect(readCount()).toBe(3);
  });

  it('reloads OAuth state after the account scope changes', async () => {
    setupMocks();
    const values = new Map<string, unknown>([
      [
        REMOTE_MCP_STORAGE_KEY,
        {
          servers: [
            storedOAuthServer({
              tokens: { access_token: 'account-a-token', token_type: 'Bearer' },
            }),
          ],
        },
      ],
    ]);
    let reads = 0;
    const storage: RemoteMcpStorageArea = {
      getItem: key => {
        reads += 1;
        return values.get(key);
      },
      setItem: (key, next) => {
        values.set(key, next);
      },
    };
    const provider = createRemoteMcpOAuthProvider({ server: baseServer(), storageArea: storage });

    try {
      await expect(provider.tokens()).resolves.toMatchObject({
        access_token: 'account-a-token',
      });
      setAccountScope('account-b');
      values.set(`${REMOTE_MCP_STORAGE_KEY}:account-b`, {
        servers: [
          storedOAuthServer({ tokens: { access_token: 'account-b-token', token_type: 'Bearer' } }),
        ],
      });
      await expect(provider.tokens()).resolves.toMatchObject({
        access_token: 'account-b-token',
      });
      expect(reads).toBe(2);
    } finally {
      setAccountScope(null);
    }
  });

  it('does not cache rejected OAuth state reads', async () => {
    setupMocks();
    const { attempts, storage } = createReadFailOnceStorage(
      storedOAuthServer({
        tokens: { access_token: 'recovered-token', token_type: 'Bearer' },
      })
    );
    const provider = createRemoteMcpOAuthProvider({ server: baseServer(), storageArea: storage });

    await expect(provider.tokens()).rejects.toThrow('storage read failed');
    await expect(provider.tokens()).resolves.toMatchObject({ access_token: 'recovered-token' });
    expect(attempts()).toBe(2);
  });
});
