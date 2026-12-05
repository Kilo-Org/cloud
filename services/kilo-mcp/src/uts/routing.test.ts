import {
  KILO_MCP_CATALOG_INVOKE_SCOPE,
  KILO_MCP_CATALOG_READ_SCOPE,
  KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
} from '@kilocode/uts-contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ORGANIZATION_ID_HEADER } from '../auth';
import worker, { createMcpHandler } from '../index';
import { fetchCatalogCall } from '../call';
import type { CatalogRow, UtsForwardedAuth } from '../types';
import {
  mcpAuthorizationRoute,
  readUtsRequest,
  utsChallenge,
  type McpUtsEnv,
} from './runtime';
import { createUtsTokenExchange } from './exchange';
import { createKiloApiAuthorizer } from './delegation';
import { MCP_ORG_PENDING_INTERACTIONS_PATH } from './paths';

// The worker's `/mcp` dispatch is under test, not bearer verification (which
// needs a live issuer key set). The read is replaced, everything else in the
// module stays real.
vi.mock('./runtime', async importOriginal => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, readUtsRequest: vi.fn() };
});

const subject = 'test-user';
const resource = 'http://localhost:8815/mcp';
const metadataPath = '/.well-known/oauth-protected-resource/mcp';
const headers = { 'content-type': 'application/json' };

function row(path: string): CatalogRow {
  return { path, kind: 'query', tags: [], summary: path, searchBlob: path, inputSchema: {} };
}

