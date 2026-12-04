let currentHeaders = new Headers();
const mockHeaders = jest.fn(() => currentHeaders);
const mockGetServerSession = jest.fn();
const mockUtsTransport = jest.fn<UtsEnvironmentTransportConfig, []>();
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
  getDirectByokModelsForUser: jest.fn(),
  getDirectByokCatalogServing: jest.fn(async () => new Map()),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/byok', () => ({
  addDirectByokCatalogAvailability: jest.requireActual('@kilocode/web-shared/lib/ai-gateway/byok')
    .addDirectByokCatalogAvailability,
  addUserByokAvailability: jest.fn(),
  getUserByokProviderIds: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/organizations/organization-models', () => ({
  getAvailableModelsForOrganization: jest.fn(),
}));
jest.mock('next/server', () => ({
  ...jest.requireActual('next/server'),
  connection: jest.fn(async () => undefined),
}));
jest.mock(
  '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/models-by-provider-snapshot.server',
  () => ({ getModelsByProviderSnapshot: jest.fn() })
);

import { afterEach, beforeAll, beforeEach, describe, expect, test } from '@jest/globals';
import jwt from 'jsonwebtoken';
import { NextRequest } from 'next/server';
import { GET as models } from './models/route';
import { GET as organizationModels } from './organizations/[id]/models/route';
import { GET as modelsByProvider } from './models-by-provider/route';
import { POST as validateModel } from './models/validate/route';
import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
import {
  defineTestUserInsert,
  insertTestUser,
} from '@kilocode/web-shared/tests/helpers/user.helper';
import {
  auto_routing_custom_routers,
  blacklisted_domains,
  kilocode_users,
  organization_memberships,
  organizations,
} from '@kilocode/db/schema';
import * as drizzle from '@kilocode/web-shared/lib/drizzle';
import { eq } from 'drizzle-orm';
import { BOUNCER_WATCH_BOT, KILO_API_WATCH_CATALOG_SCOPE } from '@kilocode/uts-contracts';
import { authorizeBotCatalog } from '@kilocode/web-shared/lib/ai-gateway/handlers/bot-catalog-auth';
import {
  getGatewayUserFromAuth,
  resolveGatewayBearer,
} from '@kilocode/web-shared/lib/ai-gateway/handlers/gateway-bearer';
import { POST as fim } from './fim/completions/route';
import { clearEmailBlacklistCache } from '@kilocode/web-shared/lib/blacklist-domains-config';
import { isUserBlacklistedByDomain } from '@kilocode/web-shared/lib/user/domain-gates';
import type { UtsEnvironmentTransportConfig } from '@kilocode/web-shared/lib/user/uts-environment-transport';
import {
  createUtsFixture,
  emptyRevocationList,
  type UtsFixture,
} from '@kilocode/web-shared/tests/helpers/uts-fixture.helper';
import {
  KILO_API_AUDIENCE,
  KILO_GATEWAY_AUDIENCE,
} from '@kilocode/worker-utils/internal-service-token-audiences';
import { KILO_TOKEN_VERSION } from '@kilocode/worker-utils/kilo-token';
import {
  DEFAULT_BENCHMARK_ORG_ID,
  DEFAULT_BENCHMARK_USER_ID,
} from '@kilocode/auto-routing-contracts';
import { KILO_API_AUTO_ROUTING_READ_SCOPE } from '@kilocode/uts-contracts';

const { db, readDb } = drizzle;

const { getEnhancedOpenRouterModels } = jest.requireMock(
  '@kilocode/web-shared/lib/ai-gateway/providers/openrouter'
);
const { getDirectByokModelsForUser, getDirectByokCatalogServing } = jest.requireMock(
  '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok'
);
const { addUserByokAvailability, getUserByokProviderIds } = jest.requireMock(
  '@kilocode/web-shared/lib/ai-gateway/byok'
);
const { getAvailableModelsForOrganization } = jest.requireMock(
  '@kilocode/web-shared/lib/organizations/organization-models'
);
const { getModelsByProviderSnapshot } = jest.requireMock(
  '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/models-by-provider-snapshot.server'
);

