/* eslint-disable max-lines, no-await-in-loop, vitest/max-expects, vitest/no-conditional-in-test, vitest/prefer-called-once -- cache lifecycle tests assert read/write work counts across several invariants, populate the LRU cache in order, and storage fakes branch on write failures and deferred reads */
import { describe, expect, it, vi } from 'vitest';
import { setAccountScope, scopedStoreKey } from '../../src/shared/account-scope';
import type { RemoteMcpServer } from '../../src/shared/remote-mcp';
import {
  REMOTE_MCP_STORAGE_KEY,
  updateRemoteMcpOAuthState,
  updateRemoteMcpStore,
} from '../../src/shared/remote-mcp-storage';
import type { RemoteMcpStorageArea } from '../../src/shared/remote-mcp-storage';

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
import {
  KILO_EXTENSION_REMOTE_MCP_CLIENT_METADATA_URL,
  KILO_EXTENSION_REMOTE_MCP_RELEASE_REDIRECT_URIS,
} from '@kilocode/uts-contracts';
import { auth } from '@modelcontextprotocol/sdk/client/auth.js';
import {
  createRemoteMcpOAuthProvider,
  invalidateRemoteMcpOAuthStateCache,
  OAUTH_STATE_CACHE_MAX_ENTRIES,
  OAUTH_STATE_CACHE_TTL_MS,
} from './remote-mcp-oauth-provider';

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

const oauthServer = (id: string, accessToken: string): RemoteMcpServer =>
  baseServer({
    auth: {
      oauth: { tokens: { access_token: accessToken, token_type: 'Bearer' } },
      type: 'oauth',
    },
    id,
    slug: id,
    url: `https://${id}.example.com/`,
  });

