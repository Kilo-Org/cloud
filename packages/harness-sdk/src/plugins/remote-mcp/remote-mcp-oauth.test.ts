import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';
import {
  explain,
  remoteMcpClient,
  remoteMcpSignIn,
  remoteMcpTools,
  type RemoteMcpClientDeps,
} from './index.js';
import { callOf, only, run } from './remote-mcp-fixture.js';
import { memoryProvider, oauthServerFor, serveOAuth } from './remote-mcp-oauth-fixture.js';

const json = (status: number, body: unknown): Response => Response.json(body, { status });
const ipv4 = (octets: readonly number[]): string => octets.join('.');
const metadataAddress = ipv4([169, 254, 169, 254]);
const privateAddress = ipv4([10, 0, 0, 5]);
const loopbackAddress = ipv4([127, 0, 0, 1]);
const metadataInternalHost = ['metadata', 'google', 'internal'].join('.');
const metadataHostname = ['metadata', 'goog'].join('.');
const metadataIpv6Address = `[${['fd00', 'ec2', '', '254'].join(':')}]`;
const loopbackOrigin = `http://${loopbackAddress}:4000`;
const otherLoopbackOrigin = `http://${loopbackAddress}:4100`;
const publicServer = 'https://mcp.example.com/mcp';
const unauthorized = (resourceMetadata: string): Response =>
  new Response('', {
    status: 401,
    headers: { 'www-authenticate': `Bearer resource_metadata="${resourceMetadata}"` },
  });
const redirectResponse = (to: string): Response =>
  new Response('', { status: 302, headers: { location: to } });
const recordingFetch = (
  answer: (url: URL) => Response
): { fetch: RemoteMcpClientDeps['fetch']; seen: string[]; redirects: (string | undefined)[] } => {
  const seen: string[] = [];
  const redirects: (string | undefined)[] = [];
  const fetchFn: RemoteMcpClientDeps['fetch'] = async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input.href);
    seen.push(url.href);
    redirects.push(init?.redirect);
    return answer(url);
  };
  return { fetch: fetchFn, seen, redirects };
};
const metadataFor = (
  authorizationEndpoint: string,
  tokenEndpoint: string,
  registrationEndpoint: string
): Readonly<Record<string, unknown>> => ({
  issuer: 'https://auth.example.com',
  authorization_endpoint: authorizationEndpoint,
  token_endpoint: tokenEndpoint,
  registration_endpoint: registrationEndpoint,
  response_types_supported: ['code'],
  grant_types_supported: ['authorization_code', 'refresh_token'],
  code_challenge_methods_supported: ['S256'],
  token_endpoint_auth_methods_supported: ['none'],
});
const publicOAuthFetch = (
  metadata: Readonly<Record<string, unknown>>
): ReturnType<typeof recordingFetch> => {
  const resourceMetadata = 'https://mcp.example.com/.well-known/oauth-protected-resource/mcp';
  return recordingFetch(url => {
    if (url.origin === 'https://mcp.example.com') {
      return url.pathname === '/mcp'
        ? unauthorized(resourceMetadata)
        : json(200, {
            resource: publicServer,
            authorization_servers: ['https://auth.example.com'],
          });
    }
    if (url.origin === 'https://auth.example.com') {
      return url.pathname === '/register'
        ? json(201, { client_id: 'client-1' })
        : json(200, metadata);
    }
    return new Response('', { status: 404 });
  });
};
const signInError = (url: string, deps: Parameters<typeof remoteMcpSignIn>[1]) =>
  run(Effect.flip(remoteMcpSignIn(oauthServerFor(url), deps)));
const clientError = (url: string, deps: Parameters<typeof remoteMcpClient>[1]) =>
  run(Effect.flip(remoteMcpClient(oauthServerFor(url), deps).tools));
const discoveryError = (
  calls: ReturnType<typeof recordingFetch>,
  authProvider: Parameters<typeof remoteMcpSignIn>[1]['authProvider']
) => signInError(publicServer, { fetch: calls.fetch, authProvider });

