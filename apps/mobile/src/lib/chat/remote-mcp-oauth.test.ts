import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { authorizationCodeOf, signInRemoteMcpServer } from './remote-mcp-oauth';
import { remoteMcpOAuthProvider } from './remote-mcp-oauth-provider';
import { type StoredRemoteMcpServer } from './remote-mcp-store';

const authEpoch = vi.hoisted(() => ({ value: 0, signOutActive: false }));
vi.mock('@/lib/auth/auth-epoch', () => ({ currentAuthEpoch: () => authEpoch.value }));
vi.mock('@/lib/auth/sign-out-state', () => ({ isSignOutActive: () => authEpoch.signOutActive }));

const {
  expoFetchMock,
  globalFetchMock,
  listRemoteMcpServers,
  openRemoteMcpAuthorization,
  readRemoteMcpOAuth,
  whenRemoteMcpServersLoaded,
  writeRemoteMcpOAuth,
} = vi.hoisted(() => ({
  expoFetchMock: vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(),
  globalFetchMock: vi.fn(),
  listRemoteMcpServers: vi.fn<() => StoredRemoteMcpServer[]>(),
  openRemoteMcpAuthorization: vi.fn<(url: string) => Promise<string | null>>(),
  readRemoteMcpOAuth: vi.fn<(id: string, url: string) => Promise<object | undefined>>(),
  whenRemoteMcpServersLoaded: vi.fn<() => Promise<void>>(),
  writeRemoteMcpOAuth: vi.fn<(owner: object, patch: object) => Promise<void>>(),
}));

vi.mock('expo-crypto', () => ({ randomUUID: () => 'state-1' }));
vi.mock('expo/fetch', () => ({ fetch: expoFetchMock }));
vi.mock('./remote-mcp-oauth-browser', () => ({ openRemoteMcpAuthorization }));
vi.mock('./remote-mcp-oauth-store', () => ({ readRemoteMcpOAuth, writeRemoteMcpOAuth }));
vi.mock('./remote-mcp-store', () => ({ listRemoteMcpServers, whenRemoteMcpServersLoaded }));

const SERVER = { id: 'remote', url: 'https://remote.example/mcp' };
const SIGN_IN_SERVER: StoredRemoteMcpServer = {
  id: SERVER.id,
  name: 'Remote',
  url: SERVER.url,
  auth: { type: 'oauth' },
  enabled: true,
};

const json = (body: unknown, status = 200): Response =>
  Response.json(body, { status, headers: { 'content-type': 'application/json' } });

function oauthEndpointResponse(pathname: string): Response {
  if (pathname.includes('oauth-protected-resource')) {
    return json({ resource: SERVER.url, authorization_servers: ['https://auth.example'] });
  }
  if (
    pathname.includes('oauth-authorization-server') ||
    pathname.includes('openid-configuration')
  ) {
    return json({
      issuer: 'https://auth.example',
      authorization_endpoint: 'https://auth.example/authorize',
      token_endpoint: 'https://auth.example/token',
      registration_endpoint: 'https://auth.example/register',
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
    });
  }
  if (pathname === '/register') {
    return json({ client_id: 'fresh', redirect_uris: ['kiloapp:///remote-mcp'] }, 201);
  }
  if (pathname === '/token') {
    return json({
      access_token: 'access',
      token_type: 'Bearer',
      expires_in: 3600,
      refresh_token: 'refresh',
    });
  }
  return json({ error: 'not_found' }, 404);
}