function rpc(method: string, params: object = {}) {
  return new Request(resource, {
    method: 'POST',
    headers,
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
}

function caller(
  exchange: UtsForwardedAuth['kiloApiAuthorization'],
  canInvoke = false
): UtsForwardedAuth {
  return {
    credential: 'uts',
    kiloUserId: subject,
    clientId: 'kilo-cli',
    catalogScope: canInvoke ? KILO_MCP_CATALOG_INVOKE_SCOPE : KILO_MCP_CATALOG_READ_SCOPE,
    kiloApiAuthorization: exchange,
  };
}

const webBaseUrl = 'http://localhost:3000';

describe('UTS MCP route authority', () => {
  it('discovers tools and searches the model catalog without exchange', async () => {
    const exchange = vi.fn(async () => 'Bearer delegated');
    const preferred = row('models.preferred');
    const handler = createMcpHandler({ catalog: { [preferred.path]: preferred }, webBaseUrl });
    const auth = caller(exchange);
    expect((await handler(rpc('tools/list'), auth)).status).toBe(200);
    expect(
      await (
        await handler(
          rpc('tools/call', { name: 'search', arguments: { query: 'preferred' } }),
          auth
        )
      ).text()
    ).toContain(preferred.path);
    expect(exchange).not.toHaveBeenCalled();
  });

  it.each(['models.preferred', 'models.providerNames'])(
    'exchanges only for %s and forwards the delegated credential',
    async path => {
      const exchange = vi.fn(async () => 'Bearer delegated');
      const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ result: { data: 'ok' } }));
      await expect(
        fetchCatalogCall({
          row: row(path),
          auth: caller(exchange),
          input: undefined,
          webBaseUrl,
          fetchImpl,
        })
      ).resolves.toBe('ok');
      expect(exchange).toHaveBeenCalledOnce();
      expect(fetchImpl).toHaveBeenCalledWith(`${webBaseUrl}/api/trpc/${path}`, {
        method: 'GET',
        redirect: 'manual',
        headers: { Accept: 'application/json', Authorization: 'Bearer delegated' },
      });
    }
  );

  it('exchanges one invoke target and forwards it for an ordinary call', async () => {
    const exchange = vi.fn(async () => 'Bearer delegated');
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ result: { data: 'ok' } }));
    await expect(
      fetchCatalogCall({
        row: { ...row('models.list') },
        auth: caller(exchange, true),
        input: { country: 'RS' },
        webBaseUrl,
        fetchImpl,
      })
    ).resolves.toBe('ok');
    expect(exchange).toHaveBeenCalledWith('models.list');
    expect(fetchImpl).toHaveBeenCalledWith(
      `${webBaseUrl}/api/trpc/models.list?input=${encodeURIComponent(JSON.stringify({ country: 'RS' }))}`,
      {
        method: 'GET',
        redirect: 'manual',
        headers: { Accept: 'application/json', Authorization: 'Bearer delegated' },
      }
    );
  });

  it('sends the organization query only with its own consent and matching signed tenant', async () => {
    const organizationId = '26ef646a-13d5-4ca7-95e8-4a52a4d47e50';
    const input = { organizationId, cloudAgentSessionId: 'fixture-session' };
    const exchange = vi.fn(async () => 'Bearer delegated');
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ result: { data: [] } }));
    const auth: UtsForwardedAuth = {
      ...caller(exchange),
      catalogScope: KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
      organizationId,
    };
    const options = { row: row(MCP_ORG_PENDING_INTERACTIONS_PATH), input, webBaseUrl, fetchImpl };

    for (const refused of [
      { ...options, auth: { ...caller(exchange, true), organizationId } },
      { ...options, auth: { ...auth, organizationId: undefined } },
      { ...options, auth: { ...auth, organizationId: '9d732542-d82f-4fa7-9c11-fd89239fd677' } },
      { ...options, auth, row: row('models.preferred') },
      { ...options, auth, row: { ...options.row, kind: 'mutation' as const } },
    ]) {
      await expect(fetchCatalogCall(refused)).rejects.toThrow('cannot call that procedure');
    }
    expect(exchange).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();

    await expect(fetchCatalogCall({ ...options, auth })).resolves.toEqual([]);
    expect(exchange).toHaveBeenCalledOnce();
    expect(fetchImpl).toHaveBeenCalledWith(
      `${webBaseUrl}/api/trpc/${options.row.path}?input=${encodeURIComponent(JSON.stringify(input))}`,
      {
        method: 'GET',
        redirect: 'manual',
        headers: {
          Accept: 'application/json',
          Authorization: 'Bearer delegated',
          [ORGANIZATION_ID_HEADER]: organizationId,
        },
      }
    );
  });

  it.each([
    { ...row('debug.badInputError'), debug: true as const },
    row('kiloChat.getToken'),
    row('organizations.seatPurchases'),
    row('user.getAutocompleteMetrics'),
    row('models.newQuery'),
  ])('refuses $path even with the invoke consent', async deniedRow => {
    const exchange = vi.fn(async () => 'Bearer delegated');
    await expect(
      fetchCatalogCall({
        row: deniedRow,
        auth: caller(exchange, true),
        input: undefined,
        webBaseUrl,
        fetchImpl: vi.fn<typeof fetch>(),
      })
    ).rejects.toThrow('cannot call');
    expect(exchange).not.toHaveBeenCalled();
  });

  it('binds a global model read to its exact target on an invoke grant', async () => {
    const exchange = vi.fn(async () => 'Bearer delegated');
    await fetchCatalogCall({
      row: row('models.preferred'),
      auth: caller(exchange, true),
      input: undefined,
      webBaseUrl,
      fetchImpl: async () => Response.json({ result: { data: [] } }),
    });
    expect(exchange).toHaveBeenCalledWith('models.preferred');
  });

  it.each([row('user.getMe'), { ...row('agentProfiles.create'), kind: 'mutation' as const }])(
    'preserves the retry delay for the typed pre-dispatch 503 on $path',
    async procedure => {
      const fetchImpl = async () =>
        Response.json(
          { error: { data: { bearerRefusal: { error: 'temporarily_unavailable' } } } },
          { status: 503, headers: { 'retry-after': '7' } }
        );
      await expect(
        fetchCatalogCall({
          row: procedure,
          auth: caller(async () => 'Bearer delegated', true),
          input: {},
          webBaseUrl,
          fetchImpl,
        })
      ).rejects.toMatchObject({ data: { retryable: true, retryAfterSeconds: 7, httpStatus: 503 } });
    }
  );

  it('does not promise a retry after an unmarked mutation failure with Retry-After', async () => {
    const fetchImpl = async () =>
      Response.json(
        { error: { message: 'Upstream failure' } },
        { status: 503, headers: { 'retry-after': '7' } }
      );
    await expect(
      fetchCatalogCall({
        row: { ...row('agentProfiles.create'), kind: 'mutation' },
        auth: caller(async () => 'Bearer delegated', true),
        input: {},
        webBaseUrl,
        fetchImpl,
      })
    ).rejects.toMatchObject({ data: { ambiguous: true, httpStatus: 503 } });
  });

  it.each([
    { route: row('models.list'), input: undefined },
    { route: row('models.preferred'), input: { org: 'foreign' } },
    { route: row('models.preferred'), input: null },
    {
      route: { ...row('models.preferred'), kind: 'mutation' } satisfies CatalogRow,
      input: undefined,
    },
  ])('refuses nondelegable calls before obtaining credentials', async ({ route, input }) => {
    const exchange = vi.fn(async () => 'Bearer delegated');
    const fetchImpl = vi.fn<typeof fetch>();
    await expect(
      fetchCatalogCall({ row: route, auth: caller(exchange), input, webBaseUrl, fetchImpl })
    ).rejects.toThrow('cannot call');
    expect(exchange).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each([
    { status: 400, error: 'invalid_grant', expected: 401, challenge: 'invalid_token' },
    { status: 400, error: 'invalid_scope', expected: 403, challenge: 'insufficient_scope' },
    { status: 503, error: 'temporarily_unavailable', expected: 503, challenge: null },
    { status: 429, error: 'slow_down', expected: 503, challenge: null },
  ])(
    'maps $error to an HTTP $expected response without calling Web',
    async ({ status, error, expected, challenge }) => {
      const exchange = createUtsTokenExchange({
        environment: 'development',
        callerToken: async () => ({ status: 'ok', token: 'service-token' }),
        fetch: async () =>
          Response.json(error === 'slow_down' ? { error, limit: 'subject' } : { error }, {
            status,
            headers: { 'retry-after': '7' },
          }),
      });
      const subject = {
        subjectToken: 'subject',
        tokenId: 'token',
        sid: 'sid',
        expiresAt: Date.now() / 1000 + 600,
      };
      const authorizer = createKiloApiAuthorizer();
      const path = 'models.preferred';
      const fetchImpl = vi.fn<typeof fetch>();
      const handler = createMcpHandler({ catalog: { [path]: row(path) }, webBaseUrl, fetchImpl });
      const result = await handler(
        rpc('tools/call', { name: 'call', arguments: { path } }),
        caller(() => authorizer.authorization(subject, exchange))
      );
      expect(result.status).toBe(expected);
      expect(result.headers.get('cache-control')).toBe('no-store');
      expect(result.headers.get('access-control-expose-headers')).toContain('WWW-Authenticate');
      expect(result.headers.get('access-control-expose-headers')).toContain('Retry-After');
      expect(await result.json()).toEqual({ error: challenge ?? 'temporarily_unavailable' });
      if (challenge === null) {
        expect(result.headers.get('retry-after')).toBe('7');
        expect(result.headers.get('www-authenticate')).toBeNull();
      } else {
        expect(result.headers.get('www-authenticate')).toContain(`error="${challenge}"`);
        expect(result.headers.get('www-authenticate')).toContain(
          `resource_metadata="http://localhost:8815${metadataPath}"`
        );
      }
      expect(fetchImpl).not.toHaveBeenCalled();
    }
  );
});

