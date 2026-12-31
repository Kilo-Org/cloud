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
const TOKENS = { access_token: 'access', token_type: 'Bearer' };
const STORED = {
  url: SERVER.url,
  tokens: TOKENS,
  client: { client_id: 'stored' },
  verifier: 'stored-verifier',
};
const FRESH_CLIENT = { client_id: 'fresh', redirect_uris: [] };
const freshProvider = () =>
  remoteMcpOAuthProvider(SERVER, { state: 'state-1', authorize: vi.fn() });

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
    return json(
      { client_id: FRESH_CLIENT.client_id, redirect_uris: ['kiloapp:///remote-mcp'] },
      201
    );
  }
  if (pathname === '/token') {
    return json({ ...TOKENS, expires_in: 3600, refresh_token: 'refresh' });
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
  const codeOf = (query: string) => authorizationCodeOf(`kiloapp:///remote-mcp?${query}`, 's');

  it('accepts only the matching code and surfaces the server error', () => {
    expect(codeOf('code=abc&state=s')).toBe('abc');
    expect(() => codeOf('code=abc&state=other')).toThrow('state did not match');
    expect(() => codeOf('error=access_denied&error_description=Denied&state=s')).toThrow(
      'access_denied: Denied'
    );
  });

  it('rejects invalid state before inspecting an OAuth error', () => {
    expect(() => codeOf('error=access_denied&state=other')).toThrow(/state/iu);
    expect(() => authorizationCodeOf('kiloapp:///remote-mcp?code=abc&state=s', '')).toThrow(
      /state/iu
    );
  });

  it('rejects duplicate state and missing, duplicate, or empty code parameters', () => {
    expect(() => codeOf('code=abc&state=s&state=s')).toThrow(/multiple state/iu);
    expect(() => codeOf('state=s&code=a&code=b')).toThrow(/multiple code/iu);
    expect(() => codeOf('state=s&code=')).toThrow(/empty code/iu);
    expect(() => codeOf('state=s')).toThrow(/include a code/iu);
  });
});

