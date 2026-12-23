import { UTS_RESOURCE_ORIGINS } from '@kilocode/uts-contracts';
import { describe, expect, it, vi } from 'vitest';
import {
  CLIENT_METADATA_MAX_BYTES,
  CLIENT_METADATA_NOT_CACHEABLE_REASON,
  type MetadataFetcher,
  cacheSecondsOf,
  clientIdUrlProblem,
  clientMetadataFetchBudget,
  fetchClientMetadata,
  isAllowedThirdPartyRedirect,
  matchesRegisteredThirdPartyRedirect,
  asksUnservedIdTokenAlg,
  postLogoutRedirectUrisOfDocument,
  publicHostProblem,
  servesIdTokenAlg,
  signedResponseAlgOfDocument,
} from '../../src/third-party/metadata';

/** Client ID Metadata Documents: the URL guards, the redirect rule and the fetch checks. */

const CLIENT_ID = 'https://client.example.com/oauth/client.json';
const document = (overrides: Record<string, unknown> = {}) => ({
  client_id: CLIENT_ID,
  client_name: 'Example MCP client',
  redirect_uris: ['https://client.example.com/callback', 'http://127.0.0.1:33418/callback'],
  token_endpoint_auth_method: 'none',
  grant_types: ['authorization_code', 'refresh_token'],
  response_types: ['code'],
  logo_uri: 'https://client.example.com/logo.png',
  ...overrides,
});

/** A fetcher that answers once with `response` and records the request it got. */
function answering(response: Response) {
  const requests: { url: string; init: RequestInit }[] = [];
  const fetcher: MetadataFetcher = async (url, init) => {
    requests.push({ url, init });
    return response;
  };
  return { fetcher, requests };
}

const json = (body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': 'application/json', ...headers },
  });

describe('client id URL guard', () => {
  it('accepts an HTTPS URL with a path on a public domain name', () => {
    expect(clientIdUrlProblem(CLIENT_ID)).toBeNull();
    expect(clientIdUrlProblem('https://mcp.example.org/.well-known/client')).toBeNull();
    expect(clientIdUrlProblem('https://kilo.ai.example.net/client.json')).toBeNull();
  });

  it.each([
    ['http://client.example.com/client.json', 'not HTTPS'],
    ['https://client.example.com', 'not in canonical form'],
    ['https://client.example.com/', 'has no path'],
    ['https://client.example.com:8443/client.json', 'names a port'],
    ['https://user:pw@client.example.com/client.json', 'carries credentials'],
    ['https://client.example.com/client.json?x=1', 'has a query or fragment'],
    ['https://client.example.com/client.json#x', 'has a query or fragment'],
    ['https://client.example.com/client.json?', 'has a query or fragment'],
    ['https://client.example.com/client.json#', 'has a query or fragment'],
    ['https://CLIENT.example.com/client.json', 'not in canonical form'],
    ['https://127.0.0.1/client.json', 'names an IP address'],
    ['https://10.0.0.8/client.json', 'names an IP address'],
    ['https://[::1]/client.json', 'names an IP address'],
    ['https://[fd00::1]/client.json', 'names an IP address'],
    ['https://0x7f000001/client.json', 'not in canonical form'],
    ['https://localhost/client.json', 'does not name a domain'],
    ['https://intranet/client.json', 'does not name a domain'],
    ['https://printer.local/client.json', 'names a private host'],
    ['https://db.internal/client.json', 'names a private host'],
    ['https://app.localhost/client.json', 'names a private host'],
    ['https://router.home.arpa/client.json', 'names a private host'],
    ['https://kiloapps.io/client.json', 'names a Kilo host'],
    ['https://uts.kiloapps.io/client.json', 'names a Kilo host'],
    ['https://kilo.ai/client.json', 'names a Kilo host'],
    ['https://app.kilo.ai/client.json', 'names a Kilo host'],
    ['https://kilocode.ai/client.json', 'names a Kilo host'],
    ['https://app.kilocode.ai/client.json', 'names a Kilo host'],
    ['not a url', 'not a URL'],
    [`https://client.example.com/${'a'.repeat(2048)}`, 'too long'],
  ])('refuses %s: %s', (clientId, problem) => {
    expect(clientIdUrlProblem(clientId)).toBe(problem);
  });

  it('refuses every production host UTS issues tokens for, and the STS zone', () => {
    const hosts = Object.keys(UTS_RESOURCE_ORIGINS.production).map(
      origin => new URL(origin).hostname
    );
    expect(hosts.length).toBeGreaterThan(0);
    for (const host of [...hosts, 'kilo-sts.dev', 'api.kilo-sts.dev', 'x.kilosessions.ai']) {
      expect(publicHostProblem(host), host).toBe('names a Kilo host');
    }
    expect(publicHostProblem('notkilosessions.ai')).toBeNull();
  });
});