describe('authorization server switch', () => {
  const unavailable = vi.fn(async () => {
    throw new Error('must not be called');
  });
  const fixture = {
    WORKER_ENV: 'development',
    WEB_BASE_URL: webBaseUrl,
    UTS_FEED: { jwks: unavailable, head: unavailable, list: unavailable, bootstrap: unavailable },
    STS: { mintTokens: unavailable },
  };

  it.each([false, true])(
    'preserves a provider invalid-token signal only when present (%s)',
    invalid => {
      const env = { ...fixture, KILO_MCP_AUTHORIZATION_SERVER: 'uts' };
      const previous = `Bearer realm="OAuth"${invalid ? ', error="invalid_token"' : ''}, scope="mcp"`;
      const response = utsChallenge(
        new Request(resource),
        env,
        new Response(null, { status: 401, headers: { 'www-authenticate': previous } })
      );
      expect(response.status).toBe(401);
      expect(response.headers.get('www-authenticate')).toBe(
        `Bearer ${invalid ? 'error="invalid_token", ' : ''}resource_metadata="http://localhost:8815${metadataPath}", scope="kilo-mcp:catalog.read"`
      );
    }
  );

  it('leaves legacy discovery, registration, consent and token exchange to the provider when the selector is off', () => {
    const request = (path: string) => new Request(`http://localhost:8815${path}`);
    for (const path of [
      metadataPath,
      '/register',
      '/authorize',
      '/authorize/status',
      '/authorize/org',
      '/token',
    ]) {
      expect(mcpAuthorizationRoute(request(path), fixture)).toBeNull();
    }
  });

  it('refuses every legacy consent route in UTS mode, including status poll and org picker', () => {
    const env = { ...fixture, KILO_MCP_AUTHORIZATION_SERVER: 'uts' };
    const request = (path: string) => new Request(`http://localhost:8815${path}`);
    for (const path of [
      '/register',
      '/authorize',
      '/authorize/status',
      '/authorize/org',
      '/.well-known/oauth-protected-resource',
    ]) {
      expect(mcpAuthorizationRoute(request(path), env)?.status).toBe(404);
    }
    // The token endpoint is the provider's, not a consent route.
    expect(mcpAuthorizationRoute(request('/token'), env)).toBeNull();
  });

  describe('worker dispatch', () => {
    const ctx = {
      waitUntil: () => {},
      passThroughOnException: () => {},
    } as unknown as ExecutionContext;

    function workerEnv(
      store: { getPendingAuthorization: unknown },
      authorizationServer: string | undefined
    ): Env {
      return {
        WORKER_ENV: 'development',
        WEB_BASE_URL: webBaseUrl,
        ...(authorizationServer === undefined
          ? {}
          : { KILO_MCP_AUTHORIZATION_SERVER: authorizationServer }),
        KILO_MCP_OAUTH_STORE: { getByName: () => store },
      } as unknown as Env;
    }

    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it.each([
      ['GET', '/authorize'],
      ['GET', '/authorize/status?id=stored-legacy-flow'],
      ['GET', '/authorize/org?id=stored-legacy-flow'],
      ['POST', '/authorize/org?id=stored-legacy-flow'],
      // Alias spellings reach the provider's default handler, never the
      // legacy consent UI or its apps/web device pairing.
      ['GET', '/authorize/status/'],
      ['GET', '/authorize/organization'],
    ])('UTS mode answers %s %s with 404 without the legacy store or Web', async (method, path) => {
      const web = vi.fn<typeof fetch>();
      vi.stubGlobal('fetch', web);
      const store = { getPendingAuthorization: vi.fn(async () => null) };
      const response = await worker.fetch(
        new Request(`http://localhost:8815${path}`, {
          method,
          headers: { Cookie: 'kilo_mcp_flow=stored-legacy-flow' },
        }),
        workerEnv(store, 'uts'),
        ctx
      );
      expect(response.status).toBe(404);
      expect(store.getPendingAuthorization).not.toHaveBeenCalled();
      expect(web).not.toHaveBeenCalled();
    });

    it('legacy mode still reaches the consent status handler for the same request', async () => {
      const web = vi.fn<typeof fetch>();
      vi.stubGlobal('fetch', web);
      const store = { getPendingAuthorization: vi.fn(async () => null) };
      const response = await worker.fetch(
        new Request('http://localhost:8815/authorize/status?id=stored-legacy-flow', {
          headers: { Cookie: 'kilo_mcp_flow=stored-legacy-flow' },
        }),
        workerEnv(store, undefined),
        ctx
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ status: 'unknown' });
      expect(store.getPendingAuthorization).toHaveBeenCalledWith('stored-legacy-flow');
      expect(web).not.toHaveBeenCalled();
    });

    it.each([undefined, 'legacy'])(
      'with the selector %s, a UTS invoke bearer is only checked as a legacy session and is refused',
      async authorizationServer => {
        // Web's legacy-only `/api/user` refuses every UTS token; no STS, UTS or procedure call follows.
        const web = vi.fn<typeof fetch>(async () =>
          Response.json({ error: 'no' }, { status: 401 })
        );
        vi.stubGlobal('fetch', web);
        const segment = (value: object) =>
          btoa(JSON.stringify(value)).replaceAll('=', '').replaceAll('+', '-').replaceAll('/', '_');
        const bearer = `${segment({ alg: 'EdDSA', typ: 'at+jwt' })}.${segment({
          aud: 'kilo-mcp',
          scope: 'kilo-mcp:catalog.invoke',
          sub: subject,
        })}.signature`;
        const response = await worker.fetch(
          new Request(resource, {
            method: 'POST',
            headers: { ...headers, Authorization: `Bearer ${bearer}` },
            body: JSON.stringify({
              jsonrpc: '2.0',
              id: 1,
              method: 'tools/call',
              params: { name: 'call', arguments: { path: 'user.getMe' } },
            }),
          }),
          workerEnv({ getPendingAuthorization: vi.fn() }, authorizationServer),
          ctx
        );
        expect(response.status).toBe(401);
        expect(response.headers.get('www-authenticate')).not.toContain('kilo-mcp:catalog');
        expect(web).toHaveBeenCalledOnce();
        expect(web.mock.calls[0]?.[0]).toBe(`${webBaseUrl}/api/user`);
      }
    );
  });

  it('advertises only UTS, does not alias registration, and uses no service calls for discovery', async () => {
    const env: McpUtsEnv = { ...fixture, KILO_MCP_AUTHORIZATION_SERVER: 'uts' };
    const metadata = mcpAuthorizationRoute(
      new Request(`http://localhost:8815${metadataPath}`),
      env
    );
    if (metadata === null) throw new Error('Expected protected resource metadata');
    expect(await metadata.json()).toEqual({
      resource,
      authorization_servers: ['http://localhost:8800'],
      scopes_supported: ['kilo-mcp:catalog.read', 'kilo-mcp:catalog.invoke'],
      bearer_methods_supported: ['header'],
    });
    const dcr = mcpAuthorizationRoute(
      new Request('http://localhost:8815/register', { method: 'POST', body: '{}' }),
      env
    );
    expect(dcr?.status).toBe(404);
    expect(unavailable).not.toHaveBeenCalled();
  });

  it('offers the separate organization consent only with both selectors on', async () => {
    const request = new Request(`http://localhost:8815${metadataPath}`);
    const env = { ...fixture, KILO_MCP_ORG_PENDING_INTERACTIONS: 'on' };
    expect(
      mcpAuthorizationRoute(request, { ...env, KILO_MCP_AUTHORIZATION_SERVER: 'legacy' })
    ).toBe(null);
    const response = mcpAuthorizationRoute(request, {
      ...env,
      KILO_MCP_AUTHORIZATION_SERVER: 'uts',
    });
    expect(await response?.json()).toMatchObject({
      scopes_supported: [
        KILO_MCP_CATALOG_READ_SCOPE,
        KILO_MCP_CATALOG_INVOKE_SCOPE,
        KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
      ],
    });
  });
});

