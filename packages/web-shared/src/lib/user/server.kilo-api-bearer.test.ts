const mockHeaders = jest.fn<Promise<Headers>, []>();
const mockGetServerSession = jest.fn();
const mockVerifierState = jest.fn();
const mockPrewarm = jest.fn();
const mockReadBrowserSession = jest.fn();
const mockBrowserSessionSetup = jest.fn();
/** Returns the error the next account read throws, or undefined to read the account. */
const mockFindUserByIdFailure = jest.fn<unknown, []>();

// Drift guard: a distinct mock value forces production authentication to read the imported
// constant instead of a duplicated literal when admitting a runtime-authorization bearer.
jest.mock('@kilocode/worker-utils/runtime-proxy-attestation', () => ({
  ...jest.requireActual<Record<string, unknown>>(
    '@kilocode/worker-utils/runtime-proxy-attestation'
  ),
  RUNTIME_PROXY_ATTESTATION_HEADER: 'X-Kilo-Runtime-Proxy-Attestation-Test-Drift',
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

// The verifier is real; only its transport is local: a key set and a revocation feed this test
// signs with its own Ed25519 keys, served through the library's own ports.
jest.mock('@kilocode/web-shared/lib/user/kilo-api-uts-transport', () => ({
  ...jest.requireActual<Record<string, unknown>>(
    '@kilocode/web-shared/lib/user/kilo-api-uts-transport'
  ),
  kiloApiUserVerifier: () => mockVerifierState(),
}));

// Reached only by the tests that serve UTS browser sessions and send their cookie.
jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session', () => ({
  ...jest.requireActual<Record<string, unknown>>(
    '@kilocode/web-shared/lib/uts-bff/browser-session'
  ),
  browserSessionSetup: () => mockBrowserSessionSetup(),
  readBrowserSession: (...args: unknown[]) => mockReadBrowserSession(...args),
  readBrowserSessionForRequest: (...args: unknown[]) => mockReadBrowserSession(...args),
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
jest.mock('@kilocode/web-shared/lib/uts-bff/user-sso-authority', () => {
  const actual = jest.requireActual<{
    findUserWithSsoAuthority: (...args: unknown[]) => Promise<unknown>;
  }>('@kilocode/web-shared/lib/uts-bff/user-sso-authority');
  return {
    ...actual,
    findUserWithSsoAuthority: (...args: unknown[]) => {
      const failure = mockFindUserByIdFailure();
      return failure === undefined
        ? actual.findUserWithSsoAuthority(...args)
        : Promise.reject(failure);
    },
  };
});

import { afterEach, beforeAll, beforeEach, describe, expect, test } from '@jest/globals';
import { DrizzleQueryError, eq } from 'drizzle-orm';
import jwt from 'jsonwebtoken';
import { createPatString } from '@kilocode/verify';
import { MAX_AUTHORIZATION_LENGTH } from '@kilocode/verify/limits';
import {
  KILO_API_MCP_CALL_SCOPE,
  mcpInvokeTenantForTarget,
  mcpInvokeTenantMatches,
  productBotUserId,
  serviceAccountUserId,
} from '@kilocode/uts-contracts';
import {
  getUserFromAccountBearer,
  getUserFromAccountBearerOrUts,
  getUserFromAuth,
  getUserFromBearerForCredentialExchange,
  type GetAuthResponse,
  type RequiredPermissions,
} from './server';
import { contextAuthRefusal } from '@kilocode/web-shared/lib/trpc/init';
import { AuthContextError } from '@kilocode/web-shared/lib/trpc/transport';
import { SessionCheckUnavailableError } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import { resolveGatewayCaller } from '@kilocode/web-shared/lib/ai-gateway/gateway-admission';
import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';
import { KILO_API_UTS_MIXED_SCOPES, KILO_API_UTS_SCOPES } from './kilo-api-bearer';
import {
  createKiloApiUserVerifier,
  type KiloApiUserVerifier,
} from '@kilocode/web-shared/lib/user/kilo-api-uts-transport';
import type { User } from '@kilocode/db/schema';
import {
  organization_memberships,
  organization_service_accounts,
  organization_sso_domains,
  organizations,
} from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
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
import { signTestApiToken } from '@kilocode/web-shared/tests/helpers/api-token.helper';
import {
  KILO_TOKEN_MAX_LIFETIME_SECONDS,
  KILO_TOKEN_VERSION,
} from '@kilocode/worker-utils/kilo-token';
import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
import { ORGANIZATION_ID_HEADER } from '@kilocode/web-shared/lib/constants';
import { browserSessionCookieNames } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import {
  issueRuntimeProxyAttestation,
  RUNTIME_PROXY_ATTESTATION_HEADER,
} from '@kilocode/worker-utils/runtime-proxy-attestation';
import { KILO_API_AUDIENCE } from '@kilocode/worker-utils/internal-service-token-audiences';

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
  // Credits redemption needs a session; MCP scopes use the delegated bearer path.
  fixture = await createUtsFixture(
    [PROFILE_READ, OTHER_READ, CREDITS_REDEEM, MCP_READ, KILO_API_MCP_CALL_SCOPE],
    undefined,
    [CREDITS_REDEEM, MCP_READ, KILO_API_MCP_CALL_SCOPE]
  );
});

function utsToken(claims: Record<string, unknown> = {}): Promise<string> {
  return fixture.token(claims);
}

function bearer(token: string, extra: Record<string, string> = {}): void {
  mockHeaders.mockResolvedValue(new Headers({ authorization: `Bearer ${token}`, ...extra }));
}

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

/** A 30-day user API token in the shape `generateApiToken` issues. */
function legacyToken(user: Pick<User, 'id' | 'api_token_pepper'>): string {
  return signTestApiToken(user, undefined, { expiresIn: KILO_TOKEN_MAX_LIFETIME_SECONDS });
}

const originalDeployment = {
  VERCEL: process.env.VERCEL,
  VERCEL_ENV: process.env.VERCEL_ENV,
  VERCEL_TARGET_ENV: process.env.VERCEL_TARGET_ENV,
};
const UNREGISTERED_DEPLOYMENT = {
  VERCEL: '1',
  VERCEL_ENV: 'preview',
  VERCEL_TARGET_ENV: 'preview',
} as const;
const DEVELOPMENT_DEPLOYMENT = {
  VERCEL: undefined,
  VERCEL_ENV: undefined,
  VERCEL_TARGET_ENV: undefined,
} as const;
function setVercelDeployment(env: Readonly<Record<string, string | undefined>>): void {
  if (env.VERCEL === '1') process.env.VERCEL = '1';
  else delete process.env.VERCEL;
  if (env.VERCEL_ENV === undefined) delete process.env.VERCEL_ENV;
  else process.env.VERCEL_ENV = env.VERCEL_ENV;
  if (env.VERCEL_TARGET_ENV === undefined) delete process.env.VERCEL_TARGET_ENV;
  else process.env.VERCEL_TARGET_ENV = env.VERCEL_TARGET_ENV;
}

beforeEach(() => {
  // The NextAuth session cases here run where the deployment serves no UTS browser sessions; a
  // case that serves UTS sets the development deployment itself.
  setVercelDeployment(UNREGISTERED_DEPLOYMENT);
  mockHeaders.mockReset();
  mockGetServerSession.mockReset();
  feed = { list: emptyRevocationList(), available: true };
  mockPrewarm.mockReset();
  mockReadBrowserSession.mockReset();
  mockBrowserSessionSetup.mockReset();
  mockBrowserSessionSetup.mockReturnValue({});
  mockFindUserByIdFailure.mockReset();
  // A new verifier per test: a cold instance with its own key-set and feed copy.
  reloadVerifier();
});

afterEach(() => {
  setVercelDeployment(originalDeployment);
});

describe('legacy bearer admission', () => {
  test('a legacy token authenticates as before on an opted-in route', async () => {
    const user = await insertTestUser({ api_token_pepper: crypto.randomUUID() });
    bearer(legacyToken(user));

    const result = await getUserFromAuth(ROUTE);

    expect(result.user?.id).toBe(user.id);
    expect(result.credential).toBe('human_bearer');
    expect(result.userBearerFamily).toBeUndefined();
    expect(mockVerifierState).not.toHaveBeenCalled();
  });

  test('reports the signed organization as a constraint, not the mutable header', async () => {
    const user = await insertTestUser({ api_token_pepper: crypto.randomUUID() });
    const organization = await createTestOrganization(`signed-${crypto.randomUUID()}`, user.id, 0);
    bearer(
      signTestApiToken(
        user,
        { organizationId: organization.id.toUpperCase() },
        { expiresIn: KILO_TOKEN_MAX_LIFETIME_SECONDS }
      ),
      { [ORGANIZATION_ID_HEADER]: organization.id }
    );

    const result = await getUserFromAuth(ROUTE);

    expect(result.user?.id).toBe(user.id);
    expect(result.organizationId).toBe(organization.id.toUpperCase());
    expect(result.signedOrganizationId).toBe(organization.id.toLowerCase());
  });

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
      const legacy = await getUserFromAuth(route);
      expect({ label: claims.label, user: legacy.user?.id }).toEqual({
        label: claims.label,
        user: user.id,
      });
    }
    expect(mockVerifierState).not.toHaveBeenCalled();
  });

  test('accepts a recognized UTS bearer but refuses a malformed one without fallback', async () => {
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

describe('runtime-proxy-attestation', () => {
  const authorizationId = '11111111-1111-4111-8111-111111111111';
  const resourceId = 'workspace_123';

  async function runtimeBearer() {
    const user = await insertTestUser({ api_token_pepper: crypto.randomUUID() });
    const secret = getEnvVariable('NEXTAUTH_SECRET');
    const token = jwt.sign(
      {
        env: process.env.NODE_ENV,
        version: KILO_TOKEN_VERSION,
        kiloUserId: user.id,
        apiTokenPepper: user.api_token_pepper,
        aud: KILO_API_AUDIENCE,
        runtimeAuthorization: { id: authorizationId, resourceKind: 'cloud-agent-next', resourceId },
      },
      secret,
      { algorithm: 'HS256', expiresIn: 60 * 60 }
    );
    const attestation = await issueRuntimeProxyAttestation({
      secret,
      audience: 'kilo-api',
      userId: user.id,
      authorizationId,
      resourceId,
      bearer: token,
    });
    return { user, token, attestation };
  }

  test('accepts a runtime-authorization bearer attested on the canonical header', async () => {
    const { user, token, attestation } = await runtimeBearer();
    bearer(token, { [RUNTIME_PROXY_ATTESTATION_HEADER]: attestation });

    const result = await getUserFromAuth({ adminOnly: false });

    expect(result.authFailedResponse).toBeNull();
    expect(result.user?.id).toBe(user.id);
    expect(result.cloudAgentRuntimeProxied).toBe(true);
  });

  test('refuses a runtime-authorization bearer without the canonical attestation', async () => {
    const { token, attestation } = await runtimeBearer();
    bearer(token);

    const result = await getUserFromAuth({ adminOnly: false });

    expect(result.user).toBeNull();
    expect(result.authFailedResponse?.status).toBe(401);
    expect(result.credentialsRejected).toBe(true);

    mockHeaders.mockResolvedValue(
      new Headers({
        authorization: `Bearer ${token}`,
        'X-Other-Attestation': attestation,
      })
    );
    const wrongHeader = await getUserFromAuth({ adminOnly: false });
    expect(wrongHeader.user).toBeNull();
    expect(wrongHeader.authFailedResponse?.status).toBe(401);
    expect(wrongHeader.credentialsRejected).toBe(true);
  });
});

describe('UTS bearer admission', () => {
  test('a UTS token with the route scope authenticates its subject', async () => {
    const user = await insertTestUser();
    bearer(await utsToken({ sub: user.id }));

    const result = await getUserFromAuth(ROUTE);

    expect(result.authFailedResponse).toBeNull();
    expect(result.user?.id).toBe(user.id);
    expect(result.organizationId).toBeUndefined();
    expect(result.userBearerFamily).toBe('uts');
    expect(result.utsInteractiveSso).toEqual({ amr: undefined });
    expect(result.signedOrganizationId).toBeUndefined();
  });

  test('runtime actor leases expire at their signed deadline without verifier skew', async () => {
    const user = await insertTestUser();
    const actor = 'cloud-agent-next';
    const route: RequiredPermissions = {
      adminOnly: false,
      uts: { scope: PROFILE_READ, runtimeActor: actor, requiresSession: true },
    };
    const now = Math.floor(Date.now() / 1000);
    const claims = {
      sub: user.id,
      client_id: actor,
      req: actor,
      act: { sub: actor },
      sid: crypto.randomUUID(),
      workflow_root: crypto.randomUUID(),
      workflow_grant: true,
      iat: now - 10,
    };
    bearer(await utsToken({ ...claims, exp: now + 60 }));
    const active = await getUserFromAuth(route);
    expect(active.user?.id).toBe(user.id);
    expect(active.utsGrant).toMatchObject({
      sid: claims.sid,
      kid: expect.stringMatching(/^uts-token-/),
    });

    mockFindUserByIdFailure.mockClear();
    bearer(await utsToken({ ...claims, exp: now }));
    const expired = await getUserFromAuth(route);
    expect(expired.authFailedResponse?.status).toBe(401);
    expect(expired.authFailedResponse?.headers.get('www-authenticate')).toContain(
      'error="invalid_token"'
    );
    expect(expired.utsRefusal).toEqual({ error: 'invalid_token' });
    expect(mockFindUserByIdFailure).not.toHaveBeenCalled();
  });

  test('a target-bound UTS token reports the organization it signs', async () => {
    const user = await insertTestUser();
    const organization = await createTestOrganization(
      `uts-bound-${crypto.randomUUID()}`,
      user.id,
      0
    );
    bearer(await utsToken({ sub: user.id, org: organization.id }));

    const result = await getUserFromAuth({
      adminOnly: false,
      uts: { scope: PROFILE_READ, organizationId: organization.id },
    });

    expect(result.authFailedResponse).toBeNull();
    expect(result.organizationId).toBe(organization.id);
    expect(result.signedOrganizationId).toBe(organization.id);
    expect(result.utsInteractiveSso).toEqual({ amr: undefined });
  });

  test('carries the token WorkOS provenance into the interactive SSO marker', async () => {
    const user = await insertTestUser();
    bearer(await utsToken({ sub: user.id, amr: ['sso'], sso_org: 'org_target' }));

    const result = await getUserFromAuth(ROUTE);

    expect(result.authFailedResponse).toBeNull();
    expect(result.utsInteractiveSso).toEqual({ amr: ['sso'], ssoOrganizationId: 'org_target' });
  });

  test('refuses an organization-bound token whose SSO session signed through another organization', async () => {
    const user = await insertTestUser();
    const organization = await createTestOrganization(
      `uts-provenance-${crypto.randomUUID()}`,
      user.id,
      0
    );
    await db.insert(organization_sso_domains).values({
      organization_id: organization.id,
      domain: `sso-provenance-${crypto.randomUUID()}.example.test`,
    });
    // Each organization carries its own WorkOS id: the column is unique.
    const ssoOrganizationId = `org_${crypto.randomUUID()}`;
    await db
      .update(organizations)
      .set({ external_org_id: ssoOrganizationId })
      .where(eq(organizations.id, organization.id));
    bearer(
      await utsToken({ sub: user.id, org: organization.id, amr: ['sso'], sso_org: 'org_other' })
    );

    const result = await getUserFromAuth({
      adminOnly: false,
      uts: { scope: PROFILE_READ, organizationId: organization.id },
    });

    expect(result.user).toBeNull();
    expect(result.authFailedResponse?.status).toBe(403);
    expect(result.utsRefusal).toEqual({ error: 'access_denied' });
  });

  test('admits an organization-bound token whose SSO session signed through it', async () => {
    const user = await insertTestUser();
    const organization = await createTestOrganization(
      `uts-provenance-${crypto.randomUUID()}`,
      user.id,
      0
    );
    await db.insert(organization_sso_domains).values({
      organization_id: organization.id,
      domain: `sso-provenance-${crypto.randomUUID()}.example.test`,
    });
    const ssoOrganizationId = `org_${crypto.randomUUID()}`;
    await db
      .update(organizations)
      .set({ external_org_id: ssoOrganizationId })
      .where(eq(organizations.id, organization.id));
    bearer(
      await utsToken({
        sub: user.id,
        org: organization.id,
        amr: ['sso'],
        sso_org: ssoOrganizationId,
      })
    );

    const result = await getUserFromAuth({
      adminOnly: false,
      uts: { scope: PROFILE_READ, organizationId: organization.id },
    });

    expect(result.authFailedResponse).toBeNull();
    expect(result.user?.id).toBe(user.id);
    expect(result.utsInteractiveSso).toEqual({
      amr: ['sso'],
      ssoOrganizationId,
    });
  });

  test('a UTS caller carries no Kilo staff permission', async () => {
    const admin = await insertTestUser({
      is_admin: true,
      can_access_factory: true,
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
      can_use_internal_read_proxy: false,
      can_access_factory: false,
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
    function delegatedCallToken(subject: string, target: string, organizationId?: string) {
      return utsToken({
        sub: subject,
        client_id: 'https://client.example.com/oauth/client.json',
        sid: crypto.randomUUID(),
        scope: KILO_API_MCP_CALL_SCOPE,
        target,
        org: organizationId,
        act: { sub: 'kilo-mcp' },
        req: 'kilo-mcp',
        exp: Math.floor(Date.now() / 1000) + 300,
      });
    }

    function callPolicy(target: string, input: unknown): RequiredPermissions {
      const schema =
        target === 'organizations.usageStats'
          ? { properties: { organizationId: {} } }
          : { properties: { reviewId: {} } };
      const tenant = mcpInvokeTenantForTarget(target, [schema]);
      return {
        adminOnly: false,
        uts: {
          scope: KILO_API_MCP_CALL_SCOPE,
          requiresSession: true,
          target,
          acceptsOrganization: org => mcpInvokeTenantMatches(org, input, tenant),
        },
      };
    }

    test('a personal call token authenticates its exact resource-keyed target', async () => {
      const user = await insertTestUser();
      const target = 'codeReviews.retrigger';
      const input = { reviewId: crypto.randomUUID() };
      bearer(await delegatedCallToken(user.id, target));

      const result = await getUserFromAuth(callPolicy(target, input));
      expect(result.user?.id).toBe(user.id);
      expect(result.signedOrganizationId).toBeUndefined();

      const organizationId = crypto.randomUUID();
      const refusedOrg = await getUserFromAuth(callPolicy(target, { ...input, organizationId }));
      expect(refusedOrg.utsRefusal).toEqual({ error: 'org_mismatch' });

      const refused = await getUserFromAuth(callPolicy('codeReviews.cancel', input));
      expect(refused.user).toBeNull();
      expect(refused.utsRefusal).toEqual({
        error: 'insufficient_scope',
        scope: KILO_API_MCP_CALL_SCOPE,
      });
    });

    test('an organization call token binds both the request input and header', async () => {
      const user = await insertTestUser();
      const org = await createTestOrganization(`mcp-${crypto.randomUUID()}`, user.id, 0);
      const target = 'organizations.usageStats';
      const token = await delegatedCallToken(user.id, target, org.id);
      const foreignOrg = crypto.randomUUID();
      const policy = callPolicy(target, { organizationId: org.id.toUpperCase() });
      bearer(token, { [ORGANIZATION_ID_HEADER]: org.id.toUpperCase() });

      const result = await getUserFromAuth(policy);
      expect(result.user?.id).toBe(user.id);
      expect(result.signedOrganizationId).toBe(org.id);

      const badInput = await getUserFromAuth(callPolicy(target, { organizationId: foreignOrg }));
      expect(badInput.utsRefusal).toEqual({ error: 'org_mismatch' });

      bearer(token, { [ORGANIZATION_ID_HEADER]: foreignOrg });
      const badHeader = await getUserFromAuth(policy);
      expect(badHeader.utsRefusal).toEqual({ error: 'org_mismatch' });
    });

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

    describe('organization SSO policy', () => {
      async function ssoOrganization(): Promise<{ user: User; organizationId: string }> {
        const { user, organizationId } = await member();
        await db.insert(organization_sso_domains).values({
          organization_id: organizationId,
          domain: `sso-${crypto.randomUUID()}.example.test`,
        });
        return { user, organizationId };
      }

      test('refuses an interactive token without an SSO sign-in', async () => {
        const { user, organizationId } = await ssoOrganization();
        bearer(await utsToken({ sub: user.id, org: organizationId }));

        const result = await getUserFromAuth(orgRoute(organizationId));

        expect(result.user).toBeNull();
        expect(result.utsRefusal).toEqual({ error: 'access_denied' });
        expect(result.authFailedResponse?.status).toBe(403);
        expect(result.authFailedResponse?.headers.get('cache-control')).toBe('no-store');
        expect(await result.authFailedResponse?.json()).toEqual({
          success: false,
          error: 'access_denied',
        });
      });

      test('admits an interactive token that signed in through SSO', async () => {
        const { user, organizationId } = await ssoOrganization();
        bearer(await utsToken({ sub: user.id, org: organizationId, amr: ['sso'] }));

        const result = await getUserFromAuth(orgRoute(organizationId));

        expect(result.user?.id).toBe(user.id);
        expect(result.organizationId).toBe(organizationId);
      });
    });
  });

  test('a token of another environment gets 401', async () => {
    const user = await insertTestUser();
    bearer(await utsToken({ sub: user.id, env: 'production' }));

    const result = await getUserFromAuth(ROUTE);

    expect(result.authFailedResponse?.status).toBe(401);
    expect(result.utsRefusal).toEqual({ error: 'invalid_token' });
  });

  test('an Authorization header over the verifier limit gets 401', async () => {
    const user = await insertTestUser();
    bearer(await utsToken({ sub: user.id, padding: 'x'.repeat(MAX_AUTHORIZATION_LENGTH) }));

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

describe('requests needing more than one scope', () => {
  const MIXED: RequiredPermissions = { adminOnly: false, uts: KILO_API_UTS_MIXED_SCOPES };

  test('admits a legacy bearer as before', async () => {
    const user = await insertTestUser({ api_token_pepper: crypto.randomUUID() });
    bearer(legacyToken(user));

    const result = await getUserFromAuth(MIXED);

    expect(result.user?.id).toBe(user.id);
    expect(result.utsRefusal).toBeUndefined();
  });

  test('refuses a UTS token with 403', async () => {
    const user = await insertTestUser();
    bearer(await utsToken({ sub: user.id }));

    const result = await getUserFromAuth(MIXED);

    expect(result.utsRefusal).toEqual({ error: 'insufficient_scope' });
    expect(result.authFailedResponse?.status).toBe(403);
  });

  test('leaves a route that did not opt in on the legacy bearer', async () => {
    const user = await insertTestUser({ api_token_pepper: crypto.randomUUID() });
    bearer(legacyToken(user));

    expect((await getUserFromAuth({ adminOnly: false })).user?.id).toBe(user.id);
  });
});

describe('a verified UTS token whose account is refused', () => {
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

describe('a legacy bearer on an opted-in route (design 9.1)', () => {
  const MIXED: RequiredPermissions = { adminOnly: false, uts: KILO_API_UTS_MIXED_SCOPES };
  const orgRoute = (organizationId: string): RequiredPermissions => ({
    adminOnly: false,
    uts: { scope: PROFILE_READ, organizationId },
  });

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

    test('admits a multi-audience token on an opted-in route and a request needing more than one scope', async () => {
      const user = await legacyUser();
      for (const route of [ROUTE, MIXED]) {
        bearer(legacyTokenWithClaims(user, { aud: ['kilo-api', 'kilo-gateway'] }));

        const result = await getUserFromAuth(route);

        expect(result.user?.id).toBe(user.id);
        expect(result.utsRefusal).toBeUndefined();
      }
      expect(mockVerifierState).not.toHaveBeenCalled();
    });

    test.each<[string, RequiredPermissions]>([
      ['an opted-in route', ROUTE],
      ['a request needing more than one scope', MIXED],
      ['a route that did not opt in', { adminOnly: false }],
    ])(
      '%s keeps the untyped legacy 401 for an audience the policy refuses',
      async (_label, route) => {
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

    test('refuses a token bound to an organization the caller does not belong to', async () => {
      const user = await legacyUser();
      const owner = await insertTestUser();
      const foreign = await createTestOrganization(`legacy-${crypto.randomUUID()}`, owner.id, 0);
      bearer(boundToken(user, foreign.id));

      const result = await getUserFromAuth(orgRoute(foreign.id));

      expect(result.user).toBeNull();
      expect(result.authFailedResponse?.status).toBe(403);
      expect(result.authorizationRefused).toBe(true);
      expect(result.utsRefusal).toBeUndefined();
    });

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

    test('leaves a bound token on another organization route as before', async () => {
      const { user, bound, other } = await memberOfTwo();
      bearer(boundToken(user, bound));

      const result = await getUserFromAuth(orgRoute(other));

      expect(result.user?.id).toBe(user.id);
      expect(result.organizationId).toBe(bound);
    });
  });
});

describe('a database failure while a UTS credential is admitted', () => {
  let logs: CapturedLogs;

  beforeEach(() => {
    logs = captureLogs();
  });

  afterEach(() => {
    logs.restore();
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
    setVercelDeployment(DEVELOPMENT_DEPLOYMENT);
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

describe('a database failure while a legacy bearer is admitted', () => {
  let logs: CapturedLogs;

  beforeEach(() => {
    logs = captureLogs();
  });

  afterEach(() => logs.restore());

  function databaseFailure(subject: string, code = '57P01'): DrizzleQueryError {
    return new DrizzleQueryError(
      'select "id", "google_user_email" from "kilocode_users" where "id" = $1',
      [subject],
      Object.assign(new Error(`terminating connection for ${subject}`), { code })
    );
  }

  function expectNoFailureDetail(text: string, subject: string): void {
    expect(text).not.toContain(subject);
    expect(text).not.toContain('kilocode_users');
    expect(text).not.toContain('Failed query');
    expect(text).not.toContain('terminating connection');
  }

  async function expectRetryable503(
    result: GetAuthResponse,
    subject: string,
    code = '57P01'
  ): Promise<void> {
    expect(result.user).toBeNull();
    expect(result.authFailedResponse?.status).toBe(503);
    expect(result.authFailedResponse?.headers.get('retry-after')).toBe('60');
    expect(result.sessionCheckUnavailable).toEqual({ retryAfterSeconds: 60 });
    expect(result.authorizationRefused).toBe(true);
    expect(result.credentialsRejected).toBe(false);
    expectNoFailureDetail((await result.authFailedResponse?.text()) ?? '', subject);
    expect(logs.text()).toMatch(
      new RegExp(
        `uts account_check_unavailable \\[legacy_bearer\\] \\([0-9a-f-]{36}\\): database ${code}`
      )
    );
    expectNoFailureDetail(logs.text(), subject);
    const refusal = contextAuthRefusal(result, null);
    expect(refusal?.code).toBe('SERVICE_UNAVAILABLE');
    expect(refusal?.message).toBe('The credential could not be checked; retry later');
    expect(refusal?.cause).toBeInstanceOf(SessionCheckUnavailableError);
    expect(refusal?.cause).not.toBeInstanceOf(AuthContextError);
    expect(
      resolveGatewayCaller(result, { allowAnonymous: true, ipAddress: '192.0.2.1' }).kind
    ).toBe('rejected');
  }

  test.each<[string, RequiredPermissions]>([
    ['an opted-in route', ROUTE],
    ['a plain route', { adminOnly: false }],
  ])('a legacy bearer on %s gets the retryable 503', async (_label, route) => {
    const user = await insertTestUser({ api_token_pepper: crypto.randomUUID() });
    mockFindUserByIdFailure.mockReturnValue(databaseFailure(user.id));
    bearer(legacyToken(user));

    await expectRetryable503(await getUserFromAuth(route), user.id);
  });

  test('an 08P01 failure gets the same retryable 503', async () => {
    const user = await insertTestUser({ api_token_pepper: crypto.randomUUID() });
    mockFindUserByIdFailure.mockReturnValue(databaseFailure(user.id, '08P01'));
    bearer(legacyToken(user));

    await expectRetryable503(await getUserFromAuth({ adminOnly: false }), user.id, '08P01');
  });

  test('any other failure is not taken for a database failure', async () => {
    const user = await insertTestUser({ api_token_pepper: crypto.randomUUID() });
    mockFindUserByIdFailure.mockReturnValue(new TypeError('a programming error'));
    bearer(legacyToken(user));

    await expect(getUserFromAuth({ adminOnly: false })).rejects.toThrow('a programming error');
  });

  test('an account bearer gets the retryable 503', async () => {
    const user = await insertTestUser({ api_token_pepper: crypto.randomUUID() });
    mockFindUserByIdFailure.mockReturnValue(databaseFailure(user.id));

    const result = await getUserFromAccountBearer(
      new Headers({ authorization: `Bearer ${legacyToken(user)}` })
    );

    await expectRetryable503(result, user.id);
  });

  test('a credential exchange gets the retryable 503', async () => {
    const user = await insertTestUser({ api_token_pepper: crypto.randomUUID() });
    mockFindUserByIdFailure.mockReturnValue(databaseFailure(user.id));

    const result = await getUserFromBearerForCredentialExchange(
      new Headers({ authorization: `Bearer ${legacyToken(user)}` }),
      { legacy: 'deny' }
    );

    await expectRetryable503(result, user.id);
  });

  test.each<[string, (headers: Headers) => Promise<GetAuthResponse>]>([
    ['an account bearer', headers => getUserFromAccountBearer(headers)],
    [
      'a credential exchange',
      headers => getUserFromBearerForCredentialExchange(headers, { legacy: 'deny' }),
    ],
  ])('%s gets the retryable 503 while its verifier is unavailable', async (_label, run) => {
    const user = await insertTestUser({ api_token_pepper: crypto.randomUUID() });
    const read = jest
      .fn<Promise<string>, [string, string]>()
      .mockRejectedValue(new Error('STS denied'));
    installServerSecretRead(read);
    try {
      const result = await run(new Headers({ authorization: `Bearer ${legacyToken(user)}` }));

      expect(result.user).toBeNull();
      expect(result.authFailedResponse?.status).toBe(503);
      expect(result.authFailedResponse?.headers.get('retry-after')).toBe('60');
      expect(result.sessionCheckUnavailable).toEqual({ retryAfterSeconds: 60 });
      expect(result.authorizationRefused).toBe(true);
      expect(result.credentialsRejected).toBeFalsy();
      await expect(result.authFailedResponse?.json()).resolves.toEqual({
        success: false,
        error: 'Token verification unavailable',
      });
      expect(
        resolveGatewayCaller(result, { allowAnonymous: true, ipAddress: '192.0.2.1' }).kind
      ).toBe('rejected');
    } finally {
      globalThis.__kilocodeServerSecretRead = undefined;
    }
  });
});

describe('UTS refusal logs keep their fixed reason and name no account', () => {
  let logs: CapturedLogs;

  beforeEach(() => {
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
    const user = await insertTestUser();
    bearer(await fixture.foreignToken({ sub: user.id }));

    const result = await getUserFromAuth(ROUTE);

    expect(mockPrewarm).toHaveBeenCalledTimes(1);
    expect(result.user).toBeNull();
    expect(result.authFailedResponse?.status).toBe(401);
  });

  const utsFor = (user: User) => utsToken({ sub: user.id });
  test.each<[string, (user: User) => Promise<string> | string, RequiredPermissions]>([
    ['a legacy bearer', legacyToken, ROUTE],
    ['a PAT', () => createPatString(), ROUTE],
    ['a delegated token', user => utsToken({ sub: user.id, act: { sub: 'kilo-mcp' } }), ROUTE],
    [
      'a request needing more than one scope',
      utsFor,
      { adminOnly: false, uts: KILO_API_UTS_MIXED_SCOPES },
    ],
    ['a route that did not opt in', utsFor, { adminOnly: false }],
  ])('%s starts none', async (_label, token, route) => {
    const user = await insertTestUser({ api_token_pepper: crypto.randomUUID() });
    bearer(await token(user));

    await getUserFromAuth(route);

    expect(mockPrewarm).not.toHaveBeenCalled();
  });
});

describe('Authorization presence outranks a browser cookie', () => {
  test.each(['', 'Bearer', 'Basic invalid'])(
    'answers %j with the legacy 401 without falling back',
    async header => {
      mockHeaders.mockResolvedValue(
        new Headers({ authorization: header, cookie: 'next-auth.session-token=session' })
      );

      const result = await getUserFromAuth(ROUTE);

      expect(result.utsRefusal).toBeUndefined();
      expect(result.authFailedResponse?.status).toBe(401);
      expect(mockGetServerSession).not.toHaveBeenCalled();
    }
  );
});

describe('an opted-in request without any credential', () => {
  function anonymous(cookie?: string): void {
    mockHeaders.mockResolvedValue(new Headers(cookie === undefined ? {} : { cookie }));
    mockGetServerSession.mockResolvedValue(null);
  }

  test('gets the discovery challenge while UTS tokens are accepted', async () => {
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

  test('a route that did not opt in keeps the plain 401 and builds no verifier', async () => {
    anonymous();

    const result = await getUserFromAuth({ adminOnly: false });

    expect(result.authFailedResponse?.status).toBe(401);
    expect(result.authFailedResponse?.headers.get('www-authenticate')).toBeNull();
    expect(result.utsDiscoveryChallenge).toBeUndefined();
    expect(mockVerifierState).not.toHaveBeenCalled();
  });

  test('an unconfigured verifier publishes no challenge', async () => {
    mockVerifierState.mockReturnValue({ status: 'unconfigured', reason: 'fixture' });
    anonymous();

    const result = await getUserFromAuth(ROUTE);

    expect(result.authFailedResponse?.status).toBe(401);
    expect(result.authFailedResponse?.headers.get('www-authenticate')).toBeNull();
    expect(result.utsDiscoveryChallenge).toBeUndefined();
  });

  test('a browser session that could not be checked keeps its retryable 503', async () => {
    setVercelDeployment(DEVELOPMENT_DEPLOYMENT);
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
      setVercelDeployment(UNREGISTERED_DEPLOYMENT);
    }
  });
});

describe('the discovery challenge needs a request that presented no session', () => {
  type AuthResult = Awaited<ReturnType<typeof getUserFromAuth>>;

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
    test.each(['kilo-web-session=handle', '__Host-kilo-web-session=handle'])(
      'with the deployment not serving UTS browser sessions (%j) keeps the plain 401',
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
        setVercelDeployment(DEVELOPMENT_DEPLOYMENT);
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

    test('a request without one still gets the challenge where UTS browser sessions are served', async () => {
      setVercelDeployment(DEVELOPMENT_DEPLOYMENT);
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

test('Web refuses PATs', async () => {
  bearer(createPatString(), { 'x-real-ip': '203.0.113.7' });
  const result = await getUserFromAuth(ROUTE);

  expect(result.user).toBeNull();
  expect(result.credentialsRejected).toBe(true);
  expect(result.utsRefusal).toEqual({ error: 'invalid_token' });
  expect(result.authFailedResponse?.status).toBe(401);
  expect(mockPrewarm).not.toHaveBeenCalled();
});

describe('managed service account suspension', () => {
  async function createServiceAccountFixture(options?: {
    status?: 'active' | 'suspended';
    deletedAt?: string | null;
    withServiceAccountRow?: boolean;
  }) {
    const owner = await insertTestUser();
    const organization = await createTestOrganization(`sa-${crypto.randomUUID()}`, owner.id, 0);
    const serviceAccountId = crypto.randomUUID();
    const kiloUserId = serviceAccountUserId(serviceAccountId);
    const user = await insertTestUser({
      id: kiloUserId,
      is_bot: true,
      blocked_at: null,
      api_token_pepper: crypto.randomUUID(),
    });
    await db.insert(organization_memberships).values({
      organization_id: organization.id,
      kilo_user_id: kiloUserId,
      role: 'member',
    });
    if (options?.withServiceAccountRow !== false) {
      await db.insert(organization_service_accounts).values({
        id: serviceAccountId,
        organization_id: organization.id,
        kilo_user_id: kiloUserId,
        name: 'Test Service Account',
        status: options?.status ?? 'active',
        deleted_at: options?.deletedAt ?? null,
      });
    }
    return { organization, user, serviceAccountId };
  }

  test('refuses suspended service accounts on UTS organization bearer admission and admits active ones', async () => {
    const { organization, user, serviceAccountId } = await createServiceAccountFixture({
      status: 'active',
    });
    const route: RequiredPermissions = {
      adminOnly: false,
      uts: { scope: PROFILE_READ, organizationId: organization.id },
    };
    const token = await utsToken({
      sub: user.id,
      org: organization.id,
      client_id: 'workload-oidc',
      bot_user: true,
    });

    bearer(token);
    const active = await getUserFromAuth(route);
    expect(active.authFailedResponse).toBeNull();
    expect(active.user?.id).toBe(user.id);
    expect(active.organizationId).toBe(organization.id);

    // Organization suspension updates only `organization_service_accounts.status`, leaving
    // `kilocode_users.blocked_at` null and `organization_memberships` intact.
    await db
      .update(organization_service_accounts)
      .set({ status: 'suspended' })
      .where(eq(organization_service_accounts.id, serviceAccountId));

    bearer(token);
    const suspended = await getUserFromAuth(route);
    expect(suspended.user).toBeNull();
    expect(suspended.authorizationRefused).toBe(true);
    expect(suspended.utsRefusal).toEqual({ error: 'access_denied' });
    expect(suspended.authFailedResponse?.status).toBe(403);
    expect(suspended.authFailedResponse?.headers.get('cache-control')).toBe('no-store');
    await expect(suspended.authFailedResponse?.json()).resolves.toEqual({
      success: false,
      error: 'Access denied (service_account_suspended)',
    });

    // Reactivating restores admission.
    await db
      .update(organization_service_accounts)
      .set({ status: 'active' })
      .where(eq(organization_service_accounts.id, serviceAccountId));

    bearer(token);
    const reactivated = await getUserFromAuth(route);
    expect(reactivated.authFailedResponse).toBeNull();
    expect(reactivated.user?.id).toBe(user.id);
  });

  test('refuses suspended service accounts on route-checked UTS organization bearer admission', async () => {
    const { organization, user, serviceAccountId } = await createServiceAccountFixture({
      status: 'active',
    });
    const token = await utsToken({
      sub: user.id,
      org: organization.id,
      client_id: 'workload-oidc',
      bot_user: true,
    });
    const headers = new Headers({ authorization: `Bearer ${token}` });
    const policy = { scope: PROFILE_READ, organizationId: organization.id };

    const active = await getUserFromAccountBearerOrUts(headers, policy, 'route');
    expect(active.authFailedResponse).toBeNull();
    expect(active.user?.id).toBe(user.id);

    await db
      .update(organization_service_accounts)
      .set({ status: 'suspended' })
      .where(eq(organization_service_accounts.id, serviceAccountId));

    const suspended = await getUserFromAccountBearerOrUts(headers, policy, 'route');
    expect(suspended.user).toBeNull();
    expect(suspended.authorizationRefused).toBe(true);
    expect(suspended.utsRefusal).toEqual({ error: 'access_denied' });
    expect(suspended.authFailedResponse?.status).toBe(403);
  });

  test('refuses suspended service accounts on MCP delegated organization bearer admission', async () => {
    const { organization, user, serviceAccountId } = await createServiceAccountFixture({
      status: 'active',
    });
    const target = 'organizations.usageStats';
    const tenant = mcpInvokeTenantForTarget(target, [{ properties: { organizationId: {} } }]);
    const policy: RequiredPermissions = {
      adminOnly: false,
      uts: {
        scope: KILO_API_MCP_CALL_SCOPE,
        requiresSession: true,
        target,
        acceptsOrganization: org =>
          mcpInvokeTenantMatches(org, { organizationId: organization.id }, tenant),
      },
    };
    const token = await utsToken({
      sub: user.id,
      client_id: 'workload-oidc',
      sid: crypto.randomUUID(),
      scope: KILO_API_MCP_CALL_SCOPE,
      target,
      org: organization.id,
      act: { sub: 'kilo-mcp' },
      req: 'kilo-mcp',
      exp: Math.floor(Date.now() / 1000) + 300,
    });

    bearer(token);
    const active = await getUserFromAuth(policy);
    expect(active.authFailedResponse).toBeNull();
    expect(active.user?.id).toBe(user.id);

    await db
      .update(organization_service_accounts)
      .set({ status: 'suspended' })
      .where(eq(organization_service_accounts.id, serviceAccountId));

    bearer(token);
    const suspended = await getUserFromAuth(policy);
    expect(suspended.user).toBeNull();
    expect(suspended.authorizationRefused).toBe(true);
    expect(suspended.utsRefusal).toEqual({ error: 'access_denied' });
    expect(suspended.authFailedResponse?.status).toBe(403);
  });

  test('refuses suspended service accounts on legacy organization bearer admission and admits active ones', async () => {
    const { organization, user, serviceAccountId } = await createServiceAccountFixture({
      status: 'active',
    });
    const token = signTestApiToken(
      user,
      { organizationId: organization.id },
      { expiresIn: KILO_TOKEN_MAX_LIFETIME_SECONDS }
    );

    bearer(token, { [ORGANIZATION_ID_HEADER]: organization.id });
    const active = await getUserFromAuth(ROUTE);
    expect(active.authFailedResponse).toBeNull();
    expect(active.user?.id).toBe(user.id);
    expect(active.organizationId).toBe(organization.id);

    await db
      .update(organization_service_accounts)
      .set({ status: 'suspended' })
      .where(eq(organization_service_accounts.id, serviceAccountId));

    bearer(token, { [ORGANIZATION_ID_HEADER]: organization.id });
    const suspended = await getUserFromAuth(ROUTE);
    expect(suspended.user).toBeNull();
    expect(suspended.authorizationRefused).toBe(true);
    expect(suspended.authFailedResponse?.status).toBe(403);
    await expect(suspended.authFailedResponse?.json()).resolves.toEqual({
      success: false,
      error: 'Access denied (service_account_suspended)',
    });
  });

  test('fails closed for deleted, unlinked, cross-organization, and personal-scope service account bearers', async () => {
    const deleted = await createServiceAccountFixture({
      status: 'active',
      deletedAt: new Date().toISOString(),
    });
    bearer(
      await utsToken({
        sub: deleted.user.id,
        org: deleted.organization.id,
        client_id: 'workload-oidc',
        bot_user: true,
      })
    );
    const deletedResult = await getUserFromAuth({
      adminOnly: false,
      uts: { scope: PROFILE_READ, organizationId: deleted.organization.id },
    });
    expect(deletedResult.user).toBeNull();
    expect(deletedResult.authFailedResponse?.status).toBe(403);
    expect(deletedResult.utsRefusal).toEqual({ error: 'access_denied' });

    const unlinked = await createServiceAccountFixture({ withServiceAccountRow: false });
    bearer(
      await utsToken({
        sub: unlinked.user.id,
        org: unlinked.organization.id,
        client_id: 'workload-oidc',
        bot_user: true,
      })
    );
    const unlinkedResult = await getUserFromAuth({
      adminOnly: false,
      uts: { scope: PROFILE_READ, organizationId: unlinked.organization.id },
    });
    expect(unlinkedResult.user).toBeNull();
    expect(unlinkedResult.authFailedResponse?.status).toBe(403);
    expect(unlinkedResult.utsRefusal).toEqual({ error: 'access_denied' });

    // Even an active service account cannot authenticate without an organization context or for
    // another organization where it has no active service-account row.
    const active = await createServiceAccountFixture({ status: 'active' });
    bearer(
      await utsToken({
        sub: active.user.id,
        client_id: 'workload-oidc',
        bot_user: true,
      })
    );
    const personalUts = await getUserFromAuth(ROUTE);
    expect(personalUts.user).toBeNull();
    expect(personalUts.authFailedResponse?.status).toBe(403);
    await expect(personalUts.authFailedResponse?.json()).resolves.toEqual({
      success: false,
      error: 'Access denied (service_account_org_required)',
    });

    bearer(legacyToken(active.user));
    const personalLegacy = await getUserFromAuth(ROUTE);
    expect(personalLegacy.user).toBeNull();
    expect(personalLegacy.authFailedResponse?.status).toBe(403);
    await expect(personalLegacy.authFailedResponse?.json()).resolves.toEqual({
      success: false,
      error: 'Access denied (service_account_org_required)',
    });

    const otherOwner = await insertTestUser();
    const otherOrg = await createTestOrganization(
      `sa-other-${crypto.randomUUID()}`,
      otherOwner.id,
      0
    );
    await db.insert(organization_memberships).values({
      organization_id: otherOrg.id,
      kilo_user_id: active.user.id,
      role: 'member',
    });
    bearer(
      await utsToken({
        sub: active.user.id,
        org: otherOrg.id,
        client_id: 'workload-oidc',
        bot_user: true,
      })
    );
    const crossOrg = await getUserFromAuth({
      adminOnly: false,
      uts: { scope: PROFILE_READ, organizationId: otherOrg.id },
    });
    expect(crossOrg.user).toBeNull();
    expect(crossOrg.authFailedResponse?.status).toBe(403);
    expect(crossOrg.utsRefusal).toEqual({ error: 'access_denied' });
  });

  test('still admits non-service-account organization bots that do not live in organization_service_accounts', async () => {
    const owner = await insertTestUser();
    const organization = await createTestOrganization(`bot-${crypto.randomUUID()}`, owner.id, 0);
    const botUser = await insertTestUser({
      id: productBotUserId(organization.id, 'code-review'),
      is_bot: true,
      blocked_at: null,
      api_token_pepper: crypto.randomUUID(),
    });
    await db.insert(organization_memberships).values({
      organization_id: organization.id,
      kilo_user_id: botUser.id,
      role: 'member',
    });

    bearer(
      await utsToken({
        sub: botUser.id,
        org: organization.id,
        bot_user: true,
      })
    );
    const utsResult = await getUserFromAuth({
      adminOnly: false,
      uts: { scope: PROFILE_READ, organizationId: organization.id },
    });
    expect(utsResult.authFailedResponse).toBeNull();
    expect(utsResult.user?.id).toBe(botUser.id);

    bearer(
      signTestApiToken(
        botUser,
        { organizationId: organization.id },
        { expiresIn: KILO_TOKEN_MAX_LIFETIME_SECONDS }
      ),
      { [ORGANIZATION_ID_HEADER]: organization.id }
    );
    const legacyResult = await getUserFromAuth(ROUTE);
    expect(legacyResult.authFailedResponse).toBeNull();
    expect(legacyResult.user?.id).toBe(botUser.id);
  });
});
