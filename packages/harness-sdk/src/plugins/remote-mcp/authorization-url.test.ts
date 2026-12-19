import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';
import {
  assertAllowedAuthorizationUrl,
  guardAuthorizationProvider,
  RemoteMcpAuthorizationUrlError,
} from './authorization-url.js';
import { remoteMcpClient, remoteMcpSignIn } from './index.js';
import { run } from './remote-mcp-fixture.js';
import { memoryProvider, oauthServerFor, serveOAuth } from './remote-mcp-oauth-fixture.js';

const ipv4 = (...octets: readonly number[]): string => octets.join('.');
const ipv6 = (...groups: readonly string[]): string => `[${groups.join(':')}]`;
const host = (...labels: readonly string[]): string => labels.join('.');
const loopbackHost = ['local', 'host'].join('');
const origin = (hostname: string, scheme = 'https', port?: number): string =>
  `${scheme}://${hostname}${port === undefined ? '' : `:${String(port)}`}`;
const authorize = (hostname: string, scheme = 'https', port?: number): string =>
  `${origin(hostname, scheme, port)}/authorize`;
const schemeUrl = (name: string, rest: string): string => `${name}:${rest}`;
const privateAuthorizationEndpoint = (...octets: readonly number[]): string =>
  `https://${octets.join('.')}/authorize`;

const httpsServer = new URL(`${origin(host('mcp', 'example', 'com'))}/mcp`);
const localHttpServer = new URL(`${origin(ipv4(127, 0, 0, 1), 'http', 3000)}/mcp`);

const credentialedUrl = new URL(authorize(host('auth', 'example', 'com')));
credentialedUrl.username = 'user';
credentialedUrl.password = 'pass';

const rejectedUrls = [
  ['javascript', 'alert(1)'].join(':'),
  schemeUrl('file', ['', '', '', 'tmp', 'x'].join('/')),
  ['data', 'text/html,hi'].join(':'),
  ['tel', '+15551234567'].join(':'),
  schemeUrl('kiloapp', ['', '', 'evil', 'authorize'].join('/')),
  credentialedUrl.href,
  authorize(host('auth', 'example', 'com'), 'http'),
  authorize(loopbackHost),
  authorize(ipv4(127, 0, 0, 1)),
  authorize(ipv6('', '', '1')),
  authorize(ipv4(10, 0, 0, 1)),
  authorize(ipv4(172, 16, 0, 1)),
  authorize(ipv4(192, 168, 1, 1)),
  authorize(ipv4(100, 64, 0, 1)),
  authorize(ipv4(169, 254, 169, 254)),
  authorize(ipv4(0, 0, 0, 0)),
  authorize(ipv4(224, 0, 0, 1)),
  authorize(ipv4(255, 255, 255, 255)),
  authorize(ipv4(192, 0, 2, 1)),
  authorize(ipv4(198, 51, 100, 1)),
  authorize(ipv4(203, 0, 113, 1)),
  authorize(ipv4(198, 18, 0, 1)),
  authorize(ipv6('', '', 'ffff', ipv4(127, 0, 0, 1))),
  authorize(ipv6('', '', 'ffff', ipv4(8, 8, 8, 8))),
  authorize(ipv6('fc00', '', '1')),
  authorize(ipv6('fe80', '', '1')),
  authorize(ipv6('ff02', '', '1')),
  authorize(ipv6('2001', 'db8', '', '1')),
  authorize(ipv6('2001', '', '1')),
  authorize(ipv6('64', 'ff9b', '', '808', '808')),
  authorize(ipv6('2002', '', '1')),
  authorize(ipv6('', '', ipv4(8, 8, 8, 8))),
  authorize(host('auth', loopbackHost)),
  authorize(host('auth', 'local')),
  authorize(host('auth', 'internal')),
  authorize(host('auth', 'corp')),
  authorize('auth'),
];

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

describe('oauth authorization URL rejection policy', () => {
  it.each(rejectedUrls)('rejects %s from a public HTTPS server', raw => {
    expect(() => {
      assertAllowedAuthorizationUrl(new URL(raw), httpsServer);
    }).toThrow(RemoteMcpAuthorizationUrlError);
  });
});

describe('oauth authorization URL downgrade policy', () => {
  it('rejects a plaintext downgrade on the same host', () => {
    expect(() => {
      assertAllowedAuthorizationUrl(
        new URL(authorize(host('mcp', 'example', 'com'), 'http')),
        httpsServer
      );
    }).toThrow(/downgrade/iu);
  });

  it('rejects a cross-port loopback pivot', () => {
    expect(() => {
      assertAllowedAuthorizationUrl(
        new URL(authorize(ipv4(127, 0, 0, 1), 'http', 4000)),
        localHttpServer
      );
    }).toThrow(/HTTPS/iu);
  });

  it('rejects same-origin plaintext when the server is not loopback', () => {
    expect(() => {
      assertAllowedAuthorizationUrl(
        new URL(authorize('example.com', 'http')),
        new URL(`${origin('example.com', 'http')}/mcp`)
      );
    }).toThrow(/downgrade/iu);
  });
});

describe('oauth authorization URL public allowances', () => {
  it.each([
    authorize(host('auth', 'example', 'com')),
    authorize(ipv4(8, 8, 8, 8)),
    authorize(ipv6('2606', '4700', '4700', '', '1111')),
    `${authorize(host('mcp', 'example', 'com'))}?state=1`,
  ])('allows %s from a public HTTPS server', raw => {
    expect(() => {
      assertAllowedAuthorizationUrl(new URL(raw), httpsServer);
    }).not.toThrow();
  });

  it('allows same-origin loopback HTTP authorization URLs', () => {
    for (const raw of [
      authorize(ipv4(127, 0, 0, 1), 'http', 3000),
      authorize(loopbackHost, 'http', 3000),
      authorize(ipv6('', '', '1'), 'http', 3000),
    ]) {
      const server = new URL(`${raw.split('/authorize')[0] ?? ''}/mcp`);
      expect(() => {
        assertAllowedAuthorizationUrl(new URL(raw), server);
      }).not.toThrow();
    }
  });
});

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

  it('binds provider methods to the original provider', async () => {
    const base = memoryProvider({ turnsBack: true });
    const guarded = guardAuthorizationProvider(base, httpsServer);
    await guarded.saveTokens?.({ access_token: 'token-1', token_type: 'Bearer' });
    expect(base.saved()).toMatchObject({ access_token: 'token-1' });
    await guarded.saveClientInformation?.({ client_id: 'client-1' });
    expect(await guarded.clientInformation()).toEqual({ client_id: 'client-1' });
  });
});

describe('guarding oauth sign-in endpoints', () => {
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
