/**
 * The Exa receiver with the real shared resolver: fixture-signed UTS tokens, a local database and
 * a stubbed Exa upstream. Proves the default-off flag gates `/search` only, that accepted personal
 * and matching-organization requests charge the same payer as the legacy bearer, and that refused
 * requests never reach the provider or record usage.
 */
let currentHeaders = new Headers();
let afterCallbacks: (() => Promise<void>)[] = [];
const mockVerifierState = jest.fn();

jest.mock('next/headers', () => ({
  headers: async () => currentHeaders,
  cookies: jest.fn(),
}));

// Capture promises scheduled through next/server `after`, as the contract suite does.
jest.mock('next/server', () => ({
  ...(jest.requireActual('next/server') as Record<string, unknown>),
  after: (fn: () => Promise<void>) => {
    afterCallbacks.push(fn);
  },
}));

// The verifier is real; only its transport is local.
jest.mock('@kilocode/web-shared/lib/user/kilo-api-uts-transport', () => ({
  ...jest.requireActual<Record<string, unknown>>(
    '@kilocode/web-shared/lib/user/kilo-api-uts-transport'
  ),
  kiloApiUserVerifier: () => mockVerifierState(),
}));

jest.mock('@sentry/nextjs', () => ({
  ...(jest.requireActual('@sentry/nextjs') as Record<string, unknown>),
  captureException: jest.fn(),
}));

import { describe, it, expect, beforeEach, afterEach, beforeAll } from '@jest/globals';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  exa_monthly_usage,
  exa_usage_log,
  kilocode_users,
  organizations,
  type User,
} from '@kilocode/db/schema';
import { and, eq, isNull, sql } from 'drizzle-orm';
import jwt from 'jsonwebtoken';
import { KILO_TOKEN_VERSION } from '@kilocode/worker-utils/kilo-token';
import { KILO_GATEWAY_AUDIENCE } from '@kilocode/worker-utils/internal-service-token-audiences';
import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
import { ORGANIZATION_ID_HEADER } from '@kilocode/web-shared/lib/constants';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import {
  UTS_FIXTURE_ISSUER,
  UTS_FIXTURE_RESOURCE,
  createUtsFixture,
  emptyRevocationList,
  type UtsFixture,
  type UtsFixtureFeed,
} from '@kilocode/web-shared/tests/helpers/uts-fixture.helper';
import { createKiloApiUserVerifier } from '@kilocode/web-shared/lib/user/kilo-api-uts-transport';
import {
  KILO_API_BEARER_ACCEPT_ENV,
  KILO_API_UTS_SCOPES,
} from '@kilocode/web-shared/lib/user/kilo-api-bearer';
import { POST } from './route';

const EXA_FLAG_ENV = 'EXA_UTS_RECEIVER_ENABLED';
const FREE_ALLOWANCE_MICRODOLLARS = 10_000_000;
const COST_MICRODOLLARS = 9000;

let fixture: UtsFixture;
let feed: UtsFixtureFeed;

const mockedFetch = jest.fn() as jest.MockedFunction<typeof globalThis.fetch>;
const originalFetch = globalThis.fetch;
const originalMode = process.env[KILO_API_BEARER_ACCEPT_ENV];
const originalExaFlag = process.env[EXA_FLAG_ENV];
const originalExaApiKey = process.env.EXA_API_KEY;

beforeAll(async () => {
  fixture = await createUtsFixture(Object.values(KILO_API_UTS_SCOPES));
});