describe('third-party redirect URIs', () => {
  it.each([
    'https://client.example.com/callback',
    'http://127.0.0.1:33418/callback',
    'http://localhost:6274/oauth/callback',
    // WHATWG `URL` drops the default port; a loopback redirect may still name it.
    'http://127.0.0.1:80/callback',
    'http://localhost:80/oauth/callback',
    'http://[::1]:80/callback',
    'com.example.app:/oauth/callback',
    'io.example.mcp-client://oauth/callback',
    // RFC 8252 section 7.1 asks for a reverse-domain scheme (a SHOULD); real MCP clients use short
    // ones, so only the blocklist refuses a scheme.
    'cursor://anysphere.cursor-retrieval/oauth/callback',
    'vscode://vscode.github-authentication/did-authenticate',
    'myapp:/oauth/callback',
  ])('allows %s', uri => {
    expect(isAllowedThirdPartyRedirect(uri)).toBe(true);
  });

  it.each([
    'http://client.example.com/callback',
    'javascript:alert(1)',
    'data:text/html,hi',
    'file:///etc/passwd',
    'blob:https://client.example.com/id',
    'about:blank',
    'vbscript:msgbox',
    'ws://client.example.com/callback',
    '.example.com:/callback',
    'https://client.example.com/callback#fragment',
    'https://user@client.example.com/callback',
    'HTTPS://client.example.com/callback',
    'relative/callback',
    'http://client.example.com:80/callback',
    'https://client.example.com:443/callback',
    'http://127.0.0.1:80/callback#fragment',
  ])('refuses %s', uri => {
    expect(isAllowedThirdPartyRedirect(uri)).toBe(false);
  });

  it('accepts IPv6 loopback redirects and matches ephemeral loopback ports per RFC 8252', () => {
    expect(isAllowedThirdPartyRedirect('http://[::1]:33418/callback')).toBe(true);
    expect(isAllowedThirdPartyRedirect('http://[::1]/callback')).toBe(true);
    expect(
      matchesRegisteredThirdPartyRedirect(
        ['http://127.0.0.1/callback'],
        'http://127.0.0.1:54321/callback'
      )
    ).toBe(true);
    expect(
      matchesRegisteredThirdPartyRedirect(['http://[::1]/callback'], 'http://[::1]:54321/callback')
    ).toBe(true);
    expect(
      matchesRegisteredThirdPartyRedirect(
        ['http://localhost:8080/callback'],
        'http://localhost:54321/callback'
      )
    ).toBe(true);
    expect(
      matchesRegisteredThirdPartyRedirect(
        ['http://127.0.0.1:80/callback'],
        'http://127.0.0.1:54321/callback'
      )
    ).toBe(true);
    expect(
      matchesRegisteredThirdPartyRedirect(
        ['http://127.0.0.1:33418/callback'],
        'http://127.0.0.1:80/callback'
      )
    ).toBe(true);
    expect(
      matchesRegisteredThirdPartyRedirect(
        ['http://127.0.0.1/callback'],
        'http://127.0.0.1:54321/other'
      )
    ).toBe(false);
    expect(
      matchesRegisteredThirdPartyRedirect(
        ['http://127.0.0.1/callback'],
        'http://[::1]:54321/callback'
      )
    ).toBe(false);
    expect(
      matchesRegisteredThirdPartyRedirect(
        ['https://client.example.com/callback'],
        'https://client.example.com:8443/callback'
      )
    ).toBe(false);
  });
});

