const mockVerifierState = jest.fn();

// The verifier is real; only its transport is local (`uts-fixture.helper`).
jest.mock('@kilocode/web-shared/lib/user/kilo-api-uts-transport', () => ({
  ...jest.requireActual<Record<string, unknown>>(
    '@kilocode/web-shared/lib/user/kilo-api-uts-transport'
  ),
  kiloApiUserVerifier: () => mockVerifierState(),
}));

// No browser session answers these requests.
jest.mock('next-auth', () => ({
  __esModule: true,
  ...jest.requireActual<Record<string, unknown>>('next-auth'),
  getServerSession: async () => null,
}));

jest.mock('next/headers', () => ({
  headers: () => Promise.resolve(new Headers()),
  cookies: jest.fn(),
}));

jest.mock('@/lib/exa-usage');
jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));

import { afterEach, beforeAll, beforeEach, describe, expect, test } from '@jest/globals';
import { NextRequest } from 'next/server';
import { KILO_EXTENSION_CLIENT_ID, utsScopeEntry } from '@kilocode/uts-contracts';
import { createKiloApiUserVerifier } from '@kilocode/web-shared/lib/user/kilo-api-uts-transport';
import {
  KILO_API_BEARER_ACCEPT_ENV,
  KILO_API_UTS_SCOPES,
} from '@kilocode/web-shared/lib/user/kilo-api-bearer';
import {
  UTS_FIXTURE_ISSUER,
  UTS_FIXTURE_RESOURCE,
  createUtsFixture,
  emptyRevocationList,
  type UtsFixture,
  type UtsFixtureFeed,
  type UtsFixtureScopePolicy,
} from '@kilocode/web-shared/tests/helpers/uts-fixture.helper';
import { getExaMonthlyUsage, recordExaUsage } from '@/lib/exa-usage';
import { POST } from './route';

const SID = 'synthetic-live-sid';
const originalMode = process.env[KILO_API_BEARER_ACCEPT_ENV];

const mockGetExaMonthlyUsage = jest.mocked(getExaMonthlyUsage);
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
        allowedClients: entry.allowedClients,
      }
    : null;
};

beforeAll(async () => {
  policyFixture = await createUtsFixture(Object.values(KILO_API_UTS_SCOPES), registeredPolicy);
});

beforeEach(() => {
  process.env[KILO_API_BEARER_ACCEPT_ENV] = 'legacy-and-uts-additive';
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
  mockRecordExaUsage.mockReset();
  fetchSpy.mockReset();
  globalThis.fetch = fetchSpy as typeof globalThis.fetch;
});

afterEach(() => {
  if (originalMode === undefined) delete process.env[KILO_API_BEARER_ACCEPT_ENV];
  else process.env[KILO_API_BEARER_ACCEPT_ENV] = originalMode;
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
  test('refuses a token for another scope', async () => {
    await expectRefusedBeforeExa(
      await exaToken({ scope: KILO_API_UTS_SCOPES.profileRead }),
      403
    );
  });

  test('refuses a token for another audience', async () => {
    await expectRefusedBeforeExa(await exaToken({ aud: 'kilo-gateway' }), 403);
  });

  test('refuses a client the registry does not list', async () => {
    await expectRefusedBeforeExa(await exaToken({ client_id: 'kilo-cli' }), 403);
  });

  test('refuses a token with no session where the registry requires one', async () => {
    await expectRefusedBeforeExa(await exaToken({ sid: undefined }), 401);
  });

  test('refuses a revoked session', async () => {
    feed = { list: { ...emptyRevocationList(), revoked_sids: [SID] }, available: true };
    mockVerifierState.mockReturnValue({
      status: 'ready',
      verifier: createKiloApiUserVerifier(policyFixture.transport(feed)),
      issuer: UTS_FIXTURE_ISSUER,
      resource: UTS_FIXTURE_RESOURCE,
      prewarmFeedToken: () => {},
    });

    await expectRefusedBeforeExa(await exaToken(), 401);
  });
});
