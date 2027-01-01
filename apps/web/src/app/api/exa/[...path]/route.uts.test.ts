const mockVerifierState = jest.fn();

// The verifier is real; only its transport is local (`uts-fixture.helper`).
jest.mock('@kilocode/web-shared/lib/user/kilo-api-uts-transport', () => ({
  ...jest.requireActual<Record<string, unknown>>(
    '@kilocode/web-shared/lib/user/kilo-api-uts-transport'
  ),
  kiloApiUserVerifier: () => mockVerifierState(),
}));

jest.mock('next/headers', () => ({
  headers: () => Promise.resolve(new Headers()),
  cookies: jest.fn(),
}));

jest.mock('@/lib/exa-usage');
jest.mock('@kilocode/web-shared/lib/server-secret', () => ({
  readServerSecret: jest.fn(async () => 'synthetic-exa-key'),
}));
jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));

const mockAfterCallbacks: (() => Promise<void>)[] = [];
jest.mock('next/server', () => ({
  ...(jest.requireActual('next/server') as Record<string, unknown>),
  after: (fn: () => Promise<void>) => {
    mockAfterCallbacks.push(fn);
  },
}));

async function flushAfterCallbacks(): Promise<void> {
  for (const fn of mockAfterCallbacks.splice(0)) await fn();
}

import { afterEach, beforeAll, beforeEach, describe, expect, test } from '@jest/globals';
import { NextRequest } from 'next/server';
import { KILO_EXTENSION_CLIENT_ID, utsScopeEntry } from '@kilocode/uts-contracts';
import { createKiloApiUserVerifier } from '@kilocode/web-shared/lib/user/kilo-api-uts-transport';
import { KILO_API_UTS_SCOPES } from '@kilocode/web-shared/lib/user/kilo-api-bearer';
import {
  UTS_FIXTURE_ISSUER,
  UTS_FIXTURE_RESOURCE,
  createUtsFixture,
  emptyRevocationList,
  fixturePatLookup,
  newFixturePat,
  type UtsFixture,
  type UtsFixtureFeed,
  type UtsFixtureScopePolicy,
} from '@kilocode/web-shared/tests/helpers/uts-fixture.helper';
import {
  getExaFreeAllowanceMicrodollars,
  getExaMonthlyUsage,
  recordExaUsage,
} from '@/lib/exa-usage';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { POST } from './route';

const SID = 'synthetic-live-sid';

const mockGetExaMonthlyUsage = jest.mocked(getExaMonthlyUsage);
const mockGetExaFreeAllowanceMicrodollars = jest.mocked(getExaFreeAllowanceMicrodollars);
const mockRecordExaUsage = jest.mocked(recordExaUsage);
const originalFetch = globalThis.fetch;
const fetchSpy = jest.fn();

let policyFixture: UtsFixture;
let feed: UtsFixtureFeed;

/** The real registry entry, so its session and client policy is enforced as in production. */
const registeredPolicy: UtsFixtureScopePolicy = (audience, scope) => {
  const entry = utsScopeEntry(scope);
  return entry !== null && entry.audience === audience
    ? {
        requiresSession: entry.requiresSession,
        patEligible: entry.patEligible,
      }
    : null;
};

beforeAll(async () => {
  policyFixture = await createUtsFixture(Object.values(KILO_API_UTS_SCOPES), registeredPolicy);
});

beforeEach(() => {
  feed = { list: emptyRevocationList(), available: true };
  mockVerifierState.mockReset();
  mockVerifierState.mockReturnValue({
    status: 'ready',
    verifier: createKiloApiUserVerifier(policyFixture.transport(feed)),
    issuer: UTS_FIXTURE_ISSUER,
    resource: UTS_FIXTURE_RESOURCE,
    prewarmFeedToken: () => {},
  });
  mockGetExaMonthlyUsage.mockReset();
  mockGetExaMonthlyUsage.mockResolvedValue({ usage: 0, freeAllowance: null });
  mockGetExaFreeAllowanceMicrodollars.mockReset();
  mockGetExaFreeAllowanceMicrodollars.mockReturnValue(10_000_000);
  mockRecordExaUsage.mockReset();
  mockAfterCallbacks.length = 0;
  fetchSpy.mockReset();
  globalThis.fetch = fetchSpy as typeof globalThis.fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function searchRequest(token: string): NextRequest {
  return new NextRequest('http://localhost:3000/api/exa/search', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ query: 'test' }),
  });
}

async function exaToken(overrides: Record<string, unknown> = {}): Promise<string> {
  return await policyFixture.token({
    sub: crypto.randomUUID(),
    scope: KILO_API_UTS_SCOPES.exaSearch,
    client_id: KILO_EXTENSION_CLIENT_ID,
    sid: SID,
    ...overrides,
  });
}

async function expectRefusedBeforeExa(token: string, status: number): Promise<void> {
  const response = await POST(searchRequest(token));

  expect(response.status).toBe(status);
  expect(fetchSpy).not.toHaveBeenCalled();
  expect(mockGetExaMonthlyUsage).not.toHaveBeenCalled();
  expect(mockRecordExaUsage).not.toHaveBeenCalled();
}

