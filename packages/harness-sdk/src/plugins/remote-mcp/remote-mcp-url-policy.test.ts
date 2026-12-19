import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';
import { guardedProvider } from './credential.js';
import {
  remoteMcpSignIn,
  type RemoteMcpClientDeps,
  type RemoteMcpOAuthClient,
  type RemoteMcpOAuthClientMetadata,
  type RemoteMcpOAuthProvider,
  type RemoteMcpOAuthTokens,
} from './index.js';
import { run } from './remote-mcp-fixture.js';
import { memoryProvider, oauthServerFor } from './remote-mcp-oauth-fixture.js';
import { makeUrlPolicy, RemoteMcpUrlPolicyError } from './url.js';

const metadataAddress = [169, 254, 169, 254].join('.');
const publicServer = 'https://mcp.example.com/mcp';
const recordingFetch = (
  answer: (url: URL) => Response
): { fetch: RemoteMcpClientDeps['fetch']; redirects: (string | undefined)[] } => {
  const redirects: (string | undefined)[] = [];
  const fetchFn: RemoteMcpClientDeps['fetch'] = async (input, init) => {
    redirects.push(init?.redirect);
    const url = new URL(typeof input === 'string' ? input : input.href);
    return answer(url);
  };
  return { fetch: fetchFn, redirects };
};
const discoveryError = (
  calls: ReturnType<typeof recordingFetch>,
  authProvider: Parameters<typeof remoteMcpSignIn>[1]['authProvider']
) =>
  run(
    Effect.flip(remoteMcpSignIn(oauthServerFor(publicServer), { fetch: calls.fetch, authProvider }))
  );
const frozenProvider = (
  base: RemoteMcpOAuthProvider,
  redirected: URL[]
): RemoteMcpOAuthProvider =>
  Object.freeze({
    redirectUrl: base.redirectUrl,
    clientMetadata: base.clientMetadata,
    clientInformation: () => base.clientInformation(),
    tokens: () => base.tokens(),
    saveTokens: (tokens: RemoteMcpOAuthTokens) => base.saveTokens(tokens),
    redirectToAuthorization: (url: URL) => {
      redirected.push(url);
    },
    saveCodeVerifier: (verifier: string) => base.saveCodeVerifier(verifier),
    codeVerifier: () => base.codeVerifier(),
    state: () => 'frozen-state',
  });

class PrivateStateProvider implements RemoteMcpOAuthProvider {
  readonly #metadata: RemoteMcpOAuthClientMetadata = {
    client_name: 'Harness test',
    redirect_uris: ['kiloapp:///remote-mcp'],
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: 'none',
  };
  readonly redirectUrl = 'kiloapp:///remote-mcp';
  #client: RemoteMcpOAuthClient | undefined = undefined;
  #tokens: RemoteMcpOAuthTokens | undefined = undefined;
  #verifier = '';
  readonly #state = 'private-state';
  #redirected: URL | undefined = undefined;

  get clientMetadata(): RemoteMcpOAuthClientMetadata {
    return this.#metadata;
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

  redirectToAuthorization(url: URL): void {
    this.#redirected = url;
  }

  saveCodeVerifier(verifier: string): void {
    this.#verifier = verifier;
  }

  codeVerifier(): string {
    return this.#verifier;
  }

  state(): string {
    return this.#state;
  }

  lastRedirect(): URL | undefined {
    return this.#redirected;
  }
}

describe('the remote MCP URL policy', () => {
  it('rejects a server on the home.arpa special-use domain', async () => {
    const seen: string[] = [];
    const fetchFn = async (input: string | URL): Promise<Response> => {
      seen.push(String(input));
      return new Response('', { status: 500 });
    };
    const error = await run(
      Effect.flip(
        remoteMcpSignIn(oauthServerFor(`https://${['home', 'arpa'].join('.')}/mcp`), {
          fetch: fetchFn,
          authProvider: memoryProvider(),
        })
      )
    );
    expect(error.kind).toBe('protocol');
    expect(seen).toEqual([]);
  });

  it('preserves optional provider members and does not invent missing ones', async () => {
    const base = memoryProvider();
    const provider: RemoteMcpOAuthProvider = {
      redirectUrl: base.redirectUrl,
      clientMetadata: base.clientMetadata,
      clientInformation: () => base.clientInformation(),
      tokens: () => base.tokens(),
      saveTokens: tokens => base.saveTokens(tokens),
      redirectToAuthorization: url => base.redirectToAuthorization(url),
      saveCodeVerifier: verifier => base.saveCodeVerifier(verifier),
      codeVerifier: () => base.codeVerifier(),
      state: () => 'caller-state',
      validateResourceURL: async serverUrl => new URL(serverUrl),
    };
    const guarded = guardedProvider(provider, makeUrlPolicy('https://mcp.example.com/mcp'));
    const resolved = await guarded.validateResourceURL?.('https://mcp.example.com/mcp');
    expect(guarded.state?.()).toBe('caller-state');
    expect(resolved?.href).toBe('https://mcp.example.com/mcp');
    expect('saveClientInformation' in guarded).toBeFalsy();
    expect('invalidateCredentials' in guarded).toBeFalsy();
  });
});