describe('cache time', () => {
  it.each([
    [null, 3600],
    ['max-age=600', 600],
    ['public, max-age=7200', 7200],
    ['max-age=10', 300],
    ['max-age=999999', 86_400],
    // `no-cache` and a zero age clamp to the 5-minute floor.
    ['no-cache, max-age=600', 300],
    ['max-age=0', 300],
    ['public, max-age=0, must-revalidate', 300],
    // Qualified field names stay storable: commas inside quotes are not directive separators.
    ['no-cache="set-cookie", max-age=600', 600],
    ['no-cache="set-cookie, x", max-age=600', 600],
    ['private="set-cookie", max-age=600', 600],
    ['private="etag, set-cookie", max-age=600', 600],
    ['max-age=abc', 3600],
    // UTS is a shared cache: `s-maxage` overrides `max-age`, and `private` forbids storing.
    ['max-age=600, s-maxage=7200', 7200],
    ['s-maxage=1200, max-age=600', 1200],
    ['s-maxage=10, max-age=7200', 300],
    ['s-maxage=999999', 86_400],
    // `no-store` and unqualified `private` forbid shared-cache storage regardless of ages.
    ['no-store', null],
    ['no-store, max-age=7200', null],
    ['public, s-maxage=7200, no-store', null],
    ['private', null],
    ['private, max-age=7200', null],
    ['public, s-maxage=7200, private', null],
  ])('reads %s as %s', (header, seconds) => {
    expect(cacheSecondsOf(header)).toBe(seconds);
  });
});