beforeEach(() => {
  authEpoch.value = 0;
  authEpoch.signOutActive = false;
  expoFetchMock.mockReset();
  globalFetchMock.mockReset();
  vi.stubGlobal('fetch', globalFetchMock);
  openRemoteMcpAuthorization.mockReset();
  listRemoteMcpServers.mockReset().mockReturnValue([SIGN_IN_SERVER]);
  readRemoteMcpOAuth.mockReset().mockResolvedValue(undefined);
  whenRemoteMcpServersLoaded.mockReset().mockResolvedValue(undefined);
  writeRemoteMcpOAuth.mockReset().mockResolvedValue(undefined);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('the authorization redirect', () => {
  it('hands over the code of the request this sign-in made', () => {
    expect(authorizationCodeOf('kiloapp:///remote-mcp?code=abc&state=state-1', 'state-1')).toBe(
      'abc'
    );
  });

  it('refuses a redirect that answers another request', () => {
    expect(() =>
      authorizationCodeOf('kiloapp:///remote-mcp?code=abc&state=other', 'state-1')
    ).toThrow('another request');
  });

  it('fails with the error the authorization server sent', () => {
    expect(() =>
      authorizationCodeOf(
        'kiloapp:///remote-mcp?error=access_denied&error_description=Denied&state=state-1',
        'state-1'
      )
    ).toThrow('access_denied: Denied');
  });
});

describe('the provider discovery runs with', () => {
  it('never opens a browser or replaces the verifier a sign-in in progress made', async () => {
    const provider = remoteMcpOAuthProvider(SERVER);

    await provider.saveCodeVerifier('verifier');
    await provider.redirectToAuthorization(new URL('https://auth.example/authorize'));

    expect(openRemoteMcpAuthorization).not.toHaveBeenCalled();
    expect(writeRemoteMcpOAuth).not.toHaveBeenCalled();
    expect(provider.takeAuthorizationCode()).toBeUndefined();
  });
});

describe('signing in to a remote server', () => {
  it('routes OAuth requests through expo/fetch with manual redirects and no cookies', async () => {
    expoFetchMock.mockResolvedValue(
      new Response(null, {
        status: 302,
        headers: { location: 'https://elsewhere.example/token' },
      })
    );

    expect(await signInRemoteMcpServer(SIGN_IN_SERVER)).toBe('failed');

    expect(expoFetchMock).toHaveBeenCalled();
    for (const [url, init] of expoFetchMock.mock.calls) {
      expect(typeof url).toBe('string');
      expect(init).toMatchObject({ redirect: 'manual', credentials: 'omit' });
    }
    expect(globalFetchMock).not.toHaveBeenCalled();
    expect(openRemoteMcpAuthorization).not.toHaveBeenCalled();
  });

  it('completes sign-in through a server that answers without redirecting', async () => {
    const stored: Record<string, unknown> = {};
    readRemoteMcpOAuth.mockImplementation(() => Promise.resolve(stored));
    writeRemoteMcpOAuth.mockImplementation((_owner, patch) => {
      Object.assign(stored, patch);
      return Promise.resolve();
    });
    expoFetchMock.mockImplementation(url =>
      Promise.resolve(oauthEndpointResponse(new URL(url).pathname))
    );
    openRemoteMcpAuthorization.mockResolvedValue('kiloapp:///remote-mcp?code=abc&state=state-1');

    expect(await signInRemoteMcpServer(SIGN_IN_SERVER)).toBe('signed-in');

    expect(openRemoteMcpAuthorization).toHaveBeenCalledWith(
      expect.stringContaining('https://auth.example/authorize')
    );
    for (const [, init] of expoFetchMock.mock.calls) {
      expect(init).toMatchObject({ redirect: 'manual', credentials: 'omit' });
    }
    expect(globalFetchMock).not.toHaveBeenCalled();
    expect(writeRemoteMcpOAuth).toHaveBeenCalled();
  });
});

describe('the provider a sign-in runs with', () => {
  it('registers a fresh client instead of the stored one the server may have lost', async () => {
    readRemoteMcpOAuth.mockResolvedValue({ url: SERVER.url, client: { client_id: 'forgotten' } });
    const signIn = remoteMcpOAuthProvider(SERVER, { state: 'state-1', authorize: vi.fn() });

    expect(await signIn.clientInformation()).toBeUndefined();

    await signIn.saveClientInformation?.({ client_id: 'fresh', redirect_uris: [] });

    expect(await signIn.clientInformation()).toEqual({ client_id: 'fresh', redirect_uris: [] });
    expect(writeRemoteMcpOAuth).toHaveBeenCalledWith(
      expect.objectContaining(SERVER),
      expect.objectContaining({ client: expect.objectContaining({ client_id: 'fresh' }) })
    );
  });

  it('leaves discovery on the stored client', async () => {
    readRemoteMcpOAuth.mockResolvedValue({ url: SERVER.url, client: { client_id: 'stored' } });

    expect(await remoteMcpOAuthProvider(SERVER).clientInformation()).toEqual({
      client_id: 'stored',
    });
  });
});

describe('the provider for an inactive server', () => {
  const stored = {
    url: SERVER.url,
    tokens: { access_token: 'access', token_type: 'Bearer' },
    client: { client_id: 'stored' },
    verifier: 'verifier',
  };
  const inactiveServers: { state: string; servers: StoredRemoteMcpServer[] }[] = [
    { state: 'disabled', servers: [{ ...SIGN_IN_SERVER, enabled: false }] },
    { state: 'removed', servers: [] },
    {
      state: 'moved to another endpoint',
      servers: [{ ...SIGN_IN_SERVER, url: 'https://other.example/mcp' }],
    },
    {
      state: 'no longer using OAuth',
      servers: [{ ...SIGN_IN_SERVER, auth: { type: 'none' } }],
    },
  ];

  it.each(inactiveServers)(
    'returns, redirects, and saves nothing when the server is $state',
    async ({ servers }) => {
      listRemoteMcpServers.mockReturnValue(servers);
      readRemoteMcpOAuth.mockResolvedValue(stored);
      const authorize = vi.fn<(url: URL) => Promise<string | null>>();
      const provider = remoteMcpOAuthProvider(SERVER, { state: 'state-1', authorize });

      expect(await provider.tokens()).toBeUndefined();
      expect(await provider.clientInformation()).toBeUndefined();
      await expect(provider.codeVerifier()).rejects.toThrow('No PKCE verifier is saved');
      await provider.redirectToAuthorization(new URL('https://auth.example/authorize'));

      await provider.saveTokens({ access_token: 'new', token_type: 'Bearer' });
      await provider.saveClientInformation?.({ client_id: 'new', redirect_uris: [] });
      await provider.saveCodeVerifier('new-verifier');
      await provider.invalidateCredentials?.('all');

      expect(authorize).not.toHaveBeenCalled();
      expect(writeRemoteMcpOAuth).not.toHaveBeenCalled();
    }
  );

  it('does not return or save registered sign-in client information while disabled', async () => {
    const signIn = remoteMcpOAuthProvider(SERVER, { state: 'state-1', authorize: vi.fn() });
    await signIn.saveClientInformation?.({ client_id: 'fresh', redirect_uris: [] });

    listRemoteMcpServers.mockReturnValue([{ ...SIGN_IN_SERVER, enabled: false }]);
    writeRemoteMcpOAuth.mockClear();

    expect(await signIn.clientInformation()).toBeUndefined();
    await signIn.saveClientInformation?.({ client_id: 'later', redirect_uris: [] });

    expect(writeRemoteMcpOAuth).not.toHaveBeenCalled();
  });

  it('re-checks the server after reading stored credentials', async () => {
    readRemoteMcpOAuth.mockImplementation(() => {
      listRemoteMcpServers.mockReturnValue([]);
      return Promise.resolve(stored);
    });
    const provider = remoteMcpOAuthProvider(SERVER);

    expect(await provider.tokens()).toBeUndefined();

    listRemoteMcpServers.mockReturnValue([SIGN_IN_SERVER]);
    expect(await provider.clientInformation()).toBeUndefined();

    listRemoteMcpServers.mockReturnValue([SIGN_IN_SERVER]);
    await expect(provider.codeVerifier()).rejects.toThrow('No PKCE verifier is saved');
  });

  it('waits for the server list to load before reading stored state', async () => {
    let loaded = false;
    let started = false;
    const loadGate: { resolve: () => void } = { resolve: () => undefined };
    whenRemoteMcpServersLoaded.mockImplementation(() => {
      started = true;
      return new Promise<void>(resolve => {
        loadGate.resolve = () => {
          resolve();
        };
      });
    });
    listRemoteMcpServers.mockImplementation(() => (loaded ? [SIGN_IN_SERVER] : []));
    readRemoteMcpOAuth.mockResolvedValue(stored);
    const provider = remoteMcpOAuthProvider(SERVER);

    const pending = provider.tokens();
    expect(started).toBe(true);

    loaded = true;
    loadGate.resolve();

    expect(await pending).toEqual(stored.tokens);
  });

  it('stops reading and saving credentials after the auth epoch changes', async () => {
    listRemoteMcpServers.mockReturnValue([SIGN_IN_SERVER]);
    readRemoteMcpOAuth.mockResolvedValue(stored);
    const provider = remoteMcpOAuthProvider(SERVER);

    expect(await provider.tokens()).toEqual(stored.tokens);

    authEpoch.value += 1;
    expect(await provider.tokens()).toBeUndefined();
    expect(await provider.clientInformation()).toBeUndefined();
    await expect(provider.codeVerifier()).rejects.toThrow('No PKCE verifier is saved');
    writeRemoteMcpOAuth.mockClear();
    await provider.saveTokens({ access_token: 'new', token_type: 'Bearer' });
    expect(writeRemoteMcpOAuth).not.toHaveBeenCalled();
  });

  it('stops reading and saving credentials once sign-out starts before the auth epoch changes', async () => {
    listRemoteMcpServers.mockReturnValue([SIGN_IN_SERVER]);
    readRemoteMcpOAuth.mockResolvedValue(stored);
    const provider = remoteMcpOAuthProvider(SERVER);

    expect(await provider.tokens()).toEqual(stored.tokens);

    authEpoch.signOutActive = true;
    expect(await provider.tokens()).toBeUndefined();
    expect(await provider.clientInformation()).toBeUndefined();
    await expect(provider.codeVerifier()).rejects.toThrow('No PKCE verifier is saved');
    writeRemoteMcpOAuth.mockClear();
    await provider.saveTokens({ access_token: 'new', token_type: 'Bearer' });
    expect(writeRemoteMcpOAuth).not.toHaveBeenCalled();
  });

  it('reads and saves credentials for an enabled OAuth server at the same endpoint', async () => {
    listRemoteMcpServers.mockReturnValue([
      { ...SIGN_IN_SERVER, url: 'https://Remote.Example:443/mcp/' },
    ]);
    readRemoteMcpOAuth.mockResolvedValue(stored);
    const provider = remoteMcpOAuthProvider(SERVER);

    expect(await provider.tokens()).toEqual(stored.tokens);
    expect(await provider.clientInformation()).toEqual(stored.client);
    expect(await provider.codeVerifier()).toBe('verifier');

    await provider.saveTokens({ access_token: 'next', token_type: 'Bearer' });
    await provider.invalidateCredentials?.('tokens');

    expect(writeRemoteMcpOAuth).toHaveBeenCalledWith(expect.objectContaining(SERVER), {
      tokens: { access_token: 'next', token_type: 'Bearer' },
    });
    expect(writeRemoteMcpOAuth).toHaveBeenLastCalledWith(expect.objectContaining(SERVER), {
      tokens: undefined,
    });
  });
});
