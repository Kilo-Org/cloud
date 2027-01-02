/* eslint-disable max-lines -- the destructive destination policy table stays beside the request-policy tests that exercise it */
import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';
import { bounded, makeDeadline } from './http.js';
import { remoteMcpSignIn } from './index.js';
import { run } from './remote-mcp-fixture.js';
import {
  memoryProvider,
  oauthServerFor,
  serveOAuth,
  type MemoryProvider,
} from './remote-mcp-oauth-fixture.js';

const registeredProvider = async (): Promise<{
  readonly authProvider: MemoryProvider;
  readonly opened: () => number;
}> => {
  let opened = 0;
  const baseProvider = memoryProvider({ turnsBack: true });
  await baseProvider.saveClientInformation?.({ client_id: 'client-1' });
  return {
    authProvider: {
      ...baseProvider,
      redirectToAuthorization: async (url: URL) => {
        opened += 1;
        await baseProvider.redirectToAuthorization(url);
      },
    },
    opened: () => opened,
  };
};

const caughtFrom = async (failing: () => Promise<Response>): Promise<unknown> => {
  const deadline = makeDeadline(1_000, { aborted: false });
  try {
    await bounded({ fetch: failing }, deadline)('https://example.test/mcp');
    return undefined;
  } catch (error) {
    return error;
  } finally {
    deadline.stop();
  }
};

const ipv4 = (...octets: readonly number[]): string => octets.join('.');
const hostname = (...labels: readonly string[]): string => labels.join('.');
const bracket = (...parts: readonly string[]): string => `[${parts.join(':')}]`;
const localhostLabel = ['local', 'host'].join('');
const loopbackHostname = hostname('alias', localhostLabel);
const loopbackDestination = ipv4(127, 0, 0, 1);
const metadataDestination = ipv4(169, 254, 169, 254);
const metadataPath = ['latest', 'meta-data'].join('/');
const loopbackServerUrl = `http://${loopbackDestination}:4010/mcp`;
const withCredentials = (raw: string): URL => {
  const url = new URL(raw);
  url.username = 'user';
  url.password = 'pass';
  return url;
};

type AttemptResult = Readonly<{ allowed: boolean; error: unknown; called: number }>;

const attempt = async (url: string | URL, serverUrl?: string): Promise<AttemptResult> => {
  let called = 0;
  const deadline = makeDeadline(1_000, { aborted: false });
  const host = {
    fetch: async () => {
      called += 1;
      return new Response('{}', { status: 200 });
    },
  };
  try {
    await bounded(host, deadline, serverUrl)(url);
    return { allowed: true, error: undefined, called };
  } catch (error) {
    return { allowed: false, error, called };
  } finally {
    deadline.stop();
  }
};

const assertBlocked = (result: AttemptResult, pattern: RegExp): void => {
  expect(result.allowed).toBeFalsy();
  expect(result.called).toBe(0);
  expect(String(result.error)).toMatch(pattern);
};

const blockedTargets: readonly string[] = [
  `https://${ipv4(127, 0, 0, 1)}/mcp`,
  `https://${ipv4(10, 0, 0, 1)}/mcp`,
  `https://${ipv4(172, 16, 0, 1)}/mcp`,
  `https://${ipv4(192, 168, 1, 1)}/mcp`,
  `https://${metadataDestination}/${metadataPath}/`,
  `https://${ipv4(100, 64, 0, 1)}/mcp`,
  `https://${ipv4(192, 31, 196, 1)}/mcp`,
  `https://${ipv4(192, 52, 193, 1)}/mcp`,
  `https://${ipv4(192, 175, 48, 1)}/mcp`,
  `https://${ipv4(224, 0, 0, 1)}/mcp`,
  `https://${bracket('', '', '1')}/mcp`,
  `https://${bracket('fe80', '', '1')}/mcp`,
  `https://${bracket('fc00', '', '1')}/mcp`,
  `https://${bracket('', '', `ffff:${loopbackDestination}`)}/mcp`,
  `https://${bracket('', '', `ffff:${ipv4(192, 0, 2, 1)}`)}/mcp`,
  `https://${bracket('2001', '100', '', '1')}/mcp`,
  `https://${bracket('2001', 'db8', '', '1')}/mcp`,
  `https://${bracket('2002', '7f00', '1', '', '')}/mcp`,
  `https://${bracket('3fff', '', '1')}/mcp`,
  `https://${bracket('64', 'ff9b', '', '7f00', '1')}/mcp`,
  `https://${localhostLabel}/mcp`,
  `https://${loopbackHostname}/mcp`,
  `https://${hostname('foo', loopbackHostname)}/mcp`,
  `https://${hostname('api', 'local')}/mcp`,
  `https://${hostname('service', 'internal')}/mcp`,
  `https://${hostname('host', 'corp')}/mcp`,
  `https://${hostname('printer', 'home')}/mcp`,
  `https://${hostname('portal', 'intranet')}/mcp`,
  `https://${hostname('nas', 'lan')}/mcp`,
  `https://${hostname('router', 'home', 'arpa')}/mcp`,
  `https://${hostname('intranet')}/mcp`,
];

const blockedOutsideLoopback: readonly (readonly [string, RegExp])[] = [
  [`http://${loopbackDestination}:4011/mcp`, /https|not public/iu],
  [`http://${loopbackHostname}:4010/mcp`, /https|not public/iu],
  [`https://${loopbackDestination}:4010/mcp`, /not public/iu],
  [`http://${metadataDestination}/${metadataPath}/`, /https/iu],
  ['http://example.test/mcp', /https/iu],
];