describe('metadata fetch', () => {
  it('fetches without following redirects and returns the checked document, ETag and cache time', async () => {
    const { fetcher, requests } = answering(
      json(document(), { ETag: '"v1"', 'Cache-Control': 'max-age=900' })
    );
    const outcome = await fetchClientMetadata(CLIENT_ID, null, fetcher);
    expect(outcome).toMatchObject({ kind: 'document', etag: '"v1"', cacheSeconds: 900 });
    if (outcome.kind !== 'document') throw new Error('expected a document');
    expect(outcome.metadata.client_name).toBe('Example MCP client');
    expect(outcome.metadata.logo_uri).toBe('https://client.example.com/logo.png');
    expect(requests).toHaveLength(1);
    expect(requests[0].url).toBe(CLIENT_ID);
    expect(requests[0].init.redirect).toBe('manual');
    expect(requests[0].init.signal).toBeInstanceOf(AbortSignal);
  });

  it('revalidates with the ETag and keeps the cached copy on 304', async () => {
    const { fetcher, requests } = answering(
      new Response(null, { status: 304, headers: { 'Cache-Control': 'max-age=1200' } })
    );
    expect(await fetchClientMetadata(CLIENT_ID, '"v1"', fetcher, 600)).toEqual({
      kind: 'not_modified',
      cacheSeconds: 1200,
      omitEtag: false,
    });
    expect(new Headers(requests[0].init.headers).get('If-None-Match')).toBe('"v1"');
  });

  it('preserves the stored cache time on a 304 without Cache-Control, and refuses a no-store 304', async () => {
    expect(
      await fetchClientMetadata(
        CLIENT_ID,
        '"v1"',
        answering(new Response(null, { status: 304 })).fetcher,
        1200
      )
    ).toEqual({ kind: 'not_modified', cacheSeconds: 1200, omitEtag: false });
    expect(
      await fetchClientMetadata(
        CLIENT_ID,
        '"v1"',
        answering(new Response(null, { status: 304 })).fetcher
      )
    ).toEqual({ kind: 'not_modified', cacheSeconds: 3600, omitEtag: false });
    expect(
      await fetchClientMetadata(
        CLIENT_ID,
        '"v1"',
        answering(new Response(null, { status: 304, headers: { 'Cache-Control': 'no-store' } }))
          .fetcher
      )
    ).toEqual({ kind: 'refused', reason: CLIENT_METADATA_NOT_CACHEABLE_REASON });
  });

  it('refuses documents whose Cache-Control forbids shared-cache storage without reading the body', async () => {
    for (const cacheControl of [
      'no-store',
      'no-store, max-age=7200',
      'private',
      'public, max-age=600, private',
    ]) {
      let cancelled = false;
      const encoded = new TextEncoder().encode(JSON.stringify(document()));
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          controller.enqueue(encoded);
          controller.close();
        },
        cancel() {
          cancelled = true;
        },
      });
      const response = new Response(body, {
        headers: { 'Content-Type': 'application/json', 'Cache-Control': cacheControl },
      });
      expect(await fetchClientMetadata(CLIENT_ID, null, answering(response).fetcher)).toEqual({
        kind: 'refused',
        reason: CLIENT_METADATA_NOT_CACHEABLE_REASON,
      });
      expect(cancelled).toBe(true);
    }
  });

  it('clears the ETag on a 304 whose qualified private names etag', async () => {
    expect(
      await fetchClientMetadata(
        CLIENT_ID,
        '"v1"',
        answering(
          new Response(null, {
            status: 304,
            headers: { 'Cache-Control': 'private="etag", max-age=900' },
          })
        ).fetcher
      )
    ).toEqual({ kind: 'not_modified', cacheSeconds: 900, omitEtag: true });
    expect(
      await fetchClientMetadata(
        CLIENT_ID,
        '"v1"',
        answering(
          new Response(null, {
            status: 304,
            headers: { 'Cache-Control': 'private="set-cookie", max-age=900' },
          })
        ).fetcher
      )
    ).toEqual({ kind: 'not_modified', cacheSeconds: 900, omitEtag: false });
  });

  it('drops the ETag when qualified private names it, but keeps it otherwise', async () => {
    const withoutEtag = await fetchClientMetadata(
      CLIENT_ID,
      null,
      answering(
        json(document(), {
          ETag: '"v1"',
          'Cache-Control': 'private="etag, set-cookie", max-age=900',
        })
      ).fetcher
    );
    expect(withoutEtag).toMatchObject({ kind: 'document', etag: null, cacheSeconds: 900 });

    const withEtag = await fetchClientMetadata(
      CLIENT_ID,
      null,
      answering(
        json(document(), {
          ETag: '"v1"',
          'Cache-Control': 'private="set-cookie", max-age=900',
        })
      ).fetcher
    );
    expect(withEtag).toMatchObject({ kind: 'document', etag: '"v1"', cacheSeconds: 900 });
  });

  it('keeps only the grant and response types UTS serves', async () => {
    const outcome = await fetchClientMetadata(
      CLIENT_ID,
      null,
      answering(
        json(
          document({
            grant_types: ['authorization_code', 'client_credentials', 'refresh_token', 'implicit'],
            response_types: ['code', 'token', 'id_token'],
          })
        )
      ).fetcher
    );
    if (outcome.kind !== 'document') throw new Error('expected a document');
    expect(outcome.metadata.grant_types).toEqual(['authorization_code', 'refresh_token']);
    expect(outcome.metadata.response_types).toEqual(['code']);
  });

  it.each([
    ['none alone', ['none']],
    ['none beside an asymmetric method', ['private_key_jwt', 'none']],
  ])('accepts token_endpoint_auth_methods_supported with %s', async (_name, methods) => {
    expect(
      await fetchClientMetadata(
        CLIENT_ID,
        null,
        answering(json(document({ token_endpoint_auth_methods_supported: methods }))).fetcher
      )
    ).toMatchObject({ kind: 'document' });
  });

  it('accepts a declared private_key_jwt method that the supported list names beside none', async () => {
    expect(
      await fetchClientMetadata(
        CLIENT_ID,
        null,
        answering(
          json(
            document({
              token_endpoint_auth_method: 'private_key_jwt',
              token_endpoint_auth_methods_supported: ['private_key_jwt', 'none'],
            })
          )
        ).fetcher
      )
    ).toMatchObject({ kind: 'document' });
  });

  it.each([
    ['ML-DSA-87', 'ML-DSA-87'],
    ['ES384', 'ES384'],
    [undefined, undefined],
  ])('accepts id_token_signed_response_alg %s', async (alg, signed) => {
    const outcome = await fetchClientMetadata(
      CLIENT_ID,
      null,
      answering(json(document({ id_token_signed_response_alg: alg }))).fetcher
    );
    if (outcome.kind !== 'document') throw new Error('expected a document');
    expect(outcome.metadata.id_token_signed_response_alg).toBe(alg);
    expect(signedResponseAlgOfDocument(outcome.metadata)).toBe(signed);
    expect(servesIdTokenAlg(outcome.metadata.id_token_signed_response_alg)).toBe(true);
  });

  it.each(['RS256', 'HS256', 'none', 'EdDSA', '', 384])(
    'keeps a document whose id_token_signed_response_alg is %j, and marks the algorithm unserved',
    async alg => {
      const outcome = await fetchClientMetadata(
        CLIENT_ID,
        null,
        answering(json(document({ id_token_signed_response_alg: alg }))).fetcher
      );
      if (outcome.kind !== 'document') throw new Error('expected a document');
      expect(outcome.metadata.id_token_signed_response_alg).toBe(alg);
      expect(servesIdTokenAlg(outcome.metadata.id_token_signed_response_alg)).toBe(false);
      expect(asksUnservedIdTokenAlg(outcome.metadata)).toBe(true);
    }
  );

  it.each([
    [['https://client.example.com']],
    [['https://client.example.com/signed-out', 'javascript:alert(1)']],
    [['http://client.example.com/signed-out']],
    [['https://client.example.com/signed-out#x']],
    ['https://client.example.com/signed-out'],
  ])('keeps a document that names post_logout_redirect_uris %j, and registers none', async uris => {
    const outcome = await fetchClientMetadata(
      CLIENT_ID,
      null,
      answering(json(document({ post_logout_redirect_uris: uris }))).fetcher
    );
    if (outcome.kind !== 'document') throw new Error('expected a document');
    expect(postLogoutRedirectUrisOfDocument(outcome.metadata.post_logout_redirect_uris)).toEqual(
      []
    );
  });

  it('keeps the default algorithm for a stored document that names another or none', () => {
    for (const stored of [null, 'ES384', {}, { id_token_signed_response_alg: 'RS256' }]) {
      expect(signedResponseAlgOfDocument(stored)).toBeUndefined();
    }
    expect(asksUnservedIdTokenAlg(null)).toBe(false);
    expect(asksUnservedIdTokenAlg({})).toBe(false);
  });

  it('keeps the post-logout redirect URIs a document names, and tells none from an empty list', async () => {
    const uris = ['https://client.example.com/signed-out', 'http://127.0.0.1/signed-out'];
    const outcome = await fetchClientMetadata(
      CLIENT_ID,
      null,
      answering(json(document({ post_logout_redirect_uris: uris }))).fetcher
    );
    if (outcome.kind !== 'document') throw new Error('expected a document');
    expect(outcome.metadata.post_logout_redirect_uris).toEqual(uris);
    expect(postLogoutRedirectUrisOfDocument(uris)).toEqual(uris);
    expect(postLogoutRedirectUrisOfDocument([])).toEqual([]);
    expect(postLogoutRedirectUrisOfDocument(null)).toBeUndefined();
    // The store reads an explicit JSON `null` as `false`: named, but no usable list.
    expect(postLogoutRedirectUrisOfDocument(false)).toEqual([]);
  });

  it('accepts a published key set of public keys', async () => {
    const jwks = { keys: [{ kty: 'OKP', crv: 'Ed25519', x: 'synthetic-public-x', kid: 'k1' }] };
    expect(
      await fetchClientMetadata(CLIENT_ID, null, answering(json(document({ jwks }))).fetcher)
    ).toMatchObject({ kind: 'document' });
  });

  it.each<[string, Response, string]>([
    [
      'a redirect',
      new Response(null, { status: 302, headers: { Location: 'http://10.0.0.1/' } }),
      'redirected',
    ],
    ['a missing document', new Response('gone', { status: 404 }), 'status 404'],
    [
      'another content type',
      new Response(JSON.stringify(document()), { headers: { 'Content-Type': 'text/html' } }),
      'not JSON',
    ],
    [
      'a streamed body over the limit',
      json(document({ padding: 'x'.repeat(CLIENT_METADATA_MAX_BYTES) })),
      'body too large',
    ],
    [
      'a body that is not JSON',
      new Response('{', { headers: { 'Content-Type': 'application/json' } }),
      'body is not JSON',
    ],
    [
      'another client id',
      json(document({ client_id: `${CLIENT_ID}x` })),
      'document names another client id',
    ],
    ['no redirect URI', json(document({ redirect_uris: [] })), 'document does not validate'],
    [
      'a refused redirect URI',
      json(document({ redirect_uris: ['javascript:alert(1)'] })),
      'document does not validate',
    ],
    [
      'a confidential client',
      json(document({ token_endpoint_auth_method: 'client_secret_basic' })),
      'document does not validate',
    ],
    [
      'a client secret',
      json(document({ client_secret: 'synthetic' })),
      'document does not validate',
    ],
    [
      'a name with control characters',
      json(document({ client_name: 'Example\u0000client' })),
      'document does not validate',
    ],
    [
      'grant types without an interactive grant',
      json(document({ grant_types: ['refresh_token'] })),
      'document does not validate',
    ],
    [
      'grant types UTS serves none of',
      json(document({ grant_types: ['client_credentials', 'implicit'] })),
      'document does not validate',
    ],
    [
      'response types without code',
      json(document({ response_types: ['token', 'id_token'] })),
      'document does not validate',
    ],
    ...['client_secret_basic', 'client_secret_post', 'client_secret_jwt'].map(
      (method): [string, Response, string] => [
        `a supported auth method list naming ${method}`,
        json(document({ token_endpoint_auth_methods_supported: ['none', method] })),
        'document does not validate',
      ]
    ),
    [
      'a supported auth method list without none',
      json(document({ token_endpoint_auth_methods_supported: ['private_key_jwt'] })),
      'document does not validate',
    ],
    [
      'a declared private_key_jwt method without a supported list',
      json(document({ token_endpoint_auth_method: 'private_key_jwt' })),
      'document does not validate',
    ],
    [
      'a declared private_key_jwt method the supported list leaves out',
      json(
        document({
          token_endpoint_auth_method: 'private_key_jwt',
          token_endpoint_auth_methods_supported: ['none'],
        })
      ),
      'document does not validate',
    ],
    [
      'a supported auth method list without the declared method',
      json(
        document({
          token_endpoint_auth_method: 'none',
          token_endpoint_auth_methods_supported: ['private_key_jwt'],
        })
      ),
      'document does not validate',
    ],
    [
      'both jwks and jwks_uri',
      json(
        document({
          jwks: { keys: [{ kty: 'OKP', crv: 'Ed25519', x: 'synthetic-public-x' }] },
          jwks_uri: 'https://client.example.com/jwks.json',
        })
      ),
      'document does not validate',
    ],
    ...['d', 'p', 'q', 'dp', 'dq', 'qi', 'k', 'oth'].map((member): [string, Response, string] => [
      `a published key carrying ${member}`,
      json(
        document({
          jwks: {
            keys: [{ kty: 'RSA', n: 'synthetic-n', e: 'AQAB', [member]: 'synthetic-private' }],
          },
        })
      ),
      'document does not validate',
    ]),
  ])('refuses %s', async (_name, response, reason) => {
    expect(await fetchClientMetadata(CLIENT_ID, null, answering(response).fetcher)).toEqual({
      kind: 'refused',
      reason,
    });
  });

  it.each<{ reason: string; init: ResponseInit }>([
    {
      reason: 'body too large',
      init: {
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': String(CLIENT_METADATA_MAX_BYTES + 1),
        },
      },
    },
    { reason: 'status 404', init: { status: 404 } },
    { reason: 'not JSON', init: { headers: { 'Content-Type': 'text/html' } } },
  ])('refuses $reason without waiting for cancellation', async ({ reason, init }) => {
    const cleanup = Promise.withResolvers<void>();
    const cancel = vi.fn(() => cleanup.promise);
    const response = new Response(new ReadableStream({ cancel }), init);
    const settled = vi.fn();
    const read = fetchClientMetadata(CLIENT_ID, null, answering(response).fetcher).then(settled);
    try {
      await vi.waitFor(() => expect(settled).toHaveBeenCalledWith({ kind: 'refused', reason }));
      expect(cancel).toHaveBeenCalledOnce();
    } finally {
      cleanup.resolve();
      await read;
    }
  });

  it.each<[string, MetadataFetcher, string]>([
    [
      'a network failure',
      async () => {
        throw new TypeError('network');
      },
      'fetch failed or timed out',
    ],
    ['a server error', async () => new Response('', { status: 503 }), 'status 503'],
    ['a rate limit', async () => new Response('', { status: 429 }), 'status 429'],
  ])('answers unavailable for %s', async (_name, fetcher, reason) => {
    expect(await fetchClientMetadata(CLIENT_ID, null, fetcher)).toEqual({
      kind: 'unavailable',
      reason,
    });
  });
});