it('exchanges with the pinned issuer, narrow resource and separate service identity', async () => {
  const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
    expect(init?.method).toBe('POST');
    expect(init?.redirect).toBe('manual');
    expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer sts-kilo-mcp');
    expect(typeof init?.body).toBe('string');
    if (typeof init?.body !== 'string') throw new Error('Expected a form body');
    expect(Object.fromEntries(new URLSearchParams(init.body))).toEqual({
      grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
      subject_token: 'mcp-user',
      subject_token_type: 'urn:ietf:params:oauth:token-type:access_token',
      requested_token_type: 'urn:ietf:params:oauth:token-type:access_token',
      resource: webBaseUrl,
      scope: 'kilo-api:mcp.read',
    });
    return Response.json({
      access_token: 'delegated',
      issued_token_type: 'urn:ietf:params:oauth:token-type:access_token',
      token_type: 'Bearer',
      expires_in: 300,
      scope: 'kilo-api:mcp.read',
    });
  });
  const exchange = createUtsTokenExchange({
    environment: 'development',
    callerToken: async () => ({ status: 'ok', token: 'sts-kilo-mcp' }),
    fetch: fetchImpl,
  });
  await expect(
    exchange({ subjectToken: 'mcp-user', signal: new AbortController().signal })
  ).resolves.toEqual({
    status: 'issued',
    accessToken: 'delegated',
    expiresInSeconds: 300,
  });
  expect(fetchImpl.mock.calls[0]?.[0]).toBe('http://localhost:8800/token');
});

