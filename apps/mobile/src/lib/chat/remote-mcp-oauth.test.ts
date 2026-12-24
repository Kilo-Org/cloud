import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { RemoteMcpError } from '@kilocode/harness-sdk/plugins/remote-mcp';

import { authorizationCodeOf, signInRemoteMcpServer } from './remote-mcp-oauth';
import { remoteMcpOAuthProvider } from './remote-mcp-oauth-provider';
import { type StoredRemoteMcpServer } from './remote-mcp-store';

const {
  expoFetchMock,
  globalFetchMock,
  openRemoteMcpAuthorization,
  readRemoteMcpOAuth,
  writeRemoteMcpOAuth,
} = vi.hoisted(() => ({
  expoFetchMock: vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(),
  globalFetchMock: vi.fn(),
  openRemoteMcpAuthorization: vi.fn<(url: string) => Promise<string | null>>(),
  readRemoteMcpOAuth: vi.fn<(id: string, url: string) => Promise<object | undefined>>(),
  writeRemoteMcpOAuth: vi.fn<(owner: object, patch: object) => Promise<void>>(),
}));

vi.mock('expo-crypto', () => ({ randomUUID: () => 'state-1' }));
vi.mock('expo/fetch', () => ({ fetch: expoFetchMock }));
vi.mock('./remote-mcp-oauth-browser', () => ({ openRemoteMcpAuthorization }));
vi.mock('./remote-mcp-oauth-store', () => ({ readRemoteMcpOAuth, writeRemoteMcpOAuth }));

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
  expoFetchMock.mockReset();
  globalFetchMock.mockReset();
  vi.stubGlobal('fetch', globalFetchMock);
  openRemoteMcpAuthorization.mockReset();
  readRemoteMcpOAuth.mockReset().mockResolvedValue(undefined);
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

describe('the provider of a server that is no longer active', () => {
  it('refuses to read or write OAuth state without touching the store', async () => {
    const authorize = vi.fn();
    const provider = remoteMcpOAuthProvider(SERVER, { state: 'state-1', authorize }, () => false);

    await expect(provider.tokens()).rejects.toBeInstanceOf(RemoteMcpError);
    await expect(provider.clientInformation()).rejects.toBeInstanceOf(RemoteMcpError);
    await expect(
      provider.saveTokens({ access_token: 'a', token_type: 'Bearer' })
    ).rejects.toBeInstanceOf(RemoteMcpError);
    await expect(provider.invalidateCredentials?.('all')).rejects.toBeInstanceOf(RemoteMcpError);
    await expect(
      provider.redirectToAuthorization(new URL('https://auth.example/authorize'))
    ).rejects.toBeInstanceOf(RemoteMcpError);

    expect(readRemoteMcpOAuth).not.toHaveBeenCalled();
    expect(writeRemoteMcpOAuth).not.toHaveBeenCalled();
    expect(authorize).not.toHaveBeenCalled();
  });

  it('fences a store write to the server that started it', async () => {
    let active = true;
    writeRemoteMcpOAuth.mockImplementation((owner, _patch) => {
      active = false;
      const check = (owner as { readonly isActive?: () => boolean }).isActive;
      expect(check?.()).toBe(false);
      return Promise.resolve();
    });
    const provider = remoteMcpOAuthProvider(SERVER, undefined, () => active);

    await expect(
      provider.saveTokens({ access_token: 'a', token_type: 'Bearer' })
    ).rejects.toBeInstanceOf(RemoteMcpError);
  });

  it('refuses a token read that became inactive while the store was answering', async () => {
    let active = true;
    readRemoteMcpOAuth.mockImplementation(() => {
      active = false;
      return Promise.resolve({
        url: SERVER.url,
        tokens: { access_token: 'access', token_type: 'Bearer' },
      });
    });
    const provider = remoteMcpOAuthProvider(SERVER, undefined, () => active);

    let failure: unknown = undefined;
    try {
      await provider.tokens();
    } catch (error) {
      failure = error;
    }

    expect(failure).toBeInstanceOf(RemoteMcpError);
    expect(failure).toMatchObject({ kind: 'unauthorized' });
  });
});
