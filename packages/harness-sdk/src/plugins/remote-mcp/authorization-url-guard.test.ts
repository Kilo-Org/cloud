import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';
import {
  guardAuthorizationProvider,
  RemoteMcpAuthorizationUrlError,
} from './authorization-url.js';
import {
  remoteMcpClient,
  remoteMcpSignIn,
  type RemoteMcpOAuthClient,
  type RemoteMcpOAuthClientMetadata,
  type RemoteMcpOAuthProvider,
  type RemoteMcpOAuthTokens,
} from './index.js';
import { run } from './remote-mcp-fixture.js';
import { memoryProvider, oauthServerFor, serveOAuth } from './remote-mcp-oauth-fixture.js';

const ipv4 = (...octets: readonly number[]): string => octets.join('.');
const host = (...labels: readonly string[]): string => labels.join('.');
const origin = (hostname: string, scheme = 'https', port?: number): string =>
  `${scheme}://${hostname}${port === undefined ? '' : `:${String(port)}`}`;
const authorize = (hostname: string, scheme = 'https', port?: number): string =>
  `${origin(hostname, scheme, port)}/authorize`;
const privateAuthorizationEndpoint = (...octets: readonly number[]): string =>
  `https://${octets.join('.')}/authorize`;
const httpsServer = new URL(`${origin(host('mcp', 'example', 'com'))}/mcp`);

class ReceiverProvider implements RemoteMcpOAuthProvider {
  readonly clientMetadata: RemoteMcpOAuthClientMetadata = {
    client_name: 'Harness test',
    redirect_uris: ['kiloapp:///remote-mcp'],
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: 'none',
  };
  #tokens: RemoteMcpOAuthTokens | undefined;
  #client: RemoteMcpOAuthClient | undefined;
  #verifier = '';
  #redirects = 0;

  get redirectUrl(): string {
    return `kiloapp:///${['remote', 'mcp'].join('-')}`;
  }

  get redirects(): number {
    return this.#redirects;
  }

  clientInformation(): RemoteMcpOAuthClient | undefined {
    return this.#client;
  }

  saveClientInformation(client: RemoteMcpOAuthClient): void {
    this.#client = client;
  }

  tokens(): RemoteMcpOAuthTokens | undefined {
    return this.#tokens;
  }

  saveTokens(tokens: RemoteMcpOAuthTokens): void {
    this.#tokens = tokens;
  }

  redirectToAuthorization(_authorizationUrl: URL): Promise<void> {
    this.#redirects += 1;
    return Promise.resolve();
  }

  saveCodeVerifier(codeVerifier: string): void {
    this.#verifier = codeVerifier;
  }

  codeVerifier(): string {
    return this.#verifier;
  }
}

const privateEndpointProvider = async (): Promise<{
  readonly authProvider: Omit<ReturnType<typeof memoryProvider>, 'redirectToAuthorization'> & {
    redirectToAuthorization: (url: URL) => Promise<void>;
  };
  readonly opened: () => number;
}> => {
  const base = memoryProvider({ turnsBack: true });
  await base.saveClientInformation?.({ client_id: 'client-1' });
  let opened = 0;
  return {
    authProvider: {
      ...base,
      redirectToAuthorization: async (_url: URL) => {
        opened += 1;
      },
    },
    opened: () => opened,
  };
};

const frozenProvider = (opened: string[]): RemoteMcpOAuthProvider =>
  Object.freeze({
    redirectUrl: 'kiloapp:///remote-mcp',
    clientMetadata: {
      client_name: 'Harness test',
      redirect_uris: ['kiloapp:///remote-mcp'],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    } satisfies RemoteMcpOAuthClientMetadata,
    clientInformation: () => ({ client_id: 'client-1' }),
    saveClientInformation: () => {},
    tokens: () => ({ access_token: 'token-1', token_type: 'Bearer' }),
    redirectToAuthorization: async (url: URL) => {
      opened.push(url.href);
    },
    saveCodeVerifier: () => {},
    codeVerifier: () => '',
    saveTokens: () => {},
  } satisfies RemoteMcpOAuthProvider);

