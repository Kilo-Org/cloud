let currentHeaders = new Headers();
const mockHeaders = jest.fn(() => currentHeaders);
const mockGetServerSession = jest.fn();
const mockUtsTransport = jest.fn<UtsEnvironmentTransportConfig, []>();
const mockPatLookup = jest.fn<Promise<unknown>, Parameters<PatLookupBinding['lookup']>>();
let mockReplicaSelectOverride: (() => never) | undefined;

jest.mock('@kilocode/web-shared/lib/drizzle', () => {
  const actual = jest.requireActual<typeof drizzle>('@kilocode/web-shared/lib/drizzle');
  return {
    ...actual,
    readDb: new Proxy(actual.readDb, {
      get(target, key, receiver) {
        if (key === 'select' && mockReplicaSelectOverride) return mockReplicaSelectOverride;
        return Reflect.get(target, key, receiver);
      },
    }),
  };
});

jest.mock('@kilocode/web-shared/lib/user/uts-environment-transport', () => ({
  utsEnvironmentTransport: () => mockUtsTransport(),
}));

jest.mock('@kilocode/web-shared/lib/user/uts-pat-lookup', () => ({
  httpsPatLookup: () => ({ lookup: mockPatLookup }),
  // Built with the verifier config; only a presented kilo_bot_ key would call it.
  httpsBotKeyLookup: () => ({ lookup: async () => ({ status: 'not_found' }) }),
}));

jest.mock('next/headers', () => ({
  headers: () => mockHeaders(),
  cookies: jest.fn(),
}));

jest.mock('next-auth', () => ({
  __esModule: true,
  ...jest.requireActual('next-auth'),
  getServerSession: (...args: unknown[]) => mockGetServerSession(...args),
}));

jest.mock('@sentry/nextjs', () => ({
  ...jest.requireActual('@sentry/nextjs'),
  captureException: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/redis', () => {
  const redisClient = { get: jest.fn(async () => null) };
  return {
    redisClient,
    getRedisClient: async () => redisClient,
    getDeferredRedisClient: async () => redisClient,
  };
});
jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/openrouter', () => ({
  getEnhancedOpenRouterModels: jest.fn(),
  buildAutoModelCatalogEntry: (model: { id: string; name: string }) => ({
    id: model.id,
    name: model.name,
  }),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/direct-byok', () => ({
  getDirectByokModels: jest.fn(),
  getDirectByokModelsForUser: jest.fn(),
  getDirectByokCatalogServing: jest.fn(async () => new Map()),
  getDirectByokCatalogServingForKeys: jest.fn(async () => new Map()),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/byok', () => ({
  addDirectByokCatalogAvailability: jest.requireActual('@kilocode/web-shared/lib/ai-gateway/byok')
    .addDirectByokCatalogAvailability,
  addUserByokAvailability: jest.fn(),
  getEnabledByokProviders: jest.fn(),
  getUserByokProviderIds: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/organizations/organization-models', () => ({
  getAvailableModelsForOrganization: jest.fn(),
}));
jest.mock('next/server', () => ({
  ...jest.requireActual('next/server'),
  connection: jest.fn(async () => undefined),
  after: jest.fn(),
}));
jest.mock(
  '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/models-by-provider-snapshot.server',
  () => ({ getModelsByProviderSnapshot: jest.fn() })
);

import { afterEach, beforeAll, beforeEach, describe, expect, test } from '@jest/globals';
import jwt from 'jsonwebtoken';
import { after, NextRequest } from 'next/server';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import type { PatLookupBinding } from '@kilocode/uts-contracts';
import { GET as models, HEAD as modelsHead } from './models/route';
import { GET as organizationModels } from './organizations/[id]/models/route';
import { POST as validateOrganizationModel } from './organizations/[id]/models/validate/route';
import { GET as modelsByProvider } from './models-by-provider/route';
import { POST as validateModel } from './models/validate/route';
import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
import {
  defineTestUserInsert,
  insertTestUser,
} from '@kilocode/web-shared/tests/helpers/user.helper';
import {
  app_min_versions,
  auto_routing_custom_routers,
  blacklisted_domains,
  kilocode_users,
  organization_memberships,
  organization_sso_domains,
  organizations,
} from '@kilocode/db/schema';
import * as drizzle from '@kilocode/web-shared/lib/drizzle';
import { eq } from 'drizzle-orm';
import {
  BOUNCER_WATCH_BOT,
  KILO_API_WATCH_CATALOG_SCOPE,
  UTS_THIRD_PARTY_OAUTH_DOCS_URL,
} from '@kilocode/uts-contracts';
import { authorizeBotCatalog } from '@kilocode/web-shared/lib/ai-gateway/handlers/bot-catalog-auth';
import {
  getGatewayUserFromAuth,
  resolveGatewayBearer,
} from '@kilocode/web-shared/lib/ai-gateway/handlers/gateway-bearer';
import { POST as embeddings } from './embeddings/route';
import { clearEmailBlacklistCache } from '@kilocode/web-shared/lib/blacklist-domains-config';
import { isUserBlacklistedByDomain } from '@kilocode/web-shared/lib/user/domain-gates';
import type { UtsEnvironmentTransportConfig } from '@kilocode/web-shared/lib/user/uts-environment-transport';
import type { GatewayBearer } from '@kilocode/web-shared/lib/ai-gateway/handlers/gateway-bearer';
import { __resetGatewayUtsVerifierForTests } from '@kilocode/web-shared/lib/ai-gateway/handlers/gateway-uts-verifier';
import {
  createUtsFixture,
  emptyRevocationList,
  fixturePatLookup,
  newFixturePat,
  type PatRecord,
  type UtsFixture,
} from '@kilocode/web-shared/tests/helpers/uts-fixture.helper';
import {
  KILO_API_AUDIENCE,
  KILO_GATEWAY_AUDIENCE,
} from '@kilocode/worker-utils/internal-service-token-audiences';
import { KILO_TOKEN_VERSION } from '@kilocode/worker-utils/kilo-token';
import { ORGANIZATION_ID_HEADER } from '@kilocode/web-shared/lib/constants';
import {
  DEFAULT_BENCHMARK_ORG_ID,
  DEFAULT_BENCHMARK_USER_ID,
} from '@kilocode/auto-routing-contracts';
import { KILO_API_AUTO_ROUTING_READ_SCOPE } from '@kilocode/uts-contracts';

const { db, readDb } = drizzle;

const { getEnhancedOpenRouterModels } = jest.requireMock(
  '@kilocode/web-shared/lib/ai-gateway/providers/openrouter'
);
const {
  getDirectByokModels,
  getDirectByokModelsForUser,
  getDirectByokCatalogServing,
  getDirectByokCatalogServingForKeys,
} = jest.requireMock('@kilocode/web-shared/lib/ai-gateway/providers/direct-byok');
const { addUserByokAvailability, getEnabledByokProviders, getUserByokProviderIds } =
  jest.requireMock('@kilocode/web-shared/lib/ai-gateway/byok');
const { getAvailableModelsForOrganization } = jest.requireMock(
  '@kilocode/web-shared/lib/organizations/organization-models'
);
const { getModelsByProviderSnapshot } = jest.requireMock(
  '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/models-by-provider-snapshot.server'
);

const publicCatalog = { data: [{ id: 'public/model' }] };
const NEXTAUTH_SECRET = getEnvVariable('NEXTAUTH_SECRET');
const originalVercelEnv = process.env.VERCEL_ENV;
const INFERENCE_SCOPE = 'kilo-gateway:inference';
const BENCHMARK_GATEWAY_SCOPE = 'kilo-gateway:benchmark-catalog.read';
const BENCHMARK_API_SCOPE = 'kilo-api:benchmark-catalog.read';
let fixture: UtsFixture;

