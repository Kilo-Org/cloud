import {
  KILO_MCP_CATALOG_INVOKE_SCOPE,
  KILO_MCP_CATALOG_READ_SCOPE,
  KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
} from '@kilocode/uts-contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ORGANIZATION_ID_HEADER } from '../auth';
import { clearSemanticCandidatesCache } from '../search-knn';
import bundledCatalog from '../../catalog.json';
import worker, { createMcpHandler } from '../index';
import { fetchCatalogCall } from '../call';
import type { Catalog, CatalogRow, UtsForwardedAuth } from '../types';
import { mcpAuthorizationRoute, readUtsRequest, utsChallenge, type McpUtsEnv } from './runtime';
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
const organizationId = '26ef646a-13d5-4ca7-95e8-4a52a4d47e50';
const otherOrganizationId = '9d732542-d82f-4fa7-9c11-fd89239fd677';
const metadataPath = '/.well-known/oauth-protected-resource/mcp';
const headers = { 'content-type': 'application/json' };
const catalog = bundledCatalog as Catalog;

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
        signal: expect.any(AbortSignal),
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
        signal: expect.any(AbortSignal),
        headers: { Accept: 'application/json', Authorization: 'Bearer delegated' },
      }
    );
  });

  it('requires an explicit matching tenant for the dedicated pending query', async () => {
    const input = { organizationId, cloudAgentSessionId: 'fixture-session' };
    const exchange = vi.fn(async () => 'Bearer delegated');
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ result: { data: [] } }));
    const auth: UtsForwardedAuth = {
      ...caller(exchange),
      catalogScope: KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
      organizationId,
    };
    const pending = row(MCP_ORG_PENDING_INTERACTIONS_PATH);
    const options = { row: pending, input, auth, webBaseUrl, fetchImpl };

    for (const refused of [
      { ...options, input: { cloudAgentSessionId: 'fixture-session' } },
      { ...options, auth: { ...auth, organizationId: undefined } },
      { ...options, auth: { ...auth, organizationId: otherOrganizationId } },
      { ...options, row: row('models.preferred') },
      { ...options, row: { ...options.row, kind: 'mutation' as const } },
    ]) {
      await expect(fetchCatalogCall(refused)).rejects.toThrow('cannot call that procedure');
    }
    expect(exchange).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();

    await expect(fetchCatalogCall(options)).resolves.toEqual([]);
    expect(exchange).toHaveBeenCalledOnce();
    expect(fetchImpl).toHaveBeenCalledWith(
      `${webBaseUrl}/api/trpc/${options.row.path}?input=${encodeURIComponent(JSON.stringify(input))}`,
      {
        method: 'GET',
        redirect: 'manual',
        signal: expect.any(AbortSignal),
        headers: {
          Accept: 'application/json',
          Authorization: 'Bearer delegated',
          [ORGANIZATION_ID_HEADER]: organizationId,
        },
      }
    );
  });

  it.each([
    row('admin.users.list'),
    row('debug.badInputError'),
    row('organizations.list'),
    row('organizations.seatPurchases'),
    row('kiloChat.getToken'),
    row('kiloclaw.getGoogleSetupCommand'),
    row('organizations.kiloclaw.getGoogleSetupCommand'),
    row('dolthub.getInstallationCredentials'),
    row('kiloPass.getChurnkeyAuthHash'),
    row('kiloclaw.readFile'),
    row('organizations.kiloclaw.readFile'),
    ...[
      'cliSessions.share',
      'cliSessionsV2.share',
      'gitlab.regenerateWebhookSecret',
      'organizations.reviewAgent.rotateGitLabWebhookSecret',
      'kiloPass.getCustomerPortalUrl',
      'kiloclaw.createBillingPortalSession',
      'kiloclaw.getCustomerPortalUrl',
      'organizations.subscription.getCustomerPortalUrl',
      'kiloclaw.writeFile',
      'organizations.kiloclaw.writeFile',
    ].map(path => ({ ...row(path), kind: 'mutation' as const })),
    catalog['organizations.subscription.stopCancellation'],
    catalog['organizations.subscription.cancelBillingCycleChange'],
    catalog['organizations.members.resendInvite'],
    catalog['organizations.members.deleteInvite'],
    catalog['kiloclaw.disconnectGoogle'],
    catalog['organizations.kiloclaw.disconnectGoogle'],
    { ...row('user.resetAPIKey'), kind: 'mutation' as const },
    { ...row('organizations.futureStaffQuery'), admin: true as const },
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

  it('enforces the signed tenant on an explicit invoke organization before exchange', async () => {
    const exchange = vi.fn(async () => 'Bearer delegated');
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ result: { data: [] } }));
    const auth = caller(exchange, true);
    const options = {
      row: {
        ...row('organizations.usageStats'),
        inputSchema: { properties: { organizationId: { type: 'string' } } },
      },
      input: { organizationId: organizationId.toUpperCase() },
      webBaseUrl,
      fetchImpl,
    };
    await expect(fetchCatalogCall({ ...options, auth })).rejects.toThrow(
      'scoped to your personal account; omit organization selectors'
    );
    await expect(
      fetchCatalogCall({ ...options, auth: { ...auth, organizationId: otherOrganizationId } })
    ).rejects.toThrow(
      `scoped to organization "${otherOrganizationId}"; pass organizationId: "${otherOrganizationId}"`
    );
    await expect(
      fetchCatalogCall({ ...options, auth: { ...auth, organizationId }, input: {} })
    ).rejects.toThrow(
      `scoped to organization "${organizationId}"; pass organizationId: "${organizationId}"`
    );
    await expect(
      fetchCatalogCall({
        row: {
          ...row('usageAnalytics.resolveOrgUsers'),
          inputSchema: { properties: { organizationIds: { type: 'array' } } },
        },
        auth: { ...auth, organizationId },
        input: {},
        webBaseUrl,
        fetchImpl,
      })
    ).rejects.toThrow(
      `scoped to organization "${organizationId}"; pass organizationIds: ["${organizationId}"]`
    );
    await expect(
      fetchCatalogCall({ ...options, auth: { ...auth, organizationId }, row: row('user.getMe') })
    ).rejects.toThrow(
      'personal-account endpoint, but this connection is scoped to an organization'
    );
    await expect(
      fetchCatalogCall({
        row: row('activeSessions.list'),
        auth: caller(exchange, false),
        input: undefined,
        webBaseUrl,
        fetchImpl,
      })
    ).rejects.toThrow('only holds catalog.read scope');
    expect(exchange).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();

    await expect(
      fetchCatalogCall({ ...options, auth: { ...auth, organizationId } })
    ).resolves.toEqual([]);
    expect(exchange).toHaveBeenCalledWith(options.row.path);
    expect(new Headers(fetchImpl.mock.calls[0]?.[1]?.headers).get(ORGANIZATION_ID_HEADER)).toBe(
      organizationId
    );
  });

  it.each([
    { path: 'cliSessions.create', kind: 'mutation', selector: 'organization_id', empty: null },
    {
      path: 'usageAnalytics.resolveOrgUsers',
      kind: 'query',
      selector: 'organizationIds',
      empty: [],
    },
  ] as const)('binds $path to $selector', async ({ path, kind, selector, empty }) => {
    const exchange = vi.fn(async () => 'Bearer delegated');
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ result: { data: [] } }));
    const personal = caller(exchange, true);
    const org = { ...personal, organizationId };
    const options = {
      row: { ...row(path), kind, inputSchema: { properties: { [selector]: {} } } },
      webBaseUrl,
      fetchImpl,
    };
    const matching = selector === 'organizationIds' ? [organizationId] : organizationId;
    const foreign = selector === 'organizationIds' ? [otherOrganizationId] : otherOrganizationId;
    const refusedCases = [
      [personal, matching],
      [org, empty],
      [org, foreign],
    ] as const;
    for (const [auth, value] of refusedCases) {
      await expect(
        fetchCatalogCall({ ...options, auth, input: { [selector]: value } })
      ).rejects.toThrow('cannot call');
    }
    expect(exchange).not.toHaveBeenCalled();
    await expect(
      fetchCatalogCall({ ...options, auth: personal, input: { [selector]: empty } })
    ).resolves.toEqual([]);
    await expect(
      fetchCatalogCall({ ...options, auth: org, input: { [selector]: matching } })
    ).resolves.toEqual([]);
    expect(exchange).toHaveBeenCalledTimes(2);
  });

  it.each(['kiloclaw.destroy', 'kiloPass.cancelSubscription', 'organizations.create'])(
    'refuses a signed organization for personal %s before exchange',
    async path => {
      const exchange = vi.fn(async () => 'Bearer delegated');
      const fetchImpl = vi.fn<typeof fetch>();
      await expect(
        fetchCatalogCall({
          row: { ...row(path), kind: 'mutation' },
          auth: { ...caller(exchange, true), organizationId },
          input: {},
          webBaseUrl,
          fetchImpl,
        })
      ).rejects.toThrow('cannot call');
      expect(exchange).not.toHaveBeenCalled();
      expect(fetchImpl).not.toHaveBeenCalled();
    }
  );

  it.each(['models.defaults', 'models.list', 'models.preferred', 'models.providerNames'])(
    'binds an org invoke grant to the global model read %s',
    async path => {
      const exchange = vi.fn(async () => 'Bearer delegated');
      await fetchCatalogCall({
        row: row(path),
        auth: { ...caller(exchange, true), organizationId },
        input: undefined,
        webBaseUrl,
        fetchImpl: async () => Response.json({ result: { data: [] } }),
      });
      expect(exchange).toHaveBeenCalledWith(path);
    }
  );

  it('binds an org invoke grant to the global model read models.statsBySlug', async () => {
    const exchange = vi.fn(async () => ['Bearer', 'delegated'].join(' '));
    await fetchCatalogCall({
      row: {
        ...row('models.statsBySlug'),
        inputSchema: {
          type: 'object',
          properties: { slug: { type: 'string' } },
          required: ['slug'],
        },
      },
      auth: { ...caller(exchange, true), organizationId },
      input: { slug: 'model' },
      webBaseUrl,
      fetchImpl: async () => Response.json({ result: { data: {} } }),
    });
    expect(exchange).toHaveBeenCalledWith('models.statsBySlug');
  });

  it.each([
    { path: 'publicReports.getLeaderboardModelProviderUsage', input: {} },
    { path: 'publicReports.getLeaderboardModelUsage', input: {} },
    { path: 'publicReports.getLeaderboardProviderRace', input: {} },
    { path: 'publicReports.listOssSponsors', input: undefined },
  ])('binds an org invoke grant to the global public report $path', async ({ path, input }) => {
    const exchange = vi.fn(async () => ['Bearer', 'delegated'].join(' '));
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ result: { data: [] } }));
    await fetchCatalogCall({
      row: catalog[path],
      auth: { ...caller(exchange, true), organizationId },
      input,
      webBaseUrl,
      fetchImpl,
    });
    expect(exchange).toHaveBeenCalledWith(path);
    expect(new Headers(fetchImpl.mock.calls[0]?.[1]?.headers).get(ORGANIZATION_ID_HEADER)).toBe(
      organizationId
    );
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
      const env = { ...fixture };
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

  it('challenges the resource with a query string and refuses other paths or origins', () => {
    const env = { ...fixture };
    const challenge = (url: string) =>
      utsChallenge(
        new Request(url, { method: 'POST' }),
        env,
        new Response(null, { status: 401, headers: { 'www-authenticate': 'Bearer realm="OAuth"' } })
      );
    const response = challenge(`${resource}?codemode=false`);
    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toBe(
      `Bearer resource_metadata="http://localhost:8815${metadataPath}", scope="kilo-mcp:catalog.read"`
    );
    expect(challenge(`${resource}/extra?codemode=false`).status).toBe(404);
    expect(challenge('https://evil.example/mcp?codemode=false').status).toBe(404);
  });

  it('refuses every legacy consent route, including status poll and org picker', () => {
    const env = { ...fixture };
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

  it('serves GET/HEAD/OPTIONS and rejects POST on UTS PRM with RFC 9728 resource_name and resource_documentation', async () => {
    const env = { ...fixture };
    const prmUrl = `http://localhost:8815${metadataPath}`;

    const getRes = mcpAuthorizationRoute(new Request(prmUrl, { method: 'GET' }), env);
    expect(getRes?.status).toBe(200);
    expect(getRes?.headers.get('access-control-allow-origin')).toBe('*');
    expect(await getRes?.json()).toMatchObject({
      resource: resource,
      resource_name: 'Kilo MCP',
      resource_documentation: 'https://kilo.ai/docs/gateway/oauth',
      bearer_methods_supported: ['header'],
    });

    const headRes = mcpAuthorizationRoute(new Request(prmUrl, { method: 'HEAD' }), env);
    expect(headRes?.status).toBe(200);
    expect(await headRes?.text()).toBe('');

    const optRes = mcpAuthorizationRoute(new Request(prmUrl, { method: 'OPTIONS' }), env);
    expect(optRes?.status).toBe(204);
    expect(optRes?.headers.get('access-control-allow-methods')).toContain('GET');

    const postRes = mcpAuthorizationRoute(new Request(prmUrl, { method: 'POST' }), env);
    expect(postRes?.status).toBe(405);
    expect(postRes?.headers.get('allow')).toBe('GET, HEAD, OPTIONS');

    // End-to-end through worker.fetch (serve) to verify MCP POST-only CORS does not overwrite PRM CORS.
    const livePreflight = await worker.fetch(
      new Request(prmUrl, { method: 'OPTIONS' }),
      env as unknown as Env,
      { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext
    );
    expect(livePreflight.status).toBe(204);
    expect(livePreflight.headers.get('access-control-allow-methods')).toBe('GET, HEAD, OPTIONS');
  });

  describe('worker dispatch', () => {
    const ctx = {
      waitUntil: () => {},
      passThroughOnException: () => {},
    } as unknown as ExecutionContext;

    function workerEnv(store: { peekProtectedRequest: unknown }): Env {
      return {
        WORKER_ENV: 'development',
        WEB_BASE_URL: webBaseUrl,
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
    ])('answers %s %s with 404 without the legacy store or Web', async (method, path) => {
      const web = vi.fn<typeof fetch>();
      vi.stubGlobal('fetch', web);
      const store = { peekProtectedRequest: vi.fn(async () => ({ status: 'gone' })) };
      const response = await worker.fetch(
        new Request(`http://localhost:8815${path}`, {
          method,
          headers: { Cookie: 'kilo_mcp_flow=stored-legacy-flow' },
        }),
        workerEnv(store),
        ctx
      );
      expect(response.status).toBe(404);
      expect(store.peekProtectedRequest).not.toHaveBeenCalled();
      expect(web).not.toHaveBeenCalled();
    });
  });

  it('advertises only UTS, does not alias registration, and uses no service calls for discovery', async () => {
    const env: McpUtsEnv = { ...fixture };
    const metadata = mcpAuthorizationRoute(
      new Request(`http://localhost:8815${metadataPath}`),
      env
    );
    if (metadata === null) throw new Error('Expected protected resource metadata');
    expect(await metadata.json()).toEqual({
      resource,
      resource_name: 'Kilo MCP',
      resource_documentation: 'https://kilo.ai/docs/gateway/oauth',
      authorization_servers: ['http://localhost:8800'],
      scopes_supported: [
        KILO_MCP_CATALOG_READ_SCOPE,
        KILO_MCP_CATALOG_INVOKE_SCOPE,
        KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
      ],
      bearer_methods_supported: ['header'],
    });
    const dcr = mcpAuthorizationRoute(
      new Request('http://localhost:8815/register', { method: 'POST', body: '{}' }),
      env
    );
    expect(dcr?.status).toBe(404);
    expect(unavailable).not.toHaveBeenCalled();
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
      ...overrides,
    } as unknown as Env;
  }

  function searchRequest(query: string): Request {
    return rpc('tools/call', { name: 'search', arguments: { query } });
  }

  beforeEach(() => {
    clearSemanticCandidatesCache();
  });

  afterEach(() => {
    vi.mocked(readUtsRequest).mockReset();
    vi.restoreAllMocks();
  });

  it.each([undefined, organizationId])('searches the same invoke catalog for org %s', async org => {
    const exchange = vi.fn(async () => 'Bearer delegated');
    vi.mocked(readUtsRequest).mockResolvedValue({ ...caller(exchange, true), organizationId: org });
    const response = await worker.fetch(
      searchRequest('zzzz'),
      utsEnv({
        AI: { run: async () => ({ data: [[0.5, 0.25]] }) },
        VECTORIZE: {
          query: async () => ({
            matches: [
              { id: 'codeReviews.retrigger', score: 0.99 },
              { id: 'user.listDeviceSessions', score: 0.98 },
              { id: 'debug.badInputError', score: 0.97 },
              { id: 'organizations.list', score: 0.96 },
              { id: 'kiloChat.getToken', score: 0.95 },
            ],
          }),
        },
      }),
      ctx
    );
    const body = await response.text();
    expect(body).toContain('codeReviews.retrigger');
    expect(body).toContain('user.listDeviceSessions');
    expect(body).not.toContain('debug.badInputError');
    expect(body).not.toContain('organizations.list');
    expect(body).not.toContain('kiloChat.getToken');
    expect(exchange).not.toHaveBeenCalled();
  });

  it.each([
    {
      path: 'codeReviews.retrigger',
      input: { reviewId: 'ab000000-0000-4000-8000-000000000001' },
      method: 'POST',
      org: undefined,
    },
    {
      path: 'codeReviews.retrigger',
      input: { reviewId: 'ab000000-0000-4000-8000-000000000001' },
      method: 'POST',
      org: organizationId,
    },
    {
      path: 'user.listDeviceSessions',
      input: undefined,
      method: 'GET',
      org: undefined,
      query: '?input=%7B%7D',
    },
    {
      path: 'models.list',
      input: undefined,
      method: 'GET',
      org: undefined,
      query: '?input=%7B%7D',
    },
  ])('forwards $path for tenant $org', async ({ path, input, method, org, query = '' }) => {
    const exchange = vi.fn(async () => 'Bearer delegated');
    vi.mocked(readUtsRequest).mockResolvedValue({ ...caller(exchange, true), organizationId: org });
    const web = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(Response.json({ result: { data: { message: 'Call completed' } } }));

    const response = await worker.fetch(
      rpc('tools/call', { name: 'call', arguments: { path, input } }),
      utsEnv({}),
      ctx
    );
    expect(await response.text()).toContain('Call completed');
    expect(exchange).toHaveBeenCalledWith(path);
    expect(web).toHaveBeenCalledWith(`${webBaseUrl}/api/trpc/${path}${query}`, {
      method,
      redirect: 'manual',
      signal: expect.any(AbortSignal),
      headers: {
        Accept: 'application/json',
        Authorization: 'Bearer delegated',
        traceparent: expect.stringMatching(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/),
        ...(method === 'POST' && { 'Content-Type': 'application/json' }),
        ...(org !== undefined && { [ORGANIZATION_ID_HEADER]: org }),
      },
      ...(method === 'POST' && { body: JSON.stringify(input) }),
    });
  });

  it.each(['call_protected', 'submit_otp'])('refuses %s for the invoke grant', async name => {
    const exchange = vi.fn(async () => 'Bearer delegated');
    vi.mocked(readUtsRequest).mockResolvedValue(caller(exchange, true));
    const response = await worker.fetch(rpc('tools/call', { name }), utsEnv({}), ctx);
    expect(await response.json()).toMatchObject({
      error: { message: `Unknown tool "${name}". Available tools: search, call, send_feedback.` },
    });
    expect(exchange).not.toHaveBeenCalled();
  });

  it('publishes send_feedback for invoke grants and hides/refuses it for read-only grants', async () => {
    const invokeExchange = vi.fn(async () => 'Bearer delegated');
    vi.mocked(readUtsRequest).mockResolvedValue(caller(invokeExchange, true));
    const invokeList = (await (await worker.fetch(rpc('tools/list'), utsEnv({}), ctx)).json()) as {
      result: { tools: Array<{ name: string }> };
    };
    expect(invokeList.result.tools.map(t => t.name)).toEqual(['search', 'call', 'send_feedback']);

    const readExchange = vi.fn(async () => 'Bearer delegated');
    vi.mocked(readUtsRequest).mockResolvedValue(caller(readExchange, false));
    const readList = (await (await worker.fetch(rpc('tools/list'), utsEnv({}), ctx)).json()) as {
      result: { tools: Array<{ name: string }> };
    };
    expect(readList.result.tools.map(t => t.name)).toEqual(['search', 'call']);

    const readRefused = await worker.fetch(
      rpc('tools/call', { name: 'send_feedback', arguments: { feedback_text: 'test' } }),
      utsEnv({}),
      ctx
    );
    expect(await readRefused.json()).toMatchObject({
      error: { message: 'Unknown tool "send_feedback". Available tools: search, call.' },
    });
    expect(readExchange).not.toHaveBeenCalled();

    // Org-bound UTS invoke tokens cannot call personal-tenant `feedback.submit`;
    // hide and refuse `send_feedback` instead of advertising an unusable tool.
    const orgInvokeExchange = vi.fn(async () => 'Bearer delegated');
    vi.mocked(readUtsRequest).mockResolvedValue({
      ...caller(orgInvokeExchange, true),
      organizationId,
    });
    const orgList = (await (await worker.fetch(rpc('tools/list'), utsEnv({}), ctx)).json()) as {
      result: { tools: Array<{ name: string }> };
    };
    expect(orgList.result.tools.map(t => t.name)).toEqual(['search', 'call']);

    const orgInit = (await (await worker.fetch(rpc('initialize', {}), utsEnv({}), ctx)).json()) as {
      result: { instructions: string };
    };
    expect(orgInit.result.instructions).not.toContain('send_feedback');

    const orgRefused = await worker.fetch(
      rpc('tools/call', { name: 'send_feedback', arguments: { feedback_text: 'test' } }),
      utsEnv({}),
      ctx
    );
    expect(await orgRefused.json()).toMatchObject({
      error: { message: 'Unknown tool "send_feedback". Available tools: search, call.' },
    });
    expect(orgInvokeExchange).not.toHaveBeenCalled();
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
