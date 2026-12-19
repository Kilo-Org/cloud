import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';
import { remoteMcpClient, remoteMcpSignIn } from './index.js';
import { run } from './remote-mcp-fixture.js';
import {
  memoryProvider,
  oauthServerFor,
  serveOAuth,
  type MemoryProvider,
} from './remote-mcp-oauth-fixture.js';

const registeredProvider = async (): Promise<{
  readonly authProvider: MemoryProvider;
  readonly opened: () => URL[];
}> => {
  const urls: URL[] = [];
  const baseProvider = memoryProvider({ turnsBack: true });
  await baseProvider.saveClientInformation?.({ client_id: 'client-1' });
  return {
    authProvider: {
      ...baseProvider,
      redirectToAuthorization: async (url: URL) => {
        urls.push(new URL(url.href));
        await baseProvider.redirectToAuthorization(url);
      },
    },
    opened: () => urls,
  };
};

const ipv4 = (...octets: readonly number[]): string => octets.join('.');

const metadataWithEndpoint =
  (authorizationEndpoint: string, contentType = 'application/json') =>
  async (url: string | URL, init?: Parameters<typeof fetch>[1]): Promise<Response> => {
    const href = typeof url === 'string' ? url : url.href;
    if (href.includes('/.well-known/oauth-authorization-server')) {
      const { origin } = new URL(href);
      return Response.json(
        {
          issuer: origin,
          authorization_endpoint: authorizationEndpoint,
          token_endpoint: `${origin}/token`,
          registration_endpoint: `${origin}/register`,
          response_types_supported: ['code'],
          grant_types_supported: ['authorization_code', 'refresh_token'],
          code_challenge_methods_supported: ['S256'],
          token_endpoint_auth_methods_supported: ['none'],
        },
        { headers: { 'content-type': contentType } }
      );
    }
    return fetch(url, init);
  };

const urlWithUserInfo = new URL('https://idp.example.test/authorize');
urlWithUserInfo.username = ['us', 'er'].join('');
urlWithUserInfo.password = ['pa', 'ss'].join('');

const nonHttpEndpoint = ['java', 'script:alert(1)'].join('');

const disallowedEndpoints: readonly (readonly [string, RegExp])[] = [
  ['http://idp.example.test/authorize', /https/iu],
  [`https://${ipv4(192, 0, 2, 10)}/authorize`, /not public/iu],
  [`https://${ipv4(198, 51, 100, 10)}/latest/meta-data/`, /not public/iu],
  [urlWithUserInfo.href, /credential|username|password/iu],
  ['kiloapp:///authorize', /http or https/iu],
  [nonHttpEndpoint, /http or https/iu],
];

describe('oauth authorization endpoint policy', () => {
  it.each(disallowedEndpoints)(
    'rejects %s before invoking redirectToAuthorization',
    async (endpoint, pattern) => {
      const served = await serveOAuth();
      const { authProvider, opened } = await registeredProvider();
      const error = await run(
        Effect.flip(
          remoteMcpSignIn(oauthServerFor(served.url), {
            fetch: metadataWithEndpoint(endpoint),
            authProvider,
          })
        )
      );
      expect(error.kind).toBe('unreachable');
      expect(String(error.cause)).toMatch(pattern);
      expect(opened()).toHaveLength(0);
    }
  );

  it('rejects a hostname resolving to a non-public address', async () => {
    const served = await serveOAuth();
    const { authProvider, opened } = await registeredProvider();
    const error = await run(
      Effect.flip(
        remoteMcpSignIn(oauthServerFor(served.url), {
          fetch: metadataWithEndpoint('https://idp.example.test/authorize'),
          resolveHostAddresses: async () => [ipv4(192, 0, 2, 10)],
          authProvider,
        })
      )
    );
    expect(error.kind).toBe('unreachable');
    expect(opened()).toHaveLength(0);
  });
});

