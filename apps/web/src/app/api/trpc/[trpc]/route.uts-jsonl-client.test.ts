const mockVerifierState = jest.fn();
const mockHeaders = jest.fn<Promise<Headers>, []>();
const mockGetServerSession = jest.fn<Promise<unknown>, []>();
const mockBrowserSessionSetup = jest.fn();
const mockReadBrowserSession = jest.fn();

// Read only by the UTS browser-session cookie check; tRPC passes its request otherwise.
jest.mock('next/headers', () => ({
  headers: () => mockHeaders(),
  cookies: jest.fn(),
}));

// The verifier is real; only its transport is local (`uts-fixture.helper`).
jest.mock('@kilocode/web-shared/lib/user/kilo-api-uts-transport', () => ({
  ...jest.requireActual<Record<string, unknown>>(
    '@kilocode/web-shared/lib/user/kilo-api-uts-transport'
  ),
  kiloApiUserVerifier: () => mockVerifierState(),
}));

// No browser session unless a case sets one: the bearer cases send only their token.
jest.mock('next-auth', () => ({
  __esModule: true,
  ...jest.requireActual<Record<string, unknown>>('next-auth'),
  getServerSession: () => mockGetServerSession(),
}));

// Reached only by the case that turns UTS browser sessions on and sends their cookie.
jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session', () => ({
  ...jest.requireActual<Record<string, unknown>>(
    '@kilocode/web-shared/lib/uts-bff/browser-session'
  ),
  browserSessionSetup: () => mockBrowserSessionSetup(),
  readBrowserSession: (...args: unknown[]) => mockReadBrowserSession(...args),
}));

import { afterEach, beforeAll, beforeEach, describe, expect, test } from '@jest/globals';
import { TRPCClientError, createTRPCClient, httpBatchStreamLink } from '@trpc/client';
import { GET as trpcGet } from './route';
import type { RootRouter } from '@/routers/root-router';
import {
  KILO_API_BEARER_ACCEPT_ENV,
  KILO_API_UTS_SCOPES,
} from '@kilocode/web-shared/lib/user/kilo-api-bearer';
import { createKiloApiUserVerifier } from '@kilocode/web-shared/lib/user/kilo-api-uts-transport';
import {
  UTS_FIXTURE_ISSUER,
  UTS_FIXTURE_RESOURCE,
  createUtsFixture,
  emptyRevocationList,
  type UtsFixture,
  type UtsFixtureFeed,
} from '@kilocode/web-shared/tests/helpers/uts-fixture.helper';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { browserSessionCookieNames } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import jwt from 'jsonwebtoken';
import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
import { KILO_TOKEN_VERSION } from '@kilocode/worker-utils/kilo-token';
import type { User } from '@kilocode/db/schema';

let fixture: UtsFixture;
let feed: UtsFixtureFeed;
const originalMode = process.env[KILO_API_BEARER_ACCEPT_ENV];

beforeAll(async () => {
  fixture = await createUtsFixture(Object.values(KILO_API_UTS_SCOPES));
});

beforeEach(() => {
  process.env[KILO_API_BEARER_ACCEPT_ENV] = 'legacy-and-uts';
  feed = { list: emptyRevocationList(), available: true };
  mockVerifierState.mockReset();
  mockVerifierState.mockReturnValue({
    status: 'ready',
    verifier: createKiloApiUserVerifier(fixture.transport(feed)),
    issuer: UTS_FIXTURE_ISSUER,
    resource: UTS_FIXTURE_RESOURCE,
    prewarmFeedToken: () => {},
  });
  mockHeaders.mockReset();
  mockHeaders.mockResolvedValue(new Headers());
  mockGetServerSession.mockReset();
  mockGetServerSession.mockResolvedValue(null);
  mockBrowserSessionSetup.mockReset();
  mockReadBrowserSession.mockReset();
});

afterEach(() => {
  if (originalMode === undefined) delete process.env[KILO_API_BEARER_ACCEPT_ENV];
  else process.env[KILO_API_BEARER_ACCEPT_ENV] = originalMode;
  delete process.env.UTS_BROWSER_SESSIONS;
});

/** The app's real consumer: the stock streaming link, with fetch looped back to the route. */
function client(headers: Record<string, string>, onResponse?: (response: Response) => void) {
  return createTRPCClient<RootRouter>({
    links: [
      httpBatchStreamLink({
        url: 'http://localhost:3000/api/trpc',
        headers,
        fetch: async (input, init) => {
          const response = await trpcGet(new Request(input, init));
          onResponse?.(response);
          return response;
        },
      }),
    ],
  });
}

function bearer(token: string) {
  return client({ authorization: `Bearer ${token}` });
}

async function refusalOf(call: Promise<unknown>): Promise<TRPCClientError<RootRouter>> {
  const cause: unknown = await call.then(
    () => undefined,
    (error: unknown) => error
  );
  if (!(cause instanceof TRPCClientError)) {
    throw new Error(`expected a tRPC client error, got ${String(cause)}`);
  }
  return cause as TRPCClientError<RootRouter>;
}

