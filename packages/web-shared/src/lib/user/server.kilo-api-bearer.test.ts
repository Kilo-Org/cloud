const mockHeaders = jest.fn<Promise<Headers>, []>();
const mockGetServerSession = jest.fn();
const mockVerifierState = jest.fn();
const mockPrewarm = jest.fn();
const mockReadBrowserSession = jest.fn();
const mockBrowserSessionSetup = jest.fn();
/** Returns the error the next account read throws, or undefined to read the account. */
const mockFindUserByIdFailure = jest.fn<unknown, []>();

jest.mock('next/headers', () => ({
  headers: () => mockHeaders(),
  cookies: jest.fn(),
}));

jest.mock('next-auth', () => ({
  __esModule: true,
  ...jest.requireActual('next-auth'),
  getServerSession: (...args: unknown[]) => mockGetServerSession(...args),
}));

// The verifier is real; only its transport is local: a key set and a revocation feed this test
// signs with its own Ed25519 keys, served through the library's own ports.
jest.mock('@kilocode/web-shared/lib/user/kilo-api-uts-transport', () => ({
  ...jest.requireActual<Record<string, unknown>>(
    '@kilocode/web-shared/lib/user/kilo-api-uts-transport'
  ),
  kiloApiUserVerifier: () => mockVerifierState(),
}));

// Reached only by the tests that set `UTS_BROWSER_SESSIONS` and send its cookie.
jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session', () => ({
  ...jest.requireActual<Record<string, unknown>>(
    '@kilocode/web-shared/lib/uts-bff/browser-session'
  ),
  browserSessionSetup: () => mockBrowserSessionSetup(),
  readBrowserSession: (...args: unknown[]) => mockReadBrowserSession(...args),
}));

// Passes through to the real read unless a test injects a database failure.
jest.mock('@kilocode/web-shared/lib/user/find-user-by-id', () => {
  const actual = jest.requireActual<{
    findUserById: (...args: unknown[]) => Promise<unknown>;
  }>('@kilocode/web-shared/lib/user/find-user-by-id');
  return {
    ...actual,
    findUserById: (...args: unknown[]) => {
      const failure = mockFindUserByIdFailure();
      return failure === undefined ? actual.findUserById(...args) : Promise.reject(failure);
    },
  };
});

import { afterEach, beforeAll, beforeEach, describe, expect, test } from '@jest/globals';
import { DrizzleQueryError } from 'drizzle-orm';
import jwt from 'jsonwebtoken';
import { createPatString, type PatRecord } from '@kilocode/verify';
import { audienceOfScope } from '@kilocode/uts-contracts';
import { getUserFromAuth, type RequiredPermissions } from './server';
import {
  KILO_API_BEARER_ACCEPT_ENV,
  KILO_API_UTS_MIXED_SCOPES,
  KILO_API_UTS_SCOPES,
} from './kilo-api-bearer';
import {
  createKiloApiUserVerifier,
  type KiloApiUserVerifier,
} from '@kilocode/web-shared/lib/user/kilo-api-uts-transport';
import type { User } from '@kilocode/db/schema';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import {
  UTS_FIXTURE_ISSUER,
  UTS_FIXTURE_RESOURCE,
  createUtsFixture,
  emptyRevocationList,
  fixturePatLookup,
  newFixturePat,
  type UtsFixture,
  type UtsFixtureFeed,
} from '@kilocode/web-shared/tests/helpers/uts-fixture.helper';
import { signTestApiToken } from '@kilocode/web-shared/tests/helpers/api-token.helper';
import {
  KILO_TOKEN_MAX_LIFETIME_SECONDS,
  KILO_TOKEN_VERSION,
} from '@kilocode/worker-utils/kilo-token';
import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
import { ORGANIZATION_ID_HEADER } from '@kilocode/web-shared/lib/constants';
import { browserSessionCookieNames } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';

const UTS_ISSUER = UTS_FIXTURE_ISSUER;
const APP_ORIGIN = UTS_FIXTURE_RESOURCE;
const PROFILE_READ = KILO_API_UTS_SCOPES.profileRead;
/** Registered for `kilo-api`, but no opted-in route accepts it. */
const OTHER_READ = 'kilo-api:other.read';
const CREDITS_REDEEM = KILO_API_UTS_SCOPES.creditsRedeem;
/** The delegated scope is not accepted on the first-party route under test. */
const MCP_READ = 'kilo-api:mcp.read';
const ROUTE: RequiredPermissions = { adminOnly: false, uts: { scope: PROFILE_READ } };
const RESOURCE_METADATA = `resource_metadata="${APP_ORIGIN}/.well-known/oauth-protected-resource"`;

/** The parts of an auth result an organization refusal is read from. */
type RefusalView = {
  user: unknown;
  utsRefusal?: unknown;
  authFailedResponse: Response | null;
};

let verifier: KiloApiUserVerifier;

let fixture: UtsFixture;
let feed: UtsFixtureFeed;

beforeAll(async () => {
  // The owner registry keeps the session-bound scopes out of a long-lived credential:
  // `kilo-api:credits.redeem` needs a session and `kilo-api:mcp.read` is delegated only.
  fixture = await createUtsFixture(
    [PROFILE_READ, OTHER_READ, CREDITS_REDEEM, MCP_READ],
    undefined,
    [CREDITS_REDEEM, MCP_READ]
  );
});

function utsToken(claims: Record<string, unknown> = {}): Promise<string> {
  return fixture.token(claims);
}

function bearer(token: string, extra: Record<string, string> = {}): void {
  mockHeaders.mockResolvedValue(new Headers({ authorization: `Bearer ${token}`, ...extra }));
}

/** A bearer whose request also carries the address the platform's edge set, as a PAT needs one. */
function addressedBearer(token: string, clientAddress: string | null = '203.0.113.7'): void {
  bearer(token, clientAddress === null ? {} : { 'x-real-ip': clientAddress });
}

/** The live PATs this test's lookup answers for, by hash, and the hashes it was asked for. */
let pats: Map<string, PatRecord>;
let looked: string[];

/** Rebuilds the verifier and its mocked state after a test changes the feed's lookup. */
function reloadVerifier(): void {
  verifier = createKiloApiUserVerifier(fixture.transport(feed));
  mockVerifierState.mockReset();
  mockVerifierState.mockReturnValue({
    status: 'ready',
    verifier,
    issuer: UTS_ISSUER,
    resource: APP_ORIGIN,
    prewarmFeedToken: mockPrewarm,
  });
}

/**
 * A PAT the fixture's lookup answers for, with the record the mint Worker holds: its hash, one
 * audience and one scope, and no session. The binding answers `not_found` for everything else.
 */
async function issuedPat(
  record: Partial<Pick<PatRecord, 'scope' | 'org' | 'subject' | 'expiresAt'>> = {}
): Promise<{ pat: string; record: PatRecord }> {
  const scope = record.scope ?? PROFILE_READ;
  const held: PatRecord = {
    patId: crypto.randomUUID(),
    subject: record.subject ?? crypto.randomUUID(),
    audience: audienceOfScope(scope),
    scope,
    org: record.org ?? null,
    expiresAt: record.expiresAt ?? Math.floor(Date.now() / 1000) + 86_400,
  };
  const { pat, hash } = await newFixturePat();
  pats.set(hash, held);
  feed.patLookup = fixturePatLookup(pats, looked);
  reloadVerifier();
  return { pat, record: held };
}

/** A 30-day user API token in the shape `generateApiToken` issues. */
function legacyToken(user: Pick<User, 'id' | 'api_token_pepper'>): string {
  return signTestApiToken(user, undefined, { expiresIn: KILO_TOKEN_MAX_LIFETIME_SECONDS });
}

const originalMode = process.env[KILO_API_BEARER_ACCEPT_ENV];

function setMode(mode: string | undefined): void {
  if (mode === undefined) delete process.env[KILO_API_BEARER_ACCEPT_ENV];
  else process.env[KILO_API_BEARER_ACCEPT_ENV] = mode;
}

const originalBrowserSessions = process.env.UTS_BROWSER_SESSIONS;

beforeEach(() => {
  // The NextAuth session cases here run where `UTS_BROWSER_SESSIONS` does not select UTS; a case
  // that selects UTS sets the switch itself.
  delete process.env.UTS_BROWSER_SESSIONS;
  mockHeaders.mockReset();
  mockGetServerSession.mockReset();
  feed = { list: emptyRevocationList(), available: true };
  pats = new Map();
  looked = [];
  mockPrewarm.mockReset();
  mockReadBrowserSession.mockReset();
  mockBrowserSessionSetup.mockReset();
  mockBrowserSessionSetup.mockReturnValue({});
  mockFindUserByIdFailure.mockReset();
  // A new verifier per test: a cold instance with its own key-set and feed copy.
  reloadVerifier();
});

afterEach(() => {
  setMode(originalMode);
  if (originalBrowserSessions === undefined) delete process.env.UTS_BROWSER_SESSIONS;
  else process.env.UTS_BROWSER_SESSIONS = originalBrowserSessions;
});