async function withWebGatewayRewrite(
  handle: (request: NextRequest) => Promise<Response>,
  check: (webOrigin: string, arrivals: { path: string; clientIp: string | null }[]) => Promise<void>
) {
  const projectDir = await mkdtemp(resolve('.tmp/gateway-rewrite-'));
  const arrivals: { path: string; clientIp: string | null }[] = [];
  const gateway = createServer(async (req, res) => {
    try {
      const path = req.url ?? '/';
      const headers = new Headers();
      for (const [name, values] of Object.entries(req.headersDistinct)) {
        for (const value of values ?? []) headers.append(name, value);
      }
      arrivals.push({ path, clientIp: headers.get('x-real-ip') });
      let body = '';
      req.setEncoding('utf8');
      for await (const chunk of req) body += chunk;
      const response = await handle(
        new NextRequest(new URL(path, 'http://127.0.0.1'), { method: req.method, headers, body })
      );
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.end(await response.text());
    } catch (error) {
      res.destroy(error instanceof Error ? error : undefined);
    }
  });
  gateway.listen(0, '127.0.0.1');
  try {
    await once(gateway, 'listening');
    const address = gateway.address();
    if (address === null || typeof address === 'string') throw new Error('missing Gateway port');
    const child = fork(resolve('src/tests/setup/gateway-rewrite-server.mjs'), [projectDir], {
      env: {
        PATH: process.env.PATH,
        NODE_ENV: 'development',
        NEXT_TELEMETRY_DISABLED: '1',
        AI_GATEWAY_URL: `http://127.0.0.1:${address.port}`,
      },
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    });
    const exited = once(child, 'exit');
    try {
      const [origin] = await Promise.race([
        // A cold `next dev` prepare on a loaded shard runner takes far longer than the old
        // 12s; the signal only bounds waiting for the listening message, not an assertion.
        once(child, 'message', { signal: AbortSignal.timeout(60_000) }),
        exited.then(() => {
          throw new Error('Web rewrite server exited before listening');
        }),
      ]);
      if (typeof origin !== 'string') throw new Error('missing Web origin');
      await check(origin, arrivals);
    } finally {
      child.kill();
      await exited;
    }
  } finally {
    gateway.close();
    gateway.closeAllConnections();
    await rm(projectDir, { recursive: true, force: true });
  }
}

function modelsRequest(token?: string, org?: string, method: 'GET' | 'HEAD' = 'GET') {
  currentHeaders = new Headers({ cookie: 'next-auth.session-token=valid-cookie' });
  if (token !== undefined) currentHeaders.set('authorization', `Bearer ${token}`);
  if (org !== undefined) currentHeaders.set('x-kilocode-organizationid', org);
  const handler = method === 'HEAD' ? modelsHead : models;
  return handler(
    new NextRequest('https://example.test/api/v1/models', { method, headers: currentHeaders })
  );
}

function signToken(
  userId: string,
  apiTokenPepper: string | null,
  audience?: string | string[],
  secret = NEXTAUTH_SECRET
) {
  return jwt.sign(
    {
      version: KILO_TOKEN_VERSION,
      kiloUserId: userId,
      apiTokenPepper,
      env: process.env.NODE_ENV,
      ...(audience ? { aud: audience } : {}),
    },
    secret,
    { algorithm: 'HS256' }
  );
}