describe('/api/exa/search with a UTS bearer under the registered scope policy', () => {
  function upstreamOk(): Response {
    return new Response(JSON.stringify({ results: [], costDollars: { total: 0 } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }

  test('the same credential succeeds with a live session', async () => {
    const user = await insertTestUser();
    const token = await exaToken({ sub: user.id });
    fetchSpy.mockResolvedValue(upstreamOk());

    const response = await POST(searchRequest(token));
    await flushAfterCallbacks();

    expect(response.status).toBe(200);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(mockGetExaMonthlyUsage).toHaveBeenCalledWith(user.id, expect.anything());
    expect(mockRecordExaUsage).not.toHaveBeenCalled();
  });

  test('a PAT carrying kilo-api:exa.search succeeds without a session', async () => {
    const user = await insertTestUser();
    const { pat, hash } = await newFixturePat();
    const pats = new Map([
      [
        hash,
        {
          patId: crypto.randomUUID(),
          subject: user.id,
          audience: 'kilo-api',
          scope: KILO_API_UTS_SCOPES.exaSearch,
          scopes: [KILO_API_UTS_SCOPES.exaSearch],
          org: null,
          ssoOrg: null,
          expiresAt: Math.floor(Date.now() / 1000) + 3600,
        },
      ],
    ]);
    mockVerifierState.mockReturnValue({
      status: 'ready',
      verifier: createKiloApiUserVerifier({
        ...policyFixture.transport(feed),
        patLookup: fixturePatLookup(pats),
      }),
      issuer: UTS_FIXTURE_ISSUER,
      resource: UTS_FIXTURE_RESOURCE,
      prewarmFeedToken: () => {},
    });
    fetchSpy.mockResolvedValue(upstreamOk());

    const response = await POST(
      new NextRequest('http://localhost:3000/api/exa/search', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${pat}`,
          'x-forwarded-for': '203.0.113.7',
        },
        body: JSON.stringify({ query: 'test' }),
      })
    );
    await flushAfterCallbacks();

    expect(response.status).toBe(200);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(mockGetExaMonthlyUsage).toHaveBeenCalledWith(user.id, expect.anything());
  });

  test('a PAT without kilo-api:exa.search is refused before Exa', async () => {
    const { pat, hash } = await newFixturePat();
    const pats = new Map([
      [
        hash,
        {
          patId: crypto.randomUUID(),
          subject: crypto.randomUUID(),
          audience: 'kilo-api',
          scope: KILO_API_UTS_SCOPES.profileRead,
          scopes: [KILO_API_UTS_SCOPES.profileRead],
          org: null,
          ssoOrg: null,
          expiresAt: Math.floor(Date.now() / 1000) + 3600,
        },
      ],
    ]);
    mockVerifierState.mockReturnValue({
      status: 'ready',
      verifier: createKiloApiUserVerifier({
        ...policyFixture.transport(feed),
        patLookup: fixturePatLookup(pats),
      }),
      issuer: UTS_FIXTURE_ISSUER,
      resource: UTS_FIXTURE_RESOURCE,
      prewarmFeedToken: () => {},
    });

    const response = await POST(
      new NextRequest('http://localhost:3000/api/exa/search', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${pat}`,
          'x-forwarded-for': '203.0.113.7',
        },
        body: JSON.stringify({ query: 'test' }),
      })
    );

    expect(response.status).toBe(403);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(mockGetExaMonthlyUsage).not.toHaveBeenCalled();
  });

  test('refuses a token for another scope', async () => {
    await expectRefusedBeforeExa(await exaToken({ scope: KILO_API_UTS_SCOPES.profileRead }), 403);
  });

  test('refuses a token for another audience', async () => {
    await expectRefusedBeforeExa(await exaToken({ aud: 'kilo-gateway' }), 403);
  });

  test('refuses a client the registry does not list', async () => {
    await expectRefusedBeforeExa(await exaToken({ client_id: 'kilo-cli' }), 403);
  });

  // `kilo-api:exa.search` is no longer session-bound: a PAT carries no session, so the scope
  // admits session-less credentials of both kinds (a revoked sid still fails below).
  test('a missing session no longer refuses the seeded subject', async () => {
    const user = await insertTestUser();
    fetchSpy.mockResolvedValue(upstreamOk());

    const response = await POST(searchRequest(await exaToken({ sub: user.id, sid: undefined })));
    await flushAfterCallbacks();

    expect(response.status).toBe(200);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(mockGetExaMonthlyUsage).toHaveBeenCalledWith(user.id, expect.anything());
  });

  test('a revoked session fails the same signed credential before Exa or metering', async () => {
    const user = await insertTestUser();
    const token = await exaToken({ sub: user.id });
    feed = { list: { ...emptyRevocationList(), revoked_sids: [SID] }, available: true };
    mockVerifierState.mockReturnValue({
      status: 'ready',
      verifier: createKiloApiUserVerifier(policyFixture.transport(feed)),
      issuer: UTS_FIXTURE_ISSUER,
      resource: UTS_FIXTURE_RESOURCE,
      prewarmFeedToken: () => {},
    });

    await expectRefusedBeforeExa(token, 401);
  });
});