it('exchanges one exact invoke target with the call scope', async () => {
  const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
    if (typeof init?.body !== 'string') throw new Error('Expected a form body');
    expect(Object.fromEntries(new URLSearchParams(init.body))).toEqual({
      grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
      subject_token: 'mcp-user',
      subject_token_type: 'urn:ietf:params:oauth:token-type:access_token',
      requested_token_type: 'urn:ietf:params:oauth:token-type:access_token',
      resource: webBaseUrl,
      scope: 'kilo-api:mcp.call',
      target: 'models.list',
    });
    return Response.json({
      access_token: 'delegated',
      issued_token_type: 'urn:ietf:params:oauth:token-type:access_token',
      token_type: 'Bearer',
      expires_in: 300,
      scope: 'kilo-api:mcp.call',
    });
  });
  const exchange = createUtsTokenExchange({
    environment: 'development',
    callerToken: async () => ({ status: 'ok', token: 'sts-kilo-mcp' }),
    fetch: fetchImpl,
  });
  await expect(
    exchange({
      subjectToken: 'mcp-user',
      signal: new AbortController().signal,
      target: 'models.list',
    })
  ).resolves.toEqual({ status: 'issued', accessToken: 'delegated', expiresInSeconds: 300 });
});

it('refuses a malformed invoke target before calling UTS', async () => {
  const fetchImpl = vi.fn<typeof fetch>();
  const exchange = createUtsTokenExchange({
    environment: 'development',
    callerToken: async () => ({ status: 'ok', token: 'sts-kilo-mcp' }),
    fetch: fetchImpl,
  });
  await expect(
    exchange({
      subjectToken: 'mcp-user',
      signal: new AbortController().signal,
      target: 'models.list,user.getMe',
    })
  ).resolves.toEqual({ status: 'failed' });
  expect(fetchImpl).not.toHaveBeenCalled();
});

