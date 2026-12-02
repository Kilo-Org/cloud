let currentHeaders = new Headers();
const mockHeaders = jest.fn(() => currentHeaders);
const mockGetServerSession = jest.fn();
const mockUtsTransport = jest.fn<UtsEnvironmentTransportConfig, []>();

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

import { afterEach, beforeAll, beforeEach, describe, expect, test } from '@jest/globals';
import jwt from 'jsonwebtoken';
import { NextRequest } from 'next/server';
import { GET as models } from './models/route';
import { GET as organizationModels } from './organizations/[id]/models/route';
import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { getGatewayUserFromAuth } from '@kilocode/web-shared/lib/ai-gateway/handlers/gateway-bearer';
import type { UtsEnvironmentTransportConfig } from '@kilocode/web-shared/lib/user/uts-environment-transport';
import {
  createUtsFixture,
  emptyRevocationList,
  type UtsFixture,
} from '@kilocode/web-shared/tests/helpers/uts-fixture.helper';
import { createPatString, hashPat, type PatRecord } from '@kilocode/verify';
import {
  KILO_API_AUDIENCE,
  KILO_GATEWAY_AUDIENCE,
} from '@kilocode/worker-utils/internal-service-token-audiences';
import { KILO_TOKEN_VERSION } from '@kilocode/worker-utils/kilo-token';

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

const publicCatalog = { data: [{ id: 'public/model' }] };
const NEXTAUTH_SECRET = getEnvVariable('NEXTAUTH_SECRET');
const originalGatewayMode = process.env.KILO_GATEWAY_BEARER_ACCEPT;
const INFERENCE_SCOPE = 'kilo-gateway:inference';
let fixture: UtsFixture;

function modelsRequest(token?: string, org?: string) {
  currentHeaders = new Headers({
    cookie: 'next-auth.session-token=valid-cookie',
    // The address the platform observed; a PAT needs it for its per-address lookup limit.
    'x-vercel-forwarded-for': '203.0.113.7',
  });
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
    if (originalGatewayMode === undefined) delete process.env.KILO_GATEWAY_BEARER_ACCEPT;
    else process.env.KILO_GATEWAY_BEARER_ACCEPT = originalGatewayMode;
  });

  beforeEach(() => {
    jest.resetAllMocks();
    delete process.env.KILO_GATEWAY_BEARER_ACCEPT;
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

  test('dual mode verifies the Gateway JWT and feed, then applies caller catalog and account policy', async () => {
    process.env.KILO_GATEWAY_BEARER_ACCEPT = 'legacy-and-uts';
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
    for (const client_id of ['kilo-cli', 'kilo-mobile']) {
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

    const cases = [
      ['signature', await fixture.foreignToken(claims), 401],
      ['audience', await fixture.token({ ...claims, aud: KILO_API_AUDIENCE }), 403],
      ['scope', await fixture.token({ ...claims, scope: 'kilo-api:profile.read' }), 403],
      ['environment', await fixture.token({ ...claims, env: 'staging' }), 401],
      ['client', await fixture.token({ ...claims, client_id: 'kilo-web' }), 403],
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
    expect(getEnhancedOpenRouterModels).toHaveBeenCalledTimes(2);
    expect(getDirectByokModelsForUser).toHaveBeenCalledTimes(2);
    expect(mockGetServerSession).not.toHaveBeenCalled();
  });

  test('dual mode accepts a PAT of the inference scope alone, and answers 503 when the lookup is down', async () => {
    process.env.KILO_GATEWAY_BEARER_ACCEPT = 'legacy-and-uts';
    const user = await insertTestUser();
    const list = emptyRevocationList();
    const held = new Map<string, PatRecord>();
    const patLookup = {
      lookup: async (hash: string): Promise<unknown> => {
        const record = held.get(hash);
        return record === undefined ? { status: 'not_found' } : { status: 'found', record };
      },
    };
    const transport = fixture.transport({ list, available: true, patLookup });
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

    /** A PAT of this scope as the mint Worker holds it, with `overrides` merged in. */
    async function issuePat(overrides: Partial<PatRecord> = {}) {
      const pat = createPatString();
      const record: PatRecord = {
        patId: crypto.randomUUID(),
        subject: user.id,
        audience: KILO_GATEWAY_AUDIENCE,
        scope: INFERENCE_SCOPE,
        org: null,
        expiresAt: Math.floor(Date.now() / 1000) + 86_400,
        ...overrides,
      };
      held.set(await hashPat(pat), record);
      return { pat, record };
    }

    const live = await issuePat();
    const accepted = await modelsRequest(live.pat);
    expect(accepted.status).toBe(200);
    expect(accepted.headers.get('cache-control')).toBe('private, no-store');
    expect(await accepted.json()).toEqual({
      data: [{ id: 'public/model' }, { id: 'private/byok' }],
    });
    expect(getDirectByokModelsForUser).toHaveBeenLastCalledWith(user.id);

    const refused = [
      [
        'another scope',
        await issuePat({ audience: KILO_API_AUDIENCE, scope: 'kilo-api:profile.read' }),
        403,
      ],
      ['organization bound', await issuePat({ org: crypto.randomUUID() }), 403],
      ['expired', await issuePat({ expiresAt: Math.floor(Date.now() / 1000) - 1 }), 401],
      ['revoked in the feed', live, 401],
    ] as const;
    list.revoked_pat_ids.push(live.record.patId);
    for (const [scenario, presented, status] of refused) {
      const response = await modelsRequest(presented.pat);
      expect({
        scenario,
        status: response.status,
        cache: response.headers.get('cache-control'),
      }).toEqual({ scenario, status, cache: 'no-store' });
    }

    const unknown = await modelsRequest(createPatString());
    expect(unknown.status).toBe(401);

    patLookup.lookup = async () => {
      throw new Error('lookup unreachable');
    };
    const unavailable = await modelsRequest((await issuePat()).pat);
    expect(unavailable.status).toBe(503);
    expect(unavailable.headers.get('retry-after')).not.toBeNull();
  });
});