describe('request URL schemes', () => {
  it('rejects non-HTTP URLs and invalid URLs before calling fetch', async () => {
    const deadline = makeDeadline(1_000, { aborted: false });
    try {
      let called = 0;
      const host = {
        fetch: async () => {
          called += 1;
          return new Response('{}', { status: 200 });
        },
      };
      await expect(bounded(host, deadline)('data:application/json,{"ok":true}')).rejects.toThrow(
        /http or https/iu
      );
      await expect(bounded(host, deadline)('file:///tmp/mcp.json')).rejects.toThrow(
        /http or https/iu
      );
      await expect(bounded(host, deadline)('not-a-url')).rejects.toThrow(/invalid/iu);
      expect(called).toBe(0);
    } finally {
      deadline.stop();
    }
  });

  it('rejects data URLs even when passed the runtime fetch', async () => {
    const deadline = makeDeadline(1_000, { aborted: false });
    try {
      await expect(
        bounded({ fetch }, deadline)('data:application/json,{"ok":true}')
      ).rejects.toThrow(/http or https/iu);
    } finally {
      deadline.stop();
    }
  });
});

describe('errors thrown by fetch', () => {
  it('keeps a generic TypeError rejection unchanged', async () => {
    const networkRejection = new TypeError('Failed to fetch');
    const caught = await caughtFrom(async () => {
      throw networkRejection;
    });
    expect(caught).toBe(networkRejection);
  });

  it('still reports a redirect when reading the response body throws', async () => {
    const response = new Response('{}', { status: 302 });
    Object.defineProperty(response, 'body', {
      get: () => {
        throw new Error('body getter unavailable');
      },
    });
    const caught = await caughtFrom(async () => response);
    expect(String(caught)).toMatch(/redirect/iu);
  });
});

describe('request destination policy', () => {
  it('rejects plaintext http and embedded credentials before calling fetch', async () => {
    const plain = await attempt('http://example.test/mcp');
    expect(plain.called).toBe(0);
    assertBlocked(plain, /https/iu);
    const credentials = await attempt(withCredentials('https://example.test/mcp'));
    assertBlocked(credentials, /credential|username|password/iu);
  });

  it('rejects non-public IP literals and hostnames before calling fetch', async () => {
    const results = await Promise.all(blockedTargets.map(url => attempt(url)));
    expect(results).toHaveLength(blockedTargets.length);
    for (const result of results) {
      assertBlocked(result, /not public/iu);
    }
  });

  it('allows only the exact origin of a configured loopback server', async () => {
    const result = await attempt(loopbackServerUrl, loopbackServerUrl);
    expect(result.allowed).toBe(true);
    expect(result.called).toBe(1);
  });

  it('rejects destinations outside the configured loopback origin', async () => {
    const results = await Promise.all(
      blockedOutsideLoopback.map(async ([url, pattern]) => ({
        result: await attempt(url, loopbackServerUrl),
        pattern,
      }))
    );
    expect(results).toHaveLength(blockedOutsideLoopback.length);
    for (const { result, pattern } of results) {
      assertBlocked(result, pattern);
    }
    const credentials = await attempt(withCredentials(loopbackServerUrl), loopbackServerUrl);
    assertBlocked(credentials, /credential|username|password/iu);
  });
});

describe('oauth metadata destination policy', () => {
  it('rejects non-public or plaintext OAuth metadata before fetch', async () => {
    const served = await serveOAuth();
    const malicious = `http://${metadataDestination}`;
    const { origin } = new URL(served.url);
    const seen: string[] = [];
    const error = await run(
      Effect.flip(
        remoteMcpSignIn(oauthServerFor(served.url), {
          fetch: async url => {
            const href = typeof url === 'string' ? url : url.href;
            seen.push(href);
            if (href.startsWith(malicious)) {
              throw new Error('the malicious endpoint was contacted');
            }
            return Response.json(
              {
                resource: served.url,
                authorization_servers: [malicious],
                issuer: origin,
                authorization_endpoint: `${origin}/authorize`,
                token_endpoint: `${malicious}/token`,
                registration_endpoint: `${malicious}/register`,
                response_types_supported: ['code'],
                grant_types_supported: ['authorization_code'],
                code_challenge_methods_supported: ['S256'],
                token_endpoint_auth_methods_supported: ['none'],
              },
              { headers: { 'content-type': 'application/json' } }
            );
          },
          authProvider: memoryProvider({ turnsBack: true }),
        })
      )
    );
    expect(error.kind).toBe('unreachable');
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.some(href => href.startsWith(malicious))).toBeFalsy();
  });
});

describe('discovery redirect with an existing OAuth client registration', () => {
  it('aborts sign-in instead of opening the authorization URL', async () => {
    const served = await serveOAuth();
    const seen: (string | undefined)[] = [];
    const { authProvider, opened } = await registeredProvider();
    const error = await run(
      Effect.flip(
        remoteMcpSignIn(oauthServerFor(served.url), {
          fetch: async (_url, init) => {
            seen.push(init?.redirect);
            return new Response('', {
              status: 302,
              headers: { location: 'https://elsewhere.test/' },
            });
          },
          authProvider,
        })
      )
    );
    expect(error.kind).toBe('unreachable');
    expect(opened()).toBe(0);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every(redirect => redirect === 'manual')).toBe(true);
  });

  it('omits ambient credentials on every sign-in request', async () => {
    const served = await serveOAuth();
    const seen: (string | undefined)[] = [];
    const { authProvider } = await registeredProvider();
    await run(
      Effect.flip(
        remoteMcpSignIn(oauthServerFor(served.url), {
          fetch: async (_url, init) => {
            seen.push(init?.credentials);
            return new Response('', {
              status: 302,
              headers: { location: 'https://elsewhere.test/' },
            });
          },
          authProvider,
        })
      )
    );
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every(credentials => credentials === 'omit')).toBe(true);
  });
});