describe('httpBatchStreamLink against /api/trpc', () => {
  test('an unavailable UTS feed decodes as the typed refusal with its Retry-After', async () => {
    feed.available = false;
    const token = await fixture.token({ sub: 'user_jsonl_transport_refusal' });

    const error = await refusalOf(bearer(token).user.getMe.query());

    expect(error.data?.bearerRefusal).toEqual({ error: 'temporarily_unavailable' });
    expect(error.data?.authRequired).toBeUndefined();
    expect(error.meta?.response).toBeInstanceOf(Response);
    const response = error.meta?.response as Response;
    expect(response.status).toBe(503);
    expect(Number(response.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(response.headers.get('cache-control')).toBe('no-store');
  });

  test('a successful query still decodes from the JSONL stream', async () => {
    const user = await insertTestUser();
    const token = await fixture.token({ sub: user.id });

    await expect(bearer(token).user.getMe.query()).resolves.toMatchObject({
      id: user.id,
      success: true,
    });
  });

  test('an unchecked UTS browser session decodes as a retryable 503, not as NextAuth', async () => {
    process.env.UTS_BROWSER_SESSIONS = 'on';
    const user = await insertTestUser();
    // A valid NextAuth session of the same browser, which must not answer once the UTS cookie
    // selected its family.
    mockGetServerSession.mockResolvedValue({ kiloUserId: user.id, webSessionPepper: null });
    mockBrowserSessionSetup.mockReturnValue({});
    mockReadBrowserSession.mockResolvedValue({
      status: 'unavailable',
      reason: 'fixture',
      retryAfterSeconds: 7,
    });
    const cookie = `${browserSessionCookieNames('development').session}=fixture-handle`;
    mockHeaders.mockResolvedValue(new Headers({ cookie }));

    const error = await refusalOf(client({ cookie }).user.getMe.query());

    expect(error.data?.code).toBe('SERVICE_UNAVAILABLE');
    expect(error.data?.authRequired).toBeUndefined();
    expect(error.data?.bearerRefusal).toBeUndefined();
    expect(error.meta?.response).toBeInstanceOf(Response);
    const response = error.meta?.response as Response;
    expect(response.status).toBe(503);
    expect(response.headers.get('retry-after')).toBe('7');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(mockReadBrowserSession).toHaveBeenCalledTimes(1);
    expect(mockGetServerSession).not.toHaveBeenCalled();
  });

  test('an ended UTS browser session decodes as its 401 sign-out, not as NextAuth', async () => {
    process.env.UTS_BROWSER_SESSIONS = 'on';
    const user = await insertTestUser();
    mockGetServerSession.mockResolvedValue({ kiloUserId: user.id, webSessionPepper: null });
    mockBrowserSessionSetup.mockReturnValue({});
    mockReadBrowserSession.mockResolvedValue({ status: 'ended' });
    const cookie = `${browserSessionCookieNames('development').session}=fixture-handle`;
    mockHeaders.mockResolvedValue(new Headers({ cookie }));

    const error = await refusalOf(client({ cookie }).user.getMe.query());

    expect(error.data?.code).toBe('UNAUTHORIZED');
    expect(error.data?.authRequired).toBe(true);
    expect(error.meta?.response).toBeInstanceOf(Response);
    const response = error.meta?.response as Response;
    expect(response.status).toBe(401);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(mockReadBrowserSession).toHaveBeenCalledTimes(1);
    expect(mockGetServerSession).not.toHaveBeenCalled();
  });
});

/** A legacy user token as `generateApiToken` issues it, with an `aud` claim. */
function legacyTokenWithAudience(user: User, aud: string | string[]): string {
  return jwt.sign(
    {
      env: process.env.NODE_ENV,
      kiloUserId: user.id,
      apiTokenPepper: user.api_token_pepper,
      version: KILO_TOKEN_VERSION,
      aud,
    },
    getEnvVariable('NEXTAUTH_SECRET'),
    { algorithm: 'HS256', expiresIn: 3600 }
  );
}

describe('a legacy token with an audience the route does not accept (JSONL)', () => {
  describe.each([
    ['the default mode', undefined],
    ['legacy-and-uts', 'legacy-and-uts'],
  ])('%s', (_label, mode) => {
    test('answers HTTP 200 and streams a per-call UNAUTHORIZED with authRequired', async () => {
      if (mode === undefined) delete process.env[KILO_API_BEARER_ACCEPT_ENV];
      else process.env[KILO_API_BEARER_ACCEPT_ENV] = mode;
      const user = await insertTestUser({ api_token_pepper: crypto.randomUUID() });
      const token = legacyTokenWithAudience(user, 'kilo-gateway');

      const responses: Response[] = [];
      const stream = client({ authorization: `Bearer ${token}` }, response => {
        responses.push(response);
      });
      const error = await refusalOf(stream.user.getMe.query());

      // The ordinary AuthContextError keeps the stream's 200; the refusal is the call's own 401.
      expect(responses).toHaveLength(1);
      expect(responses[0]?.status).toBe(200);
      expect(responses[0]?.headers.get('www-authenticate')).toBeNull();
      expect(error.data?.code).toBe('UNAUTHORIZED');
      expect(error.data?.httpStatus).toBe(401);
      expect(error.data?.authRequired).toBe(true);
      expect(error.data?.bearerRefusal).toBeUndefined();
      expect(mockVerifierState).not.toHaveBeenCalled();
    });
  });
});