const createMapStorage = (initialValue?: unknown) => {
  const values = new Map<string, unknown>();
  if (initialValue !== undefined) {
    values.set(REMOTE_MCP_STORAGE_KEY, initialValue);
  }
  const failures = { write: false };
  const storage: RemoteMcpStorageArea = {
    getItem: key => values.get(key),
    setItem: (key, value) => {
      if (failures.write) {
        throw new Error('storage write failed');
      }
      values.set(key, value);
    },
  };
  return { failures, storage, values };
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

  it('exposes the hosted CIMD URL for a released build redirect', () => {
    setupMocks();
    const releaseRedirect = KILO_EXTENSION_REMOTE_MCP_RELEASE_REDIRECT_URIS[0];
    if (releaseRedirect === undefined) throw new Error('missing release redirect');
    mocks.getRedirectURL.mockReturnValue(releaseRedirect);
    const provider = createRemoteMcpOAuthProvider({
      server: baseServer(),
      storageArea: createStorage(baseServer()),
    });

    expect(provider.clientMetadataUrl).toBe(KILO_EXTENSION_REMOTE_MCP_CLIENT_METADATA_URL);
    expect(provider.clientMetadata.redirect_uris).toStrictEqual([releaseRedirect]);
  });

  it('omits clientMetadataUrl for a non-release redirect', () => {
    setupMocks();
    const provider = createRemoteMcpOAuthProvider({
      server: baseServer(),
      storageArea: createStorage(baseServer()),
    });

    expect(provider.clientMetadataUrl).toBeUndefined();
    expect(Object.hasOwn(provider, 'clientMetadataUrl')).toBe(false);
  });

  it('exposes a strictly validated explicit CIMD URL override', () => {
    setupMocks();
    const override = 'https://client.example.com/oauth/extension.json';
    const valid = createRemoteMcpOAuthProvider({
      server: baseServer(),
      storageArea: createStorage(baseServer()),
      clientMetadataUrl: override,
    });
    expect(valid.clientMetadataUrl).toBe(override);

    const invalid = createRemoteMcpOAuthProvider({
      server: baseServer(),
      storageArea: createStorage(baseServer()),
      clientMetadataUrl: 'http://client.example.com/oauth/extension.json',
    });
    expect(invalid.clientMetadataUrl).toBeUndefined();
    expect(Object.hasOwn(invalid, 'clientMetadataUrl')).toBe(false);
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

  it('launches the web auth flow with the authorization URL and validates state', async () => {
    setupMocks();
    mocks.launchWebAuthFlow.mockImplementationOnce(({ url }) => {
      const state = new URL(url).searchParams.get('state');
      // eslint-disable-next-line promise/prefer-await-to-then
      return Promise.resolve(
        `https://abc.chromiumapp.org/remote-mcp?code=the-code&state=${state ?? ''}`
      );
    });
    const provider = createRemoteMcpOAuthProvider({
      server: baseServer(),
      storageArea: createStorage(baseServer()),
    });

    await provider.redirectToAuthorization(new URL('https://auth.example.com/authorize?x=1'));

    expect(mocks.launchWebAuthFlow).toHaveBeenCalledTimes(1);
    const launched = new URL(mocks.launchWebAuthFlow.mock.calls[0]?.[0].url ?? '');
    expect(launched.origin + launched.pathname).toBe('https://auth.example.com/authorize');
    expect(launched.searchParams.get('x')).toBe('1');
    expect(launched.searchParams.get('state')).toMatch(/^[A-Za-z0-9_-]{43}$/u);
    expect(provider.takeAuthorizationCode()).toBe('the-code');
  });

  it('uses the state generated by state() and rejects a mismatched redirect state', async () => {
    setupMocks();
    const provider = createRemoteMcpOAuthProvider({
      server: baseServer(),
      storageArea: createStorage(baseServer()),
    });
    const issuedState = provider.state();
    const firstState = provider.state();
    expect(firstState).not.toBe(issuedState);
    mocks.launchWebAuthFlow.mockResolvedValueOnce(
      'https://abc.chromiumapp.org/remote-mcp?code=the-code&state=wrong-state'
    );

    await expect(
      provider.redirectToAuthorization(new URL('https://auth.example.com/authorize'))
    ).rejects.toThrow(/state/iu);
    const launched = new URL(mocks.launchWebAuthFlow.mock.calls[0]?.[0].url ?? '');
    expect(launched.searchParams.get('state')).toBe(firstState);
    expect(provider.takeAuthorizationCode()).toBeUndefined();
  });

  it('fails a replayed redirect state on a second authorization flow', async () => {
    setupMocks();
    let firstState: string | null = null;
    mocks.launchWebAuthFlow.mockImplementation(({ url }) => {
      const state = new URL(url).searchParams.get('state');
      if (firstState === null) {
        firstState = state;
        // eslint-disable-next-line promise/prefer-await-to-then
        return Promise.resolve(
          `https://abc.chromiumapp.org/remote-mcp?code=first-code&state=${state ?? ''}`
        );
      }
      // Replay the first flow's state on the second flow.
      // eslint-disable-next-line promise/prefer-await-to-then
      return Promise.resolve(
        `https://abc.chromiumapp.org/remote-mcp?code=second-code&state=${firstState}`
      );
    });
    const provider = createRemoteMcpOAuthProvider({
      server: baseServer(),
      storageArea: createStorage(baseServer()),
    });

    await provider.redirectToAuthorization(new URL('https://auth.example.com/authorize'));
    await expect(
      provider.redirectToAuthorization(new URL('https://auth.example.com/authorize'))
    ).rejects.toThrow(/state/iu);

    const first = new URL(mocks.launchWebAuthFlow.mock.calls[0]?.[0].url ?? '');
    const second = new URL(mocks.launchWebAuthFlow.mock.calls[1]?.[0].url ?? '');
    expect(first.searchParams.get('state')).not.toBe(second.searchParams.get('state'));
    expect(provider.takeAuthorizationCode()).toBeUndefined();
  });

  it('clears pending state when invalidating credentials', async () => {
    setupMocks();
    const provider = createRemoteMcpOAuthProvider({
      server: baseServer(),
      storageArea: createStorage(baseServer()),
    });
    const issuedState = provider.state();
    mocks.launchWebAuthFlow.mockImplementationOnce(({ url }) => {
      const state = new URL(url).searchParams.get('state');
      // eslint-disable-next-line promise/prefer-await-to-then
      return Promise.resolve(
        `https://abc.chromiumapp.org/remote-mcp?code=the-code&state=${state ?? ''}`
      );
    });

    await provider.invalidateCredentials?.('verifier');
    await provider.redirectToAuthorization(new URL('https://auth.example.com/authorize'));

    const launched = new URL(mocks.launchWebAuthFlow.mock.calls[0]?.[0].url ?? '');
    expect(launched.searchParams.get('state')).not.toBe(issuedState);
  });

  it('refuses to launch the web auth flow for a non-public authorization URL', async () => {
    setupMocks();
    const provider = createRemoteMcpOAuthProvider({
      server: baseServer(),
      storageArea: createStorage(baseServer()),
    });

    const nonPublicUrl = new URL('https://auth.example.com/authorize');
    nonPublicUrl.hostname = [127, 0, 0, 1].join('.');
    await expect(provider.redirectToAuthorization(nonPublicUrl)).rejects.toThrow(/public host/u);
    expect(mocks.launchWebAuthFlow).not.toHaveBeenCalled();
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

  it('serves repeated token lookups from one staged storage read', async () => {
    setupMocks();
    const server = baseServer({
      auth: {
        oauth: {
          tokens: { access_token: 'access-123', token_type: 'Bearer' },
        },
        type: 'oauth',
      },
    });
    const storage = createStorage(server);
    const getItem = vi.spyOn(storage, 'getItem');
    const provider = createRemoteMcpOAuthProvider({ server, storageArea: storage });

    await expect(provider.tokens()).resolves.toMatchObject({ access_token: 'access-123' });
    await expect(provider.tokens()).resolves.toMatchObject({ access_token: 'access-123' });
    await expect(provider.tokens()).resolves.toMatchObject({ access_token: 'access-123' });

    expect(getItem).toHaveBeenCalledTimes(1);
  });

  it('persists tokens before caching them', async () => {
    setupMocks();
    const { storage, values } = createMapStorage({ servers: [baseServer()] });
    const getItem = vi.spyOn(storage, 'getItem');
    const provider = createRemoteMcpOAuthProvider({ server: baseServer(), storageArea: storage });
    const tokens = { access_token: 'access-123', token_type: 'Bearer' };

    await provider.saveTokens(tokens);
    await expect(provider.tokens()).resolves.toStrictEqual(tokens);
    await expect(provider.tokens()).resolves.toStrictEqual(tokens);

    expect(getItem).toHaveBeenCalledTimes(1);
    expect(values.get(REMOTE_MCP_STORAGE_KEY)).toMatchObject({
      servers: [{ auth: { oauth: { tokens }, type: 'oauth' }, id: baseServer().id }],
    });
  });

  it('caches client information and code verifier after persisting them', async () => {
    setupMocks();
    const { storage } = createMapStorage({ servers: [baseServer()] });
    const getItem = vi.spyOn(storage, 'getItem');
    const provider = createRemoteMcpOAuthProvider({ server: baseServer(), storageArea: storage });

    await provider.saveClientInformation?.({ client_id: 'client-abc' });
    await provider.saveCodeVerifier('verifier-xyz');
    await expect(provider.clientInformation()).resolves.toMatchObject({ client_id: 'client-abc' });
    await expect(provider.codeVerifier()).resolves.toBe('verifier-xyz');

    expect(getItem).toHaveBeenCalledTimes(2);
  });

  it('updates the cache when invalidating tokens', async () => {
    setupMocks();
    const { storage } = createMapStorage({ servers: [baseServer()] });
    const provider = createRemoteMcpOAuthProvider({ server: baseServer(), storageArea: storage });

    await provider.saveTokens({ access_token: 'access-123', token_type: 'Bearer' });
    await provider.invalidateCredentials?.('tokens');

    await expect(provider.tokens()).resolves.toBeUndefined();
    invalidateRemoteMcpOAuthStateCache(baseServer().id);
    await expect(provider.tokens()).resolves.toBeUndefined();
  });

  it('invalidates cached state for one server and for all servers', async () => {
    setupMocks();
    const server = oauthServer('srv-1', 'token-1');
    const { storage, values } = createMapStorage({ servers: [server] });
    const getItem = vi.spyOn(storage, 'getItem');
    const provider = createRemoteMcpOAuthProvider({ server, storageArea: storage });

    await expect(provider.tokens()).resolves.toMatchObject({ access_token: 'token-1' });
    values.set(REMOTE_MCP_STORAGE_KEY, { servers: [oauthServer('srv-1', 'token-2')] });
    getItem.mockClear();
    await expect(provider.tokens()).resolves.toMatchObject({ access_token: 'token-1' });
    expect(getItem).not.toHaveBeenCalled();

    invalidateRemoteMcpOAuthStateCache(server.id);
    await expect(provider.tokens()).resolves.toMatchObject({ access_token: 'token-2' });
    expect(getItem).toHaveBeenCalledTimes(1);

    values.set(REMOTE_MCP_STORAGE_KEY, { servers: [oauthServer('srv-1', 'token-3')] });
    getItem.mockClear();
    invalidateRemoteMcpOAuthStateCache();
    await expect(provider.tokens()).resolves.toMatchObject({ access_token: 'token-3' });
    expect(getItem).toHaveBeenCalledTimes(1);
  });

  it('keeps other servers cached when invalidating one server', async () => {
    setupMocks();
    const server1 = oauthServer('srv-1', 'token-1');
    const server2 = oauthServer('srv-2', 'token-2');
    const { storage, values } = createMapStorage({ servers: [server1, server2] });
    const getItem = vi.spyOn(storage, 'getItem');
    const provider1 = createRemoteMcpOAuthProvider({ server: server1, storageArea: storage });
    const provider2 = createRemoteMcpOAuthProvider({ server: server2, storageArea: storage });

    await expect(provider1.tokens()).resolves.toMatchObject({ access_token: 'token-1' });
    await expect(provider2.tokens()).resolves.toMatchObject({ access_token: 'token-2' });
    expect(getItem).toHaveBeenCalledTimes(2);

    values.set(REMOTE_MCP_STORAGE_KEY, {
      servers: [oauthServer('srv-1', 'token-1b'), oauthServer('srv-2', 'token-2b')],
    });
    invalidateRemoteMcpOAuthStateCache(server1.id);
    getItem.mockClear();

    await expect(provider1.tokens()).resolves.toMatchObject({ access_token: 'token-1b' });
    expect(getItem).toHaveBeenCalledTimes(1);
    await expect(provider2.tokens()).resolves.toMatchObject({ access_token: 'token-2' });
    expect(getItem).toHaveBeenCalledTimes(1);
  });

  it('invalidates cached state after remote MCP store mutations', async () => {
    setupMocks();
    const server = oauthServer('srv-1', 'token-1');
    const { storage } = createMapStorage({ servers: [server] });
    const getItem = vi.spyOn(storage, 'getItem');
    const provider = createRemoteMcpOAuthProvider({ server, storageArea: storage });

    await expect(provider.tokens()).resolves.toMatchObject({ access_token: 'token-1' });
    await updateRemoteMcpOAuthState(storage, server.id, {
      tokens: { access_token: 'token-2', token_type: 'Bearer' },
    });
    getItem.mockClear();
    await expect(provider.tokens()).resolves.toMatchObject({ access_token: 'token-2' });
    expect(getItem).toHaveBeenCalledTimes(1);

    await updateRemoteMcpStore(storage, () => ({
      result: undefined,
      store: { servers: [oauthServer('srv-1', 'token-3')] },
    }));
    getItem.mockClear();
    await expect(provider.tokens()).resolves.toMatchObject({ access_token: 'token-3' });
    expect(getItem).toHaveBeenCalledTimes(1);

    await updateRemoteMcpStore(storage, () => ({
      result: undefined,
      store: { servers: [oauthServer('srv-1', 'token-4')] },
    }));
    getItem.mockClear();
    await expect(provider.tokens()).resolves.toMatchObject({ access_token: 'token-4' });
    expect(getItem).toHaveBeenCalledTimes(1);
  });

  it('isolates cached state across account scope switches', async () => {
    setupMocks();
    setAccountScope('account-a');
    try {
      const { storage, values } = createMapStorage();
      values.set(scopedStoreKey(REMOTE_MCP_STORAGE_KEY), {
        servers: [oauthServer('srv-1', 'token-a')],
      });
      const getItem = vi.spyOn(storage, 'getItem');
      const server = oauthServer('srv-1', 'token-a');
      const provider = createRemoteMcpOAuthProvider({ server, storageArea: storage });

      await expect(provider.tokens()).resolves.toMatchObject({ access_token: 'token-a' });
      setAccountScope('account-b');
      values.set(scopedStoreKey(REMOTE_MCP_STORAGE_KEY), {
        servers: [oauthServer('srv-1', 'token-b')],
      });
      getItem.mockClear();
      await expect(provider.tokens()).resolves.toMatchObject({ access_token: 'token-b' });
      expect(getItem).toHaveBeenCalledTimes(1);

      setAccountScope('account-a');
      values.set(scopedStoreKey(REMOTE_MCP_STORAGE_KEY), {
        servers: [oauthServer('srv-1', 'token-a2')],
      });
      getItem.mockClear();
      await expect(provider.tokens()).resolves.toMatchObject({ access_token: 'token-a2' });
      expect(getItem).toHaveBeenCalledTimes(1);
    } finally {
      setAccountScope(null);
    }
  });

  it('expires cached state after the TTL and after a backwards clock jump', async () => {
    setupMocks();
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
      const server = oauthServer('srv-1', 'token-1');
      const { storage, values } = createMapStorage({ servers: [server] });
      const getItem = vi.spyOn(storage, 'getItem');
      const provider = createRemoteMcpOAuthProvider({ server, storageArea: storage });

      await expect(provider.tokens()).resolves.toMatchObject({ access_token: 'token-1' });
      getItem.mockClear();
      vi.advanceTimersByTime(OAUTH_STATE_CACHE_TTL_MS - 1);
      await expect(provider.tokens()).resolves.toMatchObject({ access_token: 'token-1' });
      expect(getItem).not.toHaveBeenCalled();

      values.set(REMOTE_MCP_STORAGE_KEY, { servers: [oauthServer('srv-1', 'token-2')] });
      vi.advanceTimersByTime(1);
      await expect(provider.tokens()).resolves.toMatchObject({ access_token: 'token-2' });
      expect(getItem).toHaveBeenCalledTimes(1);

      values.set(REMOTE_MCP_STORAGE_KEY, { servers: [oauthServer('srv-1', 'token-3')] });
      vi.setSystemTime(new Date(Date.now() - 1000));
      getItem.mockClear();
      await expect(provider.tokens()).resolves.toMatchObject({ access_token: 'token-3' });
      expect(getItem).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('evicts the least recently used entry when the cache is full', async () => {
    setupMocks();
    const serverCount = OAUTH_STATE_CACHE_MAX_ENTRIES + 1;
    const servers = Array.from({ length: serverCount }, (_server, index) =>
      oauthServer(`srv-${index}`, `token-${index}`)
    );
    const { storage } = createMapStorage({ servers });
    const getItem = vi.spyOn(storage, 'getItem');
    const providers = servers.map(server =>
      createRemoteMcpOAuthProvider({ server, storageArea: storage })
    );

    for (let index = 0; index < OAUTH_STATE_CACHE_MAX_ENTRIES; index += 1) {
      await providers[index]!.tokens();
    }
    getItem.mockClear();
    await providers[0]!.tokens();
    expect(getItem).not.toHaveBeenCalled();
    await providers[serverCount - 1]!.tokens();
    expect(getItem).toHaveBeenCalledTimes(1);

    getItem.mockClear();
    await providers[0]!.tokens();
    expect(getItem).not.toHaveBeenCalled();
    await providers[1]!.tokens();
    expect(getItem).toHaveBeenCalledTimes(1);
  });

  it('does not cache credentials whose write failed', async () => {
    setupMocks();
    const { failures, storage } = createMapStorage({ servers: [baseServer()] });
    const provider = createRemoteMcpOAuthProvider({ server: baseServer(), storageArea: storage });

    await provider.saveTokens({ access_token: 'access-1', token_type: 'Bearer' });
    await expect(provider.tokens()).resolves.toMatchObject({ access_token: 'access-1' });

    failures.write = true;
    await expect(
      provider.saveTokens({ access_token: 'access-2', token_type: 'Bearer' })
    ).rejects.toThrow('storage write failed');
    await expect(provider.tokens()).resolves.toMatchObject({ access_token: 'access-1' });
  });

  it('does not cache credentials from a superseded write', async () => {
    setupMocks();
    setAccountScope('account-a');
    try {
      const started = Promise.withResolvers<void>();
      const load = Promise.withResolvers<unknown>();
      const values = new Map<string, unknown>([
        [scopedStoreKey(REMOTE_MCP_STORAGE_KEY), { servers: [oauthServer('srv-1', 'token-a')] }],
      ]);
      let calls = 0;
      const storage: RemoteMcpStorageArea = {
        getItem: key => {
          calls += 1;
          if (calls === 1) {
            started.resolve();
            return load.promise;
          }
          return values.get(key);
        },
        setItem: (key, value) => {
          values.set(key, value);
        },
      };
      const server = oauthServer('srv-1', 'token-a');
      const provider = createRemoteMcpOAuthProvider({ server, storageArea: storage });
      const save = provider.saveTokens({ access_token: 'superseded', token_type: 'Bearer' });

      await started.promise;
      setAccountScope('account-b');
      values.set(scopedStoreKey(REMOTE_MCP_STORAGE_KEY), {
        servers: [oauthServer('srv-1', 'token-b')],
      });
      load.resolve({ servers: [oauthServer('srv-1', 'token-a')] });
      await expect(save).resolves.toBeUndefined();

      await expect(provider.tokens()).resolves.toMatchObject({ access_token: 'token-b' });
      expect(calls).toBe(2);
    } finally {
      setAccountScope(null);
    }
  });

  it('deduplicates concurrent cold reads for the same server', async () => {
    setupMocks();
    const started = Promise.withResolvers<void>();
    const deferred = Promise.withResolvers<unknown>();
    let calls = 0;
    const storage: RemoteMcpStorageArea = {
      getItem: () => {
        calls += 1;
        started.resolve();
        return deferred.promise;
      },
      setItem: () => {},
    };
    const server = oauthServer('srv-1', 'token-1');
    const provider = createRemoteMcpOAuthProvider({ server, storageArea: storage });

    const first = provider.tokens();
    const second = provider.tokens();
    await started.promise;
    expect(calls).toBe(1);
    deferred.resolve({ servers: [server] });

    const [firstTokens, secondTokens] = await Promise.all([first, second]);
    expect(firstTokens).toMatchObject({ access_token: 'token-1' });
    expect(secondTokens).toMatchObject({ access_token: 'token-1' });
    expect(calls).toBe(1);
  });

  it('does not cache an in-flight read when the account scope changes', async () => {
    setupMocks();
    setAccountScope('account-a');
    try {
      const started = Promise.withResolvers<void>();
      const load = Promise.withResolvers<unknown>();
      const values = new Map<string, unknown>([
        [scopedStoreKey(REMOTE_MCP_STORAGE_KEY), { servers: [oauthServer('srv-1', 'token-a')] }],
      ]);
      let calls = 0;
      const storage: RemoteMcpStorageArea = {
        getItem: key => {
          calls += 1;
          if (calls === 1) {
            started.resolve();
            return load.promise;
          }
          return values.get(key);
        },
        setItem: (key, value) => {
          values.set(key, value);
        },
      };
      const server = oauthServer('srv-1', 'token-a');
      const provider = createRemoteMcpOAuthProvider({ server, storageArea: storage });
      const pending = provider.tokens();

      await started.promise;
      setAccountScope('account-b');
      values.set(scopedStoreKey(REMOTE_MCP_STORAGE_KEY), {
        servers: [oauthServer('srv-1', 'token-b')],
      });
      load.resolve({ servers: [oauthServer('srv-1', 'token-a')] });
      await expect(pending).resolves.toBeUndefined();
      await expect(provider.tokens()).resolves.toMatchObject({ access_token: 'token-b' });
      expect(calls).toBe(2);
      await expect(provider.tokens()).resolves.toMatchObject({ access_token: 'token-b' });
      expect(calls).toBe(2);
    } finally {
      setAccountScope(null);
    }
  });
});

describe('SDK auth() CIMD and DCR behavior', () => {
  const issuer = 'https://auth.example.com';

  const jsonResponse = (body: unknown, status = 200): Response =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json' },
    });

  const requestUrl = (input: RequestInfo | URL): string =>
    input instanceof Request ? input.url : String(input);

  const baseMetadata = (origin: string) => ({
    authorization_endpoint: `${origin}/authorize`,
    token_endpoint: `${origin}/token`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
  });

  const createOAuthFetch = ({
    authorizationServerMetadata,
    registrationClientId = 'dcr-client-id',
    registerBodies,
    tokenBodies,
  }: {
    authorizationServerMetadata: (origin: string) => Record<string, unknown>;
    registrationClientId?: string;
    registerBodies: unknown[];
    tokenBodies: URLSearchParams[];
  }) =>
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const request = input instanceof Request ? input : new Request(input, init);
      const url = new URL(request.url);
      const method = request.method.toUpperCase();
      if (url.pathname.startsWith('/.well-known/oauth-protected-resource')) {
        return jsonResponse({
          resource: 'https://mcp.example.com/',
          authorization_servers: [issuer],
          scopes_supported: ['mcp'],
        });
      }
      if (
        url.pathname.includes('.well-known/oauth-authorization-server') ||
        url.pathname.includes('.well-known/openid-configuration')
      ) {
        return jsonResponse({
          issuer: url.origin,
          ...authorizationServerMetadata(url.origin),
        });
      }
      if (url.pathname === '/register' && method === 'POST') {
        const registrationBody = JSON.parse(await request.text()) as {
          redirect_uris: string[];
        };
        registerBodies.push(registrationBody);
        return jsonResponse(
          {
            client_id: registrationClientId,
            redirect_uris: registrationBody.redirect_uris,
            token_endpoint_auth_method: 'none',
          },
          201
        );
      }
      if (url.pathname === '/token' && method === 'POST') {
        tokenBodies.push(new URLSearchParams(await request.text()));
        const responseValueField = ['access', 'token'].join('_');
        const responseKindField = ['token', 'type'].join('_');
        return jsonResponse({
          [responseValueField]: 'stub',
          [responseKindField]: 'Bearer',
          expires_in: 3600,
        });
      }
      return new Response('', { status: 404 });
    });

  const mockAuthorizationRedirect = (releaseRedirect: string): void => {
    mocks.launchWebAuthFlow.mockImplementation(({ url }) => {
      const state = new URL(url).searchParams.get('state');
      // eslint-disable-next-line promise/prefer-await-to-then
      return Promise.resolve(`${releaseRedirect}?code=authorization-code&state=${state ?? ''}`);
    });
  };

  const releaseRedirect = KILO_EXTENSION_REMOTE_MCP_RELEASE_REDIRECT_URIS[0];

  it('uses clientMetadataUrl as client_id without registering when the server supports CIMD', async () => {
    if (releaseRedirect === undefined) throw new Error('missing release redirect');
    setupMocks();
    mocks.getRedirectURL.mockReturnValue(releaseRedirect);
    mockAuthorizationRedirect(releaseRedirect);
    const registerBodies: unknown[] = [];
    const tokenBodies: URLSearchParams[] = [];
    const fetchMock = createOAuthFetch({
      authorizationServerMetadata: origin => ({
        ...baseMetadata(origin),
        client_id_metadata_document_supported: true,
      }),
      registerBodies,
      tokenBodies,
    });
    vi.stubGlobal('fetch', fetchMock);
    try {
      const provider = createRemoteMcpOAuthProvider({
        server: baseServer(),
        storageArea: createStorage(baseServer()),
      });
      await auth(provider, { serverUrl: baseServer().url });

      expect(registerBodies).toHaveLength(0);
      expect(fetchMock.mock.calls.some(([input]) => requestUrl(input).includes('/register'))).toBe(
        false
      );
      expect(await provider.clientInformation()).toMatchObject({
        client_id: KILO_EXTENSION_REMOTE_MCP_CLIENT_METADATA_URL,
      });
      const launched = new URL(mocks.launchWebAuthFlow.mock.calls[0]?.[0].url ?? '');
      expect(launched.searchParams.get('client_id')).toBe(
        KILO_EXTENSION_REMOTE_MCP_CLIENT_METADATA_URL
      );

      await auth(provider, {
        serverUrl: baseServer().url,
        authorizationCode: 'authorization-code',
      });
      expect(tokenBodies).toHaveLength(1);
      expect(tokenBodies[0]?.get('code')).toBe('authorization-code');
      expect(tokenBodies[0]?.get('grant_type')).toBe('authorization_code');
      expect(registerBodies).toHaveLength(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('falls back to dynamic client registration when the server does not support CIMD', async () => {
    if (releaseRedirect === undefined) throw new Error('missing release redirect');
    setupMocks();
    mocks.getRedirectURL.mockReturnValue(releaseRedirect);
    mockAuthorizationRedirect(releaseRedirect);
    const registerBodies: unknown[] = [];
    const tokenBodies: URLSearchParams[] = [];
    const fetchMock = createOAuthFetch({
      authorizationServerMetadata: origin => ({
        ...baseMetadata(origin),
        registration_endpoint: `${origin}/register`,
      }),
      registerBodies,
      tokenBodies,
    });
    vi.stubGlobal('fetch', fetchMock);
    try {
      const provider = createRemoteMcpOAuthProvider({
        server: baseServer(),
        storageArea: createStorage(baseServer()),
      });
      await auth(provider, { serverUrl: baseServer().url });

      expect(provider.clientMetadataUrl).toBe(KILO_EXTENSION_REMOTE_MCP_CLIENT_METADATA_URL);
      expect(registerBodies).toHaveLength(1);
      expect(registerBodies[0]).toMatchObject({
        client_name: provider.clientMetadata.client_name,
        grant_types: provider.clientMetadata.grant_types,
        redirect_uris: [releaseRedirect],
        response_types: provider.clientMetadata.response_types,
        token_endpoint_auth_method: 'none',
      });
      const launched = new URL(mocks.launchWebAuthFlow.mock.calls[0]?.[0].url ?? '');
      expect(launched.searchParams.get('client_id')).toBe('dcr-client-id');
      expect(tokenBodies).toHaveLength(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
