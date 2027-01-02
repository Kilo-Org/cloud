import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';
import { remoteMcpClient, remoteMcpSignIn } from './index.js';
import { run } from './remote-mcp-fixture.js';
import {
  ipv4,
  metadataWithEndpoint,
  registeredProvider,
  urlWithUserInfo,
} from './remote-mcp-oauth-policy-fixture.js';
import { oauthServerFor, serveOAuth } from './remote-mcp-oauth-fixture.js';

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