describe('UTS /mcp handler wiring', () => {
  const ctx = {
    waitUntil: () => {},
    passThroughOnException: () => {},
  } as unknown as ExecutionContext;

  function utsEnv(overrides: Record<string, unknown>): Env {
    return {
      WORKER_ENV: 'development',
      WEB_BASE_URL: webBaseUrl,
      KILO_MCP_AUTHORIZATION_SERVER: 'uts',
      ...overrides,
    } as unknown as Env;
  }

  function searchRequest(query: string): Request {
    return rpc('tools/call', { name: 'search', arguments: { query } });
  }

  afterEach(() => {
    vi.mocked(readUtsRequest).mockReset();
    vi.restoreAllMocks();
  });

  it('runs the semantic stage behind the allowance and keeps only consent-catalog matches', async () => {
    const limit = vi.fn(async () => ({ success: true }));
    const query = vi.fn(async () => ({
      matches: [
        { id: 'models.preferred', score: 0.9 },
        { id: 'user.getMe', score: 0.95 },
      ],
    }));
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.mocked(readUtsRequest).mockResolvedValue(caller(vi.fn(async () => 'Bearer delegated')));

    const response = await worker.fetch(
      searchRequest('zzzz'),
      utsEnv({
        AI: { run: async () => ({ data: [[0.5, 0.25]] }) },
        VECTORIZE: { query },
        SEARCH_RATE_LIMITER: { limit },
      }),
      ctx
    );

    expect(response.status).toBe(200);
    const body = await response.text();
    // The delegated read consent lists models.preferred; user.getMe is outside it.
    expect(body).toContain('models.preferred');
    expect(body).not.toContain('user.getMe');
    expect(limit).toHaveBeenCalledWith({ key: subject });
    expect(query).toHaveBeenCalledOnce();
    expect(
      log.mock.calls.some(([line]) => String(line).includes('analytics kilo_mcp_search_performed'))
    ).toBe(true);
  });

  it('skips Workers AI and Vectorize when this account spent its search allowance', async () => {
    const limit = vi.fn(async () => ({ success: false }));
    const query = vi.fn(async () => ({ matches: [] }));
    const run = vi.fn(async () => ({ data: [[0.5]] }));
    vi.mocked(readUtsRequest).mockResolvedValue(caller(vi.fn(async () => 'Bearer delegated')));

    const response = await worker.fetch(
      searchRequest('models'),
      utsEnv({ AI: { run }, VECTORIZE: { query }, SEARCH_RATE_LIMITER: { limit } }),
      ctx
    );

    expect(response.status).toBe(200);
    expect(limit).toHaveBeenCalledWith({ key: subject });
    expect(run).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
  });
});