describe('gateway models audience authentication', () => {
  beforeAll(async () => {
    fixture = await createUtsFixture([]);
    await db.transaction(async tx => {
      await tx.delete(app_min_versions);
      await tx.insert(app_min_versions).values({
        ios_min_version: '1.0.0',
        android_min_version: '1.0.0',
      });
    });
  });

  afterEach(() => {
    mockReplicaSelectOverride = undefined;
    jest.restoreAllMocks();
    clearEmailBlacklistCache();
    if (originalVercelEnv === undefined) delete process.env.VERCEL_ENV;
    else process.env.VERCEL_ENV = originalVercelEnv;
  });

  beforeEach(() => {
    jest.resetAllMocks();
    __resetGatewayUtsVerifierForTests();
    delete process.env.VERCEL_ENV;
    currentHeaders = new Headers();
    mockHeaders.mockImplementation(() => currentHeaders);
    mockGetServerSession.mockResolvedValue(null);
    getEnhancedOpenRouterModels.mockResolvedValue(publicCatalog);
    getDirectByokModels.mockResolvedValue([{ id: 'private/byok' }]);
    getDirectByokModelsForUser.mockResolvedValue([{ id: 'private/byok' }]);
    getDirectByokCatalogServing.mockResolvedValue(new Map());
    getDirectByokCatalogServingForKeys.mockResolvedValue(new Map());
    getEnabledByokProviders.mockResolvedValue([]);
    getUserByokProviderIds.mockResolvedValue([]);
    addUserByokAvailability.mockImplementation(async (models: unknown[]) => models);
    getAvailableModelsForOrganization.mockResolvedValue({ data: [{ id: 'organization/model' }] });
  });

  test('embeddings OAuth discovery challenges missing credentials without changing legacy and UTS responses', async () => {
    const env = jest.replaceProperty(process, 'env', {
      ...process.env,
      VERCEL: '1',
      VERCEL_ENV: 'production',
      VERCEL_TARGET_ENV: 'production',
    });
    try {
      const user = await insertTestUser({ api_token_pepper: crypto.randomUUID() });
      mockUtsTransport.mockReturnValue({
        status: 'configured',
        transport: {
          ...fixture.transport({ list: emptyRevocationList(), available: true }),
          environment: 'production',
          scopeRegistry: (audience, scope) =>
            audience === KILO_GATEWAY_AUDIENCE && scope === INFERENCE_SCOPE
              ? { requiresSession: false, patEligible: true }
              : null,
        },
      });
      const claims = {
        sub: user.id,
        aud: KILO_GATEWAY_AUDIENCE,
        scope: INFERENCE_SCOPE,
        env: 'production',
      };
      const tokenCases = [
        [signToken(user.id, user.api_token_pepper, KILO_GATEWAY_AUDIENCE), 404],
        [signToken(user.id, crypto.randomUUID(), KILO_GATEWAY_AUDIENCE), 401],
        [await fixture.token(claims), 404],
        [await fixture.foreignToken(claims), 401],
        ['anonymous', 401],
      ] as const;
      // Isolate the route so its cached verifier uses this test's issuer and feed.
      await jest.isolateModulesAsync(async () => {
        const { POST } = await import('./embeddings/route');
        const request = (token?: string, host = 'ai-gateway.kilo.ai') => {
          currentHeaders = new Headers({
            host,
            'x-forwarded-host': host,
            'x-forwarded-for': '203.0.113.7',
            ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
          });
          // The URL and both host signals name the canonical endpoint, as a request that arrived
          // on the deployed gateway does.
          return new NextRequest('https://ai-gateway.kilo.ai/api/v1/embeddings', {
            method: 'POST',
            headers: currentHeaders,
            body: JSON.stringify({ model: 'private-a1b2c3d4e5/test', input: 'test' }),
          });
        };
        const responses = async () => {
          const result = [];
          for (const [token, expectedStatus] of tokenCases) {
            const response = await POST(request(token));
            expect(response.status).toBe(expectedStatus);
            result.push({
              headers: Object.fromEntries(response.headers),
              body: await response.json(),
            });
          }
          return result;
        };

        // A configured gateway deployment always advertises discovery: a missing bearer is
        // challenged at the exact canonical endpoint URL.
        const legacyAnonymous = await POST(request());
        expect(legacyAnonymous.status).toBe(401);
        const challenge = legacyAnonymous.headers.get('www-authenticate');
        expect(challenge).toBe(
          'Bearer resource_metadata="https://ai-gateway.kilo.ai/.well-known/oauth-protected-resource/api/v1/embeddings"'
        );
        const existingTokenResponses = await responses();

        mockUtsTransport.mockReturnValueOnce({ status: 'unconfigured', reason: 'invalid STS_URL' });
        const noVerifier = await POST(request());
        expect(noVerifier.status).toBe(401);
        expect(noVerifier.headers.get('www-authenticate')).toBeNull();

        // A request relayed from the web app names its alias in the host signals, and its 401
        // keeps no discovery pointer: the client's URL was not this resource.
        const relayed = await POST(request(undefined, 'app.kilo.ai'));
        expect(relayed.status).toBe(401);
        expect(relayed.headers.get('www-authenticate')).toBeNull();

        expect(await responses()).toEqual(existingTokenResponses);

        // RFC 9728 section 3.3: the challenged endpoint URL is the document's resource, exactly.
        const metadataHref = /resource_metadata="([^"]+)"/.exec(challenge ?? '')?.[1];
        if (metadataHref === undefined) throw new Error('missing resource_metadata');
        const metadataUrl = new URL(metadataHref);
        const { GET: metadata } =
          await import('../../.well-known/oauth-protected-resource/[...resource]/route');
        const document = await metadata(new Request(metadataUrl)).json();
        const challengedEndpoint = `${metadataUrl.origin}${metadataUrl.pathname.slice(
          '/.well-known/oauth-protected-resource'.length
        )}`;
        expect(document).toEqual({
          resource: challengedEndpoint,
          authorization_servers: ['https://uts.test'],
          scopes_supported: ['kilo-gateway:inference'],
          bearer_methods_supported: ['header'],
          resource_documentation: UTS_THIRD_PARTY_OAUTH_DOCS_URL,
        });
        expect(challengedEndpoint).toBe('https://ai-gateway.kilo.ai/api/v1/embeddings');
      });
    } finally {
      env.restore();
    }
  });

  test.each([
    ['legacy credential', undefined],
    ['gateway-audience credential', KILO_GATEWAY_AUDIENCE],
  ])('%s uses the user-specific BYOK path', async (_credential, audience) => {
    const user = await insertTestUser({ api_token_pepper: crypto.randomUUID() });
    const token = signToken(user.id, user.api_token_pepper, audience);
    currentHeaders = new Headers({ Authorization: `Bearer ${token}` });

    const response = await models(
      new NextRequest('http://localhost/api/v1/models', { headers: currentHeaders })
    );

    expect(await response.json()).toEqual({
      data: [{ id: 'public/model' }, { id: 'private/byok' }],
    });
    expect(getEnabledByokProviders).toHaveBeenCalledWith(expect.anything(), {
      type: 'user',
      id: user.id,
    });
    expect(getDirectByokModels).toHaveBeenCalledWith([]);
    expect(getAvailableModelsForOrganization).not.toHaveBeenCalled();
  });

  test.each([
    [
      'API-only audience',
      (user: { id: string; api_token_pepper: string | null }) =>
        signToken(user.id, user.api_token_pepper, KILO_API_AUDIENCE),
    ],
    [
      'worker audience',
      (user: { id: string; api_token_pepper: string | null }) =>
        signToken(user.id, user.api_token_pepper, 'session-ingest'),
    ],
    [
      'wrong signature',
      (user: { id: string; api_token_pepper: string | null }) =>
        signToken(user.id, user.api_token_pepper, KILO_GATEWAY_AUDIENCE, 'wrong-secret'),
    ],
    [
      'wrong audience',
      (user: { id: string; api_token_pepper: string | null }) =>
        signToken(user.id, user.api_token_pepper, 'other-service'),
    ],
  ])('treats %s plus a valid cookie as anonymous', async (_name, createToken) => {
    const user = await insertTestUser({
      api_token_pepper: crypto.randomUUID(),
      web_session_pepper: 'current-web-session-pepper',
    });
    const token = createToken(user);
    currentHeaders = new Headers({
      Authorization: `Bearer ${token}`,
      Cookie: 'next-auth.session-token=valid-cookie',
    });
    mockGetServerSession.mockResolvedValue({
      kiloUserId: user.id,
      webSessionPepper: user.web_session_pepper,
    });

    const response = await models(
      new NextRequest('http://localhost/api/v1/models', { headers: currentHeaders })
    );

    expect(await response.json()).toEqual(publicCatalog);
    expect(mockGetServerSession).not.toHaveBeenCalled();
    expect(getDirectByokModels).not.toHaveBeenCalled();
    expect(getEnabledByokProviders).not.toHaveBeenCalled();
    expect(getAvailableModelsForOrganization).not.toHaveBeenCalled();
  });

  describe('session cookie without a bearer', () => {
    async function signedInCookieHeaders() {
      const user = await insertTestUser({ web_session_pepper: 'current-web-session-pepper' });
      mockGetServerSession.mockResolvedValue({
        kiloUserId: user.id,
        webSessionPepper: user.web_session_pepper,
      });
      currentHeaders = new Headers({ Cookie: 'next-auth.session-token=valid-cookie' });
      return currentHeaders;
    }

    test('gets the public catalog', async () => {
      const headers = await signedInCookieHeaders();

      const response = await models(new NextRequest('http://localhost/api/v1/models', { headers }));

      expect(await response.json()).toEqual(publicCatalog);
      expect(mockGetServerSession).not.toHaveBeenCalled();
      expect(getDirectByokModels).not.toHaveBeenCalled();
      expect(getEnabledByokProviders).not.toHaveBeenCalled();
    });

    test('is refused by an authenticated-only route', async () => {
      const headers = await signedInCookieHeaders();
      const organizationId = crypto.randomUUID();

      const response = await organizationModels(
        new NextRequest(`http://localhost/api/v1/organizations/${organizationId}/models`, {
          headers,
        }),
        { params: Promise.resolve({ id: organizationId }) }
      );

      expect(response.status).toBe(401);
      expect(mockGetServerSession).not.toHaveBeenCalled();
      expect(getAvailableModelsForOrganization).not.toHaveBeenCalled();
    });
  });

  test.each([undefined, 'anonymous'])(
    'keeps the public catalog for %s without feed I/O',
    async token => {
      const response = await modelsRequest(token);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual(publicCatalog);
      expect(mockUtsTransport).not.toHaveBeenCalled();
      expect(mockGetServerSession).not.toHaveBeenCalled();
    }
  );

  test('refuses a UTS bearer when the deployment has no UTS transport', async () => {
    mockUtsTransport.mockReturnValue({ status: 'unconfigured', reason: 'invalid STS_URL' });
    const response = await modelsRequest(
      await fixture.token({
        sub: crypto.randomUUID(),
        aud: KILO_GATEWAY_AUDIENCE,
        scope: INFERENCE_SCOPE,
      })
    );
    expect(response.status).toBe(503);
    expect(getEnhancedOpenRouterModels).not.toHaveBeenCalled();
  });

  test('keeps valid legacy identity whatever its audiences, and falls back to the public catalog for a wrong pepper', async () => {
    const user = await insertTestUser({ api_token_pepper: crypto.randomUUID() });
    for (const audience of [
      undefined,
      KILO_GATEWAY_AUDIENCE,
      [KILO_GATEWAY_AUDIENCE],
      [KILO_GATEWAY_AUDIENCE, KILO_API_AUDIENCE],
    ]) {
      const response = await modelsRequest(signToken(user.id, user.api_token_pepper, audience));
      expect({ audience, status: response.status }).toEqual({ audience, status: 200 });
      expect(response.headers.get('cache-control')).toBe('private, no-store');
      expect(await response.json()).toEqual({
        data: [{ id: 'public/model' }, { id: 'private/byok' }],
      });
      expect(getEnabledByokProviders).toHaveBeenLastCalledWith(expect.anything(), {
        type: 'user',
        id: user.id,
      });
    }
    const wrongPepper = await modelsRequest(
      signToken(user.id, crypto.randomUUID(), KILO_GATEWAY_AUDIENCE)
    );
    expect(wrongPepper.status).toBe(200);
    expect(await wrongPepper.json()).toEqual(publicCatalog);
    expect(getEnabledByokProviders).toHaveBeenCalledTimes(4);
    expect(mockUtsTransport).not.toHaveBeenCalled();
  });

  test('keeps the invalid-token challenge for an expired legacy bearer under reject_all', async () => {
    jest.replaceProperty(process, 'env', {
      ...process.env,
      LEGACY_GATEWAY_ORG_HEADER_POLICY: 'reject_all',
    });
    const user = await insertTestUser({ api_token_pepper: crypto.randomUUID() });
    const token = jwt.sign(
      {
        version: KILO_TOKEN_VERSION,
        kiloUserId: user.id,
        apiTokenPepper: user.api_token_pepper,
        env: process.env.NODE_ENV,
      },
      NEXTAUTH_SECRET,
      { algorithm: 'HS256', expiresIn: -60 }
    );
    const response = await embeddings(
      new NextRequest('http://localhost/api/v1/embeddings', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'x-forwarded-for': '203.0.113.7',
          [ORGANIZATION_ID_HEADER]: crypto.randomUUID(),
        },
        body: JSON.stringify({ model: 'private-a1b2c3d4e5/test', input: 'fixture' }),
      })
    );

    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toBe('Bearer error="invalid_token"');
    await expect(response.json()).resolves.toMatchObject({ error: { code: 'INVALID_TOKEN' } });
  });

  test.each([
    { method: 'GET', suffix: '', handler: organizationModels },
    { method: 'POST', suffix: '/validate', handler: validateOrganizationModel },
  ])(
    '$method applies the legacy org-header policy after minimum version and membership',
    async ({ method, suffix, handler }) => {
      jest.replaceProperty(process, 'env', {
        ...process.env,
        LEGACY_GATEWAY_ORG_HEADER_POLICY: 'reject_all',
      });
      const user = await insertTestUser({ api_token_pepper: crypto.randomUUID() });
      const organizationId = crypto.randomUUID();
      await db.insert(organizations).values({ id: organizationId, name: 'Catalog fixture' });
      await db
        .insert(organization_memberships)
        .values({ organization_id: organizationId, kilo_user_id: user.id, role: 'member' });
      const token = signToken(user.id, user.api_token_pepper);
      const headers = new Headers({ authorization: `Bearer ${token}` });
      const loadCatalog = (target = organizationId) =>
        handler(
          new NextRequest(`https://example.test/api/v1/organizations/${target}/models${suffix}`, {
            headers,
            method,
            body: method === 'POST' ? JSON.stringify({ modelId: 'organization/model' }) : undefined,
          }),
          { params: Promise.resolve({ id: target }) }
        );
      const expectLegacyRefusal = async (response: Response) => {
        expect(response.status).toBe(403);
        expect(response.headers.get('cache-control')).toBe('no-store');
        await expect(response.json()).resolves.toEqual({
          success: false,
          error: 'access_denied',
          message: 'Sign in again to use this organization.',
        });
        expect(getAvailableModelsForOrganization).not.toHaveBeenCalled();
      };

      // A caller who names no accessible org in the header still needs access to the path org.
      const nonMemberOrganizationId = crypto.randomUUID();
      await db
        .insert(organizations)
        .values({ id: nonMemberOrganizationId, name: 'Other catalog fixture' });
      const inaccessible = await loadCatalog(nonMemberOrganizationId);
      expect(inaccessible.status).toBe(401);
      await expect(inaccessible.json()).resolves.toMatchObject({
        error: 'You do not have access to this organization',
      });

      headers.set('x-kilo-client', 'mobile');
      headers.set('x-kilo-app-platform', 'ios');
      headers.set('x-kilo-app-version', '0.9.9');
      const outdated = await loadCatalog();
      expect(outdated.status).toBe(403);
      await expect(outdated.json()).resolves.toEqual({
        error: 'App update required',
        message: 'App update required',
      });
      expect(jest.mocked(after)).not.toHaveBeenCalled();

      // Omitting or blanking the header no longer skips the path organization policy.
      headers.set('x-kilo-app-version', '2.0.0');
      await expectLegacyRefusal(await loadCatalog());
      headers.set(ORGANIZATION_ID_HEADER, '   ');
      await expectLegacyRefusal(await loadCatalog());
      headers.set(ORGANIZATION_ID_HEADER, organizationId);
      await expectLegacyRefusal(await loadCatalog());

      const [report] = jest.mocked(after).mock.calls.at(-1) ?? [];
      if (typeof report !== 'function') throw new Error('Expected catalog telemetry callback');
      const log = jest.spyOn(console, 'info').mockImplementation(() => {});
      await report();
      expect(log).toHaveBeenCalledWith(
        JSON.stringify({
          event: 'legacy_gateway_org_header',
          policy: 'reject_all',
          ssoPolicy: 'not_required',
        })
      );

      // A caller who names an accessible org in the header still needs access to the path org.
      const nonMemberWithHeader = await loadCatalog(nonMemberOrganizationId);
      expect(nonMemberWithHeader.status).toBe(401);
      await expect(nonMemberWithHeader.json()).resolves.toMatchObject({
        error: 'You do not have access to this organization',
      });
    }
  );

  test.each([
    { method: 'GET', suffix: '', handler: organizationModels },
    { method: 'POST', suffix: '/validate', handler: validateOrganizationModel },
  ])(
    '$method enforces reject_sso_orgs without an organization header and admits non-SSO orgs',
    async ({ method, suffix, handler }) => {
      jest.replaceProperty(process, 'env', {
        ...process.env,
        LEGACY_GATEWAY_ORG_HEADER_POLICY: 'reject_sso_orgs',
      });
      const user = await insertTestUser({ api_token_pepper: crypto.randomUUID() });
      const ssoOrganizationId = crypto.randomUUID();
      await db.insert(organizations).values({ id: ssoOrganizationId, name: 'SSO catalog fixture' });
      await db.insert(organization_sso_domains).values({
        organization_id: ssoOrganizationId,
        domain: `sso-${crypto.randomUUID()}.example`,
      });
      await db.insert(organization_memberships).values({
        organization_id: ssoOrganizationId,
        kilo_user_id: user.id,
        role: 'member',
      });
      const nonSsoOrganizationId = crypto.randomUUID();
      await db
        .insert(organizations)
        .values({ id: nonSsoOrganizationId, name: 'Non-SSO catalog fixture' });
      await db.insert(organization_memberships).values({
        organization_id: nonSsoOrganizationId,
        kilo_user_id: user.id,
        role: 'member',
      });
      const token = signToken(user.id, user.api_token_pepper);
      const headers = new Headers({ authorization: `Bearer ${token}` });
      const loadCatalog = (target: string) =>
        handler(
          new NextRequest(`https://example.test/api/v1/organizations/${target}/models${suffix}`, {
            headers,
            method,
            body: method === 'POST' ? JSON.stringify({ modelId: 'organization/model' }) : undefined,
          }),
          { params: Promise.resolve({ id: target }) }
        );
      const expectSsoRefusal = async (response: Response) => {
        expect(response.status).toBe(403);
        expect(response.headers.get('cache-control')).toBe('no-store');
        await expect(response.json()).resolves.toEqual({
          success: false,
          error: 'access_denied',
          message: 'Sign in again using your organization’s SSO.',
        });
        expect(getAvailableModelsForOrganization).not.toHaveBeenCalled();
      };

      await expectSsoRefusal(await loadCatalog(ssoOrganizationId));
      headers.set(ORGANIZATION_ID_HEADER, '   ');
      await expectSsoRefusal(await loadCatalog(ssoOrganizationId));
      headers.set(ORGANIZATION_ID_HEADER, ssoOrganizationId);
      await expectSsoRefusal(await loadCatalog(ssoOrganizationId));

      headers.delete(ORGANIZATION_ID_HEADER);
      const admitted = await loadCatalog(nonSsoOrganizationId);
      expect(admitted.status).toBe(200);
      if (method === 'POST') await expect(admitted.json()).resolves.toEqual({ valid: true });
      expect(getAvailableModelsForOrganization).toHaveBeenCalledWith(
        nonSsoOrganizationId,
        expect.objectContaining({ kiloUserId: user.id }),
        'member',
        expect.anything()
      );
    }
  );

  test('verifies the Gateway JWT and feed, then applies catalog and account policy', async () => {
    const user = await insertTestUser({ is_admin: true, can_access_factory: true });
    const blocked = await insertTestUser({ blocked_reason: 'fixture-block' });
    const revoked = crypto.randomUUID();
    const list = {
      ...emptyRevocationList(),
      revoked_before: { [revoked]: Math.floor(Date.now() / 1000) + 30 },
    };
    const transport = fixture.transport({ list, available: true });
    const bootstrap = jest.fn(transport.bootstrap);
    mockUtsTransport.mockReturnValue({
      status: 'configured',
      transport: {
        ...transport,
        bootstrap,
        scopeRegistry: (audience, scope) =>
          audience === KILO_GATEWAY_AUDIENCE && scope === INFERENCE_SCOPE
            ? { requiresSession: false, patEligible: true }
            : null,
      },
    });
    const claims = { sub: user.id, aud: KILO_GATEWAY_AUDIENCE, scope: INFERENCE_SCOPE };
    for (const client_id of ['kilo-cli', 'kilo-mobile', 'kilo-web']) {
      const response = await modelsRequest(await fixture.token({ ...claims, client_id }));
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('private, no-store');
      expect(await response.json()).toEqual({
        data: [{ id: 'public/model' }, { id: 'private/byok' }],
      });
      expect(getEnabledByokProviders).toHaveBeenLastCalledWith(expect.anything(), {
        type: 'user',
        id: user.id,
      });
    }
    expect(bootstrap).toHaveBeenCalledTimes(1);
    expect(mockUtsTransport).toHaveBeenCalledTimes(1);
    const auth = await getGatewayUserFromAuth(currentHeaders);
    expect(auth.user).toMatchObject({
      id: user.id,
      is_admin: false,
      can_manage_credits: false,
      can_access_factory: false,
    });

    const cases = [
      ['signature', await fixture.foreignToken(claims), 401],
      ['malformed', `${(await fixture.token(claims)).split('.')[0]}.`, 401],
      ['truncated header', (await fixture.token(claims)).split('.')[0], 401],
      ['audience', await fixture.token({ ...claims, aud: KILO_API_AUDIENCE }), 403],
      ['scope', await fixture.token({ ...claims, scope: 'kilo-api:profile.read' }), 403],
      ['environment', await fixture.token({ ...claims, env: 'production' }), 401],
      ['client', await fixture.token({ ...claims, client_id: 'fixture-disallowed-client' }), 403],
      ['expired', await fixture.token({ ...claims, iat: 1, exp: 2 }), 401],
      ['STS', await fixture.token({ ...claims, iss: 'https://sts.test' }), 401],
      ['actor', await fixture.token({ ...claims, act: { sub: 'service:fixture' } }), 403],
      ['bot', await fixture.token({ ...claims, bot_user: true }), 403],
      ['revoked', await fixture.token({ ...claims, sub: revoked }), 401],
      ['missing account', await fixture.token({ ...claims, sub: crypto.randomUUID() }), 401],
      ['blocked account', await fixture.token({ ...claims, sub: blocked.id }), 403],
      ['signed org', await fixture.token({ ...claims, org: crypto.randomUUID() }), 403],
      ['PAT', 'kilo_pat_not_a_gateway_jwt', 401],
    ] as const;
    for (const [scenario, token, status] of cases) {
      const response = await modelsRequest(token);
      expect({
        scenario,
        status: response.status,
        cache: response.headers.get('cache-control'),
      }).toEqual({
        scenario,
        status,
        cache: 'no-store',
      });
    }
    const wrongOrg = await modelsRequest(await fixture.token(claims), crypto.randomUUID());
    expect(wrongOrg.status).toBe(403);
    expect(getEnhancedOpenRouterModels).toHaveBeenCalledTimes(3);
    expect(getEnabledByokProviders).toHaveBeenCalledTimes(3);
    expect(mockGetServerSession).not.toHaveBeenCalled();
  });

  test('accepts a PAT of the inference scope alone, and answers 503 when the lookup is down', async () => {
    const user = await insertTestUser();
    const list = emptyRevocationList();
    const held = new Map<string, PatRecord>();
    const patLookup = fixturePatLookup(held);
    mockPatLookup.mockImplementation((...args) => patLookup.lookup(...args));
    const transport = fixture.transport({ list, available: true });
    mockUtsTransport.mockReturnValue({
      status: 'configured',
      transport: {
        ...transport,
        environment: 'production',
        scopeRegistry: (audience, scope) =>
          audience === KILO_GATEWAY_AUDIENCE && scope === INFERENCE_SCOPE
            ? { requiresSession: false, patEligible: true }
            : null,
      },
    });

    /** A PAT of this scope as the mint Worker holds it, with `overrides` merged in. */
    async function issuePat(overrides: Partial<PatRecord> = {}) {
      const { pat, hash } = await newFixturePat();
      const record: PatRecord = {
        patId: crypto.randomUUID(),
        subject: user.id,
        audience: KILO_GATEWAY_AUDIENCE,
        scope: INFERENCE_SCOPE,
        org: null,
        expiresAt: Math.floor(Date.now() / 1000) + 86_400,
        ...overrides,
      };
      held.set(hash, record);
      return { pat, record };
    }

    // The bearer module memoizes one verifier per instance, and the earlier cases built theirs
    // without a PAT lookup, so each case takes a fresh module copy.
    type Decision = {
      kind: string;
      status: number | null;
      cache: string | null;
      retryAfter: string | null;
      subject: string | null;
    };

    async function patDecision(pat: string): Promise<Decision> {
      const headers = new Headers({
        authorization: `Bearer ${pat}`,
        'x-real-ip': '203.0.113.7',
      });
      const decision: Decision = {
        kind: '',
        status: null,
        cache: null,
        retryAfter: null,
        subject: null,
      };
      await jest.isolateModulesAsync(async () => {
        const fresh = await import('@kilocode/web-shared/lib/ai-gateway/handlers/gateway-bearer');
        const bearer = await fresh.resolveGatewayBearer(headers, 'ci-chat');
        decision.kind = bearer.kind;
        if (bearer.kind === 'refused') {
          decision.status = bearer.auth.authFailedResponse.status;
          decision.cache = bearer.auth.authFailedResponse.headers.get('cache-control');
          decision.retryAfter = bearer.auth.authFailedResponse.headers.get('retry-after');
          return;
        }
        if (bearer.kind !== 'uts') return;
        decision.subject = bearer.subject;
        // The accepted subject then passes the same account check as a UTS access token.
        const auth = await fresh.getGatewayUserFromAuth(headers, bearer);
        decision.status = auth.authFailedResponse?.status ?? null;
        decision.cache = auth.authFailedResponse?.headers.get('cache-control') ?? null;
      });
      return decision;
    }

    const live = await issuePat();
    expect(await patDecision(live.pat)).toEqual({
      kind: 'uts',
      status: null,
      cache: null,
      retryAfter: null,
      subject: user.id,
    });

    const refused = [
      [
        'another scope',
        await issuePat({ audience: KILO_API_AUDIENCE, scope: 'kilo-api:profile.read' }),
        403,
      ],
      ['expired', await issuePat({ expiresAt: Math.floor(Date.now() / 1000) - 1 }), 401],
      ['revoked in the feed', live, 401],
    ] as const;
    list.revoked_pat_ids.push(live.record.patId);
    for (const [scenario, presented, status] of refused) {
      expect({ scenario, ...(await patDecision(presented.pat)) }).toMatchObject({
        scenario,
        kind: 'refused',
        status,
        cache: 'no-store',
        subject: null,
      });
    }
    // An organization-bound PAT passes bearer verification as a UTS PAT, then fails live
    // organization membership in getGatewayUserFromAuth when the user is not a member.
    const foreignOrgPat = await issuePat({ org: crypto.randomUUID() });
    expect(await patDecision(foreignOrgPat.pat)).toMatchObject({
      kind: 'uts',
      status: 403,
      cache: 'no-store',
      subject: user.id,
    });

    expect((await patDecision((await newFixturePat()).pat)).status).toBe(401);

    patLookup.lookup = async () => {
      throw new Error('lookup unreachable');
    };
    const unavailable = await patDecision((await issuePat()).pat);
    expect(unavailable).toMatchObject({ kind: 'refused', status: 503 });
    expect(unavailable.retryAfter).not.toBeNull();
  }, 20_000);

  test('non-chat routes admit a PAT from the edge IP, including a Web validation rewrite', async () => {
    const user = await insertTestUser();
    const transport = fixture.transport({ list: emptyRevocationList(), available: true });
    mockUtsTransport.mockReturnValue({
      status: 'configured',
      transport: {
        ...transport,
        environment: 'production',
        scopeRegistry: (audience, scope) =>
          audience === KILO_GATEWAY_AUDIENCE && scope === INFERENCE_SCOPE
            ? { requiresSession: false, patEligible: true }
            : null,
      },
    });
    const held = new Map<string, PatRecord>();
    mockPatLookup.mockImplementation(fixturePatLookup(held).lookup);

    // Unsupported model choices stop inference after auth and before any upstream call.
    const privateModel = 'private-a1b2c3d4e5/test';
    // Load the route modules inside the isolate so they share a fresh Gateway verifier.
    await jest.isolateModulesAsync(async () => {
      const routes = [
        [
          'http://localhost/api/v1/embeddings',
          (await import('./embeddings/route')).POST,
          { model: privateModel, input: 'test' },
          404,
          { error: 'Model not found' },
        ],
        [
          'http://localhost/api/v1/audio/transcriptions',
          (await import('./audio/transcriptions/route')).POST,
          { model: privateModel, input_audio: { data: 'AA==', format: 'wav' } },
          404,
          { error: 'Model not found' },
        ],
        [
          'http://localhost/api/v1/models',
          (await import('./models/route')).GET,
          undefined,
          200,
          { data: [{ id: 'public/model' }, { id: 'private/byok' }] },
        ],
        [
          'http://localhost/api/v1/models/validate',
          (await import('./models/validate/route')).POST,
          { modelId: 'private/byok' },
          200,
          { valid: true },
        ],
      ] as const;
      for (const [url, handle, body, status, expected] of routes) {
        const { pat, hash } = await newFixturePat();
        held.set(hash, {
          patId: crypto.randomUUID(),
          subject: user.id,
          audience: KILO_GATEWAY_AUDIENCE,
          scope: INFERENCE_SCOPE,
          org: null,
          expiresAt: Math.floor(Date.now() / 1000) + 3600,
        });
        mockPatLookup.mockClear();
        const request = (edge: boolean) =>
          new NextRequest(url, {
            method: body === undefined ? 'GET' : 'POST',
            body: body === undefined ? undefined : JSON.stringify(body),
            headers: {
              authorization: `Bearer ${pat}`,
              'content-type': 'application/json',
              'x-forwarded-for': '198.51.100.27',
              ...(edge && { 'x-real-ip': '203.0.113.7' }),
            },
          });
        const forwardedOnly = await handle(request(false));
        expect({ url, status: forwardedOnly.status }).toEqual({ url, status: 400 });
        expect(mockPatLookup).not.toHaveBeenCalled();

        const addressed = await handle(request(true));
        expect({ url, status: addressed.status }).toEqual({ url, status });
        expect(mockPatLookup).toHaveBeenCalledTimes(1);
        expect(mockPatLookup).toHaveBeenCalledWith(hash, expect.any(AbortSignal));
        expect(await addressed.json()).toMatchObject(expected);
      }
      const { POST: validate } = await import('./models/validate/route');
      const { pat, hash } = await newFixturePat();
      held.set(hash, {
        patId: crypto.randomUUID(),
        subject: user.id,
        audience: KILO_GATEWAY_AUDIENCE,
        scope: INFERENCE_SCOPE,
        org: null,
        expiresAt: Math.floor(Date.now() / 1000) + 3600,
      });
      mockPatLookup.mockClear();
      await withWebGatewayRewrite(validate, async (origin, arrivals) => {
        const request = (edge: boolean) =>
          fetch(`${origin}/api/openrouter/v1/models/validate`, {
            method: 'POST',
            headers: {
              authorization: `Bearer ${pat}`,
              'content-type': 'application/json',
              'x-forwarded-for': '198.51.100.27',
              ...(edge && { 'x-real-ip': '203.0.113.7' }),
            },
            body: JSON.stringify({ modelId: 'private/byok' }),
          });
        expect((await request(false)).status).toBe(400);
        expect(mockPatLookup).not.toHaveBeenCalled();
        const addressed = await request(true);
        expect(addressed.status).toBe(200);
        expect(await addressed.json()).toEqual({ valid: true });
        expect(mockPatLookup).toHaveBeenCalledWith(hash, expect.any(AbortSignal));
        expect(arrivals).toEqual([
          { path: '/api/v1/models/validate', clientIp: null },
          { path: '/api/v1/models/validate', clientIp: '203.0.113.7' },
        ]);
      });
    });
    // The budget covers the cold Next dev server start in withWebGatewayRewrite, whose
    // prepare alone can exceed the previous 20s on a loaded shard runner.
  }, 120_000);

  test('a PAT without a platform address or with a malformed lookup never admits a PAT', async () => {
    /** What the fresh verifier module answers for one authorization value and address. */
    async function decision(pat: string, clientAddress: string | null) {
      const answer: {
        kind: string;
        status: number;
        reason: string;
        retryAfter: string | undefined;
      } = { kind: '', status: 0, reason: '', retryAfter: undefined };
      await jest.isolateModulesAsync(async () => {
        const fresh =
          await import('@kilocode/web-shared/lib/ai-gateway/handlers/gateway-uts-verifier');
        const result = await fresh.verifyGatewayUtsBearer(`Bearer ${pat}`, clientAddress);
        answer.kind = result.kind;
        if (result.kind !== 'refused') return;
        answer.status = result.status;
        answer.reason = result.reason;
        answer.retryAfter = 'retryAfter' in result ? result.retryAfter : undefined;
      });
      return answer;
    }

    /** The header path's own decision, from a fresh bearer module copy. */
    async function headerDecision(
      pat: string,
      headers: Record<string, string>
    ): Promise<GatewayBearer> {
      let answered: GatewayBearer | undefined;
      await jest.isolateModulesAsync(async () => {
        const fresh = await import('@kilocode/web-shared/lib/ai-gateway/handlers/gateway-bearer');
        answered = await fresh.resolveGatewayBearer(
          new Headers({ authorization: `Bearer ${pat}`, ...headers }),
          'ci-chat'
        );
      });
      if (answered === undefined) throw new Error('the fresh bearer module answered nothing');
      return answered;
    }

    const plain = fixture.transport({ list: emptyRevocationList(), available: true });
    const unbound = await newFixturePat();

    // A live port through the header path: only the platform's own address is read, so a request
    // that carries a forwarded header alone refuses the PAT with 400 and asks the lookup nothing.
    const held = new Map<string, PatRecord>();
    held.set(unbound.hash, {
      patId: crypto.randomUUID(),
      subject: crypto.randomUUID(),
      audience: KILO_GATEWAY_AUDIENCE,
      scope: INFERENCE_SCOPE,
      org: null,
      expiresAt: Math.floor(Date.now() / 1000) + 86_400,
    });
    mockPatLookup.mockImplementation(fixturePatLookup(held).lookup);
    mockUtsTransport.mockReturnValue({
      status: 'configured',
      transport: {
        ...plain,
        environment: 'production',
        scopeRegistry: (audience, scope) =>
          audience === KILO_GATEWAY_AUDIENCE && scope === INFERENCE_SCOPE
            ? { requiresSession: false, patEligible: true }
            : null,
      },
    });
    const forwarded = await headerDecision(unbound.pat, { 'x-forwarded-for': '203.0.113.7' });
    expect(forwarded).toMatchObject({
      kind: 'refused',
      auth: { authFailedResponse: { status: 400 } },
    });
    expect(mockPatLookup).not.toHaveBeenCalled();
    const platformAddress = await headerDecision(unbound.pat, { 'x-real-ip': '203.0.113.7' });
    expect(platformAddress).toMatchObject({ kind: 'uts', subject: expect.any(String) });
    expect(mockPatLookup).toHaveBeenCalledTimes(1);
    expect(await decision(unbound.pat, null)).toEqual({
      kind: 'refused',
      status: 400,
      reason: 'pat_client_address_missing',
      retryAfter: undefined,
    });

    // An answer whose top-level status the contract does not list is a rejected lookup, never a
    // refusal of the credential: 503 rather than the `not_found` answer's 401.
    mockPatLookup.mockResolvedValue({ status: 'expired' });
    const malformed = await decision((await newFixturePat()).pat, '203.0.113.7');
    expect(malformed).toMatchObject({
      kind: 'refused',
      status: 503,
      reason: 'pat_lookup_unavailable',
    });
    expect(malformed.retryAfter).not.toBeUndefined();
  });

  test('CIMD can list and validate the private models available to its account', async () => {
    const user = await insertTestUser();
    await db.insert(auto_routing_custom_routers).values({
      owned_by_user_id: user.id,
      slug: 'fixture-private',
      name: 'Private fixture',
      base_router: 'efficient',
      mode: 'best_accuracy',
      entries: [{ kind: 'gateway', model: 'public/model' }],
      default_entry_key: 'gateway:public/model',
    });
    const managed = { slug: 'managed', models: [{ slug: 'public/model' }] };
    const byok = { slug: 'byok', byokOnly: true, models: [{ slug: 'private/byok' }] };
    getModelsByProviderSnapshot.mockResolvedValue({
      providers: [managed, byok],
      total_providers: 2,
      total_models: 2,
    });
    mockUtsTransport.mockReturnValue({
      status: 'configured',
      transport: {
        ...fixture.transport({ available: true, list: emptyRevocationList() }),
        scopeRegistry: (audience, scope) =>
          audience === KILO_GATEWAY_AUDIENCE && scope === INFERENCE_SCOPE
            ? { requiresSession: false, patEligible: true }
            : null,
      },
    });
    const privateModelIds = ['private/byok', 'kilo-auto/custom/fixture-private'];
    const token = await fixture.token({
      sub: user.id,
      aud: KILO_GATEWAY_AUDIENCE,
      scope: INFERENCE_SCOPE,
      client_id: 'https://client.example.com/oauth/client.json',
    });
    const response = await modelsRequest(token);
    expect(response.status).toBe(200);
    expect((await response.json()).data.map((model: { id: string }) => model.id)).toEqual([
      'public/model',
      ...privateModelIds,
    ]);
    const providerResponse = await modelsByProvider(
      new NextRequest('http://localhost/api/v1/models-by-provider', { headers: currentHeaders })
    );
    expect(providerResponse.status).toBe(200);
    expect(await providerResponse.json()).toMatchObject({
      providers: [managed, byok],
      total_models: 2,
    });
    for (const modelId of privateModelIds) {
      const answer = await validateModel(
        new NextRequest('http://localhost/api/v1/models/validate', {
          method: 'POST',
          headers: currentHeaders,
          body: JSON.stringify({ modelId }),
        })
      );
      expect(answer.status).toBe(200);
      expect(await answer.json()).toMatchObject({ valid: true });
    }
  });

  test('Benchmark bot tokens reach only their own catalog, under a current direct membership', async () => {
    const organizationId = '9d278969-5453-4ae3-a51f-a8d2274a7b56';
    const domain = 'benchmark-catalog.invalid';
    const user = await insertTestUser({
      id: 'bot-internal-benchmark',
      is_bot: true,
      google_user_email: `catalog@${domain}`,
    });
    await db
      .insert(organizations)
      .values({ id: organizationId, name: 'Benchmark catalog fixture' });
    await db
      .insert(organization_memberships)
      .values({ organization_id: organizationId, kilo_user_id: user.id, role: 'member' })
      .onConflictDoNothing();
    const revocation = emptyRevocationList();
    revocation.revoked_before['bot-internal-revoked'] = Math.floor(Date.now() / 1000) + 10;
    const transport = fixture.transport({ list: revocation, available: true });
    mockUtsTransport.mockReturnValue({
      status: 'configured',
      transport: {
        ...transport,
        scopeRegistry: (audience, scope) =>
          (audience === KILO_GATEWAY_AUDIENCE &&
            (scope === BENCHMARK_GATEWAY_SCOPE || scope === INFERENCE_SCOPE)) ||
          (audience === KILO_API_AUDIENCE &&
            (scope === BENCHMARK_API_SCOPE || scope === KILO_API_WATCH_CATALOG_SCOPE))
            ? { requiresSession: false, patEligible: false }
            : null,
      },
    });
    const claims = {
      sub: user.id,
      org: organizationId,
      client_id: 'auto-routing-benchmark',
      req: 'auto-routing-benchmark',
      bot_user: true,
      aud: KILO_GATEWAY_AUDIENCE,
      scope: BENCHMARK_GATEWAY_SCOPE,
    };
    const gatewayBot = await fixture.token(claims);
    const apiBot = await fixture.token({
      ...claims,
      aud: KILO_API_AUDIENCE,
      scope: BENCHMARK_API_SCOPE,
    });
    const orgRequest = (token: string, id = organizationId, search = '') =>
      organizationModels(
        new NextRequest(`http://localhost/api/v1/organizations/${id}/models${search}`, {
          headers: { authorization: `Bearer ${token}`, 'x-kilocode-organizationid': id },
        }),
        { params: Promise.resolve({ id }) }
      );

    const replicaSelect = jest.fn(() => {
      throw new Error('benchmark authorization must not use the replica');
    });
    expect(readDb).not.toBe(db);
    mockReplicaSelectOverride = replicaSelect;
    const primarySelect = jest.spyOn(db, 'select');
    for (const [token, route] of [
      [gatewayBot, { kind: 'gateway' }],
      [apiBot, { kind: 'organization', organizationId }],
    ] as const) {
      const request = new Request('http://localhost', {
        headers: { authorization: `Bearer ${token}` },
      });
      await expect(authorizeBotCatalog(request, route)).resolves.toEqual({
        kind: 'bot',
        userId: user.id,
        organizationId,
      });
    }
    expect(primarySelect).toHaveBeenCalledTimes(3);
    primarySelect.mockRestore();
    mockReplicaSelectOverride = undefined;
    for (const response of [
      await modelsRequest(gatewayBot, organizationId),
      await orgRequest(apiBot),
    ]) {
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('private, no-store');
      await expect(response.json()).resolves.toEqual({ data: [{ id: 'organization/model' }] });
    }
    expect(getAvailableModelsForOrganization).toHaveBeenCalledTimes(2);
    expect(getAvailableModelsForOrganization).toHaveBeenLastCalledWith(
      organizationId,
      { type: 'member', kiloUserId: user.id, allowNonMember: false },
      'member',
      expect.anything()
    );
    const headResponse = await modelsRequest(gatewayBot, organizationId, 'HEAD');
    expect(headResponse.status).toBe(200);
    expect(await headResponse.text()).toBe('');
    expect(headResponse.headers.get('cache-control')).toBe('private, no-store');
    expect(headResponse.headers.get('etag')).toBeNull();
    expect(getAvailableModelsForOrganization).toHaveBeenCalledTimes(3);
    const refusedHead = await modelsRequest(apiBot, undefined, 'HEAD');
    expect(refusedHead.status).toBe(403);
    expect(await refusedHead.text()).toBe('');
    expect(refusedHead.headers.get('cache-control')).toMatch(/no-store/);
    const otherOrg = crypto.randomUUID();
    const refusals = [
      [await orgRequest(gatewayBot), 403],
      [await modelsRequest(apiBot), 403],
      [await modelsRequest(gatewayBot, otherOrg), 403],
      [await orgRequest(apiBot, otherOrg), 403],
      [await orgRequest(apiBot, organizationId, '?audience=shared_services'), 403],
      [await modelsRequest(await fixture.foreignToken(claims)), 401],
      [await modelsRequest(await fixture.token({ ...claims, env: 'production' })), 401],
      [await modelsRequest(await fixture.token({ ...claims, sub: 'bot-internal-revoked' })), 401],
      [await modelsRequest(await fixture.token({ ...claims, sub: 'bot-internal-other' })), 403],
      [await modelsRequest(await fixture.token({ ...claims, req: 'web' })), 403],
      [await modelsRequest(await fixture.token({ ...claims, scope: INFERENCE_SCOPE })), 403],
      [
        await modelsRequest(
          await fixture.token({ ...claims, client_id: 'kilo-cli', bot_user: undefined })
        ),
        403,
      ],
      [await modelsRequest(`anonymous, Bearer ${gatewayBot}`), 401],
    ] as const;
    for (const [response, status] of refusals) {
      expect(response.status).toBe(status);
      expect(response.headers.get('cache-control')).toMatch(/no-store/);
    }
    const rejectedInference = await getGatewayUserFromAuth(
      new Headers({ authorization: `Bearer ${gatewayBot}` })
    );
    expect(rejectedInference.authFailedResponse?.status).toBe(403);

    // A stale replica answer must not mask a block recorded on the primary.
    clearEmailBlacklistCache();
    mockReplicaSelectOverride = undefined;
    await expect(isUserBlacklistedByDomain(user, readDb)).resolves.toBe(false);
    mockReplicaSelectOverride = replicaSelect;
    await db.insert(blacklisted_domains).values({ domain });
    expect((await modelsRequest(gatewayBot)).status).toBe(403);
    expect((await orgRequest(apiBot)).status).toBe(403);
    await db.delete(blacklisted_domains).where(eq(blacklisted_domains.domain, domain));
    clearEmailBlacklistCache();
    await db
      .update(kilocode_users)
      .set({ blocked_reason: 'fixture-blocked' })
      .where(eq(kilocode_users.id, user.id));
    expect((await modelsRequest(gatewayBot)).status).toBe(403);
    await db
      .update(kilocode_users)
      .set({ blocked_reason: null })
      .where(eq(kilocode_users.id, user.id));
    await db
      .update(organization_memberships)
      .set({ role: 'billing_manager' })
      .where(eq(organization_memberships.kilo_user_id, user.id));
    expect((await orgRequest(apiBot)).status).toBe(403);
    await db
      .delete(organization_memberships)
      .where(eq(organization_memberships.kilo_user_id, user.id));
    expect((await modelsRequest(gatewayBot)).status).toBe(403);
    expect(replicaSelect).not.toHaveBeenCalled();
    expect(getAvailableModelsForOrganization).toHaveBeenCalledTimes(3);
    expect(mockGetServerSession).not.toHaveBeenCalled();
  });

  test('keeps Watch catalog and inference credentials on their exact operations and payer', async () => {
    const { userId, workload, organizationId } = BOUNCER_WATCH_BOT;
    const user = await insertTestUser({ id: userId, is_bot: true });
    await db
      .insert(organizations)
      .values({ id: organizationId, name: 'Watch payer fixture' })
      .onConflictDoNothing({ target: organizations.id });
    await db
      .insert(organization_memberships)
      .values({ organization_id: organizationId, kilo_user_id: user.id, role: 'member' })
      .onConflictDoNothing();
    const transport = fixture.transport({ available: true, list: emptyRevocationList() });
    mockUtsTransport.mockReturnValue({
      status: 'configured',
      transport: {
        ...transport,
        scopeRegistry: (audience, scope) =>
          (audience === KILO_API_AUDIENCE && scope === KILO_API_WATCH_CATALOG_SCOPE) ||
          (audience === KILO_GATEWAY_AUDIENCE && scope === INFERENCE_SCOPE)
            ? { requiresSession: false, patEligible: false }
            : null,
      },
    });
    const claims = {
      sub: user.id,
      org: organizationId,
      client_id: workload,
      req: workload,
      bot_user: true,
    };
    const catalog = await fixture.token({
      ...claims,
      aud: KILO_API_AUDIENCE,
      scope: KILO_API_WATCH_CATALOG_SCOPE,
    });
    const inference = await fixture.token({
      ...claims,
      aud: KILO_GATEWAY_AUDIENCE,
      scope: INFERENCE_SCOPE,
    });
    const orgRequest = (token: string, id: string = organizationId) =>
      organizationModels(
        new NextRequest(`http://localhost/api/v1/organizations/${id}/models`, {
          headers: { authorization: `Bearer ${token}` },
        }),
        { params: Promise.resolve({ id }) }
      );
    const catalogResponse = await orgRequest(catalog);
    expect(catalogResponse.status).toBe(200);
    expect(catalogResponse.headers.get('cache-control')).toBe('private, no-store');
    await expect(catalogResponse.json()).resolves.toEqual({ data: [{ id: 'organization/model' }] });
    expect((await orgRequest(catalog, crypto.randomUUID())).status).toBe(403);
    expect((await orgRequest(inference)).status).toBe(403);
    expect((await modelsRequest(catalog)).status).toBe(403);

    const headers = new Headers({ authorization: `Bearer ${inference}` });
    for (const path of ['ci-chat', 'responses'] as const) {
      const bearer = await resolveGatewayBearer(headers, path);
      expect(bearer).toEqual({ kind: 'uts-watch', subject: user.id, organizationId });
      await expect(getGatewayUserFromAuth(headers, bearer)).resolves.toMatchObject({
        user: { id: user.id, is_bot: true },
        organizationId,
      });
    }
    await expect(resolveGatewayBearer(headers)).resolves.toMatchObject({ kind: 'refused' });
    await expect(resolveGatewayBearer(headers, 'other-chat')).resolves.toMatchObject({
      kind: 'refused',
    });
    headers.set('x-kilocode-organizationid', crypto.randomUUID());
    await expect(resolveGatewayBearer(headers, 'responses')).resolves.toMatchObject({
      kind: 'refused',
      auth: { utsRefusal: { error: 'org_mismatch' } },
    });
    await expect(
      resolveGatewayBearer(new Headers({ authorization: `Bearer ${catalog}` }), 'ci-chat')
    ).resolves.toMatchObject({ kind: 'refused' });
    expect(mockGetServerSession).not.toHaveBeenCalled();
  });

  test('admits the signed benchmark inference grant only on chat for its bot and organization', async () => {
    await db
      .insert(kilocode_users)
      .values(defineTestUserInsert({ id: DEFAULT_BENCHMARK_USER_ID, is_bot: true }))
      .onConflictDoNothing({ target: kilocode_users.id });
    await db
      .insert(organizations)
      .values({ id: DEFAULT_BENCHMARK_ORG_ID, name: 'Debug fixture' })
      .onConflictDoNothing({ target: organizations.id });
    await db
      .insert(organization_memberships)
      .values({
        organization_id: DEFAULT_BENCHMARK_ORG_ID,
        kilo_user_id: DEFAULT_BENCHMARK_USER_ID,
        role: 'member',
      })
      .onConflictDoNothing();
    mockUtsTransport.mockReturnValue({
      status: 'configured',
      transport: {
        ...fixture.transport({ available: true, list: emptyRevocationList() }),
        scopeRegistry: (audience, scope) =>
          audience === KILO_GATEWAY_AUDIENCE &&
          (scope === INFERENCE_SCOPE || scope === BENCHMARK_GATEWAY_SCOPE)
            ? { requiresSession: false, patEligible: false }
            : null,
      },
    });
    const claims = {
      sub: DEFAULT_BENCHMARK_USER_ID,
      org: DEFAULT_BENCHMARK_ORG_ID,
      client_id: 'auto-routing-benchmark',
      req: 'auto-routing-benchmark',
      bot_user: true,
      aud: KILO_GATEWAY_AUDIENCE,
      scope: INFERENCE_SCOPE,
    };
    const token = await fixture.token(claims);
    const headers = new Headers({ authorization: `Bearer ${token}` });
    for (const route of ['ci-chat', 'other-chat'] as const) {
      const decision = await resolveGatewayBearer(headers, route);
      expect(decision).toEqual({
        kind: 'uts-benchmark',
        subject: DEFAULT_BENCHMARK_USER_ID,
        organizationId: DEFAULT_BENCHMARK_ORG_ID,
      });
      await expect(getGatewayUserFromAuth(headers, decision)).resolves.toMatchObject({
        user: { id: DEFAULT_BENCHMARK_USER_ID, is_bot: true, is_admin: false },
        organizationId: DEFAULT_BENCHMARK_ORG_ID,
      });
    }
    expect((await modelsRequest(token)).status).toBe(403);
    const embedding = await embeddings(
      new NextRequest('http://localhost/api/v1/embeddings', {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'x-forwarded-for': '203.0.113.7' },
        body: JSON.stringify({ model: 'mistralai/codestral-embed-2505', input: 'hello' }),
      })
    );
    expect(embedding.status).toBe(403);

    headers.set('x-kilocode-organizationid', crypto.randomUUID());
    await expect(resolveGatewayBearer(headers, 'ci-chat')).resolves.toMatchObject({
      kind: 'refused',
      auth: { utsRefusal: { error: 'org_mismatch' } },
    });
    for (const wrong of [
      { sub: 'bot-internal-other' },
      { org: crypto.randomUUID() },
      { req: 'another-workload' },
      { client_id: 'kilo-cli' },
      { bot_user: undefined },
      { scope: BENCHMARK_GATEWAY_SCOPE },
      { aud: KILO_API_AUDIENCE, scope: KILO_API_AUTO_ROUTING_READ_SCOPE },
    ]) {
      const wrongToken = await fixture.token({ ...claims, ...wrong });
      await expect(
        resolveGatewayBearer(new Headers({ authorization: `Bearer ${wrongToken}` }), 'ci-chat')
      ).resolves.toMatchObject({ kind: 'refused', auth: { authFailedResponse: { status: 403 } } });
    }
  });

  test('serves both bot catalogs in every deployment without a receiver selector', async () => {
    const organizationId = DEFAULT_BENCHMARK_ORG_ID;
    for (const userId of [DEFAULT_BENCHMARK_USER_ID, BOUNCER_WATCH_BOT.userId]) {
      await db
        .insert(kilocode_users)
        .values(defineTestUserInsert({ id: userId, is_bot: true }))
        .onConflictDoNothing({ target: kilocode_users.id });
      await db
        .insert(organization_memberships)
        .values({ organization_id: organizationId, kilo_user_id: userId, role: 'member' })
        .onConflictDoNothing();
    }
    await db
      .insert(organizations)
      .values({ id: organizationId, name: 'Pinned bot catalog fixture' })
      .onConflictDoNothing({ target: organizations.id });
    mockUtsTransport.mockReturnValue({
      status: 'configured',
      transport: {
        ...fixture.transport({ available: true, list: emptyRevocationList() }),
        scopeRegistry: (audience, scope) =>
          (audience === KILO_API_AUDIENCE &&
            (scope === KILO_API_WATCH_CATALOG_SCOPE || scope === BENCHMARK_API_SCOPE)) ||
          (audience === KILO_GATEWAY_AUDIENCE && scope === BENCHMARK_GATEWAY_SCOPE)
            ? { requiresSession: false, patEligible: false }
            : null,
      },
    });
    const claims = { org: organizationId, bot_user: true };
    const watchCatalog = await fixture.token({
      ...claims,
      sub: BOUNCER_WATCH_BOT.userId,
      client_id: BOUNCER_WATCH_BOT.workload,
      req: BOUNCER_WATCH_BOT.workload,
      aud: KILO_API_AUDIENCE,
      scope: KILO_API_WATCH_CATALOG_SCOPE,
    });
    const benchmarkClaims = {
      ...claims,
      sub: DEFAULT_BENCHMARK_USER_ID,
      client_id: 'auto-routing-benchmark',
      req: 'auto-routing-benchmark',
    };
    const benchmarkGateway = await fixture.token({
      ...benchmarkClaims,
      aud: KILO_GATEWAY_AUDIENCE,
      scope: BENCHMARK_GATEWAY_SCOPE,
    });
    const benchmarkCatalog = await fixture.token({
      ...benchmarkClaims,
      aud: KILO_API_AUDIENCE,
      scope: BENCHMARK_API_SCOPE,
    });
    const orgRequest = (token: string) =>
      organizationModels(
        new NextRequest(`http://localhost/api/v1/organizations/${organizationId}/models`, {
          headers: {
            authorization: `Bearer ${token}`,
            'x-kilocode-organizationid': organizationId,
          },
        }),
        { params: Promise.resolve({ id: organizationId }) }
      );
    const gatewayRequest = (token: string) =>
      models(
        new NextRequest('http://localhost/api/v1/models', {
          headers: {
            authorization: `Bearer ${token}`,
            'x-kilocode-organizationid': organizationId,
          },
        })
      );
    // Both bot catalogs are verified in code, so every deployment serves them alike.
    for (const deployment of ['production', 'preview'] as const) {
      process.env.VERCEL_ENV = deployment;
      for (const [response, expected] of [
        [await orgRequest(watchCatalog), { data: [{ id: 'organization/model' }] }],
        [await gatewayRequest(benchmarkGateway), { data: [{ id: 'organization/model' }] }],
        [await orgRequest(benchmarkCatalog), { data: [{ id: 'organization/model' }] }],
      ] as const) {
        expect({ deployment, status: response.status }).toEqual({ deployment, status: 200 });
        await expect(response.json()).resolves.toEqual(expected);
      }
    }
  });
});