describe('signing in to an OAuth server', () => {
  it('is asked for before a person has signed in', async () => {
    const served = await serveOAuth();
    const error = await run(
      Effect.flip(
        remoteMcpClient(oauthServerFor(served.url), { fetch, authProvider: memoryProvider() }).tools
      )
    );
    expect(error.kind).toBe('unauthorized');
  });

  it('lists and calls tools once a person signs in', async () => {
    const served = await serveOAuth();
    const server = oauthServerFor(served.url);
    const authProvider = memoryProvider();
    await run(remoteMcpSignIn(server, { fetch, authProvider }));
    const offered = await run(remoteMcpTools(server, { fetch, authProvider }));
    const answered = await run(
      only(offered).run(callOf('mcp_work_read-file', '{"path":"/tmp/signed-in"}'))
    );
    expect(answered).toBe('read /tmp/signed-in');
  });

  it('fails when the person turned back', async () => {
    const served = await serveOAuth();
    const error = await run(
      Effect.flip(
        remoteMcpSignIn(oauthServerFor(served.url), {
          fetch,
          authProvider: memoryProvider({ turnsBack: true }),
        })
      )
    );
    expect(error.kind).toBe('unauthorized');
  });
});

describe('unsafe remote server URLs', () => {
  it.each([
    `http://${metadataAddress}/latest/meta-data`,
    `https://${metadataAddress}/latest/meta-data`,
    `https://${ipv4([10, 0, 0, 1])}/mcp`,
    `https://${ipv4([192, 88, 99, 1])}/mcp`,
    `https://${metadataIpv6Address}/mcp`,
    `https://${metadataInternalHost}/mcp`,
    `https://${['single', 'label'].join('-')}/mcp`,
    `https://${['user', 'pass'].join(':')}@mcp.example.com/mcp`,
  ])('rejects %s before any request', async url => {
    const calls = recordingFetch(() => new Response('', { status: 500 }));
    const deps = { fetch: calls.fetch, authProvider: memoryProvider() };
    const signIn = await signInError(url, deps);
    const client = await clientError(url, deps);
    expect(signIn.kind).toBe('protocol');
    expect(client.kind).toBe('protocol');
    expect(calls.seen).toEqual([]);
  });
});