const publicCatalog = { data: [{ id: 'public/model' }] };
const NEXTAUTH_SECRET = getEnvVariable('NEXTAUTH_SECRET');
const originalGatewayMode = process.env.KILO_GATEWAY_BEARER_ACCEPT;
const originalBenchmarkMode = process.env.BENCHMARK_CATALOG_BEARER_ACCEPT;
const originalWatchCatalogMode = process.env.WATCH_CATALOG_BEARER_ACCEPT;
const INFERENCE_SCOPE = 'kilo-gateway:inference';
const BENCHMARK_GATEWAY_SCOPE = 'kilo-gateway:benchmark-catalog.read';
const BENCHMARK_API_SCOPE = 'kilo-api:benchmark-catalog.read';
let fixture: UtsFixture;

function modelsRequest(token?: string, org?: string) {
  currentHeaders = new Headers({ cookie: 'next-auth.session-token=valid-cookie' });
  if (token !== undefined) currentHeaders.set('authorization', `Bearer ${token}`);
  if (org !== undefined) currentHeaders.set('x-kilocode-organizationid', org);
  return models(new NextRequest('http://localhost/api/v1/models', { headers: currentHeaders }));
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
  });

  afterEach(() => {
    mockReplicaSelectOverride = undefined;
    jest.restoreAllMocks();
    clearEmailBlacklistCache();
    if (originalGatewayMode === undefined) delete process.env.KILO_GATEWAY_BEARER_ACCEPT;
    else process.env.KILO_GATEWAY_BEARER_ACCEPT = originalGatewayMode;
    if (originalBenchmarkMode === undefined) delete process.env.BENCHMARK_CATALOG_BEARER_ACCEPT;
    else process.env.BENCHMARK_CATALOG_BEARER_ACCEPT = originalBenchmarkMode;
    if (originalWatchCatalogMode === undefined) delete process.env.WATCH_CATALOG_BEARER_ACCEPT;
    else process.env.WATCH_CATALOG_BEARER_ACCEPT = originalWatchCatalogMode;
  });

  beforeEach(() => {
    jest.resetAllMocks();
    delete process.env.KILO_GATEWAY_BEARER_ACCEPT;
    delete process.env.BENCHMARK_CATALOG_BEARER_ACCEPT;
    delete process.env.WATCH_CATALOG_BEARER_ACCEPT;
    delete process.env.KILO_GATEWAY_CI_INFERENCE;
    currentHeaders = new Headers();
    mockHeaders.mockImplementation(() => currentHeaders);
    mockGetServerSession.mockResolvedValue(null);
    getEnhancedOpenRouterModels.mockResolvedValue(publicCatalog);
    getDirectByokModelsForUser.mockResolvedValue([{ id: 'private/byok' }]);
    getDirectByokCatalogServing.mockResolvedValue(new Map());
    getUserByokProviderIds.mockResolvedValue([]);
    addUserByokAvailability.mockImplementation(async (models: unknown[]) => models);
    getAvailableModelsForOrganization.mockResolvedValue({ data: [{ id: 'organization/model' }] });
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
    expect(getDirectByokModelsForUser).toHaveBeenCalledWith(user.id);
    expect(getUserByokProviderIds).toHaveBeenCalledWith(expect.anything(), user.id);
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
    expect(getDirectByokModelsForUser).not.toHaveBeenCalled();
    expect(getUserByokProviderIds).not.toHaveBeenCalled();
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
      expect(getDirectByokModelsForUser).not.toHaveBeenCalled();
      expect(getUserByokProviderIds).not.toHaveBeenCalled();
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
    'keeps the public catalog for %s in dual mode without feed I/O',
    async token => {
      process.env.KILO_GATEWAY_BEARER_ACCEPT = 'legacy-and-uts';
      const response = await modelsRequest(token);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual(publicCatalog);
      expect(mockUtsTransport).not.toHaveBeenCalled();
      expect(mockGetServerSession).not.toHaveBeenCalled();
    }
  );

  test('default mode keeps the public catalog when an EdDSA token is not accepted by legacy auth', async () => {
    const response = await modelsRequest(
      await fixture.token({
        sub: crypto.randomUUID(),
        aud: KILO_GATEWAY_AUDIENCE,
        scope: INFERENCE_SCOPE,
      })
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(publicCatalog);
    expect(mockUtsTransport).not.toHaveBeenCalled();
  });

  test('dual mode keeps valid legacy identity and rejects multi-audience and wrong-pepper tokens', async () => {
    process.env.KILO_GATEWAY_BEARER_ACCEPT = 'legacy-and-uts';
    const user = await insertTestUser({ api_token_pepper: crypto.randomUUID() });
    for (const audience of [undefined, KILO_GATEWAY_AUDIENCE]) {
      const response = await modelsRequest(signToken(user.id, user.api_token_pepper, audience));
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('private, no-store');
      expect(getDirectByokModelsForUser).toHaveBeenLastCalledWith(user.id);
    }
    const multiple = await modelsRequest(
      signToken(user.id, user.api_token_pepper, [KILO_GATEWAY_AUDIENCE, KILO_API_AUDIENCE])
    );
    expect(multiple.status).toBe(401);
    const wrongPepper = await modelsRequest(
      signToken(user.id, crypto.randomUUID(), KILO_GATEWAY_AUDIENCE)
    );
    expect(wrongPepper.status).toBe(401);
    expect(getDirectByokModelsForUser).toHaveBeenCalledTimes(2);
    expect(mockUtsTransport).not.toHaveBeenCalled();
  });

  test('additive mode preserves legacy catalog identity and cache policy', async () => {
    const user = await insertTestUser({ api_token_pepper: crypto.randomUUID() });
    const rejected = signToken(user.id, crypto.randomUUID(), KILO_GATEWAY_AUDIENCE);
    const catalog = async (mode: string, token: string) => {
      process.env.KILO_GATEWAY_BEARER_ACCEPT = mode;
      const response = await modelsRequest(token);
      return {
        body: await response.json(),
        cache: response.headers.get('cache-control'),
        status: response.status,
      };
    };
    const privateCatalog = {
      body: { data: [{ id: 'public/model' }, { id: 'private/byok' }] },
      cache: 'private, no-store',
      status: 200,
    };

    for (const audience of [
      undefined,
      KILO_GATEWAY_AUDIENCE,
      [KILO_GATEWAY_AUDIENCE],
      [KILO_GATEWAY_AUDIENCE, KILO_API_AUDIENCE],
    ]) {
      const token = signToken(user.id, user.api_token_pepper, audience);
      const legacy = await catalog('legacy-only', token);
      expect({ audience, result: legacy }).toEqual({ audience, result: privateCatalog });
      expect(await catalog('legacy-and-uts-additive', token)).toEqual(legacy);
    }

    const publicLegacy = await catalog('legacy-only', rejected);
    expect(publicLegacy).toMatchObject({ body: publicCatalog, status: 200 });
    expect(await catalog('legacy-and-uts-additive', rejected)).toEqual(publicLegacy);
    const multi = signToken(user.id, user.api_token_pepper, [
      KILO_GATEWAY_AUDIENCE,
      KILO_API_AUDIENCE,
    ]);
    expect(await catalog('legacy-and-uts', multi)).toMatchObject({
      cache: 'no-store',
      status: 401,
    });
  });

  test('both dual modes verify the Gateway JWT and feed, then apply catalog and account policy', async () => {
    const user = await insertTestUser({ is_admin: true });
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
    for (const [client_id, mode] of [
      ['kilo-cli', 'legacy-and-uts'],
      ['kilo-mobile', 'legacy-and-uts-additive'],
      ['kilo-web', 'legacy-and-uts-additive'],
    ]) {
      process.env.KILO_GATEWAY_BEARER_ACCEPT = mode;
      const response = await modelsRequest(await fixture.token({ ...claims, client_id }));
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('private, no-store');
      expect(await response.json()).toEqual({
        data: [{ id: 'public/model' }, { id: 'private/byok' }],
      });
      expect(getDirectByokModelsForUser).toHaveBeenLastCalledWith(user.id);
    }
    expect(bootstrap).toHaveBeenCalledTimes(1);
    expect(mockUtsTransport).toHaveBeenCalledTimes(1);
    const auth = await getGatewayUserFromAuth(currentHeaders);
    expect(auth.user).toMatchObject({ id: user.id, is_admin: false, can_manage_credits: false });

    process.env.KILO_GATEWAY_BEARER_ACCEPT = 'legacy-and-uts-additive';
    const cases = [
      ['signature', await fixture.foreignToken(claims), 401],
      ['malformed', `${(await fixture.token(claims)).split('.')[0]}.`, 401],
      ['truncated header', (await fixture.token(claims)).split('.')[0], 401],
      ['audience', await fixture.token({ ...claims, aud: KILO_API_AUDIENCE }), 403],
      ['scope', await fixture.token({ ...claims, scope: 'kilo-api:profile.read' }), 403],
      ['environment', await fixture.token({ ...claims, env: 'staging' }), 401],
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
    expect(getDirectByokModelsForUser).toHaveBeenCalledTimes(3);
    expect(mockGetServerSession).not.toHaveBeenCalled();
  });

  test('CIMD cannot list or validate private models that the same first-party account can use', async () => {
    process.env.KILO_GATEWAY_BEARER_ACCEPT = 'legacy-and-uts';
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
    for (const [clientId, canUsePrivateModels] of [
      ['kilo-cli', true],
      ['https://client.example.com/oauth/client.json', false],
    ] as const) {
      const token = await fixture.token({
        sub: user.id,
        aud: KILO_GATEWAY_AUDIENCE,
        scope: INFERENCE_SCOPE,
        client_id: clientId,
      });
      const response = await modelsRequest(token);
      expect(response.status).toBe(200);
      const catalog = await response.json();
      expect(catalog.data.map((model: { id: string }) => model.id)).toEqual(
        canUsePrivateModels ? ['public/model', ...privateModelIds] : ['public/model']
      );
      const providerResponse = await modelsByProvider(
        new NextRequest('http://localhost/api/v1/models-by-provider', { headers: currentHeaders })
      );
      expect(providerResponse.status).toBe(200);
      expect(await providerResponse.json()).toMatchObject({
        providers: canUsePrivateModels ? [managed, byok] : [managed],
        total_models: canUsePrivateModels ? 2 : 1,
      });
      for (const modelId of ['public/model', ...privateModelIds]) {
        const answer = await validateModel(
          new NextRequest('http://localhost/api/v1/models/validate', {
            method: 'POST',
            headers: currentHeaders,
            body: JSON.stringify({ modelId }),
          })
        );
        expect(answer.status).toBe(200);
        expect(await answer.json()).toMatchObject({
          valid: modelId === 'public/model' || canUsePrivateModels,
        });
      }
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
    await db.insert(organization_memberships).values({
      organization_id: organizationId,
      kilo_user_id: user.id,
      role: 'member',
    });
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

    expect((await modelsRequest(gatewayBot)).status).toBe(401);
    expect((await orgRequest(apiBot)).status).toBe(401);
    expect(mockUtsTransport).not.toHaveBeenCalled();
    process.env.BENCHMARK_CATALOG_BEARER_ACCEPT = 'legacy-and-uts';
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
    const otherOrg = crypto.randomUUID();
    const refusals = [
      [await orgRequest(gatewayBot), 403],
      [await modelsRequest(apiBot), 403],
      [await modelsRequest(gatewayBot, otherOrg), 403],
      [await orgRequest(apiBot, otherOrg), 403],
      [await orgRequest(apiBot, organizationId, '?audience=shared_services'), 403],
      [await modelsRequest(await fixture.foreignToken(claims)), 401],
      [await modelsRequest(await fixture.token({ ...claims, env: 'staging' })), 401],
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
    process.env.KILO_GATEWAY_BEARER_ACCEPT = 'legacy-and-uts';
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
    expect(getAvailableModelsForOrganization).toHaveBeenCalledTimes(2);
    expect(mockGetServerSession).not.toHaveBeenCalled();
  });

  test('keeps Watch catalog and inference credentials on their exact operations and payer', async () => {
    const { userId, workload, organizationId } = BOUNCER_WATCH_BOT;
    const user = await insertTestUser({ id: userId, is_bot: true });
    await db
      .insert(organizations)
      .values({ id: organizationId, name: 'Watch payer fixture' })
      .onConflictDoNothing({ target: organizations.id });
    await db.insert(organization_memberships).values({
      organization_id: organizationId,
      kilo_user_id: user.id,
      role: 'member',
    });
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
    expect((await orgRequest(catalog)).status).toBe(401);
    process.env.WATCH_CATALOG_BEARER_ACCEPT = 'legacy-and-uts';
    process.env.KILO_GATEWAY_BEARER_ACCEPT = 'legacy-and-uts';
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
    await db.insert(organization_memberships).values({
      organization_id: DEFAULT_BENCHMARK_ORG_ID,
      kilo_user_id: DEFAULT_BENCHMARK_USER_ID,
      role: 'member',
    });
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
    process.env.KILO_GATEWAY_BEARER_ACCEPT = 'legacy-and-uts-additive';
    process.env.BENCHMARK_CATALOG_BEARER_ACCEPT = 'legacy-and-uts';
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
    const completion = await fim(
      new NextRequest('http://localhost/api/v1/fim/completions', {
        method: 'POST',
        headers,
        body: JSON.stringify({ model: 'codestral-latest', prompt: 'hello' }),
      })
    );
    expect(completion.status).toBe(403);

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

  describe('Gateway CI inference', () => {
    async function configure() {
      const organizationId = crypto.randomUUID();
      const user = await insertTestUser();
      await db.insert(organizations).values({ id: organizationId, name: 'CI payer fixture' });
      await db.insert(organization_memberships).values({
        organization_id: organizationId,
        kilo_user_id: user.id,
        role: 'member',
      });
      const transport = fixture.transport({ available: true, list: emptyRevocationList() });
      mockUtsTransport.mockReturnValue({
        status: 'configured',
        transport: {
          ...transport,
          scopeRegistry: (audience, scope) =>
            audience === KILO_GATEWAY_AUDIENCE && scope === INFERENCE_SCOPE
              ? { requiresSession: false, patEligible: true }
              : null,
        },
      });
      process.env.KILO_GATEWAY_BEARER_ACCEPT = 'legacy-and-uts';
      process.env.KILO_GATEWAY_CI_INFERENCE = JSON.stringify({
        organizationId,
        subjects: { 'ci-kilocode-docs-sync': user.id },
      });
      const token = await fixture.token({
        sub: user.id,
        aud: KILO_GATEWAY_AUDIENCE,
        scope: INFERENCE_SCOPE,
        client_id: 'ci-kilocode-docs-sync',
      });
      return { user, token, organizationId };
    }

    test('admits a signed CI grant on chat only for its configured organization', async () => {
      const { user, token, organizationId } = await configure();
      const headers = new Headers({
        authorization: `Bearer ${token}`,
        'x-kilocode-organizationid': organizationId.toUpperCase(),
      });
      const bearer = await resolveGatewayBearer(headers, 'ci-chat');
      expect(bearer).toEqual({ kind: 'uts-ci', subject: user.id, organizationId });
      const auth = await getGatewayUserFromAuth(headers, bearer);
      expect(auth.user?.id).toBe(user.id);
      expect('organizationId' in auth ? auth.organizationId : null).toBe(organizationId);

      const other = new Headers({
        authorization: `Bearer ${token}`,
        'x-kilocode-organizationid': crypto.randomUUID(),
      });
      const refused = await getGatewayUserFromAuth(
        other,
        await resolveGatewayBearer(other, 'ci-chat')
      );
      expect(refused.authFailedResponse?.status).toBe(403);
    });

    test('refuses the same grant off chat, on a user-data route, and without its mapping', async () => {
      const { token } = await configure();
      const headers = new Headers({ authorization: `Bearer ${token}` });

      const catalog = await models(new NextRequest('http://localhost/api/v1/models', { headers }));
      expect(catalog.status).toBe(403);
      expect(getDirectByokModelsForUser).not.toHaveBeenCalled();

      const completion = await fim(
        new NextRequest('http://localhost/api/v1/fim/completions', {
          method: 'POST',
          headers,
          body: JSON.stringify({ model: 'codestral-latest', prompt: 'hello' }),
        })
      );
      expect(completion.status).toBe(403);

      const generic = await getGatewayUserFromAuth(headers);
      expect(generic.authFailedResponse?.status).toBe(403);

      delete process.env.KILO_GATEWAY_CI_INFERENCE;
      const unmapped = await resolveGatewayBearer(headers, 'ci-chat');
      expect(unmapped).toMatchObject({
        kind: 'refused',
        auth: { utsRefusal: { error: 'insufficient_scope', scope: INFERENCE_SCOPE } },
      });
    });
  });
});
