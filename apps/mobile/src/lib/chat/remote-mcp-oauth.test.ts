import { beforeEach, describe, expect, it, vi } from 'vitest';

import { authorizationCodeOf } from './remote-mcp-oauth';
import { remoteMcpOAuthProvider } from './remote-mcp-oauth-provider';

const { openRemoteMcpAuthorization, readRemoteMcpOAuth, writeRemoteMcpOAuth, world } = vi.hoisted(
  () => ({
    openRemoteMcpAuthorization: vi.fn<(url: string) => Promise<string | null>>(),
    readRemoteMcpOAuth: vi.fn<(id: string, url: string) => Promise<object | undefined>>(),
    writeRemoteMcpOAuth: vi.fn<(owner: object, patch: object) => Promise<void>>(),
    world: {
      servers: [] as {
        id: string;
        name: string;
        url: string;
        auth: { type: string };
        enabled: boolean;
      }[],
      epoch: 0,
    },
  })
);

vi.mock('expo-crypto', () => ({ randomUUID: () => 'state-1' }));
vi.mock('./remote-mcp-oauth-browser', () => ({ openRemoteMcpAuthorization }));
vi.mock('./remote-mcp-oauth-store', () => ({ readRemoteMcpOAuth, writeRemoteMcpOAuth }));
vi.mock('./remote-mcp-store', () => ({ listRemoteMcpServers: () => world.servers }));
vi.mock('@/lib/auth/auth-epoch', () => ({
  currentAuthEpoch: () => world.epoch,
  isCurrentAuthEpoch: (epoch: number) => epoch === world.epoch,
}));

const SERVER = { id: 'remote', url: 'https://remote.example/mcp' };

function oauthServer(fields: Partial<(typeof world.servers)[number]> = {}) {
  return {
    id: SERVER.id,
    name: 'Remote',
    url: SERVER.url,
    auth: { type: 'oauth' },
    enabled: true,
    ...fields,
  };
}

beforeEach(() => {
  openRemoteMcpAuthorization.mockReset();
  readRemoteMcpOAuth.mockReset().mockResolvedValue(undefined);
  writeRemoteMcpOAuth.mockReset().mockResolvedValue(undefined);
  world.servers = [oauthServer()];
  world.epoch = 0;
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

describe('a provider whose server is no longer available', () => {
  it('reads no stored token or client once the server is disabled', async () => {
    readRemoteMcpOAuth.mockResolvedValue({
      url: SERVER.url,
      tokens: { access_token: 'secret', token_type: 'Bearer' },
      client: { client_id: 'stored' },
    });
    const provider = remoteMcpOAuthProvider(SERVER);
    world.servers = [oauthServer({ enabled: false })];

    expect(await provider.tokens()).toBeUndefined();
    expect(await provider.clientInformation()).toBeUndefined();
    expect(readRemoteMcpOAuth).not.toHaveBeenCalled();
  });

  it('reads no stored token once the server is deleted or its endpoint moved', async () => {
    readRemoteMcpOAuth.mockResolvedValue({
      url: SERVER.url,
      tokens: { access_token: 'secret', token_type: 'Bearer' },
    });
    const provider = remoteMcpOAuthProvider(SERVER);

    world.servers = [];
    expect(await provider.tokens()).toBeUndefined();

    world.servers = [oauthServer({ url: 'https://moved.example/mcp' })];
    expect(await provider.tokens()).toBeUndefined();
    expect(readRemoteMcpOAuth).not.toHaveBeenCalled();
  });

  it('reads no stored token once the server no longer uses OAuth or the auth epoch moved', async () => {
    readRemoteMcpOAuth.mockResolvedValue({
      url: SERVER.url,
      tokens: { access_token: 'secret', token_type: 'Bearer' },
    });
    const movedAuth = remoteMcpOAuthProvider(SERVER);
    world.servers = [oauthServer({ auth: { type: 'none' } })];
    expect(await movedAuth.tokens()).toBeUndefined();

    world.servers = [oauthServer()];
    const previousEpoch = remoteMcpOAuthProvider(SERVER);
    world.epoch += 1;
    expect(await previousEpoch.tokens()).toBeUndefined();
    expect(readRemoteMcpOAuth).not.toHaveBeenCalled();
  });

  it('ignores credential writes and invalidations once the server is disabled', async () => {
    const provider = remoteMcpOAuthProvider(SERVER);
    world.servers = [oauthServer({ enabled: false })];

    await provider.saveClientInformation?.({ client_id: 'fresh', redirect_uris: [] });
    await provider.saveTokens({ access_token: 'secret', token_type: 'Bearer' });
    await provider.invalidateCredentials?.('all');

    expect(writeRemoteMcpOAuth).not.toHaveBeenCalled();
  });

  it('still lets an explicit sign-in register a client and save its tokens', async () => {
    const signIn = remoteMcpOAuthProvider(SERVER, { state: 'state-1', authorize: vi.fn() });
    world.servers = [oauthServer({ enabled: false })];
    writeRemoteMcpOAuth.mockClear();

    await signIn.saveClientInformation?.({ client_id: 'fresh', redirect_uris: [] });
    await signIn.saveTokens({ access_token: 'secret', token_type: 'Bearer' });

    expect(await signIn.clientInformation()).toEqual({ client_id: 'fresh', redirect_uris: [] });
    expect(writeRemoteMcpOAuth).toHaveBeenCalledTimes(2);
  });
});