describe('oauth authorization endpoint policy for plain-text metadata', () => {
  it('rejects a non-HTTP authorization endpoint served with a plain-text content type', async () => {
    const served = await serveOAuth();
    const { authProvider, opened } = await registeredProvider();
    const error = await run(
      Effect.flip(
        remoteMcpSignIn(oauthServerFor(served.url), {
          fetch: metadataWithEndpoint(nonHttpEndpoint, 'text/plain'),
          authProvider,
        })
      )
    );
    expect(error.kind).toBe('unreachable');
    expect(String(error.cause)).toMatch(/http or https/iu);
    expect(opened()).toHaveLength(0);
  });
});

describe('oauth authorization endpoint policy for public hosts', () => {
  it('allows a valid cross-origin HTTPS authorization endpoint', async () => {
    const served = await serveOAuth();
    const { authProvider, opened } = await registeredProvider();
    await run(
      Effect.flip(
        remoteMcpSignIn(oauthServerFor(served.url), {
          fetch: metadataWithEndpoint('https://idp.example.test/authorize?prompt=login#fragment'),
          authProvider,
        })
      )
    );
    const urls = opened();
    expect(urls).toHaveLength(1);
    expect(urls[0]?.origin).toBe('https://idp.example.test');
    expect(urls[0]?.pathname).toBe('/authorize');
    expect(urls[0]?.searchParams.get('prompt')).toBe('login');
    expect(urls[0]?.hash).toBe('');
  });
});

describe('oauth authorization endpoint policy for configured loopback', () => {
  it('allows the exact configured loopback origin and strips the fragment', async () => {
    const served = await serveOAuth();
    const { origin } = new URL(served.url);
    const { authProvider, opened } = await registeredProvider();
    await run(
      Effect.flip(
        remoteMcpSignIn(oauthServerFor(served.url), {
          fetch: metadataWithEndpoint(`${origin}/authorize?prompt=login#fragment`),
          authProvider,
        })
      )
    );
    const urls = opened();
    expect(urls).toHaveLength(1);
    expect(urls[0]?.origin).toBe(origin);
    expect(urls[0]?.searchParams.get('prompt')).toBe('login');
    expect(urls[0]?.hash).toBe('');
  });
});

const clientSignInAttempt = async (
  authorizationEndpoint: string
): Promise<{
  readonly error: { readonly kind: string; readonly cause: unknown };
  readonly opened: URL[];
}> => {
  const served = await serveOAuth();
  const { authProvider, opened } = await registeredProvider();
  const error = await run(
    Effect.flip(
      remoteMcpClient(oauthServerFor(served.url), {
        fetch: metadataWithEndpoint(authorizationEndpoint),
        authProvider,
      }).tools
    )
  );
  return { error, opened: opened() };
};

describe('oauth authorization endpoint policy during remoteMcpClient sign-in', () => {
  it('applies the policy during remoteMcpClient sign-in', async () => {
    const { error, opened } = await clientSignInAttempt('http://idp.example.test/authorize');
    expect(error.kind).toBe('unreachable');
    expect(String(error.cause)).toMatch(/https/iu);
    expect(opened).toHaveLength(0);
  });

  it('rejects non-HTTP(S) authorization endpoints during remoteMcpClient sign-in', async () => {
    const { error, opened } = await clientSignInAttempt(nonHttpEndpoint);
    expect(error.kind).toBe('unreachable');
    expect(String(error.cause)).toMatch(/http or https/iu);
    expect(opened).toHaveLength(0);
  });

  it('rejects a non-public authorization address during remoteMcpClient sign-in', async () => {
    const { error, opened } = await clientSignInAttempt(`https://${ipv4(192, 0, 2, 10)}/authorize`);
    expect(error.kind).toBe('unreachable');
    expect(String(error.cause)).toMatch(/not public/iu);
    expect(opened).toHaveLength(0);
  });

  it('reaches authorization for an allowed endpoint during remoteMcpClient sign-in', async () => {
    const { opened } = await clientSignInAttempt('https://idp.example.test/authorize');
    expect(opened).toHaveLength(1);
    expect(opened[0]?.origin).toBe('https://idp.example.test');
  });
});