describe('kilo-api bearer acceptance: legacy-only (default)', () => {
  beforeEach(() => setMode(undefined));

  test('a legacy token authenticates as before', async () => {
    const user = await insertTestUser({ api_token_pepper: crypto.randomUUID() });
    bearer(legacyToken(user));

    const result = await getUserFromAuth(ROUTE);

    expect(result.user?.id).toBe(user.id);
    expect(result.credential).toBe('human_bearer');
  });

  test('a UTS token is refused without reaching the UTS verifier', async () => {
    const user = await insertTestUser();
    bearer(await utsToken({ sub: user.id }));

    const result = await getUserFromAuth(ROUTE);

    expect(result.user).toBeNull();
    expect(result.authFailedResponse?.status).toBe(401);
    expect(result.credentialsRejected).toBe(true);
    expect(mockVerifierState).not.toHaveBeenCalled();
  });
});

describe('kilo-api bearer acceptance: legacy-and-uts-additive', () => {
  test.each<{ name: string; route: RequiredPermissions }>([
    { name: 'opted-in route', route: ROUTE },
    { name: 'mixed scopes', route: { adminOnly: false, uts: KILO_API_UTS_MIXED_SCOPES } },
    { name: 'non-opted-in route', route: { adminOnly: false } },
  ])('preserves legacy authentication on $name', async ({ route }) => {
    const user = await insertTestUser({ api_token_pepper: crypto.randomUUID() });
    for (const claims of [
      { label: 'no audience', value: {} },
      { label: 'the kilo-api audience', value: { aud: 'kilo-api' } },
      { label: 'a one-element array', value: { aud: ['kilo-api'] } },
      { label: 'two audiences', value: { aud: ['kilo-api', 'kilo-gateway'] } },
    ]) {
      bearer(legacyTokenWithClaims(user, claims.value));
      setMode('legacy-only');
      const legacy = await getUserFromAuth(route);
      expect({ label: claims.label, user: legacy.user?.id }).toEqual({
        label: claims.label,
        user: user.id,
      });

      setMode('legacy-and-uts-additive');
      expect(await getUserFromAuth(route)).toEqual(legacy);
    }
    expect(mockVerifierState).not.toHaveBeenCalled();

    bearer(legacyTokenWithClaims(user, { aud: ['kilo-api', 'kilo-gateway'] }));
    setMode('legacy-and-uts');
    const strict = await getUserFromAuth(route);
    expect(strict.utsRefusal).toEqual(route.uts ? { error: 'invalid_token' } : undefined);
  });

  test('accepts a recognized UTS bearer but refuses a malformed one without fallback', async () => {
    setMode('legacy-and-uts-additive');
    const user = await insertTestUser();
    const token = await utsToken({ sub: user.id });
    bearer(token);
    expect(await getUserFromAuth(ROUTE)).toMatchObject({
      user: { id: user.id },
      userBearerFamily: 'uts',
    });

    for (const truncated of [`${token.split('.')[0]}.`, token.split('.')[0]]) {
      bearer(truncated, { cookie: 'next-auth.session-token=fixture' });
      const refused = await getUserFromAuth(ROUTE);
      expect({ truncated, user: refused.user }).toEqual({ truncated, user: null });
      expect(refused.authFailedResponse?.status).toBe(401);
      expect(refused.utsRefusal).toEqual({ error: 'invalid_token' });
      expect(mockGetServerSession).not.toHaveBeenCalled();
    }
  });
});