describe('signing in to a remote server', () => {
  it('routes OAuth requests through expo/fetch with manual redirects and no cookies', async () => {
    expoFetchMock.mockResolvedValue(
      new Response(null, { status: 302, headers: { location: 'https://elsewhere.example/token' } })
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
    readRemoteMcpOAuth.mockResolvedValue(stored);
    writeRemoteMcpOAuth.mockImplementation((_owner, patch) => {
      Object.assign(stored, patch);
      return Promise.resolve();
    });
    expoFetchMock.mockImplementation(url =>
      Promise.resolve(oauthEndpointResponse(new URL(url).pathname))
    );
    openRemoteMcpAuthorization.mockResolvedValue('kiloapp:///remote-mcp?code=abc&state=state-1');

    expect(await signInRemoteMcpServer(SIGN_IN_SERVER)).toBe('signed-in');
    expect(openRemoteMcpAuthorization).toHaveBeenCalledWith(expect.stringContaining('/authorize'));
    expect(writeRemoteMcpOAuth).toHaveBeenCalled();
  });
});

describe('the provider a sign-in runs with', () => {
  it('keeps a fresh client and verifier in memory until tokens are saved', async () => {
    readRemoteMcpOAuth.mockResolvedValue({ ...STORED, client: { client_id: 'forgotten' } });
    const signIn = freshProvider();

    expect(await signIn.clientInformation()).toBeUndefined();
    await expect(signIn.codeVerifier()).rejects.toThrow('No PKCE verifier is saved');
    await signIn.saveClientInformation?.(FRESH_CLIENT);
    await signIn.saveCodeVerifier('fresh-verifier');

    expect(await signIn.clientInformation()).toEqual(FRESH_CLIENT);
    expect(await signIn.codeVerifier()).toBe('fresh-verifier');
    expect(writeRemoteMcpOAuth).not.toHaveBeenCalled();

    await signIn.saveTokens(TOKENS);
    expect(writeRemoteMcpOAuth).toHaveBeenCalledTimes(1);
    expect(writeRemoteMcpOAuth).toHaveBeenCalledWith(expect.objectContaining(SERVER), {
      tokens: TOKENS,
      client: FRESH_CLIENT,
      verifier: undefined,
    });
    await expect(signIn.codeVerifier()).rejects.toThrow('No PKCE verifier is saved');

    await freshProvider().saveTokens(TOKENS);
    const patch = writeRemoteMcpOAuth.mock.calls[1]?.[1] as Record<string, unknown>;
    expect(patch).toEqual({ tokens: TOKENS, verifier: undefined });
    expect(patch).not.toHaveProperty('client');
  });

  it('leaves the stored client and verifier untouched when sign-in ends before tokens', async () => {
    readRemoteMcpOAuth.mockResolvedValue(STORED);
    const signIn = freshProvider();

    await signIn.saveClientInformation?.(FRESH_CLIENT);
    await signIn.saveCodeVerifier('fresh-verifier');

    expect(writeRemoteMcpOAuth).not.toHaveBeenCalled();
    expect(await remoteMcpOAuthProvider(SERVER).clientInformation()).toEqual(STORED.client);
    expect(await remoteMcpOAuthProvider(SERVER).codeVerifier()).toBe('stored-verifier');
  });

  it('clears pending registration without touching durable credentials', async () => {
    readRemoteMcpOAuth.mockResolvedValue(STORED);
    const signIn = freshProvider();
    await signIn.saveClientInformation?.(FRESH_CLIENT);
    await signIn.saveCodeVerifier('fresh-verifier');

    await signIn.invalidateCredentials?.('client');
    expect(await signIn.clientInformation()).toBeUndefined();
    expect(await signIn.codeVerifier()).toBe('fresh-verifier');
    expect(writeRemoteMcpOAuth).not.toHaveBeenCalled();

    await signIn.invalidateCredentials?.('verifier');
    await expect(signIn.codeVerifier()).rejects.toThrow('No PKCE verifier is saved');
    expect(writeRemoteMcpOAuth).not.toHaveBeenCalled();

    await signIn.saveClientInformation?.({ client_id: 'fresh-2', redirect_uris: [] });
    await signIn.saveCodeVerifier('fresh-verifier-2');
    await signIn.invalidateCredentials?.('all');

    expect(await signIn.clientInformation()).toBeUndefined();
    await expect(signIn.codeVerifier()).rejects.toThrow('No PKCE verifier is saved');
    expect(writeRemoteMcpOAuth).toHaveBeenCalledTimes(1);
    expect(writeRemoteMcpOAuth).toHaveBeenLastCalledWith(expect.objectContaining(SERVER), {
      tokens: undefined,
      client: undefined,
      verifier: undefined,
    });
  });
});

describe('the provider for an inactive server', () => {
  const inactiveServers: { state: string; servers: StoredRemoteMcpServer[] }[] = [
    { state: 'disabled', servers: [{ ...SIGN_IN_SERVER, enabled: false }] },
    { state: 'removed', servers: [] },
    { state: 'moved endpoint', servers: [{ ...SIGN_IN_SERVER, url: 'https://other.example/mcp' }] },
    { state: 'no OAuth', servers: [{ ...SIGN_IN_SERVER, auth: { type: 'none' } }] },
  ];

  it.each(inactiveServers)(
    'returns, redirects, and saves nothing when the server is $state',
    async ({ servers }) => {
      listRemoteMcpServers.mockReturnValue(servers);
      readRemoteMcpOAuth.mockResolvedValue(STORED);
      const authorize = vi.fn<(url: URL) => Promise<string | null>>();
      const provider = remoteMcpOAuthProvider(SERVER, { state: 'state-1', authorize });

      expect(await provider.tokens()).toBeUndefined();
      expect(await provider.clientInformation()).toBeUndefined();
      await expect(provider.codeVerifier()).rejects.toThrow('No PKCE verifier is saved');
      await provider.redirectToAuthorization(new URL('https://auth.example/authorize'));

      await provider.saveTokens(TOKENS);
      await provider.saveClientInformation?.({ client_id: 'new', redirect_uris: [] });
      await provider.saveCodeVerifier('new-verifier');
      await provider.invalidateCredentials?.('all');

      expect(authorize).not.toHaveBeenCalled();
      expect(writeRemoteMcpOAuth).not.toHaveBeenCalled();
    }
  );

  it('does not return or save registered sign-in client information while disabled', async () => {
    const signIn = freshProvider();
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
      return Promise.resolve(STORED);
    });
    const provider = remoteMcpOAuthProvider(SERVER);

    expect(await provider.tokens()).toBeUndefined();
    listRemoteMcpServers.mockReturnValue([SIGN_IN_SERVER]);
    expect(await provider.clientInformation()).toBeUndefined();
    await expect(provider.codeVerifier()).rejects.toThrow('No PKCE verifier is saved');
  });

  it('waits for the server list to load before reading stored state', async () => {
    let loaded = false;
    let release: () => void = () => undefined;
    whenRemoteMcpServersLoaded.mockImplementation(
      () =>
        new Promise<void>(resolve => {
          release = resolve;
        })
    );
    listRemoteMcpServers.mockImplementation(() => (loaded ? [SIGN_IN_SERVER] : []));
    readRemoteMcpOAuth.mockResolvedValue(STORED);
    const pending = remoteMcpOAuthProvider(SERVER).tokens();
    expect(whenRemoteMcpServersLoaded).toHaveBeenCalled();
    loaded = true;
    release();
    expect(await pending).toEqual(STORED.tokens);
  });

  const stoppedCredentials = [
    { state: 'the auth epoch changes', epoch: 1, signOutActive: false },
    { state: 'sign-out starts', epoch: 0, signOutActive: true },
  ];

  it.each(stoppedCredentials)(
    'stops reading and saving credentials when $state',
    async ({ epoch, signOutActive }) => {
      listRemoteMcpServers.mockReturnValue([SIGN_IN_SERVER]);
      readRemoteMcpOAuth.mockResolvedValue(STORED);
      const provider = remoteMcpOAuthProvider(SERVER);

      expect(await provider.tokens()).toEqual(STORED.tokens);
      authEpoch.value = epoch;
      authEpoch.signOutActive = signOutActive;
      expect(await provider.tokens()).toBeUndefined();
      expect(await provider.clientInformation()).toBeUndefined();
      await expect(provider.codeVerifier()).rejects.toThrow('No PKCE verifier is saved');
      writeRemoteMcpOAuth.mockClear();
      await provider.saveTokens(TOKENS);
      expect(writeRemoteMcpOAuth).not.toHaveBeenCalled();
    }
  );

  it('reads and saves credentials for an enabled OAuth server at the same endpoint', async () => {
    listRemoteMcpServers.mockReturnValue([
      { ...SIGN_IN_SERVER, url: 'https://Remote.Example:443/mcp/' },
    ]);
    readRemoteMcpOAuth.mockResolvedValue(STORED);
    const provider = remoteMcpOAuthProvider(SERVER);

    await provider.saveCodeVerifier('verifier');
    await provider.redirectToAuthorization(new URL('https://auth.example/authorize'));
    expect(openRemoteMcpAuthorization).not.toHaveBeenCalled();
    expect(writeRemoteMcpOAuth).not.toHaveBeenCalled();
    expect(provider.takeAuthorizationCode()).toBeUndefined();

    expect(await provider.tokens()).toEqual(STORED.tokens);
    expect(await provider.clientInformation()).toEqual(STORED.client);
    expect(await provider.codeVerifier()).toBe('stored-verifier');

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