describe('guarding an oauth provider', () => {
  it('validates redirects without mutating the caller provider', async () => {
    let opened = 0;
    const base = memoryProvider({ turnsBack: true });
    const provider = {
      ...base,
      redirectToAuthorization: async (_url: URL) => {
        opened += 1;
      },
    };
    const guarded = guardAuthorizationProvider(provider, httpsServer);
    expect([guarded.redirectUrl, guarded.clientMetadata]).toEqual([
      provider.redirectUrl,
      provider.clientMetadata,
    ]);
    await guarded.redirectToAuthorization(new URL(authorize(host('auth', 'example', 'com'))));
    expect(opened).toBe(1);
    await expect(
      guarded.redirectToAuthorization(new URL(authorize(ipv4(127, 0, 0, 1))))
    ).rejects.toBeInstanceOf(RemoteMcpAuthorizationUrlError);
    expect(opened).toBe(1);
  });

  it('leaves the caller provider untouched', () => {
    const base = memoryProvider({ turnsBack: true });
    const original = Reflect.get(base, 'redirectToAuthorization');
    const redirect = (_url: URL): Promise<void> => Promise.resolve();
    const provider = { ...base, redirectToAuthorization: redirect };
    guardAuthorizationProvider(provider, httpsServer);
    expect(Reflect.get(provider, 'redirectToAuthorization')).toBe(redirect);
    expect(Reflect.get(base, 'redirectToAuthorization')).toBe(original);
  });

  it('does not parse the server URL before a redirect arrives', () => {
    expect(() => guardAuthorizationProvider(memoryProvider(), 'not a url')).not.toThrow();
  });
});

describe('guarding provider methods', () => {
  it('binds provider methods to the original provider', async () => {
    const provider = new ReceiverProvider();
    const guarded = guardAuthorizationProvider(provider, httpsServer);
    guarded.saveTokens({ access_token: 'token-1', token_type: 'Bearer' });
    expect(guarded.tokens()).toMatchObject({ access_token: 'token-1' });
    expect(provider.tokens()).toMatchObject({ access_token: 'token-1' });
    guarded.saveClientInformation({ client_id: 'client-1' });
    expect(guarded.clientInformation()).toEqual({ client_id: 'client-1' });
    expect(guarded.redirectUrl).toBe(provider.redirectUrl);
    await guarded.redirectToAuthorization(new URL(authorize(host('auth', 'example', 'com'))));
    expect(provider.redirects).toBe(1);
  });
});

describe('guarding a frozen provider', () => {
  it('validates redirects from a frozen provider', async () => {
    const opened: string[] = [];
    const provider = frozenProvider(opened);
    const guarded = guardAuthorizationProvider(provider, httpsServer);
    expect(guarded.redirectUrl).toBe(provider.redirectUrl);
    expect(guarded.tokens()).toEqual({ access_token: 'token-1', token_type: 'Bearer' });
    await guarded.redirectToAuthorization(new URL(authorize(host('auth', 'example', 'com'))));
    expect(opened).toHaveLength(1);
    await expect(
      guarded.redirectToAuthorization(new URL(authorize(ipv4(127, 0, 0, 1))))
    ).rejects.toBeInstanceOf(RemoteMcpAuthorizationUrlError);
    expect(opened).toHaveLength(1);
  });
});

describe('guarding oauth sign-in endpoints', () => {
  it('reports a malformed server URL as a typed sign-in failure', async () => {
    const provider = memoryProvider({ turnsBack: true });
    const error = await run(
      Effect.flip(remoteMcpSignIn(oauthServerFor('not a url'), { fetch, authProvider: provider }))
    );
    expect(error.kind).toBe('unreachable');
  });

  it('reports a malformed server URL as a typed client failure', async () => {
    const provider = memoryProvider({ turnsBack: true });
    const error = await run(
      Effect.flip(
        remoteMcpClient(oauthServerFor('not a url'), { fetch, authProvider: provider }).tools
      )
    );
    expect(error.kind).toBe('unreachable');
  });

  it('refuses a private authorization endpoint without opening it', async () => {
    const served = await serveOAuth(privateAuthorizationEndpoint(10, 0, 0, 1));
    const { authProvider, opened } = await privateEndpointProvider();
    const error = await run(
      Effect.flip(remoteMcpSignIn(oauthServerFor(served.url), { fetch, authProvider }))
    );
    expect(error.kind).toBe('protocol');
    expect(error.cause).toBeInstanceOf(Error);
    expect(opened()).toBe(0);
  });

  it('refuses a private authorization endpoint during a client challenge', async () => {
    const served = await serveOAuth(privateAuthorizationEndpoint(192, 168, 1, 10));
    const { authProvider, opened } = await privateEndpointProvider();
    const error = await run(
      Effect.flip(remoteMcpClient(oauthServerFor(served.url), { fetch, authProvider }).tools)
    );
    expect(error.kind).toBe('protocol');
    expect(opened()).toBe(0);
  });
});