describe('unsafe OAuth resource metadata', () => {
  it.each([
    ['cloud metadata', `https://${metadataAddress}/latest/meta-data/`],
    ['loopback', `https://${loopbackAddress}/oauth-protected-resource`],
    ['private IPv4', `https://${privateAddress}/oauth-protected-resource`],
    ['IPv6 ULA metadata', `https://${metadataIpv6Address}/latest/meta-data/`],
    ['metadata hostname', `https://${metadataHostname}/computeMetadata/v1/`],
    ['plain HTTP', `http://mcp.example.com/oauth-protected-resource`],
  ])('refuses %s', async (_label, target) => {
    const calls = recordingFetch(url => {
      if (url.origin !== 'https://mcp.example.com') {
        return new Response('', { status: 500 });
      }
      return url.pathname === '/mcp'
        ? unauthorized(target)
        : json(200, { resource: publicServer, authorization_servers: [target] });
    });
    const error = await discoveryError(calls, memoryProvider());
    expect(error.kind).toBe('protocol');
    expect(calls.seen.length).toBeGreaterThan(0);
    expect(calls.seen.every(seen => new URL(seen).origin === 'https://mcp.example.com')).toBe(true);
    expect(calls.redirects.every(redirect => redirect === 'error')).toBe(true);
    expect(explain(error)).not.toContain(new URL(target).hostname);
  });
});
describe('an OAuth endpoint on another loopback port', () => {
  it('is refused before contact', async () => {
    const target = `${otherLoopbackOrigin}/oauth-protected-resource`;
    const calls = recordingFetch(url => {
      if (url.origin !== loopbackOrigin) {
        return new Response('', { status: 500 });
      }
      return url.pathname === '/mcp'
        ? unauthorized(target)
        : json(200, { resource: `${loopbackOrigin}/mcp`, authorization_servers: [target] });
    });
    const error = await signInError(`${loopbackOrigin}/mcp`, {
      fetch: calls.fetch,
      authProvider: memoryProvider(),
    });
    expect(error.kind).toBe('protocol');
    expect(calls.seen.every(seen => new URL(seen).origin === loopbackOrigin)).toBe(true);
  });
});
describe('unsafe OAuth authorization and registration', () => {
  it('refuses an unsafe authorization URL before opening the browser', async () => {
    const calls = publicOAuthFetch(
      metadataFor(
        `https://${metadataAddress}/authorize`,
        'https://auth.example.com/token',
        'https://auth.example.com/register'
      )
    );
    const base = memoryProvider();
    const redirected: string[] = [];
    const provider = {
      ...base,
      redirectToAuthorization: async (url: URL) => {
        redirected.push(url.href);
      },
      takeAuthorizationCode: () => base.takeAuthorizationCode(),
    };
    const error = await discoveryError(calls, provider);
    expect(error.kind).toBe('protocol');
    expect(redirected).toEqual([]);
  });

  it('refuses a registration endpoint before contacting it', async () => {
    const target = `https://${metadataAddress}/register`;
    const calls = publicOAuthFetch(
      metadataFor('https://auth.example.com/authorize', 'https://auth.example.com/token', target)
    );
    const error = await discoveryError(calls, memoryProvider());
    expect(error.kind).toBe('protocol');
    expect(calls.seen).not.toContain(target);
  });
});
describe('unsafe OAuth token endpoints', () => {
  it('refuses a token endpoint before exchanging a code', async () => {
    const target = `https://${metadataAddress}/token`;
    const calls = publicOAuthFetch(
      metadataFor('https://auth.example.com/authorize', target, 'https://auth.example.com/register')
    );
    const provider = {
      ...memoryProvider(),
      redirectToAuthorization: async () => {},
      takeAuthorizationCode: () => 'code-from-authorize',
    };
    const error = await discoveryError(calls, provider);
    expect(error.kind).toBe('protocol');
    expect(calls.seen).not.toContain(target);
  });

  it('refuses a token endpoint during transport token refresh', async () => {
    const target = `https://${metadataAddress}/token`;
    const calls = publicOAuthFetch(
      metadataFor('https://auth.example.com/authorize', target, 'https://auth.example.com/register')
    );
    const provider = memoryProvider();
    await provider.saveClientInformation?.({ client_id: 'client-1' });
    await provider.saveTokens({
      access_token: 'stale',
      token_type: 'Bearer',
      refresh_token: 'refresh-1',
      expires_in: 3600,
    });
    const error = await run(
      Effect.flip(
        remoteMcpClient(oauthServerFor(publicServer), {
          fetch: calls.fetch,
          authProvider: provider,
        }).tools
      )
    );
    expect(error.kind).toBe('protocol');
    expect(calls.seen).not.toContain(target);
  });
});
describe('an HTTP redirect from a remote server', () => {
  it('is refused', async () => {
    const calls = recordingFetch(() =>
      redirectResponse(`https://${metadataAddress}/latest/meta-data/`)
    );
    const error = await discoveryError(calls, memoryProvider());
    expect(error.kind).toBe('protocol');
    expect(calls.redirects).toEqual(['error']);
  });
});
describe('an OAuth token the server stopped accepting', () => {
  it('is refreshed with no person involved', async () => {
    const served = await serveOAuth();
    const server = oauthServerFor(served.url);
    const authProvider = memoryProvider();
    await run(remoteMcpSignIn(server, { fetch, authProvider }));
    const first = authProvider.saved()?.access_token;
    served.revokeAccess();
    const tools = await run(remoteMcpClient(server, { fetch, authProvider }).tools);
    expect(tools.map(tool => tool.name)).toEqual(['read-file']);
    expect(authProvider.saved()?.access_token).not.toBe(first);
  });

  it('asks for a sign-in again once the refresh is refused, and works after it', async () => {
    const served = await serveOAuth();
    const server = oauthServerFor(served.url);
    const authProvider = memoryProvider();
    await run(remoteMcpSignIn(server, { fetch, authProvider }));
    served.revokeAll();
    const refused = await run(Effect.flip(remoteMcpClient(server, { fetch, authProvider }).tools));
    expect(refused.kind).toBe('unauthorized');
    await run(remoteMcpSignIn(server, { fetch, authProvider }));
    const tools = await run(remoteMcpClient(server, { fetch, authProvider }).tools);
    expect(tools.map(tool => tool.name)).toEqual(['read-file']);
  });
});