describe('the isolate fetch budget', () => {
  it('takes every fetch of a window up to its limit, then names the wait to the reset', () => {
    const budget = clientMetadataFetchBudget(2, 60_000);
    expect(budget.take(1_000, false)).toEqual({ status: 'taken' });
    expect(budget.take(1_001, false)).toEqual({ status: 'taken' });
    expect(budget.take(1_002, false)).toEqual({ status: 'spent', retryAfterSeconds: 60 });
    expect(budget.take(60_998, false)).toEqual({ status: 'spent', retryAfterSeconds: 1 });
    expect(budget.take(61_000, false)).toEqual({ status: 'taken' });
    expect(budget.take(61_001, false)).toEqual({ status: 'taken' });
    expect(budget.take(61_002, false)).toEqual({ status: 'spent', retryAfterSeconds: 60 });
  });

  it('peeks without counting, so a refused peek leaves every take of the window', () => {
    const budget = clientMetadataFetchBudget(1, 60_000);
    expect(budget.peek(1_000, false)).toEqual({ status: 'available' });
    expect(budget.peek(1_001, false)).toEqual({ status: 'available' });
    expect(budget.take(1_002, false)).toEqual({ status: 'taken' });
    expect(budget.peek(1_003, false)).toEqual({ status: 'spent', retryAfterSeconds: 60 });
    expect(budget.peek(61_002, false)).toEqual({ status: 'available' });
    expect(budget.take(61_002, false)).toEqual({ status: 'taken' });
  });
});