describe('guarding a frozen provider', () => {
  it('keeps its frozen members usable', async () => {
    const redirected: URL[] = [];
    const provider = frozenProvider(memoryProvider(), redirected);
    const guarded = guardedProvider(provider, makeUrlPolicy('https://mcp.example.com/mcp'));
    const tokens = { access_token: 'token-1', token_type: 'Bearer' };
    await guarded.saveTokens(tokens);
    expect(await guarded.tokens()).toEqual(tokens);
    expect(guarded.state?.()).toBe('frozen-state');
    expect(guarded.redirectUrl).toBe('kiloapp:///remote-mcp');
  });

  it('refuses an authorization URL outside the policy', async () => {
    const redirected: URL[] = [];
    const provider = frozenProvider(memoryProvider(), redirected);
    const guarded = guardedProvider(provider, makeUrlPolicy('https://mcp.example.com/mcp'));
    await guarded.redirectToAuthorization(new URL('https://auth.example.com/authorize'));
    await expect(
      Promise.resolve(guarded.redirectToAuthorization(new URL('http://example.test/authorize')))
    ).rejects.toThrow();
    expect(redirected.map(url => url.origin)).toEqual(['https://auth.example.com']);
  });
});

describe('a redirect response from a remote server', () => {
  it('is refused and its reply released', async () => {
    let cancelled = false;
    const calls = recordingFetch(
      () =>
        new Response(
          new ReadableStream({
            cancel: () => {
              cancelled = true;
            },
          }),
          { status: 302, headers: { location: `https://${metadataAddress}/latest/meta-data/` } }
        )
    );
    const error = await discoveryError(calls, memoryProvider());
    expect(error.kind).toBe('protocol');
    expect(error.cause).toBeInstanceOf(RemoteMcpUrlPolicyError);
    expect(calls.redirects).toEqual(['manual']);
    expect(cancelled).toBe(true);
  });

  it('is refused when the fetch followed it anyway', async () => {
    const calls = recordingFetch(() => {
      const response = new Response('', { status: 200 });
      Object.defineProperty(response, 'redirected', { value: true });
      Object.defineProperty(response, 'url', { value: publicServer });
      return response;
    });
    const error = await discoveryError(calls, memoryProvider());
    expect(error.kind).toBe('protocol');
    expect(error.cause).toBeInstanceOf(RemoteMcpUrlPolicyError);
  });
});

describe('a reply whose final URL is outside the policy', () => {
  it('is refused', async () => {
    const calls = recordingFetch(() => {
      const response = new Response('', { status: 200 });
      Object.defineProperty(response, 'url', {
        value: `https://${metadataAddress}/latest/meta-data/`,
      });
      return response;
    });
    const error = await discoveryError(calls, memoryProvider());
    expect(error.kind).toBe('protocol');
    expect(error.cause).toBeInstanceOf(RemoteMcpUrlPolicyError);
  });

  it('does not treat a generic network error as a redirect', async () => {
    const calls = recordingFetch(() => {
      throw new Error(`getaddrinfo ENOTFOUND ${['redirect', 'example', 'com'].join('.')}`);
    });
    const error = await discoveryError(calls, memoryProvider());
    expect(error.kind).toBe('unreachable');
    expect(calls.redirects.every(redirect => redirect === 'manual')).toBe(true);
  });
});

describe('guarding a class-based provider', () => {
  it('keeps methods and getters working across private fields', async () => {
    const provider = new PrivateStateProvider();
    const guarded = guardedProvider(provider, makeUrlPolicy('https://mcp.example.com/mcp'));
    const tokens = { access_token: 'token-1', token_type: 'Bearer' };
    await guarded.saveTokens(tokens);
    expect(await guarded.tokens()).toEqual(tokens);
    await guarded.saveCodeVerifier('verifier-1');
    expect(await guarded.codeVerifier()).toBe('verifier-1');
    expect([guarded.state?.(), guarded.clientMetadata.client_name]).toEqual([
      'private-state',
      'Harness test',
    ]);
    await guarded.redirectToAuthorization(new URL('https://auth.example.com/authorize'));
    expect(provider.lastRedirect()?.origin).toBe('https://auth.example.com');
  });
});
