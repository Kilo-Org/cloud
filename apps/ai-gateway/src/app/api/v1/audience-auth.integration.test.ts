let currentHeaders = new Headers();
const mockHeaders = jest.fn(() => currentHeaders);
const mockGetServerSession = jest.fn();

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
  getDirectByokCatalogModelIds: jest.fn(async () => new Set()),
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

import { beforeEach, describe, expect, test } from '@jest/globals';
import jwt from 'jsonwebtoken';
import { NextRequest } from 'next/server';
import { GET as models } from './models/route';
import { GET as organizationModels } from './organizations/[id]/models/route';
import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import {
  KILO_API_AUDIENCE,
  KILO_GATEWAY_AUDIENCE,
} from '@kilocode/worker-utils/internal-service-token-audiences';
import { KILO_TOKEN_VERSION } from '@kilocode/worker-utils/kilo-token';

const { getEnhancedOpenRouterModels } = jest.requireMock(
  '@kilocode/web-shared/lib/ai-gateway/providers/openrouter'
);
const { getDirectByokModelsForUser, getDirectByokCatalogModelIds } = jest.requireMock(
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

function signToken(
  userId: string,
  apiTokenPepper: string | null,
  audience?: string,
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
  beforeEach(() => {
    jest.resetAllMocks();
    currentHeaders = new Headers();
    mockHeaders.mockImplementation(() => currentHeaders);
    mockGetServerSession.mockResolvedValue(null);
    getEnhancedOpenRouterModels.mockResolvedValue(publicCatalog);
    getDirectByokModelsForUser.mockResolvedValue([{ id: 'private/byok' }]);
    getDirectByokCatalogModelIds.mockResolvedValue(new Set());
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
});
