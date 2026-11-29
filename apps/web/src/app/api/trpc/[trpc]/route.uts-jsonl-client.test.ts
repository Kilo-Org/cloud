const mockVerifierState = jest.fn();

jest.mock('next/headers', () => ({
  headers: jest.fn(),
  cookies: jest.fn(),
}));

// The verifier is real; only its transport is local (`uts-fixture.helper`).
jest.mock('@kilocode/web-shared/lib/user/kilo-api-uts-transport', () => ({
  ...jest.requireActual<Record<string, unknown>>(
    '@kilocode/web-shared/lib/user/kilo-api-uts-transport'
  ),
  kiloApiUserVerifier: () => mockVerifierState(),
}));

// No browser session: the only credential is the one the fetch link sends.
jest.mock('next-auth', () => ({
  __esModule: true,
  ...jest.requireActual<Record<string, unknown>>('next-auth'),
  getServerSession: async () => null,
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
});

afterEach(() => {
  if (originalMode === undefined) delete process.env[KILO_API_BEARER_ACCEPT_ENV];
  else process.env[KILO_API_BEARER_ACCEPT_ENV] = originalMode;
});

/** The app's real consumer: the stock streaming link, with fetch looped back to the route. */
function client(token: string) {
  return createTRPCClient<RootRouter>({
    links: [
      httpBatchStreamLink({
        url: 'http://localhost:3000/api/trpc',
        headers: { authorization: `Bearer ${token}` },
        fetch: (input, init) => trpcGet(new Request(input, init)),
      }),
    ],
  });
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

    const error = await refusalOf(client(token).user.getMe.query());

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

    await expect(client(token).user.getMe.query()).resolves.toMatchObject({
      id: user.id,
      success: true,
    });
  });
});
