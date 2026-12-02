const mockGetServerSession = jest.fn<Promise<unknown>, []>();

jest.mock('next/headers', () => ({
  headers: async () => new Headers(),
  cookies: jest.fn(),
}));

// No browser session: a request without a bearer reaches NextAuth, which finds none.
jest.mock('next-auth', () => ({
  __esModule: true,
  ...jest.requireActual<Record<string, unknown>>('next-auth'),
  getServerSession: () => mockGetServerSession(),
}));

import { beforeEach, describe, expect, test } from '@jest/globals';
import jwt from 'jsonwebtoken';
import type { User } from '@kilocode/db/schema';
import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { KILO_TOKEN_VERSION } from '@kilocode/worker-utils/kilo-token';
import { generateApiToken, TOKEN_EXPIRY } from '@/lib/auth/kilo-token-signing';
import { GET as trpcGet } from './route';

type BatchItem = {
  result?: { data: unknown };
  error?: {
    message?: string;
    data?: {
      code?: string;
      httpStatus?: number;
      authRequired?: boolean;
      authRequiredReason?: string;
    };
  };
};

const CONTEXT_REFUSAL_MESSAGE = 'User not authenticated - no user to set on context';

/** A real `/api/trpc` batch GET through `fetchRequestHandler`; every call takes no input. */
function trpcBatch(
  paths: string[],
  token: string | null,
  headers: Record<string, string> = {}
): Promise<Response> {
  const url = new URL(`http://localhost:3000/api/trpc/${paths.join(',')}`);
  url.searchParams.set('batch', '1');
  return trpcGet(
    new Request(url, {
      headers: { ...headers, ...(token !== null && { authorization: `Bearer ${token}` }) },
    })
  );
}

async function batchItems(response: Response): Promise<BatchItem[]> {
  const body: unknown = await response.json();
  expect(Array.isArray(body)).toBe(true);
  return body as BatchItem[];
}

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

let user: User;

beforeEach(async () => {
  mockGetServerSession.mockReset();
  mockGetServerSession.mockResolvedValue(null);
  user = await insertTestUser({ api_token_pepper: crypto.randomUUID() });
});

describe('/api/trpc usageAnalytics with a legacy Kilo API key', () => {
  test('an expired, correctly signed key keeps the 401 and adds authRequiredReason', async () => {
    const response = await trpcBatch(
      ['usageAnalytics.getCoverage', 'usageAnalytics.getCoverage'],
      legacyToken(user, nowSeconds() - 60)
    );

    expect(response.status).toBe(401);
    const text = await response.clone().text();
    const items = await batchItems(response);
    expect(items).toHaveLength(2);
    for (const item of items) {
      expect(item.result).toBeUndefined();
      expect(item.error?.message).toBe(CONTEXT_REFUSAL_MESSAGE);
      expect(item.error?.data).toMatchObject({
        code: 'UNAUTHORIZED',
        httpStatus: 401,
        authRequired: true,
        authRequiredReason: 'token_expired',
      });
    }
    // No token metadata, account id or verifier error reaches the client.
    expect(text).not.toContain(user.id);
    expect(text).not.toMatch(/jwt expired|expiredAt|TokenExpiredError/i);
  });

  test.each([
    ['a key signed with another secret, even with a past expiry', 'forged-expired'],
    ['a key signed with another secret', 'forged-valid'],
    ['a malformed key', 'malformed'],
  ] as const)('%s keeps the existing 401 without a reason', async (_label, kind) => {
    const token =
      kind === 'malformed'
        ? 'not-a-jwt'
        : legacyToken(
            user,
            kind === 'forged-expired' ? nowSeconds() - 60 : nowSeconds() + 3600,
            'another-secret'
          );

    const response = await trpcBatch(['usageAnalytics.getCoverage'], token);

    expect(response.status).toBe(401);
    const [item] = await batchItems(response);
    expect(item?.error?.message).toBe(CONTEXT_REFUSAL_MESSAGE);
    expect(item?.error?.data).toMatchObject({
      code: 'UNAUTHORIZED',
      httpStatus: 401,
      authRequired: true,
    });
    expect(item?.error?.data).not.toHaveProperty('authRequiredReason');
  });

  test('a request without credentials keeps the existing 401 without a reason', async () => {
    const response = await trpcBatch(['usageAnalytics.getCoverage'], null);

    expect(response.status).toBe(401);
    const [item] = await batchItems(response);
    expect(item?.error?.data).toMatchObject({ code: 'UNAUTHORIZED', authRequired: true });
    expect(item?.error?.data).not.toHaveProperty('authRequiredReason');
  });

  test('a valid key is admitted', async () => {
    const token = await generateApiToken(user, undefined, { expiresIn: TOKEN_EXPIRY.oneHour });

    const response = await trpcBatch(['usageAnalytics.getCoverage'], token);

    expect(response.status).toBe(200);
    const [item] = await batchItems(response);
    expect(item?.error).toBeUndefined();
    expect(item?.result?.data).toHaveProperty('historyIncomplete');
  });
});

describe('/api/trpc outside usageAnalytics with an expired legacy Kilo API key', () => {
  test('another procedure keeps its answer unchanged', async () => {
    const response = await trpcBatch(['user.getMe'], legacyToken(user, nowSeconds() - 60));

    expect(response.status).toBe(401);
    const [item] = await batchItems(response);
    expect(item?.error?.data).toMatchObject({ code: 'UNAUTHORIZED', authRequired: true });
    expect(item?.error?.data).not.toHaveProperty('authRequiredReason');
  });

  test('a batch that mixes usageAnalytics with another procedure keeps its answer', async () => {
    const response = await trpcBatch(
      ['usageAnalytics.getCoverage', 'user.getMe'],
      legacyToken(user, nowSeconds() - 60)
    );

    expect(response.status).toBe(401);
    const items = await batchItems(response);
    expect(items).toHaveLength(2);
    for (const item of items) {
      expect(item.error?.data).toMatchObject({ code: 'UNAUTHORIZED', authRequired: true });
      expect(item.error?.data).not.toHaveProperty('authRequiredReason');
    }
  });
});

test('a usageAnalytics procedure outside the public contract keeps its answer', async () => {
  const response = await trpcBatch(
    ['usageAnalytics.getScopeOrganizations'],
    legacyToken(user, nowSeconds() - 60)
  );

  expect(response.status).toBe(401);
  const [item] = await batchItems(response);
  expect(item?.error?.data).toMatchObject({ code: 'UNAUTHORIZED', authRequired: true });
  expect(item?.error?.data).not.toHaveProperty('authRequiredReason');
});
