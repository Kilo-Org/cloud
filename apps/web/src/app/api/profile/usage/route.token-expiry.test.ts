let mockRequestHeaders = new Headers();

// `getUserFromAuth` reads the request headers through `headers()`.
jest.mock('next/headers', () => ({
  headers: async () => mockRequestHeaders,
  cookies: jest.fn(),
}));

// No browser session: a request without a bearer reaches NextAuth, which finds none.
jest.mock('next-auth', () => ({
  __esModule: true,
  ...jest.requireActual<Record<string, unknown>>('next-auth'),
  getServerSession: async () => null,
}));

import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { NextRequest } from 'next/server';
import jwt from 'jsonwebtoken';
import type { User } from '@kilocode/db/schema';
import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
import { KILO_API_BEARER_ACCEPT_ENV } from '@kilocode/web-shared/lib/user/kilo-api-bearer';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { KILO_TOKEN_VERSION } from '@kilocode/worker-utils/kilo-token';
import { generateApiToken, TOKEN_EXPIRY } from '@/lib/auth/kilo-token-signing';
import { GET } from './route';

const originalMode = process.env[KILO_API_BEARER_ACCEPT_ENV];
const nowSeconds = () => Math.floor(Date.now() / 1000);

/** A legacy user token signed as `generateApiToken` signs it, with an explicit expiry. */
function legacyToken(user: User, exp: number, secret = getEnvVariable('NEXTAUTH_SECRET')): string {
  return jwt.sign(
    {
      env: process.env.NODE_ENV,
      kiloUserId: user.id,
      apiTokenPepper: user.api_token_pepper,
      version: KILO_TOKEN_VERSION,
      iat: exp - TOKEN_EXPIRY.oneHour,
      exp,
    },
    secret,
    { algorithm: 'HS256' }
  );
}

function usageRequest(token: string | null) {
  mockRequestHeaders = new Headers(token === null ? {} : { authorization: `Bearer ${token}` });
  return GET(
    new NextRequest('http://localhost:3000/api/profile/usage?period=week', {
      headers: mockRequestHeaders,
    })
  );
}

let user: User;

beforeEach(async () => {
  user = await insertTestUser({ api_token_pepper: crypto.randomUUID() });
});

afterEach(() => {
  if (originalMode === undefined) delete process.env[KILO_API_BEARER_ACCEPT_ENV];
  else process.env[KILO_API_BEARER_ACCEPT_ENV] = originalMode;
});

describe.each(['legacy-only', 'legacy-and-uts', 'legacy-and-uts-additive'])(
  'GET /api/profile/usage with a legacy Kilo API key, mode %s',
  mode => {
    beforeEach(() => {
      process.env[KILO_API_BEARER_ACCEPT_ENV] = mode;
    });

    test('an expired, correctly signed key keeps the 401 and message and adds code', async () => {
      const response = await usageRequest(legacyToken(user, nowSeconds() - 60));

      expect(response.status).toBe(401);
      expect(response.headers.get('content-type')).toContain('application/json');
      const text = await response.text();
      expect(JSON.parse(text)).toEqual({
        success: false,
        error: expect.stringMatching(/^Invalid token \([0-9a-f-]{36}\)$/),
        code: 'token_expired',
      });
      // No token metadata, account id or verifier error reaches the client.
      expect(text).not.toContain(user.id);
      expect(text).not.toMatch(/jwt expired|expiredAt|TokenExpiredError/i);
    });

    test.each([
      ['a key signed with another secret, even with a past expiry', 'forged-expired'],
      ['a key signed with another secret', 'forged-valid'],
      ['a malformed key', 'malformed'],
    ] as const)('%s keeps the existing 401 body', async (_label, kind) => {
      const token =
        kind === 'malformed'
          ? 'not-a-jwt'
          : legacyToken(
              user,
              kind === 'forged-expired' ? nowSeconds() - 60 : nowSeconds() + 3600,
              'another-secret'
            );

      const response = await usageRequest(token);

      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({
        success: false,
        error: expect.stringMatching(/^Invalid token \([0-9a-f-]{36}\)$/),
      });
    });

    test('a valid key is admitted', async () => {
      const token = await generateApiToken(user, undefined, { expiresIn: TOKEN_EXPIRY.oneHour });

      const response = await usageRequest(token);

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ usage: [] });
    });
  }
);

test('GET /api/profile/usage in legacy-and-uts mode adds no code for a two-audience key', async () => {
  process.env[KILO_API_BEARER_ACCEPT_ENV] = 'legacy-and-uts';
  const token = jwt.sign(
    {
      env: process.env.NODE_ENV,
      kiloUserId: user.id,
      apiTokenPepper: user.api_token_pepper,
      version: KILO_TOKEN_VERSION,
      aud: ['kilo-api', 'kilo-gateway'],
      iat: nowSeconds() - TOKEN_EXPIRY.oneHour,
      exp: nowSeconds() - 60,
    },
    getEnvVariable('NEXTAUTH_SECRET'),
    { algorithm: 'HS256' }
  );

  const response = await usageRequest(token);

  expect(response.status).toBe(401);
  expect(await response.json()).not.toHaveProperty('code');
});

test('GET /api/profile/usage in uts-only mode refuses an expired legacy key as before', async () => {
  process.env[KILO_API_BEARER_ACCEPT_ENV] = 'uts-only';

  const response = await usageRequest(legacyToken(user, nowSeconds() - 60));

  expect(response.status).toBe(401);
  const body: unknown = await response.json();
  expect(body).toMatchObject({ success: false, error: 'invalid_token' });
  expect(body).not.toHaveProperty('code');
});

test('GET /api/profile/usage without credentials keeps the existing 401 body', async () => {
  const response = await usageRequest(null);

  expect(response.status).toBe(401);
  const body: unknown = await response.json();
  expect(body).toMatchObject({ success: false });
  expect(body).not.toHaveProperty('code');
});