beforeEach(() => {
  process.env[KILO_API_BEARER_ACCEPT_ENV] = 'legacy-and-uts';
  delete process.env[EXA_FLAG_ENV];
  process.env.EXA_API_KEY = 'test-exa-key';
  currentHeaders = new Headers();
  afterCallbacks = [];
  feed = { list: emptyRevocationList(), available: true };
  mockVerifierState.mockReset();
  mockVerifierState.mockReturnValue({
    status: 'ready',
    verifier: createKiloApiUserVerifier(fixture.transport(feed)),
    issuer: UTS_FIXTURE_ISSUER,
    resource: UTS_FIXTURE_RESOURCE,
    prewarmFeedToken: () => {},
  });
  mockedFetch.mockReset();
  mockedFetch.mockResolvedValue(
    new Response(JSON.stringify({ results: [], costDollars: { total: 0.009 } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  );
  globalThis.fetch = mockedFetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalMode === undefined) delete process.env[KILO_API_BEARER_ACCEPT_ENV];
  else process.env[KILO_API_BEARER_ACCEPT_ENV] = originalMode;
  if (originalExaFlag === undefined) delete process.env[EXA_FLAG_ENV];
  else process.env[EXA_FLAG_ENV] = originalExaFlag;
  if (originalExaApiKey === undefined) delete process.env.EXA_API_KEY;
  else process.env.EXA_API_KEY = originalExaApiKey;
});

async function flushAfterCallbacks(): Promise<void> {
  const callbacks = afterCallbacks.splice(0);
  for (const callback of callbacks) await callback();
}

function callRoute(path = '/search', headers: Record<string, string> = {}): Promise<Response> {
  const requestHeaders = new Headers({ 'content-type': 'application/json', ...headers });
  currentHeaders = requestHeaders;
  return POST(
    new Request(`http://localhost:3000/api/exa${path}`, {
      method: 'POST',
      headers: requestHeaders,
      body: JSON.stringify({ query: 'receiver', type: 'deep' }),
    }) as never
  );
}

function legacyGatewayToken(user: Pick<User, 'id' | 'api_token_pepper'>): string {
  return jwt.sign(
    {
      env: process.env.NODE_ENV,
      kiloUserId: user.id,
      apiTokenPepper: user.api_token_pepper,
      version: KILO_TOKEN_VERSION,
      aud: KILO_GATEWAY_AUDIENCE,
    },
    getEnvVariable('NEXTAUTH_SECRET'),
    { algorithm: 'HS256', expiresIn: 3600 }
  );
}

function dualAudienceLegacyToken(user: Pick<User, 'id' | 'api_token_pepper'>): string {
  return jwt.sign(
    {
      env: process.env.NODE_ENV,
      kiloUserId: user.id,
      apiTokenPepper: user.api_token_pepper,
      version: KILO_TOKEN_VERSION,
      aud: ['kilo-api', KILO_GATEWAY_AUDIENCE],
    },
    getEnvVariable('NEXTAUTH_SECRET'),
    { algorithm: 'HS256', expiresIn: 3600 }
  );
}

function searchToken(
  user: Pick<User, 'id'>,
  claims: Record<string, unknown> = {}
): Promise<string> {
  return fixture.token({
    sub: user.id,
    scope: KILO_API_UTS_SCOPES.exaSearch,
    client_id: 'kilo-mobile',
    sid: 'receiver-session',
    ...claims,
  });
}

async function exhaustFreeAllowance(userId: string): Promise<void> {
  await db.insert(exa_monthly_usage).values({
    kilo_user_id: userId,
    month: sql`date_trunc('month', now())::date`.mapWith(String),
    total_cost_microdollars: FREE_ALLOWANCE_MICRODOLLARS,
    total_charged_microdollars: 0,
    request_count: 1,
    free_allowance_microdollars: FREE_ALLOWANCE_MICRODOLLARS,
  });
}

function expectNoUpstreamOrUsage(): void {
  expect(mockedFetch).not.toHaveBeenCalled();
  expect(afterCallbacks).toHaveLength(0);
}

describe('POST /api/exa with the UTS receiver', () => {
  it('keeps the flag off by default: a UTS search is refused before the provider', async () => {
    const user = await insertTestUser();

    const response = await callRoute('/search', {
      authorization: `Bearer ${await searchToken(user)}`,
    });
    await flushAfterCallbacks();

    expect(response.status).toBe(401);
    expectNoUpstreamOrUsage();
    expect(
      await db.select().from(exa_usage_log).where(eq(exa_usage_log.kilo_user_id, user.id))
    ).toHaveLength(0);
  });

  it('gates only /search: a UTS token on another path is refused even with the flag on', async () => {
    process.env[EXA_FLAG_ENV] = 'true';
    const user = await insertTestUser();

    const response = await callRoute('/contents', {
      authorization: `Bearer ${await searchToken(user)}`,
    });
    await flushAfterCallbacks();

    expect(response.status).toBe(401);
    expectNoUpstreamOrUsage();
    expect(
      await db.select().from(exa_usage_log).where(eq(exa_usage_log.kilo_user_id, user.id))
    ).toHaveLength(0);
  });

  it('keeps a dual-audience legacy bearer on /search with the flag on', async () => {
    process.env[EXA_FLAG_ENV] = 'true';
    const user = await insertTestUser({ api_token_pepper: crypto.randomUUID() });

    const response = await callRoute('/search', {
      authorization: `Bearer ${dualAudienceLegacyToken(user)}`,
    });
    await flushAfterCallbacks();

    expect(response.status).toBe(200);
    expect(mockedFetch).toHaveBeenCalledTimes(1);
    expect(
      await db.select().from(exa_usage_log).where(eq(exa_usage_log.kilo_user_id, user.id))
    ).toHaveLength(1);
  });

  it('charges a personal UTS search the same payer as the legacy bearer', async () => {
    process.env[EXA_FLAG_ENV] = 'true';
    const user = await insertTestUser({
      api_token_pepper: crypto.randomUUID(),
      microdollars_used: 0,
    });

    expect(
      (await callRoute('/search', { authorization: `Bearer ${await searchToken(user)}` })).status
    ).toBe(200);
    await flushAfterCallbacks();
    expect(
      (await callRoute('/search', { authorization: `Bearer ${legacyGatewayToken(user)}` })).status
    ).toBe(200);
    await flushAfterCallbacks();

    const rows = await db
      .select()
      .from(exa_usage_log)
      .where(eq(exa_usage_log.kilo_user_id, user.id));
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row).toMatchObject({
        organization_id: null,
        path: '/search',
        cost_microdollars: COST_MICRODOLLARS,
        charged_to_balance: false,
      });
    }

    const [personalCounter] = await db
      .select()
      .from(exa_monthly_usage)
      .where(
        and(eq(exa_monthly_usage.kilo_user_id, user.id), isNull(exa_monthly_usage.organization_id))
      );
    expect(personalCounter).toMatchObject({
      total_cost_microdollars: COST_MICRODOLLARS * 2,
      total_charged_microdollars: 0,
      request_count: 2,
    });

    const [charged] = await db
      .select({ microdollars_used: kilocode_users.microdollars_used })
      .from(kilocode_users)
      .where(eq(kilocode_users.id, user.id));
    expect(charged.microdollars_used).toBe(0);
  });

  it('charges a matching-organization UTS search the same payer as the legacy bearer', async () => {
    process.env[EXA_FLAG_ENV] = 'true';
    const user = await insertTestUser({ api_token_pepper: crypto.randomUUID() });
    const organization = await createTestOrganization(
      `exa-receiver-${crypto.randomUUID()}`,
      user.id,
      50_000
    );
    await exhaustFreeAllowance(user.id);
    const organizationHeaders = {
      [ORGANIZATION_ID_HEADER]: organization.id,
    };

    expect(
      (
        await callRoute('/search', {
          ...organizationHeaders,
          authorization: `Bearer ${await searchToken(user, { org: organization.id })}`,
        })
      ).status
    ).toBe(200);
    await flushAfterCallbacks();
    expect(
      (
        await callRoute('/search', {
          ...organizationHeaders,
          authorization: `Bearer ${legacyGatewayToken(user)}`,
        })
      ).status
    ).toBe(200);
    await flushAfterCallbacks();

    const rows = await db
      .select()
      .from(exa_usage_log)
      .where(eq(exa_usage_log.kilo_user_id, user.id));
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row).toMatchObject({
        organization_id: organization.id,
        cost_microdollars: COST_MICRODOLLARS,
        charged_to_balance: true,
      });
    }

    const [organizationCounter] = await db
      .select()
      .from(exa_monthly_usage)
      .where(eq(exa_monthly_usage.organization_id, organization.id));
    expect(organizationCounter).toMatchObject({
      total_cost_microdollars: COST_MICRODOLLARS * 2,
      total_charged_microdollars: COST_MICRODOLLARS * 2,
      request_count: 2,
    });

    const [chargedOrganization] = await db
      .select({ microdollars_used: organizations.microdollars_used })
      .from(organizations)
      .where(eq(organizations.id, organization.id));
    expect(chargedOrganization.microdollars_used).toBe(COST_MICRODOLLARS * 2);

    const [personal] = await db
      .select({ microdollars_used: kilocode_users.microdollars_used })
      .from(kilocode_users)
      .where(eq(kilocode_users.id, user.id));
    expect(personal.microdollars_used).toBe(0);
  });

  it.each([
    ['a token without a session', () => ({ sid: undefined })],
    ['a token for a client the scope does not list', () => ({ client_id: 'kilo-cli' })],
    ['a token for another scope', () => ({ scope: KILO_API_UTS_SCOPES.profileRead })],
    ['an organization token without its matching header', () => ({ org: crypto.randomUUID() })],
  ])('refuses %s before the provider and records nothing', async (_label, claims) => {
    process.env[EXA_FLAG_ENV] = 'true';
    const user = await insertTestUser();

    const response = await callRoute('/search', {
      authorization: `Bearer ${await searchToken(user, claims())}`,
    });
    await flushAfterCallbacks();

    expect(response.status).toBeGreaterThanOrEqual(401);
    expect(response.status).toBeLessThan(500);
    expectNoUpstreamOrUsage();
    expect(
      await db.select().from(exa_usage_log).where(eq(exa_usage_log.kilo_user_id, user.id))
    ).toHaveLength(0);
  });
});