describe('kilo-api bearer acceptance: legacy-and-uts', () => {
  beforeEach(() => setMode('legacy-and-uts'));

  test('a UTS token with the route scope authenticates its subject', async () => {
    const user = await insertTestUser();
    bearer(await utsToken({ sub: user.id }));

    const result = await getUserFromAuth(ROUTE);

    expect(result.authFailedResponse).toBeNull();
    expect(result.user?.id).toBe(user.id);
    expect(result.organizationId).toBeUndefined();
    expect(result.userBearerFamily).toBe('uts');
  });

  test('a UTS caller carries no Kilo staff permission', async () => {
    const admin = await insertTestUser({
      is_admin: true,
      can_view_sessions: true,
      can_manage_credits: true,
    });
    bearer(await utsToken({ sub: admin.id }));

    const result = await getUserFromAuth(ROUTE);

    expect(result.user?.id).toBe(admin.id);
    expect(result.user).toMatchObject({
      is_admin: false,
      is_super_admin: false,
      can_view_sessions: false,
      can_manage_credits: false,
      can_export_api_request_logs: false,
    });
  });

  test('a UTS refusal is marked so routes send it unchanged', async () => {
    const user = await insertTestUser();
    bearer(await utsToken({ sub: user.id, scope: OTHER_READ }));

    const result = await getUserFromAuth(ROUTE);

    expect(result.utsRefusal).toEqual({ error: 'insufficient_scope', scope: PROFILE_READ });
  });

  test('a session-bound route refuses a token without a session', async () => {
    const user = await insertTestUser();
    const route: RequiredPermissions = {
      adminOnly: false,
      uts: { scope: CREDITS_REDEEM, requiresSession: true },
    };

    bearer(await utsToken({ sub: user.id, scope: CREDITS_REDEEM }));
    const withoutSession = await getUserFromAuth(route);
    bearer(await utsToken({ sub: user.id, scope: CREDITS_REDEEM, sid: 'grant-1' }));
    const withSession = await getUserFromAuth(route);

    expect(withoutSession.authFailedResponse?.status).toBe(401);
    expect(withSession.user?.id).toBe(user.id);
  });

  test('a session revoked in the feed gets 401', async () => {
    const user = await insertTestUser();
    feed.list.revoked_sids.push('grant-revoked');
    bearer(await utsToken({ sub: user.id, sid: 'grant-revoked' }));

    const result = await getUserFromAuth(ROUTE);

    expect(result.authFailedResponse?.status).toBe(401);
  });

  test('a legacy token still authenticates through the legacy path', async () => {
    const user = await insertTestUser({ api_token_pepper: crypto.randomUUID() });
    bearer(legacyToken(user));

    const result = await getUserFromAuth(ROUTE);

    expect(result.user?.id).toBe(user.id);
    expect(result.userBearerFamily).toBeUndefined();
    expect(mockVerifierState).not.toHaveBeenCalled();
  });

  test('a route that did not opt in refuses a UTS token through the legacy path', async () => {
    const user = await insertTestUser();
    bearer(await utsToken({ sub: user.id }));

    const result = await getUserFromAuth({ adminOnly: false });

    expect(result.user).toBeNull();
    expect(result.authFailedResponse?.status).toBe(401);
    expect(result.credentialsRejected).toBe(true);
    expect(mockVerifierState).not.toHaveBeenCalled();
  });

  test.each([
    ['another audience', { aud: 'gateway', scope: 'gateway:models.read' }],
    ['another kilo-api scope', { scope: OTHER_READ }],
    ['an unregistered scope', { scope: 'kilo-api:profile.write' }],
  ])('%s gets 403 insufficient_scope with the route scope', async (_label, claims) => {
    const user = await insertTestUser();
    bearer(await utsToken({ sub: user.id, ...claims }));

    const result = await getUserFromAuth(ROUTE);

    expect(result.user).toBeNull();
    expect(result.credentialsRejected).toBe(true);
    const response = result.authFailedResponse;
    expect(response?.status).toBe(403);
    expect(response?.headers.get('www-authenticate')).toBe(
      `Bearer error="insufficient_scope", scope="${PROFILE_READ}", resource_metadata="${APP_ORIGIN}/.well-known/oauth-protected-resource"`
    );
    expect(await response?.json()).toEqual({
      success: false,
      error: 'insufficient_scope',
      scope: PROFILE_READ,
    });
  });

  test('an expired token gets 401 invalid_token', async () => {
    const user = await insertTestUser();
    const iat = Math.floor(Date.now() / 1000) - 3600;
    bearer(await utsToken({ sub: user.id, iat, exp: iat + 600 }));

    const result = await getUserFromAuth(ROUTE);

    expect(result.authFailedResponse?.status).toBe(401);
    expect(result.authFailedResponse?.headers.get('www-authenticate')).toContain(
      'error="invalid_token"'
    );
    expect(result.credentialsRejected).toBe(true);
  });

  test('a token signed by a key outside the set gets 401', async () => {
    const user = await insertTestUser();
    bearer(await fixture.foreignToken({ sub: user.id }));

    const result = await getUserFromAuth(ROUTE);

    expect(result.user).toBeNull();
    expect(result.authFailedResponse?.status).toBe(401);
  });

  test('a token of another issuer gets 401', async () => {
    const user = await insertTestUser();
    bearer(await utsToken({ sub: user.id, iss: 'https://sts.test' }));

    const result = await getUserFromAuth(ROUTE);

    expect(result.authFailedResponse?.status).toBe(401);
  });

  test('a request needing more than one scope refuses a UTS token with 403', async () => {
    const user = await insertTestUser();
    bearer(await utsToken({ sub: user.id }));

    const result = await getUserFromAuth({ adminOnly: false, uts: KILO_API_UTS_MIXED_SCOPES });

    expect(result.user).toBeNull();
    expect(result.utsRefusal).toEqual({ error: 'insufficient_scope' });
    expect(result.authFailedResponse?.status).toBe(403);
    expect(result.authFailedResponse?.headers.get('www-authenticate')).toBe(
      `Bearer error="insufficient_scope", ${RESOURCE_METADATA}`
    );
    expect(result.authFailedResponse?.headers.get('cache-control')).toBe('no-store');
  });

  describe('delegated actor', () => {
    test.each([
      ['kilo-mcp in one hop', { sub: 'kilo-mcp' }],
      ['another actor', { sub: 'kilo-chat' }],
      ['a nested actor', { sub: 'kilo-mcp', act: { sub: 'other' } }],
    ])('a route refuses a token that names %s', async (_label, act) => {
      const user = await insertTestUser();
      bearer(await utsToken({ sub: user.id, act }));

      const result = await getUserFromAuth(ROUTE);

      expect(result.user).toBeNull();
      expect(result.utsRefusal).toEqual({ error: 'insufficient_scope', scope: PROFILE_READ });
      expect(result.authFailedResponse?.status).toBe(403);
      expect(result.authFailedResponse?.headers.get('www-authenticate')).toContain(
        `scope="${PROFILE_READ}"`
      );
    });

    test('a route refuses the delegated MCP scope', async () => {
      const user = await insertTestUser();
      bearer(await utsToken({ sub: user.id, scope: MCP_READ, act: { sub: 'kilo-mcp' } }));

      const result = await getUserFromAuth(ROUTE);

      expect(result.user).toBeNull();
      expect(result.authFailedResponse?.status).toBe(403);
    });
  });

  test('a PAT gets 401 until the authenticated PAT lookup exists', async () => {
    bearer(createPatString());

    const result = await getUserFromAuth(ROUTE);

    expect(result.authFailedResponse?.status).toBe(401);
    expect(result.credentialsRejected).toBe(true);
  });

  test('a subject revoked in the feed gets 401', async () => {
    const user = await insertTestUser();
    const token = await utsToken({ sub: user.id });
    feed.list.revoked_before[user.id] = Math.floor(Date.now() / 1000) + 1;
    bearer(token);

    const result = await getUserFromAuth(ROUTE);

    expect(result.user).toBeNull();
    expect(result.authFailedResponse?.status).toBe(401);
  });

  test('an unreachable feed answers 503 with Retry-After, never anonymous', async () => {
    const user = await insertTestUser();
    feed.available = false;
    bearer(await utsToken({ sub: user.id }), { cookie: 'next-auth.session-token=session' });
    mockGetServerSession.mockResolvedValue({ kiloUserId: user.id, isNewUser: false });

    const result = await getUserFromAuth(ROUTE);

    expect(result.user).toBeNull();
    expect(result.credentialsRejected).toBe(true);
    expect(result.authFailedResponse?.status).toBe(503);
    expect(Number(result.authFailedResponse?.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(mockGetServerSession).not.toHaveBeenCalled();
  });

  test('an unconfigured verifier answers 503 with Retry-After', async () => {
    mockVerifierState.mockReturnValue({ status: 'unconfigured', reason: 'test' });
    const user = await insertTestUser();
    bearer(await utsToken({ sub: user.id }));

    const result = await getUserFromAuth(ROUTE);

    expect(result.authFailedResponse?.status).toBe(503);
    expect(result.authFailedResponse?.headers.get('retry-after')).toBe('60');
    expect(result.credentialsRejected).toBe(true);
  });

  test('a subject without an app account gets 401', async () => {
    bearer(await utsToken({ sub: `missing-${crypto.randomUUID()}` }));

    const result = await getUserFromAuth(ROUTE);

    expect(result.authFailedResponse?.status).toBe(401);
  });

  test('a blocked account gets the R1 refusal', async () => {
    const user = await insertTestUser({ blocked_reason: 'test block' });
    bearer(await utsToken({ sub: user.id }));

    const result = await getUserFromAuth(ROUTE);

    expect(result.authFailedResponse?.status).toBe(403);
    expect(result.refusalReason).toBe('account_blocked');
  });

  describe('organization context', () => {
    const orgRoute = (organizationId: string): RequiredPermissions => ({
      adminOnly: false,
      uts: { scope: PROFILE_READ, organizationId },
    });

    async function member(): Promise<{ user: User; organizationId: string }> {
      const user = await insertTestUser();
      const organization = await createTestOrganization(`uts-${crypto.randomUUID()}`, user.id, 0);
      return { user, organizationId: organization.id };
    }

    async function expectOrgMismatch(result: RefusalView): Promise<void> {
      expect(result.user).toBeNull();
      expect(result.utsRefusal).toEqual({ error: 'org_mismatch' });
      expect(result.authFailedResponse?.status).toBe(403);
      expect(result.authFailedResponse?.headers.get('cache-control')).toBe('no-store');
      expect(await result.authFailedResponse?.json()).toEqual({
        success: false,
        error: 'org_mismatch',
      });
    }

    test('an org-bound token is refused on a personal route without a header', async () => {
      const { user, organizationId } = await member();
      bearer(await utsToken({ sub: user.id, org: organizationId }));

      await expectOrgMismatch(await getUserFromAuth(ROUTE));
    });

    test('an org-bound token is refused on a personal route with a matching header', async () => {
      const { user, organizationId } = await member();
      bearer(await utsToken({ sub: user.id, org: organizationId }), {
        [ORGANIZATION_ID_HEADER]: organizationId,
      });

      await expectOrgMismatch(await getUserFromAuth(ROUTE));
    });

    test('a personal token with an organization header is refused on a personal route', async () => {
      // The caller is a member, so only the header refuses it.
      const { user, organizationId } = await member();
      bearer(await utsToken({ sub: user.id }), { [ORGANIZATION_ID_HEADER]: organizationId });

      await expectOrgMismatch(await getUserFromAuth(ROUTE));
    });

    test.each([
      ['without a header', false],
      ['with a matching header', true],
    ])('an org route admits the token bound to it %s', async (_label, withHeader) => {
      const { user, organizationId } = await member();
      bearer(
        await utsToken({ sub: user.id, org: organizationId }),
        withHeader ? { [ORGANIZATION_ID_HEADER]: organizationId } : {}
      );

      const result = await getUserFromAuth(orgRoute(organizationId));

      expect(result.user?.id).toBe(user.id);
      expect(result.organizationId).toBe(organizationId);
    });

    test('a header naming another organization than the token and route is refused', async () => {
      const { user, organizationId } = await member();
      const other = await member();
      bearer(await utsToken({ sub: user.id, org: organizationId }), {
        [ORGANIZATION_ID_HEADER]: other.organizationId,
      });

      await expectOrgMismatch(await getUserFromAuth(orgRoute(organizationId)));
    });

    test('a route organization other than the token organization gets 403', async () => {
      const { user, organizationId } = await member();
      bearer(await utsToken({ sub: user.id, org: organizationId }));

      const result = await getUserFromAuth(orgRoute(crypto.randomUUID()));

      expect(result.user).toBeNull();
      expect(result.authFailedResponse?.status).toBe(403);
    });

    test('a personal token is refused on an org route', async () => {
      const { user, organizationId } = await member();
      bearer(await utsToken({ sub: user.id }));

      const result = await getUserFromAuth(orgRoute(organizationId));

      expect(result.user).toBeNull();
      expect(result.authFailedResponse?.status).toBe(403);
    });

    describe('organization ids in another spelling', () => {
      /** The same UUID with its first half uppercased: neither the canonical nor the upper form. */
      const mixedCase = (id: string) => id.slice(0, 18).toUpperCase() + id.slice(18);

      test('the same organization in another case on the route and header is admitted', async () => {
        const { user, organizationId } = await member();
        // UTS signs the canonical (lowercase) spelling.
        bearer(await utsToken({ sub: user.id, org: organizationId }), {
          [ORGANIZATION_ID_HEADER]: mixedCase(organizationId),
        });

        const result = await getUserFromAuth(orgRoute(organizationId.toUpperCase()));

        expect(result.user?.id).toBe(user.id);
        expect(result.organizationId).toBe(organizationId);
        expect(result.utsRefusal).toBeUndefined();
      });

      test('a header naming another organization in any case is refused', async () => {
        const { user, organizationId } = await member();
        const other = await member();
        bearer(await utsToken({ sub: user.id, org: organizationId }), {
          [ORGANIZATION_ID_HEADER]: other.organizationId.toUpperCase(),
        });

        await expectOrgMismatch(await getUserFromAuth(orgRoute(organizationId.toUpperCase())));
      });

      test('a route naming another organization in another case is refused', async () => {
        const { user, organizationId } = await member();
        const other = await member();
        bearer(await utsToken({ sub: user.id, org: organizationId }));

        const result = await getUserFromAuth(orgRoute(other.organizationId.toUpperCase()));

        expect(result.user).toBeNull();
        expect(result.utsRefusal).toEqual({ error: 'org_mismatch' });
        expect(result.authFailedResponse?.status).toBe(403);
      });

      test('a personal token stays refused on an org route in another case', async () => {
        const { user, organizationId } = await member();
        bearer(await utsToken({ sub: user.id }));

        const result = await getUserFromAuth(orgRoute(organizationId.toUpperCase()));

        expect(result.user).toBeNull();
        expect(result.authFailedResponse?.status).toBe(403);
      });

      test('a malformed route organization is refused', async () => {
        const { user, organizationId } = await member();
        bearer(await utsToken({ sub: user.id, org: organizationId }));

        const result = await getUserFromAuth(orgRoute(`${organizationId}x`));

        expect(result.user).toBeNull();
        expect(result.authFailedResponse?.status).toBe(403);
      });

      test('a personal route still refuses an organization header in another case', async () => {
        const { user, organizationId } = await member();
        bearer(await utsToken({ sub: user.id }), {
          [ORGANIZATION_ID_HEADER]: organizationId.toUpperCase(),
        });

        await expectOrgMismatch(await getUserFromAuth(ROUTE));
      });
    });

    test('an organization mismatch is refused before the account is read', async () => {
      // No such user: a 401 would mean the account was read first.
      bearer(await utsToken({ sub: crypto.randomUUID(), org: crypto.randomUUID() }));

      await expectOrgMismatch(await getUserFromAuth(ROUTE));
    });

    test('membership is still checked for the route organization', async () => {
      const user = await insertTestUser();
      const owner = await insertTestUser();
      const organization = await createTestOrganization(`uts-${crypto.randomUUID()}`, owner.id, 0);
      bearer(await utsToken({ sub: user.id, org: organization.id }));

      const result = await getUserFromAuth(orgRoute(organization.id));

      expect(result.user).toBeNull();
      expect(result.authFailedResponse?.status).toBe(403);
      expect(result.authorizationRefused).toBe(true);
      expect(result.utsRefusal).toEqual({ error: 'access_denied' });
    });

    test('a legacy token keeps selecting its organization with the header', async () => {
      const user = await insertTestUser({ api_token_pepper: crypto.randomUUID() });
      const organization = await createTestOrganization(`uts-${crypto.randomUUID()}`, user.id, 0);
      bearer(legacyToken(user), { [ORGANIZATION_ID_HEADER]: organization.id });

      const result = await getUserFromAuth(ROUTE);

      expect(result.user?.id).toBe(user.id);
      expect(result.organizationId).toBe(organization.id);
    });
  });

  test('a token of another environment gets 401', async () => {
    const user = await insertTestUser();
    bearer(await utsToken({ sub: user.id, env: 'production' }));

    const result = await getUserFromAuth(ROUTE);

    expect(result.authFailedResponse?.status).toBe(401);
    expect(result.utsRefusal).toEqual({ error: 'invalid_token' });
  });

  test('an Authorization header over 8 KB gets 401', async () => {
    const user = await insertTestUser();
    bearer(await utsToken({ sub: user.id, padding: 'x'.repeat(9_000) }));

    const result = await getUserFromAuth(ROUTE);

    expect(result.user).toBeNull();
    expect(result.authFailedResponse?.status).toBe(401);
  });

  test('a browser session on an opted-in route reads the session as before', async () => {
    const user = await insertTestUser({ web_session_pepper: 'current-web-session-pepper' });
    mockHeaders.mockResolvedValue(new Headers({ Cookie: 'next-auth.session-token=session' }));
    mockGetServerSession.mockResolvedValue({
      kiloUserId: user.id,
      webSessionPepper: 'current-web-session-pepper',
      isNewUser: false,
    });

    const result = await getUserFromAuth(ROUTE);

    expect(result.user?.id).toBe(user.id);
    expect(result.credential).toBe('session');
    expect(mockVerifierState).not.toHaveBeenCalled();
  });

  test('an admin route cannot opt in', async () => {
    bearer(await utsToken({ sub: 'any' }));

    await expect(
      getUserFromAuth({ adminOnly: true, uts: { scope: PROFILE_READ } })
    ).rejects.toThrow('an admin route cannot accept UTS tokens');
  });
});

describe('kilo-api bearer acceptance: uts-only', () => {
  beforeEach(() => setMode('uts-only'));

  test('a legacy token gets a typed 401 and never falls back', async () => {
    const user = await insertTestUser({ api_token_pepper: crypto.randomUUID() });
    bearer(legacyToken(user));

    const result = await getUserFromAuth(ROUTE);

    expect(result.user).toBeNull();
    expect(result.utsRefusal).toEqual({ error: 'invalid_token' });
    expect(result.credentialsRejected).toBe(true);
    expect(result.authFailedResponse?.status).toBe(401);
    expect(result.authFailedResponse?.headers.get('www-authenticate')).toBe(
      `Bearer error="invalid_token", ${RESOURCE_METADATA}`
    );
  });

  test('a UTS token authenticates', async () => {
    const user = await insertTestUser();
    bearer(await utsToken({ sub: user.id }));

    expect((await getUserFromAuth(ROUTE)).user?.id).toBe(user.id);
  });
});

describe('kilo-api bearer acceptance: disabled and misconfigured', () => {
  test('disabled refuses both families with a typed 401 and no metadata', async () => {
    setMode('disabled');
    const user = await insertTestUser({ api_token_pepper: crypto.randomUUID() });

    bearer(legacyToken(user));
    const legacy = await getUserFromAuth(ROUTE);
    bearer(await utsToken({ sub: user.id }));
    const uts = await getUserFromAuth(ROUTE);

    for (const result of [legacy, uts]) {
      expect(result.user).toBeNull();
      expect(result.utsRefusal).toEqual({ error: 'invalid_token' });
      expect(result.authFailedResponse?.status).toBe(401);
      expect(result.authFailedResponse?.headers.get('www-authenticate')).toBe(
        'Bearer error="invalid_token"'
      );
      expect(result.authFailedResponse?.headers.get('cache-control')).toBe('no-store');
    }
    expect(mockVerifierState).not.toHaveBeenCalled();
  });

  test('a mode outside the closed set answers 500 and admits nothing', async () => {
    setMode('legacy-and-uts ');
    const user = await insertTestUser({ api_token_pepper: crypto.randomUUID() });
    bearer(legacyToken(user));

    const result = await getUserFromAuth(ROUTE);

    expect(result.user).toBeNull();
    expect(result.authFailedResponse?.status).toBe(500);
    expect(result.credentialsRejected).toBe(true);
    expect(result.utsRefusal).toEqual({ error: 'server_error' });
  });

  test('a mode outside the closed set leaves routes that did not opt in unchanged', async () => {
    setMode('both');
    const user = await insertTestUser({ api_token_pepper: crypto.randomUUID() });
    bearer(legacyToken(user));

    expect((await getUserFromAuth({ adminOnly: false })).user?.id).toBe(user.id);
  });
});

describe('requests needing more than one scope, per mode', () => {
  const MIXED: RequiredPermissions = { adminOnly: false, uts: KILO_API_UTS_MIXED_SCOPES };

  test.each([undefined, 'legacy-only', 'legacy-and-uts'])(
    'mode %p admits a legacy bearer as before',
    async mode => {
      setMode(mode);
      const user = await insertTestUser({ api_token_pepper: crypto.randomUUID() });
      bearer(legacyToken(user));

      const result = await getUserFromAuth(MIXED);

      expect(result.user?.id).toBe(user.id);
      expect(result.utsRefusal).toBeUndefined();
    }
  );

  test.each(['uts-only', 'disabled'])('%s refuses a legacy bearer with a typed 401', async mode => {
    setMode(mode);
    const user = await insertTestUser({ api_token_pepper: crypto.randomUUID() });
    bearer(legacyToken(user));

    const result = await getUserFromAuth(MIXED);

    expect(result.user).toBeNull();
    expect(result.utsRefusal).toEqual({ error: 'invalid_token' });
    expect(result.authFailedResponse?.status).toBe(401);
    expect(result.authFailedResponse?.headers.get('cache-control')).toBe('no-store');
    expect(result.authFailedResponse?.headers.get('www-authenticate')).toMatch(
      /^Bearer error="invalid_token"/
    );
  });

  test.each(['legacy-and-uts', 'uts-only'])('%s refuses a UTS token with 403', async mode => {
    setMode(mode);
    const user = await insertTestUser();
    bearer(await utsToken({ sub: user.id }));

    const result = await getUserFromAuth(MIXED);

    expect(result.utsRefusal).toEqual({ error: 'insufficient_scope' });
    expect(result.authFailedResponse?.status).toBe(403);
  });

  test.each(['disabled', 'legacy-only', 'legacy-and-uts', 'uts-only'])(
    'mode %s leaves a route that did not opt in on the legacy bearer',
    async mode => {
      setMode(mode);
      const user = await insertTestUser({ api_token_pepper: crypto.randomUUID() });
      bearer(legacyToken(user));

      expect((await getUserFromAuth({ adminOnly: false })).user?.id).toBe(user.id);
    }
  );
});

describe('a verified UTS token whose account is refused', () => {
  beforeEach(() => setMode('legacy-and-uts'));

  test('a missing account gets a typed 401 with the token challenge', async () => {
    bearer(await utsToken({ sub: crypto.randomUUID() }));

    const result = await getUserFromAuth(ROUTE);

    expect(result.user).toBeNull();
    expect(result.utsRefusal).toEqual({ error: 'invalid_token' });
    expect(result.authFailedResponse?.status).toBe(401);
    expect(result.authFailedResponse?.headers.get('cache-control')).toBe('no-store');
    expect(result.authFailedResponse?.headers.get('www-authenticate')).toBe(
      `Bearer error="invalid_token", ${RESOURCE_METADATA}`
    );
  });

  test('a blocked account keeps its R1 refusal, typed and not cached', async () => {
    const user = await insertTestUser({ blocked_reason: 'test block' });
    bearer(await utsToken({ sub: user.id }));

    const result = await getUserFromAuth(ROUTE);

    expect(result.utsRefusal).toEqual({ error: 'access_denied' });
    expect(result.refusalReason).toBe('account_blocked');
    expect(result.authFailedResponse?.status).toBe(403);
    expect(result.authFailedResponse?.headers.get('cache-control')).toBe('no-store');
    expect(result.authFailedResponse?.headers.get('www-authenticate')).toBeNull();
  });
});

/** A legacy token as `generateApiToken` issues it, with extra claims such as `aud`. */
function legacyTokenWithClaims(
  user: Pick<User, 'id' | 'api_token_pepper'>,
  claims: Record<string, unknown>
): string {
  return jwt.sign(
    {
      env: process.env.NODE_ENV,
      kiloUserId: user.id,
      apiTokenPepper: user.api_token_pepper,
      version: KILO_TOKEN_VERSION,
      ...claims,
    },
    getEnvVariable('NEXTAUTH_SECRET'),
    { algorithm: 'HS256', expiresIn: 3600 }
  );
}

type CapturedLogs = { text: () => string; restore: () => void };

/** Captures everything the code under test logs, to check what a log line carries. */
function captureLogs(): CapturedLogs {
  const spies = [
    jest.spyOn(console, 'warn'),
    jest.spyOn(console, 'error'),
    jest.spyOn(console, 'log'),
  ].map(spy => spy.mockImplementation(() => {}));
  return {
    text: () =>
      spies
        .flatMap(spy => spy.mock.calls.flat())
        .map(String)
        .join('\n'),
    restore: () => spies.forEach(spy => spy.mockRestore()),
  };
}

describe('a legacy bearer on an opted-in route under legacy-and-uts (design 9.1)', () => {
  const MIXED: RequiredPermissions = { adminOnly: false, uts: KILO_API_UTS_MIXED_SCOPES };
  const orgRoute = (organizationId: string): RequiredPermissions => ({
    adminOnly: false,
    uts: { scope: PROFILE_READ, organizationId },
  });

  beforeEach(() => setMode('legacy-and-uts'));

  const legacyUser = () => insertTestUser({ api_token_pepper: crypto.randomUUID() });

  describe('audience', () => {
    test.each([
      ['no audience', undefined],
      ['the kilo-api audience', 'kilo-api'],
      ['a one-element kilo-api array', ['kilo-api']],
    ])('admits %s', async (_label, aud) => {
      const user = await legacyUser();
      for (const route of [ROUTE, MIXED]) {
        bearer(legacyTokenWithClaims(user, aud === undefined ? {} : { aud }));

        const result = await getUserFromAuth(route);

        expect(result.user?.id).toBe(user.id);
        expect(result.userBearerFamily).toBeUndefined();
      }
    });

    test('refuses a multi-audience token with a typed 401, a request needing more than one scope included', async () => {
      const user = await legacyUser();
      for (const route of [ROUTE, MIXED]) {
        bearer(legacyTokenWithClaims(user, { aud: ['kilo-api', 'kilo-gateway'] }));

        const result = await getUserFromAuth(route);

        expect(result.user).toBeNull();
        expect(result.utsRefusal).toEqual({ error: 'invalid_token' });
        expect(result.credentialsRejected).toBe(true);
        const response = result.authFailedResponse;
        expect(response?.status).toBe(401);
        expect(response?.headers.get('cache-control')).toBe('no-store');
        expect(response?.headers.get('www-authenticate')).toBe('Bearer error="invalid_token"');
        expect(await response?.json()).toEqual({ success: false, error: 'invalid_token' });
      }
      expect(mockVerifierState).not.toHaveBeenCalled();
    });

    test.each<[string, string | undefined, RequiredPermissions]>([
      ['the default mode', undefined, ROUTE],
      ['legacy-only', 'legacy-only', ROUTE],
      ['a route that did not opt in', 'legacy-and-uts', { adminOnly: false }],
    ])('%s still admits a multi-audience token as before', async (_label, mode, route) => {
      setMode(mode);
      const user = await legacyUser();
      bearer(legacyTokenWithClaims(user, { aud: ['kilo-api', 'kilo-gateway'] }));

      expect((await getUserFromAuth(route)).user?.id).toBe(user.id);
    });

    test.each<[string, string | undefined, RequiredPermissions]>([
      ['the default mode', undefined, ROUTE],
      ['legacy-only', 'legacy-only', ROUTE],
      ['a route that did not opt in', 'legacy-and-uts', { adminOnly: false }],
      ['an opted-in route', 'legacy-and-uts', ROUTE],
      ['a request needing more than one scope', 'legacy-and-uts', MIXED],
    ])(
      '%s keeps the untyped legacy 401 for an audience the policy refuses',
      async (_label, mode, route) => {
        setMode(mode);
        const user = await legacyUser();
        for (const aud of ['kilo-gateway', ['kilo-api', 'kilo-api']]) {
          bearer(legacyTokenWithClaims(user, { aud }));

          const result = await getUserFromAuth(route);

          expect(result.user).toBeNull();
          expect(result.authFailedResponse?.status).toBe(401);
          expect(result.credentialsRejected).toBe(true);
          expect(result.utsRefusal).toBeUndefined();
          expect(result.authFailedResponse?.headers.get('www-authenticate')).toBeNull();
          expect(await result.authFailedResponse?.json()).toEqual({
            success: false,
            error: expect.stringMatching(/^Invalid token \(/),
          });
        }
      }
    );
  });

  describe('signed organization', () => {
    async function memberOfTwo() {
      const user = await legacyUser();
      const bound = await createTestOrganization(`legacy-${crypto.randomUUID()}`, user.id, 0);
      const other = await createTestOrganization(`legacy-${crypto.randomUUID()}`, user.id, 0);
      return { user, bound: bound.id, other: other.id };
    }

    const boundToken = (user: Pick<User, 'id' | 'api_token_pepper'>, organizationId: string) =>
      signTestApiToken(user, { organizationId, organizationRole: 'owner' }, { expiresIn: 900 });

    test('a token bound to one organization keeps its signed organization over a header naming the route organization', async () => {
      const { user, bound, other } = await memberOfTwo();
      bearer(boundToken(user, bound), { [ORGANIZATION_ID_HEADER]: other });

      const result = await getUserFromAuth(orgRoute(other));

      expect(result.user?.id).toBe(user.id);
      expect(result.organizationId).toBe(bound);
      expect(result.utsRefusal).toBeUndefined();
    });

    test.each([undefined, 'legacy-only', 'legacy-and-uts'])(
      'mode %p refuses a token bound to an organization the caller does not belong to',
      async mode => {
        setMode(mode);
        const user = await legacyUser();
        const owner = await insertTestUser();
        const foreign = await createTestOrganization(`legacy-${crypto.randomUUID()}`, owner.id, 0);
        bearer(boundToken(user, foreign.id));

        const result = await getUserFromAuth(orgRoute(foreign.id));

        expect(result.user).toBeNull();
        expect(result.authFailedResponse?.status).toBe(403);
        expect(result.authorizationRefused).toBe(true);
        expect(result.utsRefusal).toBeUndefined();
      }
    );

    test('a UTS token bound to another organization is still refused on the route', async () => {
      const { user, bound, other } = await memberOfTwo();
      bearer(await utsToken({ sub: user.id, org: bound }));

      const result = await getUserFromAuth(orgRoute(other));

      expect(result.user).toBeNull();
      expect(result.utsRefusal).toEqual({ error: 'org_mismatch' });
      expect(result.authFailedResponse?.status).toBe(403);
    });

    test('a token bound to the route organization acts in it', async () => {
      const { user, bound } = await memberOfTwo();
      bearer(boundToken(user, bound));

      const result = await getUserFromAuth(orgRoute(bound));

      expect(result.user?.id).toBe(user.id);
      expect(result.organizationId).toBe(bound);
    });

    test.each([
      ['with a header naming the route organization', true],
      ['without a header', false],
    ])('an unbound token keeps its membership path %s', async (_label, withHeader) => {
      const { user, other } = await memberOfTwo();
      bearer(legacyToken(user), withHeader ? { [ORGANIZATION_ID_HEADER]: other } : {});

      const result = await getUserFromAuth(orgRoute(other));

      expect(result.user?.id).toBe(user.id);
      expect(result.organizationId).toBe(withHeader ? other : undefined);
    });

    test('a route naming no organization, or a request needing more than one scope, binds nothing', async () => {
      const { user, bound } = await memberOfTwo();
      for (const route of [ROUTE, MIXED]) {
        bearer(boundToken(user, bound));

        const result = await getUserFromAuth(route);

        expect(result.user?.id).toBe(user.id);
        expect(result.organizationId).toBe(bound);
      }
    });

    test.each([undefined, 'legacy-only', 'legacy-and-uts'])(
      'mode %p leaves a bound token on another organization route as before',
      async mode => {
        setMode(mode);
        const { user, bound, other } = await memberOfTwo();
        bearer(boundToken(user, bound));

        const result = await getUserFromAuth(orgRoute(other));

        expect(result.user?.id).toBe(user.id);
        expect(result.organizationId).toBe(bound);
      }
    );
  });
});

describe('a database failure while a UTS credential is admitted', () => {
  let logs: CapturedLogs;

  beforeEach(() => {
    setMode('legacy-and-uts');
    logs = captureLogs();
  });

  afterEach(() => {
    logs.restore();
    delete process.env.UTS_BROWSER_SESSIONS;
  });

  /** What Drizzle throws for a failed statement: its message holds the SQL and the parameters. */
  function databaseFailure(subject: string): DrizzleQueryError {
    return new DrizzleQueryError(
      'select "id", "google_user_email" from "kilocode_users" where "id" = $1',
      [subject],
      Object.assign(new Error(`terminating connection for ${subject}`), { code: '57P01' })
    );
  }

  function expectNoFailureDetail(text: string, subject: string): void {
    expect(text).not.toContain(subject);
    expect(text).not.toContain('kilocode_users');
    expect(text).not.toContain('Failed query');
    expect(text).not.toContain('terminating connection');
  }

  test('a UTS bearer gets a typed, retryable, uncached 503 carrying no part of it', async () => {
    const user = await insertTestUser({ web_session_pepper: 'current-web-session-pepper' });
    mockFindUserByIdFailure.mockReturnValue(databaseFailure(user.id));
    bearer(await utsToken({ sub: user.id }), { cookie: 'next-auth.session-token=session' });
    mockGetServerSession.mockResolvedValue({
      kiloUserId: user.id,
      webSessionPepper: 'current-web-session-pepper',
    });

    const result = await getUserFromAuth(ROUTE);

    expect(result.user).toBeNull();
    expect(result.utsRefusal).toEqual({ error: 'temporarily_unavailable' });
    expect(result.credentialsRejected).toBe(true);
    const response = result.authFailedResponse;
    expect(response?.status).toBe(503);
    expect(response?.headers.get('retry-after')).toBe('60');
    expect(response?.headers.get('cache-control')).toBe('no-store');
    const body = (await response?.text()) ?? '';
    expect(JSON.parse(body)).toEqual({ success: false, error: 'temporarily_unavailable' });
    expectNoFailureDetail(body, user.id);
    expect(logs.text()).toMatch(
      /uts account_check_unavailable \[bearer\] \([0-9a-f-]{36}\): database 57P01/
    );
    expectNoFailureDetail(logs.text(), user.id);
    expect(mockGetServerSession).not.toHaveBeenCalled();
  });

  test('a selected UTS browser session gets the retryable 503, and NextAuth never answers', async () => {
    process.env.UTS_BROWSER_SESSIONS = 'on';
    const user = await insertTestUser({ web_session_pepper: 'current-web-session-pepper' });
    mockFindUserByIdFailure.mockReturnValue(databaseFailure(user.id));
    mockReadBrowserSession.mockResolvedValue({
      status: 'active',
      handle: 'handle',
      binding: 'binding',
      session: { subject: user.id },
    });
    mockHeaders.mockResolvedValue(
      new Headers({
        cookie: `${browserSessionCookieNames('development').session}=handle; next-auth.session-token=session`,
      })
    );
    mockGetServerSession.mockResolvedValue({
      kiloUserId: user.id,
      webSessionPepper: 'current-web-session-pepper',
    });

    const result = await getUserFromAuth(ROUTE);

    expect(result.user).toBeNull();
    expect(result.utsBrowserRefusal).toBe(true);
    expect(result.sessionCheckUnavailable).toEqual({ retryAfterSeconds: 60 });
    expect(result.credentialsRejected).toBe(false);
    expect(result.utsRefusal).toBeUndefined();
    const response = result.authFailedResponse;
    expect(response?.status).toBe(503);
    expect(response?.headers.get('retry-after')).toBe('60');
    expect(response?.headers.get('cache-control')).toBe('no-store');
    expectNoFailureDetail((await response?.text()) ?? '', user.id);
    expect(logs.text()).toContain('uts account_check_unavailable [browser_session]');
    expectNoFailureDetail(logs.text(), user.id);
    expect(mockGetServerSession).not.toHaveBeenCalled();
  });

  test('any other failure is not taken for a database failure', async () => {
    const user = await insertTestUser();
    mockFindUserByIdFailure.mockReturnValue(new TypeError('a programming error'));
    bearer(await utsToken({ sub: user.id }));

    await expect(getUserFromAuth(ROUTE)).rejects.toThrow('a programming error');
  });
});

describe('UTS refusal logs keep their fixed reason and name no account', () => {
  let logs: CapturedLogs;

  beforeEach(() => {
    setMode('legacy-and-uts');
    logs = captureLogs();
  });

  afterEach(() => logs.restore());

  test('an organization mismatch', async () => {
    const user = await insertTestUser();
    const organizationId = crypto.randomUUID();
    bearer(await utsToken({ sub: user.id, org: organizationId }));

    expect((await getUserFromAuth(ROUTE)).authFailedResponse?.status).toBe(403);

    expect(logs.text()).toContain('AUTH-FAIL 403 (?): uts org_mismatch');
    expect(logs.text()).not.toContain(user.id);
    expect(logs.text()).not.toContain(organizationId);
  });

  test('an account refused after verification', async () => {
    const user = await insertTestUser({ blocked_reason: 'test block' });
    bearer(await utsToken({ sub: user.id }));

    expect((await getUserFromAuth(ROUTE)).refusalReason).toBe('account_blocked');

    expect(logs.text()).toContain('AUTH-FAIL 403 (?): Access denied (R1)');
    expect(logs.text()).not.toContain(user.id);
  });

  test('a missing account', async () => {
    const subject = `missing-${crypto.randomUUID()}`;
    bearer(await utsToken({ sub: subject }));

    expect((await getUserFromAuth(ROUTE)).authFailedResponse?.status).toBe(401);

    expect(logs.text()).toContain('AUTH-FAIL 401 (?): User not found');
    expect(logs.text()).not.toContain(subject);
  });

  test('a membership the route organization refuses', async () => {
    const user = await insertTestUser();
    const owner = await insertTestUser();
    const organization = await createTestOrganization(`uts-${crypto.randomUUID()}`, owner.id, 0);
    bearer(await utsToken({ sub: user.id, org: organization.id }));

    const result = await getUserFromAuth({
      adminOnly: false,
      uts: { scope: PROFILE_READ, organizationId: organization.id },
    });

    expect(result.utsRefusal).toEqual({ error: 'access_denied' });
    expect(logs.text()).toContain('Access denied (not a member of the organization)');
    expect(logs.text()).not.toContain(user.id);
    expect(logs.text()).not.toContain(organization.id);
  });
});

describe('feed-token prewarm', () => {
  test('an opted-in UTS access token starts it before verification', async () => {
    setMode('legacy-and-uts');
    const user = await insertTestUser();
    const verify = jest.spyOn(verifier, 'verify');
    bearer(await utsToken({ sub: user.id }));

    expect((await getUserFromAuth(ROUTE)).user?.id).toBe(user.id);

    expect(mockPrewarm).toHaveBeenCalledTimes(1);
    expect(mockPrewarm).toHaveBeenCalledWith(expect.any(Function));
    expect(mockPrewarm.mock.invocationCallOrder[0]).toBeLessThan(
      verify.mock.invocationCallOrder[0] ?? 0
    );
  });

  test('a started prewarm grants nothing: verification still refuses', async () => {
    setMode('legacy-and-uts');
    const user = await insertTestUser();
    bearer(await fixture.foreignToken({ sub: user.id }));

    const result = await getUserFromAuth(ROUTE);

    expect(mockPrewarm).toHaveBeenCalledTimes(1);
    expect(result.user).toBeNull();
    expect(result.authFailedResponse?.status).toBe(401);
  });

  const utsFor = (user: User) => utsToken({ sub: user.id });
  test.each<
    [string, string | undefined, (user: User) => Promise<string> | string, RequiredPermissions]
  >([
    ['the default mode', undefined, utsFor, ROUTE],
    ['disabled', 'disabled', utsFor, ROUTE],
    ['a legacy bearer', 'legacy-and-uts', legacyToken, ROUTE],
    ['a PAT', 'legacy-and-uts', () => createPatString(), ROUTE],
    [
      'a delegated token',
      'legacy-and-uts',
      user => utsToken({ sub: user.id, act: { sub: 'kilo-mcp' } }),
      ROUTE,
    ],
    [
      'a request needing more than one scope',
      'legacy-and-uts',
      utsFor,
      { adminOnly: false, uts: KILO_API_UTS_MIXED_SCOPES },
    ],
    ['a route that did not opt in', 'legacy-and-uts', utsFor, { adminOnly: false }],
  ])('%s starts none', async (_label, mode, token, route) => {
    setMode(mode);
    const user = await insertTestUser({ api_token_pepper: crypto.randomUUID() });
    bearer(await token(user));

    await getUserFromAuth(route);

    expect(mockPrewarm).not.toHaveBeenCalled();
  });
});

describe('Authorization presence outranks a browser cookie', () => {
  test.each(['', 'Bearer', 'Basic invalid'])('refuses %j without falling back', async header => {
    setMode('uts-only');
    mockHeaders.mockResolvedValue(
      new Headers({ authorization: header, cookie: 'next-auth.session-token=session' })
    );

    const result = await getUserFromAuth(ROUTE);

    expect(result.utsRefusal).toEqual({ error: 'invalid_token' });
    expect(result.authFailedResponse?.status).toBe(401);
    expect(mockGetServerSession).not.toHaveBeenCalled();
  });
});

describe('an opted-in request without any credential', () => {
  function anonymous(cookie?: string): void {
    mockHeaders.mockResolvedValue(new Headers(cookie === undefined ? {} : { cookie }));
    mockGetServerSession.mockResolvedValue(null);
  }

  test('gets the discovery challenge while UTS tokens are accepted', async () => {
    setMode('legacy-and-uts');
    anonymous();

    const result = await getUserFromAuth(ROUTE);

    expect(result.user).toBeNull();
    expect(result.utsRefusal).toBeUndefined();
    expect(result.credentialsRejected).toBe(false);
    expect(result.utsDiscoveryChallenge).toBe(true);
    expect(result.authFailedResponse?.status).toBe(401);
    expect(result.authFailedResponse?.headers.get('www-authenticate')).toBe(
      `Bearer ${RESOURCE_METADATA}`
    );
    expect(result.authFailedResponse?.headers.get('cache-control')).toBe('no-store');
  });

  test.each<[string, string | undefined, RequiredPermissions]>([
    ['the default mode', undefined, ROUTE],
    ['disabled', 'disabled', ROUTE],
    ['a mode outside the closed set', 'both', ROUTE],
    ['a route that did not opt in', 'legacy-and-uts', { adminOnly: false }],
  ])('%s keeps the plain 401 and builds no verifier', async (_label, mode, route) => {
    setMode(mode);
    anonymous();

    const result = await getUserFromAuth(route);

    expect(result.authFailedResponse?.status).toBe(401);
    expect(result.authFailedResponse?.headers.get('www-authenticate')).toBeNull();
    expect(result.utsDiscoveryChallenge).toBeUndefined();
    expect(mockVerifierState).not.toHaveBeenCalled();
  });

  test('an unconfigured verifier publishes no challenge', async () => {
    setMode('legacy-and-uts');
    mockVerifierState.mockReturnValue({ status: 'unconfigured', reason: 'fixture' });
    anonymous();

    const result = await getUserFromAuth(ROUTE);

    expect(result.authFailedResponse?.status).toBe(401);
    expect(result.authFailedResponse?.headers.get('www-authenticate')).toBeNull();
    expect(result.utsDiscoveryChallenge).toBeUndefined();
  });

  test('a browser session that could not be checked keeps its retryable 503', async () => {
    setMode('legacy-and-uts');
    process.env.UTS_BROWSER_SESSIONS = 'on';
    mockReadBrowserSession.mockResolvedValue({
      status: 'unavailable',
      reason: 'fixture',
      retryAfterSeconds: 7,
    });
    try {
      anonymous(`${browserSessionCookieNames('development').session}=fixture`);

      const result = await getUserFromAuth(ROUTE);

      expect(result.sessionCheckUnavailable).toEqual({ retryAfterSeconds: 7 });
      expect(result.authFailedResponse?.status).toBe(503);
      expect(result.authFailedResponse?.headers.get('retry-after')).toBe('7');
      expect(result.authFailedResponse?.headers.get('www-authenticate')).toBeNull();
      expect(result.utsDiscoveryChallenge).toBeUndefined();
      expect(mockGetServerSession).not.toHaveBeenCalled();
      expect(mockVerifierState).not.toHaveBeenCalled();
    } finally {
      delete process.env.UTS_BROWSER_SESSIONS;
    }
  });
});

describe('the discovery challenge needs a request that presented no session', () => {
  type AuthResult = Awaited<ReturnType<typeof getUserFromAuth>>;

  beforeEach(() => {
    setMode('legacy-and-uts');
  });

  async function expectPlainRefusal(result: AuthResult, error: string): Promise<void> {
    expect(result.user).toBeNull();
    expect(result.utsDiscoveryChallenge).toBeUndefined();
    expect(result.utsRefusal).toBeUndefined();
    expect(result.authFailedResponse?.status).toBe(401);
    expect(result.authFailedResponse?.headers.get('www-authenticate')).toBeNull();
    expect(await result.authFailedResponse?.json()).toEqual({ success: false, error });
    expect(mockVerifierState).not.toHaveBeenCalled();
  }

  test('a NextAuth session revoked by a pepper rotation keeps its 401', async () => {
    const user = await insertTestUser({ web_session_pepper: 'current-web-session-pepper' });
    mockHeaders.mockResolvedValue(new Headers({ cookie: 'next-auth.session-token=test-session' }));
    mockGetServerSession.mockResolvedValue({
      kiloUserId: user.id,
      webSessionPepper: 'revoked-web-session-pepper',
    });

    await expectPlainRefusal(await getUserFromAuth(ROUTE), 'Reauthentication required');
    expect(mockGetServerSession).toHaveBeenCalledTimes(1);
  });

  test('a NextAuth session naming no account keeps its plain 401', async () => {
    mockHeaders.mockResolvedValue(new Headers({ cookie: 'next-auth.session-token=test-session' }));
    mockGetServerSession.mockResolvedValue({
      kiloUserId: `missing-user-${Math.random()}`,
      webSessionPepper: null,
    });

    await expectPlainRefusal(await getUserFromAuth(ROUTE), 'Unauthorized (D)');
    expect(mockGetServerSession).toHaveBeenCalledTimes(1);
  });

  test('a NextAuth session without an account id keeps its plain 401', async () => {
    mockHeaders.mockResolvedValue(new Headers({ cookie: 'next-auth.session-token=test-session' }));
    mockGetServerSession.mockResolvedValue({ webSessionPepper: null });

    await expectPlainRefusal(await getUserFromAuth(ROUTE), 'Unauthorized');
    expect(mockGetServerSession).toHaveBeenCalledTimes(1);
  });

  test.each([
    'next-auth.session-token=expired',
    '__Secure-next-auth.session-token=undecodable',
    '__Secure-next-auth.session-token.0=a; __Secure-next-auth.session-token.1=b',
    'theme=dark; next-auth.session-token.extra=read-as-a-chunk',
    'next-auth.session-token',
  ])('a NextAuth session cookie NextAuth rejected (%j) keeps the plain 401', async cookie => {
    mockHeaders.mockResolvedValue(new Headers({ cookie }));
    mockGetServerSession.mockResolvedValue(null);

    await expectPlainRefusal(await getUserFromAuth(ROUTE), 'Unauthorized');
  });

  test('cookies NextAuth does not read as its session do not count as one', async () => {
    mockHeaders.mockResolvedValue(
      new Headers({
        cookie: 'next-auth.csrf-token=c; next-auth.callback-url=u; x=next-auth.session-token',
      })
    );
    mockGetServerSession.mockResolvedValue(null);

    const result = await getUserFromAuth(ROUTE);

    expect(result.utsDiscoveryChallenge).toBe(true);
    expect(result.authFailedResponse?.headers.get('www-authenticate')).toBe(
      `Bearer ${RESOURCE_METADATA}`
    );
    expect(result.authFailedResponse?.headers.get('cache-control')).toBe('no-store');
  });

  test('an accepted NextAuth session is answered without discovery', async () => {
    const user = await insertTestUser();
    mockHeaders.mockResolvedValue(new Headers({ cookie: 'next-auth.session-token=session' }));
    mockGetServerSession.mockResolvedValue({ kiloUserId: user.id, webSessionPepper: null });

    const result = await getUserFromAuth(ROUTE);

    expect(result.user?.id).toBe(user.id);
    expect(result.utsDiscoveryChallenge).toBeUndefined();
    expect(mockVerifierState).not.toHaveBeenCalled();
  });

  describe('a UTS session cookie this deployment did not read', () => {
    afterEach(() => {
      delete process.env.UTS_BROWSER_SESSIONS;
    });

    test.each(['kilo-web-session=handle', '__Host-kilo-web-session=handle'])(
      'with the switch off (%j) keeps the plain 401',
      async cookie => {
        mockHeaders.mockResolvedValue(new Headers({ cookie }));
        mockGetServerSession.mockResolvedValue(null);

        await expectPlainRefusal(await getUserFromAuth(ROUTE), 'Unauthorized');
        expect(mockReadBrowserSession).not.toHaveBeenCalled();
      }
    );

    test.each([
      ['missing', () => null],
      [
        'failing',
        () => {
          throw new Error('setup failed');
        },
      ],
    ])(
      'with its setup %s answers the retryable 503; a valid NextAuth session does not answer',
      async (_label, setup) => {
        process.env.UTS_BROWSER_SESSIONS = 'on';
        mockBrowserSessionSetup.mockImplementation(setup);
        const user = await insertTestUser({ web_session_pepper: 'current-web-session-pepper' });
        mockHeaders.mockResolvedValue(
          new Headers({
            cookie: `${browserSessionCookieNames('development').session}=handle; next-auth.session-token=session`,
          })
        );
        mockGetServerSession.mockResolvedValue({
          kiloUserId: user.id,
          webSessionPepper: 'current-web-session-pepper',
        });

        const result = await getUserFromAuth(ROUTE);

        expect(result.user).toBeNull();
        expect(result.utsBrowserRefusal).toBe(true);
        expect(result.sessionCheckUnavailable).toEqual({ retryAfterSeconds: 60 });
        expect(result.utsDiscoveryChallenge).toBeUndefined();
        expect(result.authFailedResponse?.status).toBe(503);
        expect(result.authFailedResponse?.headers.get('retry-after')).toBe('60');
        expect(result.authFailedResponse?.headers.get('cache-control')).toBe('no-store');
        expect(result.authFailedResponse?.headers.get('www-authenticate')).toBeNull();
        expect(mockBrowserSessionSetup).toHaveBeenCalled();
        expect(mockReadBrowserSession).not.toHaveBeenCalled();
        expect(mockGetServerSession).not.toHaveBeenCalled();
        expect(mockVerifierState).not.toHaveBeenCalled();
      }
    );

    test('a request without one still gets the challenge with the switch on', async () => {
      process.env.UTS_BROWSER_SESSIONS = 'on';
      mockHeaders.mockResolvedValue(new Headers({ cookie: 'theme=dark' }));
      mockGetServerSession.mockResolvedValue(null);

      const result = await getUserFromAuth(ROUTE);

      expect(result.utsDiscoveryChallenge).toBe(true);
      expect(result.authFailedResponse?.headers.get('www-authenticate')).toBe(
        `Bearer ${RESOURCE_METADATA}`
      );
      expect(mockBrowserSessionSetup).not.toHaveBeenCalled();
    });
  });
});

describe('kilo-api bearer acceptance: PAT of a route scope', () => {
  const originalPatAccept = process.env.UTS_PAT_ACCEPT;

  beforeEach(() => {
    setMode('legacy-and-uts');
    // The receiver admits PATs only under its own selector; every case here proves what it admits.
    process.env.UTS_PAT_ACCEPT = 'on';
  });

  afterEach(() => {
    if (originalPatAccept === undefined) delete process.env.UTS_PAT_ACCEPT;
    else process.env.UTS_PAT_ACCEPT = originalPatAccept;
  });

  test('a PAT of the route scope authenticates its subject', async () => {
    const user = await insertTestUser();
    const { pat } = await issuedPat({ subject: user.id });
    addressedBearer(pat);

    const result = await getUserFromAuth(ROUTE);

    expect(result.authFailedResponse).toBeNull();
    expect(result.user?.id).toBe(user.id);
    expect(result.user?.is_admin).toBe(false);
    expect(result.userBearerFamily).toBe('uts');
  });

  test('a PAT of another scope is refused, whatever its organization', async () => {
    const { pat } = await issuedPat({ scope: OTHER_READ });
    addressedBearer(pat);

    const result = await getUserFromAuth(ROUTE);

    expect(result.user).toBeNull();
    expect(result.utsRefusal).toEqual({ error: 'insufficient_scope', scope: PROFILE_READ });
    expect(result.authFailedResponse?.status).toBe(403);
  });

  test('a PAT of a scope no long-lived credential may hold is refused at its own scope', async () => {
    // The record names the route's scope exactly, so only the registry's PAT eligibility refuses it.
    const { pat } = await issuedPat({ scope: CREDITS_REDEEM });
    addressedBearer(pat);

    const result = await getUserFromAuth({
      adminOnly: false,
      uts: { scope: CREDITS_REDEEM },
    } as RequiredPermissions);

    expect(result.user).toBeNull();
    expect(result.utsRefusal).toEqual({ error: 'insufficient_scope', scope: CREDITS_REDEEM });
    expect(result.authFailedResponse?.status).toBe(403);
  });

  test('a PAT of another audience is refused', async () => {
    const { pat } = await issuedPat({ scope: 'kilo-gateway:inference' });
    addressedBearer(pat);

    const result = await getUserFromAuth(ROUTE);

    expect(result.user).toBeNull();
    expect(result.utsRefusal).toEqual({ error: 'insufficient_scope', scope: PROFILE_READ });
    expect(result.authFailedResponse?.status).toBe(403);
  });

  test('a PAT revoked in the feed is refused on its next use', async () => {
    const user = await insertTestUser();
    const { pat, record } = await issuedPat({ subject: user.id });
    feed.list.revoked_pat_ids.push(record.patId);
    addressedBearer(pat);

    const result = await getUserFromAuth(ROUTE);

    expect(result.user).toBeNull();
    expect(result.credentialsRejected).toBe(true);
    expect(result.authFailedResponse?.status).toBe(401);
  });

  test('a PAT bound to an organization never reaches a personal route', async () => {
    const user = await insertTestUser();
    const { pat } = await issuedPat({ subject: user.id, org: crypto.randomUUID() });
    addressedBearer(pat);

    const result = await getUserFromAuth(ROUTE);

    expect(result.user).toBeNull();
    expect(result.utsRefusal).toEqual({ error: 'org_mismatch' });
    expect(result.authFailedResponse?.status).toBe(403);
  });

  test('an unknown PAT is refused without reading the account', async () => {
    await issuedPat();
    addressedBearer(createPatString());

    const result = await getUserFromAuth(ROUTE);

    expect(result.user).toBeNull();
    expect(result.credentialsRejected).toBe(true);
    expect(result.authFailedResponse?.status).toBe(401);
  });

  test('a PAT needs the address the platform set, and a forwarded header is not one', async () => {
    const user = await insertTestUser();
    const { pat } = await issuedPat({ subject: user.id });
    addressedBearer(pat, null);

    const withoutAddress = await getUserFromAuth(ROUTE);

    expect(withoutAddress.user).toBeNull();
    expect(withoutAddress.utsRefusal).toEqual({ error: 'invalid_request' });
    expect(withoutAddress.authFailedResponse?.status).toBe(400);
    expect(looked).toEqual([]);

    bearer(pat, { 'x-forwarded-for': '203.0.113.7' });
    const forwardedOnly = await getUserFromAuth(ROUTE);

    expect(forwardedOnly.user).toBeNull();
    expect(forwardedOnly.utsRefusal).toEqual({ error: 'invalid_request' });
    expect(forwardedOnly.authFailedResponse?.status).toBe(400);
    expect(looked).toEqual([]);
  });

  test('an unavailable lookup is a 503 and never falls back to legacy', async () => {
    const user = await insertTestUser();
    const { pat } = await issuedPat({ subject: user.id });
    feed.patLookup = {
      lookup: async () => {
        throw new Error('lookup unreachable');
      },
    };
    reloadVerifier();
    addressedBearer(pat);

    const result = await getUserFromAuth(ROUTE);

    expect(result.user).toBeNull();
    expect(result.authFailedResponse?.status).toBe(503);
    expect(result.authFailedResponse?.headers.get('retry-after')).not.toBeNull();
  });

  test('a session-bound route refuses a PAT of an otherwise eligible scope', async () => {
    const user = await insertTestUser();
    const { pat } = await issuedPat({ subject: user.id });
    addressedBearer(pat);

    const result = await getUserFromAuth({
      adminOnly: false,
      uts: { scope: PROFILE_READ, requiresSession: true },
    });

    expect(result.user).toBeNull();
    expect(result.credentialsRejected).toBe(true);
    expect(result.authFailedResponse?.status).toBe(401);
  });
});
