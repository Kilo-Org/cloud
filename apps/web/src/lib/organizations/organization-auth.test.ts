import type { AsyncLocalStorage as AsyncLocalStorageType } from 'node:async_hooks';
import type * as React from 'react';
import { describe, test, expect, beforeEach, afterEach } from '@jest/globals';
import { getAuthorizedOrgContext } from './organization-auth';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  organization_memberships,
  organization_sso_domains,
  organizations,
  support_access_grant_events,
  support_access_grants,
} from '@kilocode/db/schema';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { NextResponse } from 'next/server';
import { eq, isNotNull } from 'drizzle-orm';
import type { GetAuthResponse, getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import type { User } from '@kilocode/db/schema';
import { failureResult } from '@kilocode/web-shared/lib/maybe-result';
import type * as OrganizationSso from '@kilocode/worker-utils/organization-sso';
import {
  setAdminAccessSinkForTest,
  type AdminAccessEvent,
} from '@kilocode/web-shared/lib/admin/admin-access-log';
import {
  OFF_NETWORK_ADDRESS,
  withAdminStepUpEnabled,
  withEnforcedAdminNetwork,
} from '@/tests/helpers/admin-network.helper';
import { signTestApiToken } from '@kilocode/web-shared/tests/helpers/api-token.helper';
import jwt from 'jsonwebtoken';
import { KILO_TOKEN_VERSION } from '@kilocode/worker-utils/kilo-token';
import {
  issueRuntimeProxyAttestation,
  RUNTIME_PROXY_ATTESTATION_HEADER,
} from '@kilocode/worker-utils/runtime-proxy-attestation';
import { KILO_API_AUDIENCE } from '@kilocode/worker-utils/internal-service-token-audiences';
import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';

type CacheStorage = Map<unknown, Map<string, unknown>>;

jest.mock('react', () => {
  const actual = jest.requireActual('react') as typeof React;
  const { AsyncLocalStorage } = jest.requireActual('node:async_hooks') as {
    AsyncLocalStorage: typeof AsyncLocalStorageType;
  };
  const storage = new AsyncLocalStorage<CacheStorage>();
  return {
    ...actual,
    cache:
      <Args extends unknown[], Result>(fn: (...args: Args) => Result) =>
      (...args: Args): Result => {
        const cache = storage.getStore();
        if (!cache) return fn(...args);
        const key = JSON.stringify(args);
        const byFunction = cache.get(fn) ?? new Map<string, unknown>();
        if (byFunction.has(key)) return byFunction.get(key) as Result;
        const value = fn(...args);
        byFunction.set(key, value);
        cache.set(fn, byFunction);
        return value;
      },
    __cacheStorage: storage,
  };
});

const reactMock = jest.requireMock('react') as {
  __cacheStorage: AsyncLocalStorageType<CacheStorage>;
};
const cacheStorage = reactMock.__cacheStorage;

function withinServerRender<T>(fn: () => Promise<T>): Promise<T> {
  return cacheStorage.run(new Map(), fn);
}

// The REST staff admission reads the request headers for the network check.
// The global `jest` (not the `@jest/globals` binding) lets SWC hoist this mock
// above the imports, so the code under test sees it.
let mockRequestHeaders = new Headers();
jest.mock('next/headers', () => ({ headers: async () => mockRequestHeaders }));

// Records the exact per-event capture arguments for the legacy and UTS warnings.
const mockCaptureMessage = jest.fn();
const mockCaptureEvent = jest.fn();
jest.mock('@sentry/nextjs', () => ({
  ...jest.requireActual<Record<string, unknown>>('@sentry/nextjs'),
  captureMessage: (...args: unknown[]) => mockCaptureMessage(...args),
  captureEvent: (...args: unknown[]) => mockCaptureEvent(...args),
}));

// A test may make the live SSO policy read fail; every other case uses the real decision.
let mockSsoUnavailable = false;
jest.mock('@kilocode/worker-utils/organization-sso', () => {
  const actual = jest.requireActual<typeof OrganizationSso>(
    '@kilocode/worker-utils/organization-sso'
  );
  return {
    ...actual,
    admitsInteractiveOrganizationCredential: (
      ...args: Parameters<typeof actual.admitsInteractiveOrganizationCredential>
    ) =>
      mockSsoUnavailable
        ? Promise.reject(new Error('database unavailable'))
        : actual.admitsInteractiveOrganizationCredential(...args),
  };
});

/** A browser-session sign-in; the staff admission refuses any other credential. */
function sessionAuth(user: User): typeof getUserFromAuth {
  return async () => ({
    user,
    authFailedResponse: null,
    credential: 'session',
    webSessionId: 'test-web-session',
  });
}

/** A verified interactive UTS user bearer, with the SSO method and provenance its grant recorded. */
function utsInteractiveAuth(
  user: User,
  amr: string[] | undefined,
  ssoOrganizationId?: string
): typeof getUserFromAuth {
  return async () => ({
    user,
    authFailedResponse: null,
    userBearerFamily: 'uts',
    utsInteractiveSso: {
      amr,
      ...(ssoOrganizationId === undefined ? {} : { ssoOrganizationId }),
    },
  });
}

type AuthSuccess = Extract<GetAuthResponse, { authFailedResponse: null }>;

/** A non-browser bearer credential as getUserFromAuth reports it. */
function bearerAuth(
  user: User,
  fields: {
    credential?: AuthSuccess['credential'];
    signedOrganizationId?: string;
    tokenSource?: string;
    botId?: string;
    internalApiUse?: boolean;
    cloudAgentAuthority?: AuthSuccess['cloudAgentAuthority'];
    cloudAgentRuntimeProxied?: boolean;
    userBearerFamily?: 'uts';
  } = {}
): typeof getUserFromAuth {
  return async () => ({
    user,
    authFailedResponse: null,
    ...fields,
  });
}

/** A browser-session sign-in with optional SSO provenance, as getUserFromAuth reports it. */
function browserSessionAuth(
  user: User,
  fields: {
    credential?: 'session' | 'uts_session';
    browserSessionFamily?: 'uts';
    ssoSourceOrganizationId?: string;
    browserSessionSsoOrganization?: string;
  } = {}
): typeof getUserFromAuth {
  return async () => ({
    user,
    authFailedResponse: null,
    credential: fields.credential ?? 'session',
    ...(fields.browserSessionFamily === undefined
      ? {}
      : { browserSessionFamily: fields.browserSessionFamily }),
    ...(fields.ssoSourceOrganizationId === undefined
      ? {}
      : { ssoSourceOrganizationId: fields.ssoSourceOrganizationId }),
    ...(fields.browserSessionSsoOrganization === undefined
      ? {}
      : { browserSessionSsoOrganization: fields.browserSessionSsoOrganization }),
  });
}

async function addTestMember(organizationId: string, userId: string) {
  await db.insert(organization_memberships).values({
    organization_id: organizationId,
    kilo_user_id: userId,
    role: 'member',
    invited_by: 'test-admin',
  });
}

async function requireOrganizationSso(organizationId: string, domain: string) {
  await db.insert(organization_sso_domains).values({
    organization_id: organizationId,
    domain,
  });
}

describe('getAuthorizedOrgContext', () => {
  let testOrganizationId: string;

  beforeEach(async () => {
    // Every test starts without a previous test's warning or event, whichever describe ran last.
    mockCaptureMessage.mockClear();
    mockCaptureEvent.mockClear();
    const orgResult = await db
      .insert(organizations)
      .values({
        name: 'Test Organization',
        auto_top_up_enabled: true,
      })
      .returning();
    testOrganizationId = orgResult[0].id;
  });

  afterEach(async () => {
    mockRequestHeaders = new Headers();

    // eslint-disable-next-line drizzle/enforce-delete-with-where
    await db.delete(support_access_grant_events);
    // eslint-disable-next-line drizzle/enforce-delete-with-where
    await db.delete(support_access_grants);
    // eslint-disable-next-line drizzle/enforce-delete-with-where
    await db.delete(organization_memberships);
    // Self-referential organization FKs require unlinking children before deleting all orgs.
    await db
      .update(organizations)
      .set({ parent_organization_id: null })
      .where(isNotNull(organizations.parent_organization_id));
    // eslint-disable-next-line drizzle/enforce-delete-with-where
    await db.delete(organizations);
  });

  describe('admin users', () => {
    test('fails closed when the membership query throws', async () => {
      const adminUser = await insertTestUser({ is_admin: true });
      const events: AdminAccessEvent[] = [];
      setAdminAccessSinkForTest(event => events.push(event));

      const originalSelect = db.select.bind(db);
      const selectSpy = jest.spyOn(db, 'select').mockImplementation((...args) => {
        const builder = originalSelect(...args);
        return new Proxy(builder, {
          get(target, property, receiver) {
            if (property === 'from') {
              return (table: Parameters<typeof target.from>[0]) => {
                if (table === organization_memberships) {
                  throw new Error('membership query failed');
                }
                return target.from(table);
              };
            }
            const value = Reflect.get(target, property, receiver);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        });
      });

      try {
        await expect(
          getAuthorizedOrgContext(testOrganizationId, undefined, {
            getUserFromAuthOverride: sessionAuth(adminUser),
          })
        ).rejects.toThrow('membership query failed');
      } finally {
        selectSpy.mockRestore();
        setAdminAccessSinkForTest(null);
      }

      expect(events).toHaveLength(0);
    });

    test('returns 404 for a missing organization before any step-up or elevation', async () => {
      const adminUser = await insertTestUser({ is_admin: true });
      const events: AdminAccessEvent[] = [];
      setAdminAccessSinkForTest(event => events.push(event));
      try {
        mockRequestHeaders = new Headers({ 'sec-fetch-site': 'same-origin' });
        const result = await withAdminStepUpEnabled(() =>
          getAuthorizedOrgContext(crypto.randomUUID(), undefined, {
            getUserFromAuthOverride: sessionAuth(adminUser),
            requestMethod: 'POST',
          })
        );
        expect(result.success).toBe(false);
        if (!result.success) {
          expect(result.nextResponse.status).toBe(404);
          expect(result.stepUp).toBeUndefined();
        }
      } finally {
        setAdminAccessSinkForTest(null);
      }
      expect(events.filter(event => event.kind === 'kilo_admin_elevation')).toHaveLength(0);
    });

    test('an admin with a qualifying membership keeps the real role without admission', async () => {
      const adminUser = await insertTestUser({ is_admin: true });
      await db.insert(organization_memberships).values({
        organization_id: testOrganizationId,
        kilo_user_id: adminUser.id,
        role: 'member',
      });
      const events: AdminAccessEvent[] = [];
      setAdminAccessSinkForTest(event => events.push(event));

      try {
        // A bearer credential would be refused by the staff admission.
        const result = await getAuthorizedOrgContext(testOrganizationId, undefined, {
          getUserFromAuthOverride: async () => ({ user: adminUser, authFailedResponse: null }),
        });
        expect(result.success).toBe(true);
        if (result.success) {
          expect(result.data.user.role).toBe('member');
          expect(result.data.access).toEqual({ kind: 'member', role: 'member' });
        }
      } finally {
        setAdminAccessSinkForTest(null);
      }
      expect(events).toHaveLength(0);
    });

    test('a bearer admin gets the staff refusal, not a 404', async () => {
      const adminUser = await insertTestUser({ is_admin: true });

      const result = await getAuthorizedOrgContext(testOrganizationId, undefined, {
        getUserFromAuthOverride: async () => ({ user: adminUser, authFailedResponse: null }),
        requestMethod: 'GET',
      });

      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.nextResponse.status).toBe(403);
        expect(result.stepUp).toMatchObject({ code: 'BEARER_NOT_ALLOWED' });
        await expect(result.nextResponse.json()).resolves.toMatchObject({
          error: 'BEARER_NOT_ALLOWED',
        });
      }
    });

    test('an off-network admin gets the network refusal, not a 404', async () => {
      const adminUser = await insertTestUser({ is_admin: true });
      mockRequestHeaders = new Headers(OFF_NETWORK_ADDRESS);

      const result = await withEnforcedAdminNetwork(() =>
        getAuthorizedOrgContext(testOrganizationId, undefined, {
          getUserFromAuthOverride: sessionAuth(adminUser),
          requestMethod: 'GET',
        })
      );

      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.nextResponse.status).toBe(403);
        expect(result.stepUp).toBeUndefined();
        expect(result.adminNetworkDenial).toBe('outside-allowlist');
      }
    });

    test('with step-up on, a staff page render returns the step-up requirement', async () => {
      const adminUser = await insertTestUser({ is_admin: true });

      const result = await withAdminStepUpEnabled(() =>
        getAuthorizedOrgContext(testOrganizationId, undefined, {
          getUserFromAuthOverride: async () => ({
            user: adminUser,
            authFailedResponse: null,
            credential: 'session',
          }),
          surface: 'server-component',
        })
      );

      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.nextResponse.status).toBe(403);
        expect(result.stepUp).toMatchObject({ code: 'SESSION_UNBOUND' });
      }
    });

    test('membershipOnly never reaches the staff branch', async () => {
      const adminUser = await insertTestUser({ is_admin: true });
      const events: AdminAccessEvent[] = [];
      setAdminAccessSinkForTest(event => events.push(event));

      try {
        const refused = await getAuthorizedOrgContext(testOrganizationId, undefined, {
          getUserFromAuthOverride: sessionAuth(adminUser),
          membershipOnly: true,
        });
        expect(refused.success).toBe(false);
        if (!refused.success) expect(refused.nextResponse.status).toBe(404);

        await db.insert(organization_memberships).values({
          organization_id: testOrganizationId,
          kilo_user_id: adminUser.id,
          role: 'admin',
        });
        const admitted = await getAuthorizedOrgContext(testOrganizationId, undefined, {
          getUserFromAuthOverride: sessionAuth(adminUser),
          membershipOnly: true,
        });
        expect(admitted.success).toBe(true);
        if (admitted.success) {
          expect(admitted.data.access).toEqual({ kind: 'member', role: 'admin' });
        }
      } finally {
        setAdminAccessSinkForTest(null);
      }
      expect(events).toHaveLength(0);
    });
  });

  describe('non-admin users', () => {
    test('should allow non-admin users with valid organization membership', async () => {
      const regularUser = await insertTestUser({ is_admin: false });

      await db.insert(organization_memberships).values({
        organization_id: testOrganizationId,
        kilo_user_id: regularUser.id,
        role: 'member',
        invited_by: 'test-admin',
      });

      const mockGetUserFromAuth: typeof getUserFromAuth = async () => ({
        user: regularUser,
        authFailedResponse: null,
      });

      const result = await getAuthorizedOrgContext(testOrganizationId, undefined, {
        getUserFromAuthOverride: mockGetUserFromAuth,
      });

      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.user).toEqual({ ...regularUser, role: 'member' });
        expect(result.data.organization.id).toBe(testOrganizationId);
      }
    });

    test('should deny non-admin users without organization membership', async () => {
      const regularUser = await insertTestUser({ is_admin: false });

      const mockGetUserFromAuth: typeof getUserFromAuth = async () => ({
        user: regularUser,
        authFailedResponse: null,
      });

      const result = await getAuthorizedOrgContext(testOrganizationId, undefined, {
        getUserFromAuthOverride: mockGetUserFromAuth,
      });

      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.nextResponse.status).toBe(404);
        const responseBody = await result.nextResponse.json();
        expect(responseBody.error).toBe('Organization not found');
      }
    });

    test('reuses resolvedAuth without authenticating again and still checks authorization', async () => {
      const regularUser = await insertTestUser({ is_admin: false });
      const resolvedAuth: GetAuthResponse = {
        user: regularUser,
        authFailedResponse: null,
      };
      let overrideCalls = 0;
      const override: typeof getUserFromAuth = async () => {
        overrideCalls += 1;
        throw new Error('getUserFromAuth should not be called for resolved auth');
      };

      const refused = await getAuthorizedOrgContext(testOrganizationId, ['member'], {
        getUserFromAuthOverride: override,
        resolvedAuth,
      });
      expect(refused.success).toBe(false);
      if (!refused.success) expect(refused.nextResponse.status).toBe(404);
      expect(overrideCalls).toBe(0);

      await db.insert(organization_memberships).values({
        organization_id: testOrganizationId,
        kilo_user_id: regularUser.id,
        role: 'member',
        invited_by: 'test-admin',
      });
      const admitted = await getAuthorizedOrgContext(testOrganizationId, ['member'], {
        getUserFromAuthOverride: override,
        resolvedAuth,
      });
      expect(admitted.success).toBe(true);
      if (admitted.success) expect(admitted.data.user.role).toBe('member');
      expect(overrideCalls).toBe(0);
    });

    test('ignores resolvedAuth when a UTS scope is present', async () => {
      const member = await insertTestUser();
      const outsider = await insertTestUser();
      await db.insert(organization_memberships).values({
        organization_id: testOrganizationId,
        kilo_user_id: member.id,
        role: 'member',
        invited_by: 'test-admin',
      });
      const calls: Parameters<typeof getUserFromAuth>[0][] = [];
      const result = await getAuthorizedOrgContext(testOrganizationId, ['member'], {
        resolvedAuth: { user: member, authFailedResponse: null },
        requestHeaders: new Headers(),
        uts: 'kilo-api:organizations.read',
        getUserFromAuthOverride: async opts => {
          calls.push(opts);
          return { user: outsider, authFailedResponse: null };
        },
      });

      expect(calls).toHaveLength(1);
      expect(calls[0]?.uts).toEqual({ scope: 'kilo-api:organizations.read' });
      expect(result.success).toBe(false);
      if (!result.success) expect(result.nextResponse.status).toBe(404);
    });

    test('should allow non-admin users with correct role when roles are specified', async () => {
      const regularUser = await insertTestUser({ is_admin: false });

      await db.insert(organization_memberships).values({
        organization_id: testOrganizationId,
        kilo_user_id: regularUser.id,
        role: 'owner',
        invited_by: 'test-admin',
      });

      const mockGetUserFromAuth: typeof getUserFromAuth = async () => ({
        user: regularUser,
        authFailedResponse: null,
      });

      const result = await getAuthorizedOrgContext(testOrganizationId, ['owner'], {
        getUserFromAuthOverride: mockGetUserFromAuth,
      });

      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.user).toEqual({ ...regularUser, role: 'owner' });
        expect(result.data.organization.id).toBe(testOrganizationId);
      }
    });

    test("reports the claiming organization's WorkOS binding for its SSO policy", async () => {
      const regularUser = await insertTestUser({ is_admin: false });
      await db.insert(organization_memberships).values({
        organization_id: testOrganizationId,
        kilo_user_id: regularUser.id,
        role: 'member',
        invited_by: 'test-admin',
      });
      // A non-interactive credential keeps this test focused on membership reporting
      // rather than the interactive SSO gate.
      const mockGetUserFromAuth: typeof getUserFromAuth = async () => ({
        user: regularUser,
        authFailedResponse: null,
        credential: 'service_assertion',
      });
      const membershipSso = async () => {
        const result = await getAuthorizedOrgContext(testOrganizationId, undefined, {
          getUserFromAuthOverride: mockGetUserFromAuth,
          includeMembershipSso: true,
        });
        if (!result.success) throw new Error('expected an authorized context');
        return result.data.membershipSso;
      };

      await expect(membershipSso()).resolves.toEqual({ status: 'not_required' });

      await db.insert(organization_sso_domains).values({
        organization_id: testOrganizationId,
        domain: 'bindings.example.test',
      });
      // The domain requires SSO, but the organization records no WorkOS binding.
      await expect(membershipSso()).resolves.toEqual({ status: 'misconfigured' });

      await db
        .update(organizations)
        .set({ external_org_id: 'org_binding_fixture' })
        .where(eq(organizations.id, testOrganizationId));
      await expect(membershipSso()).resolves.toEqual({
        status: 'required',
        workosOrganizationId: 'org_binding_fixture',
      });
    });

    test('refuses an interactive UTS bearer without SSO on an SSO-required organization', async () => {
      const user = await insertTestUser({ is_admin: false });
      await db.insert(organization_memberships).values({
        organization_id: testOrganizationId,
        kilo_user_id: user.id,
        role: 'member',
        invited_by: 'test-admin',
      });
      await db.insert(organization_sso_domains).values({
        organization_id: testOrganizationId,
        domain: 'sso-rest.example.test',
      });

      const result = await getAuthorizedOrgContext(testOrganizationId, undefined, {
        getUserFromAuthOverride: utsInteractiveAuth(user, ['google']),
      });

      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.nextResponse.status).toBe(403);
        expect(result.nextResponse.headers.get('cache-control')).toBe('no-store');
        await expect(result.nextResponse.json()).resolves.toEqual({ error: 'sso_required' });
      }
    });

    test('refuses an interactive UTS bearer whose SSO session signed through another organization', async () => {
      const user = await insertTestUser({ is_admin: false });
      await db.insert(organization_memberships).values({
        organization_id: testOrganizationId,
        kilo_user_id: user.id,
        role: 'member',
        invited_by: 'test-admin',
      });
      await db.insert(organization_sso_domains).values({
        organization_id: testOrganizationId,
        domain: 'sso-provenance.example.test',
      });
      await db
        .update(organizations)
        .set({ external_org_id: 'org_target' })
        .where(eq(organizations.id, testOrganizationId));

      const result = await getAuthorizedOrgContext(testOrganizationId, undefined, {
        getUserFromAuthOverride: utsInteractiveAuth(user, ['sso'], 'org_other'),
      });

      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.nextResponse.status).toBe(403);
        await expect(result.nextResponse.json()).resolves.toEqual({ error: 'sso_required' });
      }
    });

    test('admits an interactive UTS bearer whose SSO session signed through this organization', async () => {
      const user = await insertTestUser({ is_admin: false });
      await db.insert(organization_memberships).values({
        organization_id: testOrganizationId,
        kilo_user_id: user.id,
        role: 'member',
        invited_by: 'test-admin',
      });
      await db.insert(organization_sso_domains).values({
        organization_id: testOrganizationId,
        domain: 'sso-provenance.example.test',
      });
      await db
        .update(organizations)
        .set({ external_org_id: 'org_target' })
        .where(eq(organizations.id, testOrganizationId));

      const result = await getAuthorizedOrgContext(testOrganizationId, undefined, {
        getUserFromAuthOverride: utsInteractiveAuth(user, ['sso'], 'org_target'),
      });

      expect(result.success).toBe(true);
      if (result.success) expect(result.data.user.role).toBe('member');
    });

    test('admits an interactive UTS bearer minted before provenance was recorded', async () => {
      const user = await insertTestUser({ is_admin: false });
      await db.insert(organization_memberships).values({
        organization_id: testOrganizationId,
        kilo_user_id: user.id,
        role: 'member',
        invited_by: 'test-admin',
      });
      await db.insert(organization_sso_domains).values({
        organization_id: testOrganizationId,
        domain: 'sso-provenance.example.test',
      });
      await db
        .update(organizations)
        .set({ external_org_id: 'org_target' })
        .where(eq(organizations.id, testOrganizationId));

      const result = await getAuthorizedOrgContext(testOrganizationId, undefined, {
        getUserFromAuthOverride: utsInteractiveAuth(user, ['sso']),
      });

      expect(result.success).toBe(true);
      if (result.success) expect(result.data.user.role).toBe('member');
    });

    test('admits an interactive UTS bearer whose SSO session covers the organization', async () => {
      const user = await insertTestUser({ is_admin: false });
      await db.insert(organization_memberships).values({
        organization_id: testOrganizationId,
        kilo_user_id: user.id,
        role: 'member',
        invited_by: 'test-admin',
      });
      await db.insert(organization_sso_domains).values({
        organization_id: testOrganizationId,
        domain: 'sso-rest.example.test',
      });

      const result = await getAuthorizedOrgContext(testOrganizationId, undefined, {
        getUserFromAuthOverride: utsInteractiveAuth(user, ['sso']),
      });

      expect(result.success).toBe(true);
      if (result.success) expect(result.data.user.role).toBe('member');
    });

    test('keeps a policy read failure retryable', async () => {
      const user = await insertTestUser({ is_admin: false });
      await db.insert(organization_memberships).values({
        organization_id: testOrganizationId,
        kilo_user_id: user.id,
        role: 'member',
        invited_by: 'test-admin',
      });
      mockSsoUnavailable = true;
      try {
        const result = await getAuthorizedOrgContext(testOrganizationId, undefined, {
          getUserFromAuthOverride: utsInteractiveAuth(user, ['sso']),
        });

        expect(result.success).toBe(false);
        if (!result.success) {
          expect(result.nextResponse.status).toBe(503);
          expect(result.nextResponse.headers.get('retry-after')).toBe('5');
          await expect(result.nextResponse.json()).resolves.toEqual({
            error: 'sso_policy_unavailable',
          });
        }
      } finally {
        mockSsoUnavailable = false;
      }
    });

    test('admits a personal UTS bearer to an organization without an SSO policy', async () => {
      const user = await insertTestUser({ is_admin: false });
      await db.insert(organization_memberships).values({
        organization_id: testOrganizationId,
        kilo_user_id: user.id,
        role: 'member',
        invited_by: 'test-admin',
      });

      const result = await getAuthorizedOrgContext(testOrganizationId, undefined, {
        getUserFromAuthOverride: utsInteractiveAuth(user, undefined),
      });

      expect(result.success).toBe(true);
      if (result.success) expect(result.data.user.role).toBe('member');
    });

    test('refuses non-SSO browser sessions on an SSO-required organization', async () => {
      const user = await insertTestUser({ is_admin: false });
      await addTestMember(testOrganizationId, user.id);
      await requireOrganizationSso(testOrganizationId, 'browser-sso-rest.example.test');

      for (const getUserFromAuthOverride of [
        browserSessionAuth(user),
        browserSessionAuth(user, { credential: 'uts_session', browserSessionFamily: 'uts' }),
      ]) {
        const result = await getAuthorizedOrgContext(testOrganizationId, undefined, {
          getUserFromAuthOverride,
        });

        expect(result.success).toBe(false);
        if (!result.success) {
          expect(result.nextResponse.status).toBe(403);
          expect(result.nextResponse.headers.get('cache-control')).toBe('no-store');
          expect(result.browserSessionSsoRequired).toBe(true);
          await expect(result.nextResponse.json()).resolves.toEqual({ error: 'sso_required' });
        }
      }
    });

    test('refuses browser sessions whose SSO provenance belongs to another organization', async () => {
      const user = await insertTestUser({ is_admin: false });
      await addTestMember(testOrganizationId, user.id);
      await requireOrganizationSso(testOrganizationId, 'browser-sso-foreign.example.test');
      await db
        .update(organizations)
        .set({ external_org_id: 'org_browser_target' })
        .where(eq(organizations.id, testOrganizationId));

      for (const getUserFromAuthOverride of [
        browserSessionAuth(user, { ssoSourceOrganizationId: crypto.randomUUID() }),
        browserSessionAuth(user, {
          credential: 'uts_session',
          browserSessionFamily: 'uts',
          browserSessionSsoOrganization: 'org_browser_other',
        }),
      ]) {
        const result = await getAuthorizedOrgContext(testOrganizationId, undefined, {
          getUserFromAuthOverride,
        });

        expect(result.success).toBe(false);
        if (!result.success) {
          expect(result.nextResponse.status).toBe(403);
          expect(result.browserSessionSsoRequired).toBe(true);
          await expect(result.nextResponse.json()).resolves.toEqual({ error: 'sso_required' });
        }
      }
    });

    test('admits browser sessions whose SSO provenance matches the organization', async () => {
      const user = await insertTestUser({ is_admin: false });
      await addTestMember(testOrganizationId, user.id);
      await requireOrganizationSso(testOrganizationId, 'browser-sso-match.example.test');
      await db
        .update(organizations)
        .set({ external_org_id: 'org_browser_direct' })
        .where(eq(organizations.id, testOrganizationId));

      for (const getUserFromAuthOverride of [
        browserSessionAuth(user, { ssoSourceOrganizationId: testOrganizationId }),
        browserSessionAuth(user, {
          credential: 'uts_session',
          browserSessionFamily: 'uts',
          browserSessionSsoOrganization: 'org_browser_direct',
        }),
      ]) {
        const result = await getAuthorizedOrgContext(testOrganizationId, undefined, {
          getUserFromAuthOverride,
        });

        expect(result.success).toBe(true);
        if (result.success) expect(result.data.user.role).toBe('member');
      }
    });

    test('admits browser sessions whose SSO provenance matches a direct parent policy', async () => {
      const user = await insertTestUser({ is_admin: false });
      const [parent] = await db
        .insert(organizations)
        .values({
          name: 'Parent SSO Organization',
          auto_top_up_enabled: true,
          external_org_id: 'org_browser_parent',
        })
        .returning();
      await db
        .update(organizations)
        .set({ parent_organization_id: parent.id })
        .where(eq(organizations.id, testOrganizationId));
      await requireOrganizationSso(parent.id, 'browser-sso-parent.example.test');
      await addTestMember(testOrganizationId, user.id);

      for (const getUserFromAuthOverride of [
        browserSessionAuth(user, { ssoSourceOrganizationId: parent.id }),
        browserSessionAuth(user, {
          credential: 'uts_session',
          browserSessionFamily: 'uts',
          browserSessionSsoOrganization: 'org_browser_parent',
        }),
      ]) {
        const result = await getAuthorizedOrgContext(testOrganizationId, undefined, {
          getUserFromAuthOverride,
        });

        expect(result.success).toBe(true);
        if (result.success) expect(result.data.user.role).toBe('member');
      }
    });

    test('admits a matching browser session when the path organization id is uppercase', async () => {
      const user = await insertTestUser({ is_admin: false });
      await addTestMember(testOrganizationId, user.id);
      await requireOrganizationSso(testOrganizationId, 'browser-sso-case.example.test');

      const result = await getAuthorizedOrgContext(testOrganizationId.toUpperCase(), undefined, {
        getUserFromAuthOverride: browserSessionAuth(user, {
          ssoSourceOrganizationId: testOrganizationId,
        }),
      });

      expect(result.success).toBe(true);
      if (result.success) expect(result.data.organization.id).toBe(testOrganizationId);
    });

    test('admits browser sessions to an organization without an SSO policy', async () => {
      const user = await insertTestUser({ is_admin: false });
      await addTestMember(testOrganizationId, user.id);

      for (const getUserFromAuthOverride of [
        browserSessionAuth(user),
        browserSessionAuth(user, {
          credential: 'uts_session',
          browserSessionFamily: 'uts',
          browserSessionSsoOrganization: 'org_unused',
        }),
      ]) {
        const result = await getAuthorizedOrgContext(testOrganizationId, undefined, {
          getUserFromAuthOverride,
        });

        expect(result.success).toBe(true);
        if (result.success) expect(result.data.user.role).toBe('member');
      }
    });

    test('fails closed for browser sessions when the organization SSO policy is misconfigured', async () => {
      const user = await insertTestUser({ is_admin: false });
      const [parent] = await db
        .insert(organizations)
        .values({ name: 'Misconfigured SSO Parent', auto_top_up_enabled: true })
        .returning();
      await db
        .update(organizations)
        .set({ parent_organization_id: parent.id })
        .where(eq(organizations.id, testOrganizationId));
      await requireOrganizationSso(testOrganizationId, 'browser-sso-misconfigured.example.test');
      await addTestMember(testOrganizationId, user.id);

      const result = await getAuthorizedOrgContext(testOrganizationId, undefined, {
        getUserFromAuthOverride: browserSessionAuth(user),
      });

      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.nextResponse.status).toBe(403);
        expect(result.nextResponse.headers.get('cache-control')).toBe('no-store');
        expect(result.browserSessionSsoRequired).toBe(true);
        await expect(result.nextResponse.json()).resolves.toEqual({ error: 'sso_required' });
      }
    });

    test('keeps a browser SSO policy read failure retryable', async () => {
      const user = await insertTestUser({ is_admin: false });
      await addTestMember(testOrganizationId, user.id);
      await requireOrganizationSso(testOrganizationId, 'browser-sso-unavailable.example.test');

      const originalSelect = db.select.bind(db);
      const selectSpy = jest.spyOn(db, 'select').mockImplementation((...args) => {
        const builder = originalSelect(...args);
        return new Proxy(builder, {
          get(target, property, receiver) {
            if (property === 'from') {
              return (table: Parameters<typeof target.from>[0]) => {
                const fromBuilder = target.from(table);
                return new Proxy(fromBuilder, {
                  get(fromTarget, fromProperty, fromReceiver) {
                    if (fromProperty === 'leftJoin') {
                      return () => {
                        throw new Error('sso policy lookup failed');
                      };
                    }
                    const value = Reflect.get(fromTarget, fromProperty, fromReceiver);
                    return typeof value === 'function' ? value.bind(fromTarget) : value;
                  },
                });
              };
            }
            const value = Reflect.get(target, property, receiver);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        });
      });

      try {
        const result = await getAuthorizedOrgContext(testOrganizationId, undefined, {
          getUserFromAuthOverride: browserSessionAuth(user),
        });

        expect(result.success).toBe(false);
        if (!result.success) {
          expect(result.nextResponse.status).toBe(503);
          expect(result.nextResponse.headers.get('cache-control')).toBe('no-store');
          expect(result.nextResponse.headers.get('retry-after')).toBe('5');
          await expect(result.nextResponse.json()).resolves.toEqual({
            error: 'sso_policy_unavailable',
          });
        }
      } finally {
        selectSpy.mockRestore();
      }
    });

    test('keeps grant-based admission for exempt non-browser bearer credentials', async () => {
      const user = await insertTestUser({ is_admin: false });
      await addTestMember(testOrganizationId, user.id);
      await requireOrganizationSso(testOrganizationId, 'browser-sso-bearers.example.test');
      await db
        .update(organizations)
        .set({ external_org_id: 'org_browser_bearers' })
        .where(eq(organizations.id, testOrganizationId));

      const exemptAuths: (typeof getUserFromAuth)[] = [
        bearerAuth(user, { credential: 'service_assertion' }),
        bearerAuth(user, {
          credential: 'delegated_workload',
          cloudAgentAuthority: { ownerId: user.id } as AuthSuccess['cloudAgentAuthority'],
        }),
        bearerAuth(user, { credential: 'human_bearer', internalApiUse: true }),
        bearerAuth(user, { credential: 'human_bearer', botId: 'bot-123' }),
        bearerAuth({ ...user, is_bot: true }, { credential: 'human_bearer' }),
        bearerAuth(user, { credential: 'delegated_workload', userBearerFamily: 'uts' }),
        bearerAuth(user, { credential: 'human_bearer', cloudAgentRuntimeProxied: true }),
        bearerAuth(user, {
          credential: 'service_assertion',
          userBearerFamily: 'uts',
          signedOrganizationId: testOrganizationId,
        }),
      ];

      for (const getUserFromAuthOverride of exemptAuths) {
        const result = await getAuthorizedOrgContext(testOrganizationId, undefined, {
          getUserFromAuthOverride,
        });

        expect(result.success).toBe(true);
        if (result.success) expect(result.data.user.role).toBe('member');
      }
    });

    test('refuses legacy human bearer credentials on an SSO-required organization', async () => {
      const user = await insertTestUser({ is_admin: false });
      await addTestMember(testOrganizationId, user.id);
      await requireOrganizationSso(testOrganizationId, 'legacy-sso-direct.example.test');
      await db
        .update(organizations)
        .set({ external_org_id: 'org_legacy_direct' })
        .where(eq(organizations.id, testOrganizationId));

      const refusedAuths: (typeof getUserFromAuth)[] = [
        bearerAuth(user, { credential: 'human_bearer' }),
        bearerAuth(user, { credential: 'human_bearer', signedOrganizationId: testOrganizationId }),
        bearerAuth(user, { credential: 'delegated_workload' }),
        bearerAuth(user, { credential: 'delegated_workload', tokenSource: 'kilo-chat' }),
        bearerAuth(user, { credential: 'human_bearer', cloudAgentRuntimeProxied: false }),
      ];

      for (const getUserFromAuthOverride of refusedAuths) {
        const result = await getAuthorizedOrgContext(testOrganizationId, undefined, {
          getUserFromAuthOverride,
        });

        expect(result.success).toBe(false);
        if (!result.success) {
          expect(result.nextResponse.status).toBe(403);
          expect(result.nextResponse.headers.get('cache-control')).toBe('no-store');
          expect(result.browserSessionSsoRequired).toBeUndefined();
          await expect(result.nextResponse.json()).resolves.toEqual({ error: 'sso_required' });
        }
      }
    });

    test('admits a verified runtime-proxied Cloud Agent credential on an SSO-required organization', async () => {
      const user = await insertTestUser({ is_admin: false, api_token_pepper: crypto.randomUUID() });
      await addTestMember(testOrganizationId, user.id);
      await requireOrganizationSso(testOrganizationId, 'runtime-sso-signed.example.test');
      await db
        .update(organizations)
        .set({ external_org_id: 'org_runtime_signed' })
        .where(eq(organizations.id, testOrganizationId));

      const secret = getEnvVariable('NEXTAUTH_SECRET');
      const authorizationId = '00000000-0000-4000-8000-000000000001';
      const resourceId = 'workspace_fixture';
      const token = jwt.sign(
        {
          env: process.env.NODE_ENV,
          version: KILO_TOKEN_VERSION,
          kiloUserId: user.id,
          apiTokenPepper: user.api_token_pepper,
          aud: KILO_API_AUDIENCE,
          runtimeAuthorization: {
            id: authorizationId,
            resourceKind: 'cloud-agent-next',
            resourceId,
          },
        },
        secret,
        { algorithm: 'HS256', expiresIn: 3600 }
      );

      const missingAttestation = await getAuthorizedOrgContext(testOrganizationId, undefined, {
        requestHeaders: new Headers({ authorization: `Bearer ${token}` }),
      });
      expect(missingAttestation.success).toBe(false);
      if (!missingAttestation.success) {
        expect(missingAttestation.nextResponse.status).toBe(401);
      }

      const attestation = await issueRuntimeProxyAttestation({
        secret,
        audience: 'kilo-api',
        userId: user.id,
        authorizationId,
        resourceId,
        bearer: token,
      });
      const result = await getAuthorizedOrgContext(testOrganizationId, undefined, {
        requestHeaders: new Headers({
          authorization: `Bearer ${token}`,
          [RUNTIME_PROXY_ATTESTATION_HEADER]: attestation,
        }),
      });

      expect(result.success).toBe(true);
      if (result.success) expect(result.data.user.role).toBe('member');
    });

    test('refuses real signed legacy bearer tokens through getUserFromAuth on an SSO-required organization', async () => {
      const user = await insertTestUser({ is_admin: false });
      await addTestMember(testOrganizationId, user.id);
      await requireOrganizationSso(testOrganizationId, 'legacy-sso-signed.example.test');
      await db
        .update(organizations)
        .set({ external_org_id: 'org_legacy_signed' })
        .where(eq(organizations.id, testOrganizationId));

      const tokens = [
        signTestApiToken(user, undefined, { expiresIn: 3600 }),
        signTestApiToken(user, { tokenSource: 'kilo-chat' }, { expiresIn: 3600 }),
        signTestApiToken(user, { organizationId: testOrganizationId }, { expiresIn: 3600 }),
      ];

      for (const token of tokens) {
        const result = await getAuthorizedOrgContext(testOrganizationId, undefined, {
          requestHeaders: new Headers({ Authorization: `Bearer ${token}` }),
        });

        expect(result.success).toBe(false);
        if (!result.success) {
          expect(result.nextResponse.status).toBe(403);
          expect(result.nextResponse.headers.get('cache-control')).toBe('no-store');
          expect(result.browserSessionSsoRequired).toBeUndefined();
          await expect(result.nextResponse.json()).resolves.toEqual({ error: 'sso_required' });
        }
      }
    });

    test('refuses legacy human bearer credentials on an inherited parent SSO-required organization', async () => {
      const user = await insertTestUser({ is_admin: false });
      const [parent] = await db
        .insert(organizations)
        .values({
          name: 'Legacy Parent SSO Organization',
          auto_top_up_enabled: true,
          external_org_id: 'org_legacy_parent',
        })
        .returning();
      await db
        .update(organizations)
        .set({ parent_organization_id: parent.id })
        .where(eq(organizations.id, testOrganizationId));
      await requireOrganizationSso(parent.id, 'legacy-sso-parent.example.test');
      await addTestMember(testOrganizationId, user.id);

      const result = await getAuthorizedOrgContext(testOrganizationId, undefined, {
        getUserFromAuthOverride: bearerAuth(user, { credential: 'human_bearer' }),
      });

      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.nextResponse.status).toBe(403);
        expect(result.browserSessionSsoRequired).toBeUndefined();
        await expect(result.nextResponse.json()).resolves.toEqual({ error: 'sso_required' });
      }
    });

    test('refuses legacy human bearer credentials when the organization SSO policy is misconfigured', async () => {
      const user = await insertTestUser({ is_admin: false });
      const [parent] = await db
        .insert(organizations)
        .values({ name: 'Legacy Misconfigured SSO Parent', auto_top_up_enabled: true })
        .returning();
      await db
        .update(organizations)
        .set({ parent_organization_id: parent.id })
        .where(eq(organizations.id, testOrganizationId));
      await requireOrganizationSso(testOrganizationId, 'legacy-sso-misconfigured.example.test');
      await addTestMember(testOrganizationId, user.id);

      const result = await getAuthorizedOrgContext(testOrganizationId, undefined, {
        getUserFromAuthOverride: bearerAuth(user, { credential: 'human_bearer' }),
      });

      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.nextResponse.status).toBe(403);
        expect(result.nextResponse.headers.get('cache-control')).toBe('no-store');
        expect(result.browserSessionSsoRequired).toBeUndefined();
        await expect(result.nextResponse.json()).resolves.toEqual({ error: 'sso_required' });
      }
    });

    test('keeps a legacy bearer SSO policy read failure retryable', async () => {
      const user = await insertTestUser({ is_admin: false });
      await addTestMember(testOrganizationId, user.id);
      await requireOrganizationSso(testOrganizationId, 'legacy-sso-unavailable.example.test');

      const originalSelect = db.select.bind(db);
      const selectSpy = jest.spyOn(db, 'select').mockImplementation((...args) => {
        const builder = originalSelect(...args);
        return new Proxy(builder, {
          get(target, property, receiver) {
            if (property === 'from') {
              return (table: Parameters<typeof target.from>[0]) => {
                const fromBuilder = target.from(table);
                return new Proxy(fromBuilder, {
                  get(fromTarget, fromProperty, fromReceiver) {
                    if (fromProperty === 'leftJoin') {
                      return () => {
                        throw new Error('sso policy lookup failed');
                      };
                    }
                    const value = Reflect.get(fromTarget, fromProperty, fromReceiver);
                    return typeof value === 'function' ? value.bind(fromTarget) : value;
                  },
                });
              };
            }
            const value = Reflect.get(target, property, receiver);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        });
      });

      try {
        const result = await getAuthorizedOrgContext(testOrganizationId, undefined, {
          getUserFromAuthOverride: bearerAuth(user, { credential: 'human_bearer' }),
        });

        expect(result.success).toBe(false);
        if (!result.success) {
          expect(result.nextResponse.status).toBe(503);
          expect(result.nextResponse.headers.get('cache-control')).toBe('no-store');
          expect(result.nextResponse.headers.get('retry-after')).toBe('5');
          expect(result.browserSessionSsoRequired).toBeUndefined();
          await expect(result.nextResponse.json()).resolves.toEqual({
            error: 'sso_policy_unavailable',
          });
        }
      } finally {
        selectSpy.mockRestore();
      }
    });

    test('admits legacy human bearer credentials to an organization without an SSO policy', async () => {
      const user = await insertTestUser({ is_admin: false });
      await addTestMember(testOrganizationId, user.id);

      const result = await getAuthorizedOrgContext(testOrganizationId, undefined, {
        getUserFromAuthOverride: bearerAuth(user, { credential: 'human_bearer' }),
      });

      expect(result.success).toBe(true);
      if (result.success) expect(result.data.user.role).toBe('member');
    });

    test('refuses a non-member with 404 before any browser SSO policy check', async () => {
      const outsider = await insertTestUser({ is_admin: false });
      await requireOrganizationSso(testOrganizationId, 'browser-sso-nonmember.example.test');

      const result = await getAuthorizedOrgContext(testOrganizationId, undefined, {
        getUserFromAuthOverride: browserSessionAuth(outsider),
      });

      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.nextResponse.status).toBe(404);
        expect(result.browserSessionSsoRequired).toBeUndefined();
        await expect(result.nextResponse.json()).resolves.toEqual({
          error: 'Organization not found',
        });
      }
    });

    test('keeps a non-member 404 when the concurrent browser SSO policy read fails', async () => {
      const outsider = await insertTestUser({ is_admin: false });
      await requireOrganizationSso(
        testOrganizationId,
        'browser-sso-nonmember-failure.example.test'
      );

      let policyReadFailed = false;
      const originalSelect = db.select.bind(db);
      const selectSpy = jest.spyOn(db, 'select').mockImplementation((...args) => {
        const builder = originalSelect(...args);
        return new Proxy(builder, {
          get(target, property, receiver) {
            if (property === 'from') {
              return (table: Parameters<typeof target.from>[0]) => {
                const fromBuilder = target.from(table);
                return new Proxy(fromBuilder, {
                  get(fromTarget, fromProperty, fromReceiver) {
                    if (fromProperty === 'leftJoin') {
                      return () => {
                        policyReadFailed = true;
                        throw new Error('sso policy lookup failed');
                      };
                    }
                    const value = Reflect.get(fromTarget, fromProperty, fromReceiver);
                    return typeof value === 'function' ? value.bind(fromTarget) : value;
                  },
                });
              };
            }
            const value = Reflect.get(target, property, receiver);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        });
      });

      try {
        const result = await getAuthorizedOrgContext(testOrganizationId, undefined, {
          getUserFromAuthOverride: browserSessionAuth(outsider),
        });

        expect(policyReadFailed).toBe(true);
        expect(result.success).toBe(false);
        if (!result.success) {
          expect(result.nextResponse.status).toBe(404);
          expect(result.browserSessionSsoRequired).toBeUndefined();
          await expect(result.nextResponse.json()).resolves.toEqual({
            error: 'Organization not found',
          });
        }
      } finally {
        selectSpy.mockRestore();
      }
    });

    test('should deny non-admin users with wrong role when roles are specified', async () => {
      const regularUser = await insertTestUser({ is_admin: false });

      await db.insert(organization_memberships).values({
        organization_id: testOrganizationId,
        kilo_user_id: regularUser.id,
        role: 'member',
        invited_by: 'test-admin',
      });

      const mockGetUserFromAuth: typeof getUserFromAuth = async () => ({
        user: regularUser,
        authFailedResponse: null,
      });

      const result = await getAuthorizedOrgContext(testOrganizationId, ['owner'], {
        getUserFromAuthOverride: mockGetUserFromAuth,
      });

      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.nextResponse.status).toBe(404);
        const responseBody = await result.nextResponse.json();
        expect(responseBody.error).toBe('Organization not found');
      }
    });

    test('should deny non-admin users with membership in different organization', async () => {
      const regularUser = await insertTestUser({ is_admin: false });

      const otherOrgResult = await db
        .insert(organizations)
        .values({
          name: 'Other Organization',
          auto_top_up_enabled: true,
        })
        .returning();
      const otherOrganizationId = otherOrgResult[0].id;

      await db.insert(organization_memberships).values({
        organization_id: otherOrganizationId,
        kilo_user_id: regularUser.id,
        role: 'owner',
        invited_by: 'test-admin',
      });

      const mockGetUserFromAuth: typeof getUserFromAuth = async () => ({
        user: regularUser,
        authFailedResponse: null,
      });

      const result = await getAuthorizedOrgContext(testOrganizationId, undefined, {
        getUserFromAuthOverride: mockGetUserFromAuth,
      });

      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.nextResponse.status).toBe(404);
        const responseBody = await result.nextResponse.json();
        expect(responseBody.error).toBe('Organization not found');
      }
    });

    test('should allow parent organization owners to access child organizations', async () => {
      const parentOwner = await insertTestUser({ is_admin: false });
      const [childOrganization] = await db
        .insert(organizations)
        .values({ name: 'Child Organization', parent_organization_id: testOrganizationId })
        .returning();

      await db.insert(organization_memberships).values({
        organization_id: testOrganizationId,
        kilo_user_id: parentOwner.id,
        role: 'owner',
        invited_by: 'test-admin',
      });

      await db.insert(organization_memberships).values({
        organization_id: childOrganization.id,
        kilo_user_id: parentOwner.id,
        role: 'member',
        invited_by: 'test-admin',
      });

      const mockGetUserFromAuth: typeof getUserFromAuth = async () => ({
        user: parentOwner,
        authFailedResponse: null,
      });

      const result = await getAuthorizedOrgContext(childOrganization.id, undefined, {
        getUserFromAuthOverride: mockGetUserFromAuth,
      });

      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.user).toEqual({ ...parentOwner, role: 'owner' });
        expect(result.data.organization.id).toBe(childOrganization.id);
      }
    });

    test('folds payer family into direct organization authorization when requested', async () => {
      const owner = await insertTestUser({ is_admin: false });
      await db.insert(organization_memberships).values({
        organization_id: testOrganizationId,
        kilo_user_id: owner.id,
        role: 'owner',
        invited_by: 'test-admin',
      });
      await db
        .update(organizations)
        .set({ microdollars_used: 12, total_microdollars_acquired: 50 })
        .where(eq(organizations.id, testOrganizationId));

      const result = await getAuthorizedOrgContext(testOrganizationId, undefined, {
        getUserFromAuthOverride: async () => ({ user: owner, authFailedResponse: null }),
        includePayerFamily: true,
      });

      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.membershipSource).toBe('direct');
        expect(result.data.payerFamily).toMatchObject({
          payerRootOrganizationId: testOrganizationId,
          payerMicrodollarsUsed: 12,
          payerTotalMicrodollarsAcquired: 50,
        });
        expect(typeof result.data.payerFamily?.payerMicrodollarsUsed).toBe('number');
        expect(typeof result.data.payerFamily?.payerTotalMicrodollarsAcquired).toBe('number');
      }
    });

    test('folds the parent root and family totals into inherited child authorization', async () => {
      const parentOwner = await insertTestUser({ is_admin: false });
      const [childOrganization] = await db
        .insert(organizations)
        .values({
          name: 'Child Payer Family Organization',
          parent_organization_id: testOrganizationId,
        })
        .returning();
      await db
        .update(organizations)
        .set({ microdollars_used: 30, total_microdollars_acquired: 200 })
        .where(eq(organizations.id, testOrganizationId));
      await db
        .update(organizations)
        .set({ microdollars_used: 5, total_microdollars_acquired: 50 })
        .where(eq(organizations.id, childOrganization.id));
      await db.insert(organization_memberships).values({
        organization_id: testOrganizationId,
        kilo_user_id: parentOwner.id,
        role: 'owner',
        invited_by: 'test-admin',
      });

      const result = await getAuthorizedOrgContext(childOrganization.id, undefined, {
        getUserFromAuthOverride: async () => ({
          user: parentOwner,
          authFailedResponse: null,
        }),
        includePayerFamily: true,
      });

      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.membershipSource).toBe('inherited');
        expect(result.data.payerFamily).toMatchObject({
          payerRootOrganizationId: testOrganizationId,
          payerMicrodollarsUsed: 35,
          payerTotalMicrodollarsAcquired: 250,
        });
      }
    });

    test('omits payer family from authorization unless requested', async () => {
      const owner = await insertTestUser({ is_admin: false });
      await db.insert(organization_memberships).values({
        organization_id: testOrganizationId,
        kilo_user_id: owner.id,
        role: 'owner',
        invited_by: 'test-admin',
      });

      const result = await getAuthorizedOrgContext(testOrganizationId, undefined, {
        getUserFromAuthOverride: async () => ({ user: owner, authFailedResponse: null }),
      });

      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.payerFamily).toBeUndefined();
      }
    });

    test('should allow parent organization billing managers to access child billing pages', async () => {
      const parentBillingManager = await insertTestUser({ is_admin: false });
      const [childOrganization] = await db
        .insert(organizations)
        .values({ name: 'Child Billing Organization', parent_organization_id: testOrganizationId })
        .returning();

      await db.insert(organization_memberships).values({
        organization_id: testOrganizationId,
        kilo_user_id: parentBillingManager.id,
        role: 'billing_manager',
        invited_by: 'test-admin',
      });

      const mockGetUserFromAuth: typeof getUserFromAuth = async () => ({
        user: parentBillingManager,
        authFailedResponse: null,
      });

      const result = await getAuthorizedOrgContext(
        childOrganization.id,
        ['owner', 'billing_manager'],
        { getUserFromAuthOverride: mockGetUserFromAuth }
      );

      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.user).toEqual({ ...parentBillingManager, role: 'billing_manager' });
        expect(result.data.organization.id).toBe(childOrganization.id);
      }
    });

    test('should deny parent organization members access to child organizations', async () => {
      const parentMember = await insertTestUser({ is_admin: false });
      const [childOrganization] = await db
        .insert(organizations)
        .values({ name: 'Child Member Organization', parent_organization_id: testOrganizationId })
        .returning();

      await db.insert(organization_memberships).values({
        organization_id: testOrganizationId,
        kilo_user_id: parentMember.id,
        role: 'member',
        invited_by: 'test-admin',
      });

      const mockGetUserFromAuth: typeof getUserFromAuth = async () => ({
        user: parentMember,
        authFailedResponse: null,
      });

      const result = await getAuthorizedOrgContext(childOrganization.id, undefined, {
        getUserFromAuthOverride: mockGetUserFromAuth,
      });

      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.nextResponse.status).toBe(404);
      }
    });
  });

  test('denies inherited access when the parent organization is soft-deleted', async () => {
    const parentOwner = await insertTestUser({ is_admin: false });
    const [childOrganization] = await db
      .insert(organizations)
      .values({ name: 'Child Of Deleted Parent', parent_organization_id: testOrganizationId })
      .returning();
    await db.insert(organization_memberships).values({
      organization_id: testOrganizationId,
      kilo_user_id: parentOwner.id,
      role: 'owner',
      invited_by: 'test-admin',
    });
    await db
      .update(organizations)
      .set({ deleted_at: new Date().toISOString() })
      .where(eq(organizations.id, testOrganizationId));

    const result = await getAuthorizedOrgContext(childOrganization.id, undefined, {
      getUserFromAuthOverride: async () => ({
        user: parentOwner,
        authFailedResponse: null,
      }),
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.nextResponse.status).toBe(404);
    }
  });

  test('when on, admits an allowlisted REST read with a support grant', async () => {
    const admin = await insertTestUser({
      is_admin: true,
    });
    const now = new Date();
    await db.insert(support_access_grants).values({
      actor_kilo_user_id: admin.id,
      organization_id: testOrganizationId,
      action_class: 'support_read',
      status: 'active',
      reason: 'investigating a customer report',
      requested_duration_seconds: 1800,
      issued_at: now.toISOString(),
      expires_at: new Date(now.getTime() + 30 * 60 * 1000).toISOString(),
    });

    // The defaults route passes its own `request.method`; a request without a
    // known method is treated as a write, which this read grant never covers.
    const result = await getAuthorizedOrgContext(testOrganizationId, undefined, {
      getUserFromAuthOverride: sessionAuth(admin),
      supportKey: '/api/organizations/[id]/defaults',
      requestMethod: 'GET',
    });

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.user).toEqual({ ...admin, role: 'member' });
      expect(result.data.access).toMatchObject({ kind: 'support', actionClass: 'support_read' });
      expect(result.data.organization.id).toBe(testOrganizationId);
    }
  });

  test('when on, a non-member platform admin support grant is not blocked by customer SSO', async () => {
    const admin = await insertTestUser({ is_admin: true });
    await requireOrganizationSso(testOrganizationId, 'browser-sso-support.example.test');
    const now = new Date();
    await db.insert(support_access_grants).values({
      actor_kilo_user_id: admin.id,
      organization_id: testOrganizationId,
      action_class: 'support_read',
      status: 'active',
      reason: 'investigating a customer report',
      requested_duration_seconds: 1800,
      issued_at: now.toISOString(),
      expires_at: new Date(now.getTime() + 30 * 60 * 1000).toISOString(),
    });

    const result = await getAuthorizedOrgContext(testOrganizationId, undefined, {
      getUserFromAuthOverride: sessionAuth(admin),
      supportKey: '/api/organizations/[id]/defaults',
      requestMethod: 'GET',
    });

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.access).toMatchObject({ kind: 'support', actionClass: 'support_read' });
    }
  });

  test('when on, denies a REST read whose route is not allowlisted', async () => {
    const admin = await insertTestUser({
      is_admin: true,
    });
    const now = new Date();
    await db.insert(support_access_grants).values({
      actor_kilo_user_id: admin.id,
      organization_id: testOrganizationId,
      action_class: 'support_read',
      status: 'active',
      reason: 'investigating a customer report',
      requested_duration_seconds: 1800,
      issued_at: now.toISOString(),
      expires_at: new Date(now.getTime() + 30 * 60 * 1000).toISOString(),
    });

    const result = await getAuthorizedOrgContext(testOrganizationId, undefined, {
      getUserFromAuthOverride: sessionAuth(admin),
      supportKey: '/api/organizations/[id]/user-tokens',
      requestMethod: 'GET',
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.nextResponse.status).toBe(403);
      expect(result.denial).toEqual({
        status: 403,
        reason: 'support_access_not_allowlisted',
        isPlatformAdmin: true,
      });
      await expect(result.nextResponse.json()).resolves.toMatchObject({
        code: 'support_access_not_allowlisted',
      });
    }
  });

  test('when on, a non-member admin without a grant gets a grant-required denial', async () => {
    const admin = await insertTestUser({ is_admin: true });

    const result = await getAuthorizedOrgContext(testOrganizationId, undefined, {
      getUserFromAuthOverride: sessionAuth(admin),
      surface: 'server-component',
      supportKey: '/api/organizations/[id]/defaults',
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.nextResponse.status).toBe(403);
      expect(result.denial).toEqual({
        status: 403,
        reason: 'support_grant_required',
        isPlatformAdmin: true,
      });
      await expect(result.nextResponse.json()).resolves.toMatchObject({
        code: 'support_grant_required',
      });
    }
  });

  test('when on, a grant lookup failure returns a retryable 503', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const originalSelect = db.select.bind(db);
    const selectSpy = jest.spyOn(db, 'select').mockImplementation((...args) => {
      const builder = originalSelect(...args);
      return new Proxy(builder, {
        get(target, property, receiver) {
          if (property === 'from') {
            return (table: Parameters<typeof target.from>[0]) => {
              if (table === support_access_grants) {
                throw new Error('grant lookup failed');
              }
              return target.from(table);
            };
          }
          const value = Reflect.get(target, property, receiver);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
    });
    try {
      const result = await getAuthorizedOrgContext(testOrganizationId, undefined, {
        getUserFromAuthOverride: sessionAuth(admin),
        supportKey: '/api/organizations/[id]/defaults',
      });
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.nextResponse.status).toBe(503);
        expect(result.denial).toEqual({
          status: 503,
          reason: 'support_grant_lookup_failed',
          isPlatformAdmin: true,
        });
        await expect(result.nextResponse.json()).resolves.toMatchObject({
          code: 'support_grant_lookup_failed',
        });
      }
    } finally {
      selectSpy.mockRestore();
    }
  });

  describe('authentication failures', () => {
    test('should return auth failure when getUserFromAuth fails', async () => {
      const authFailedResponse = NextResponse.json(failureResult('Unauthorized'), { status: 401 });

      const mockGetUserFromAuth: typeof getUserFromAuth = async () => ({
        user: null,
        authFailedResponse,
      });

      const result = await getAuthorizedOrgContext(testOrganizationId, undefined, {
        getUserFromAuthOverride: mockGetUserFromAuth,
      });

      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.nextResponse).toBe(authFailedResponse);
      }
    });
  });

  describe('invalid organization ID', () => {
    test('should return error for invalid UUID format', async () => {
      const regularUser = await insertTestUser({ is_admin: false });

      const mockGetUserFromAuth: typeof getUserFromAuth = async () => ({
        user: regularUser,
        authFailedResponse: null,
      });

      const result = await getAuthorizedOrgContext('invalid-uuid', undefined, {
        getUserFromAuthOverride: mockGetUserFromAuth,
      });

      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.nextResponse.status).toBe(400);
      }
    });

    test('should return error for empty organization ID', async () => {
      const regularUser = await insertTestUser({ is_admin: false });

      const mockGetUserFromAuth: typeof getUserFromAuth = async () => ({
        user: regularUser,
        authFailedResponse: null,
      });

      const result = await getAuthorizedOrgContext('', undefined, {
        getUserFromAuthOverride: mockGetUserFromAuth,
      });

      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.nextResponse.status).toBe(400);
      }
    });
  });

  describe('role combinations', () => {
    test('should work with single role requirement', async () => {
      const regularUser = await insertTestUser({ is_admin: false });

      await db.insert(organization_memberships).values({
        organization_id: testOrganizationId,
        kilo_user_id: regularUser.id,
        role: 'member',
        invited_by: 'test-admin',
      });

      const mockGetUserFromAuth: typeof getUserFromAuth = async () => ({
        user: regularUser,
        authFailedResponse: null,
      });

      const result = await getAuthorizedOrgContext(testOrganizationId, ['member'], {
        getUserFromAuthOverride: mockGetUserFromAuth,
      });

      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.user).toEqual({ ...regularUser, role: 'member' });
        expect(result.data.organization.id).toBe(testOrganizationId);
      }
    });

    test('should work with multiple role requirements', async () => {
      const regularUser = await insertTestUser({ is_admin: false });

      await db.insert(organization_memberships).values({
        organization_id: testOrganizationId,
        kilo_user_id: regularUser.id,
        role: 'owner',
        invited_by: 'test-admin',
      });

      const mockGetUserFromAuth: typeof getUserFromAuth = async () => ({
        user: regularUser,
        authFailedResponse: null,
      });

      const result = await getAuthorizedOrgContext(testOrganizationId, ['owner', 'member'], {
        getUserFromAuthOverride: mockGetUserFromAuth,
      });

      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.user).toEqual({ ...regularUser, role: 'owner' });
        expect(result.data.organization.id).toBe(testOrganizationId);
      }
    });

    test('should work with empty roles array (any role allowed)', async () => {
      const regularUser = await insertTestUser({ is_admin: false });

      await db.insert(organization_memberships).values({
        organization_id: testOrganizationId,
        kilo_user_id: regularUser.id,
        role: 'member',
        invited_by: 'test-admin',
      });

      const mockGetUserFromAuth: typeof getUserFromAuth = async () => ({
        user: regularUser,
        authFailedResponse: null,
      });

      const result = await getAuthorizedOrgContext(testOrganizationId, [], {
        getUserFromAuthOverride: mockGetUserFromAuth,
      });

      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.user).toEqual({ ...regularUser, role: 'member' });
        expect(result.data.organization.id).toBe(testOrganizationId);
      }
    });
  });

  describe('UTS bearer', () => {
    test('passes only the route scope to the bearer gate for a personal token', async () => {
      const member = await insertTestUser();
      const calls: Parameters<typeof getUserFromAuth>[0][] = [];

      await getAuthorizedOrgContext(testOrganizationId, undefined, {
        getUserFromAuthOverride: async opts => {
          calls.push(opts);
          return { user: member, authFailedResponse: null };
        },
        uts: 'kilo-api:organizations.read',
      });

      // A personal token names no organization: the gate admits it without an
      // organization binding and membership decides, as on the tRPC receiver.
      expect(calls[0]?.uts).toEqual({ scope: 'kilo-api:organizations.read' });
    });

    test('binds the bearer gate to the path organization for a signed-organization token', async () => {
      const member = await insertTestUser();
      const calls: Parameters<typeof getUserFromAuth>[0][] = [];
      const segment = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
      const token = `${segment({ alg: 'EdDSA', typ: 'at+jwt' })}.${segment({ org: testOrganizationId })}.signature`;

      await getAuthorizedOrgContext(testOrganizationId, undefined, {
        getUserFromAuthOverride: async opts => {
          calls.push(opts);
          return { user: member, authFailedResponse: null };
        },
        requestHeaders: new Headers({ authorization: `Bearer ${token}` }),
        uts: 'kilo-api:organizations.read',
      });

      expect(calls[0]?.uts).toEqual({
        scope: 'kilo-api:organizations.read',
        organizationId: testOrganizationId,
      });
    });

    test('selects utsAlternate with organization binding when the presented token carries that scope', async () => {
      const member = await insertTestUser();
      const calls: Parameters<typeof getUserFromAuth>[0][] = [];
      const segment = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
      const token = `${segment({ alg: 'EdDSA', typ: 'at+jwt' })}.${segment({
        scope: 'kilo-api:permission-policy.read',
        org: testOrganizationId,
      })}.signature`;

      await getAuthorizedOrgContext(testOrganizationId, undefined, {
        getUserFromAuthOverride: async opts => {
          calls.push(opts);
          return { user: member, authFailedResponse: null };
        },
        requestHeaders: new Headers({ authorization: `Bearer ${token}` }),
        uts: 'kilo-api:organizations.read',
        utsAlternate: 'kilo-api:permission-policy.read',
      });

      expect(calls[0]?.uts).toEqual({
        scope: 'kilo-api:permission-policy.read',
        organizationId: testOrganizationId,
      });
    });

    test('carries the UTS marker on a membership success, and only there', async () => {
      const member = await insertTestUser();
      await db.insert(organization_memberships).values({
        organization_id: testOrganizationId,
        kilo_user_id: member.id,
        role: 'member',
      });

      const uts = await getAuthorizedOrgContext(testOrganizationId, undefined, {
        getUserFromAuthOverride: async () => ({
          user: member,
          authFailedResponse: null,
          userBearerFamily: 'uts',
        }),
        uts: 'kilo-api:organizations.read',
      });
      expect(uts.success).toBe(true);
      if (uts.success) expect(uts.data.userBearerFamily).toBe('uts');

      const legacy = await getAuthorizedOrgContext(testOrganizationId, undefined, {
        getUserFromAuthOverride: async () => ({ user: member, authFailedResponse: null }),
      });
      expect(legacy.success).toBe(true);
      if (legacy.success) expect(legacy.data.userBearerFamily).toBeUndefined();
    });

    /**
     * What the bearer gate answers for a UTS user token whose membership the replica admitted:
     * the account without any staff permission, marked as a UTS bearer.
     */
    function utsBearerAuth(user: User): typeof getUserFromAuth {
      return async () => ({
        user: { ...user, is_admin: false, is_super_admin: false },
        authFailedResponse: null,
        organizationId: testOrganizationId,
        userBearerFamily: 'uts',
      });
    }

    const denialEvent = {
      message: 'UTS bearer refused: no qualifying organization membership',
      level: 'warning',
      tags: { source: 'org_auth', uts_org_auth_denial: 'true' },
    };

    test('a membership the replica admitted but the primary refuses gets 404 with a fixed reason', async () => {
      // The gate's replica check passed (the override); the primary holds no membership row.
      const user = await insertTestUser();

      const result = await getAuthorizedOrgContext(testOrganizationId, undefined, {
        getUserFromAuthOverride: utsBearerAuth(user),
        uts: 'kilo-api:organizations.read',
        supportKey: '/api/organizations/[id]/defaults',
      });

      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.nextResponse.status).toBe(404);
        expect(await result.nextResponse.json()).toEqual({ error: 'Organization not found' });
      }
      expect(mockCaptureEvent.mock.calls).toStrictEqual([
        [
          denialEvent,
          {
            data: {
              utsOrgMembershipDenial: expect.any(Symbol),
              routeTemplate: '/api/organizations/[id]/defaults',
            },
          },
        ],
      ]);
      expect(mockCaptureMessage).not.toHaveBeenCalled();
      const sent = JSON.stringify(mockCaptureEvent.mock.calls);
      expect(sent).not.toContain(user.id);
      expect(sent).not.toContain(testOrganizationId);
    });

    test('a primary role below the route requirement gets the same fixed reason', async () => {
      const user = await insertTestUser();
      await db.insert(organization_memberships).values({
        organization_id: testOrganizationId,
        kilo_user_id: user.id,
        role: 'member',
        invited_by: 'test-admin',
      });

      const result = await getAuthorizedOrgContext(testOrganizationId, ['owner'], {
        getUserFromAuthOverride: utsBearerAuth(user),
        uts: 'kilo-api:organizations.write',
      });

      expect(result.success).toBe(false);
      if (!result.success) expect(result.nextResponse.status).toBe(404);
      expect(mockCaptureEvent.mock.calls).toStrictEqual([
        [denialEvent, { data: { utsOrgMembershipDenial: expect.any(Symbol) } }],
      ]);
      expect(mockCaptureMessage).not.toHaveBeenCalled();
      const sent = JSON.stringify(mockCaptureEvent.mock.calls);
      expect(sent).not.toContain(user.id);
      expect(sent).not.toContain(testOrganizationId);
    });

    test('a legacy caller keeps its existing refusal message', async () => {
      const user = await insertTestUser({ is_admin: false });

      const result = await getAuthorizedOrgContext(testOrganizationId, undefined, {
        getUserFromAuthOverride: async () => ({ user, authFailedResponse: null }),
      });

      expect(result.success).toBe(false);
      if (!result.success) expect(result.nextResponse.status).toBe(404);
      expect(mockCaptureEvent).not.toHaveBeenCalled();
      expect(mockCaptureMessage.mock.calls).toStrictEqual([
        [
          `User ${user.id} attempted to access organization ${testOrganizationId} without sufficient permissions`,
          { level: 'warning', tags: { source: 'org_auth' }, extra: undefined },
        ],
      ]);
    });
  });

  describe('legacy signed organization', () => {
    /** An A-bound legacy bearer: the gate reports the signed organization in canonical spelling. */
    function signedAuth(
      user: User,
      signedOrganizationId: string | undefined
    ): typeof getUserFromAuth {
      return async () => ({
        user,
        authFailedResponse: null,
        credential: 'human_bearer',
        ...(signedOrganizationId !== undefined && { signedOrganizationId }),
      });
    }

    test('refuses a differently signed legacy credential before any admission', async () => {
      const user = await insertTestUser({ is_admin: true });
      // The caller could act as staff on the path organization; the signed credential still wins.
      await db.insert(organization_memberships).values({
        organization_id: testOrganizationId,
        kilo_user_id: user.id,
        role: 'owner',
        invited_by: 'test-admin',
      });

      const result = await getAuthorizedOrgContext(testOrganizationId, undefined, {
        getUserFromAuthOverride: signedAuth(user, '22222222-2222-4222-8222-222222222222'),
      });

      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.nextResponse.status).toBe(403);
        await expect(result.nextResponse.json()).resolves.toEqual({ error: 'org_mismatch' });
      }
      expect(mockCaptureEvent).not.toHaveBeenCalled();
      expect(mockCaptureMessage).not.toHaveBeenCalled();
    });

    test('admits a credential whose signed organization differs only in case', async () => {
      const user = await insertTestUser({ is_admin: false });
      await db.insert(organization_memberships).values({
        organization_id: testOrganizationId,
        kilo_user_id: user.id,
        role: 'member',
        invited_by: 'test-admin',
      });

      const result = await getAuthorizedOrgContext(testOrganizationId, undefined, {
        getUserFromAuthOverride: signedAuth(user, testOrganizationId.toUpperCase()),
      });

      expect(result.success).toBe(true);
      if (result.success) expect(result.data.user.role).toBe('member');
    });

    test('keeps an unbound legacy credential on the membership check', async () => {
      const user = await insertTestUser({ is_admin: false });
      await db.insert(organization_memberships).values({
        organization_id: testOrganizationId,
        kilo_user_id: user.id,
        role: 'member',
        invited_by: 'test-admin',
      });

      const result = await getAuthorizedOrgContext(testOrganizationId, undefined, {
        getUserFromAuthOverride: signedAuth(user, undefined),
      });

      expect(result.success).toBe(true);
      if (result.success) expect(result.data.user.role).toBe('member');
    });
  });

  describe('server-component request cache', () => {
    function cachedServerAuth(user: User, fields: Record<string, unknown> = {}) {
      return {
        user,
        authFailedResponse: null,
        credential: 'session',
        ...fields,
      } as unknown as GetAuthResponse;
    }

    test('shares one authorization result for matching arguments within a render', async () => {
      const user = await insertTestUser({ is_admin: false });
      await addTestMember(testOrganizationId, user.id);
      const options = {
        surface: 'server-component' as const,
        resolvedAuth: cachedServerAuth(user),
      };
      let firstResult: Awaited<ReturnType<typeof getAuthorizedOrgContext>> | undefined;

      await withinServerRender(async () => {
        const [first, concurrent] = await Promise.all([
          getAuthorizedOrgContext(testOrganizationId, undefined, options),
          getAuthorizedOrgContext(testOrganizationId, undefined, options),
        ]);
        firstResult = first;
        expect(first.success).toBe(true);
        expect(concurrent).toBe(first);
        await expect(getAuthorizedOrgContext(testOrganizationId, undefined, options)).resolves.toBe(
          first
        );
      });

      const freshResult = await withinServerRender(() =>
        getAuthorizedOrgContext(testOrganizationId, undefined, options)
      );
      expect(freshResult.success).toBe(true);
      expect(freshResult).not.toBe(firstResult);
    });

    test('uses distinct cache keys for different roles, resolved auth, and explicit empty roles', async () => {
      const user = await insertTestUser({ is_admin: false });
      await addTestMember(testOrganizationId, user.id);
      const auth = cachedServerAuth(user);

      await withinServerRender(async () => {
        const member = await getAuthorizedOrgContext(testOrganizationId, ['member'], {
          surface: 'server-component',
          resolvedAuth: auth,
        });
        const admin = await getAuthorizedOrgContext(testOrganizationId, ['admin'], {
          surface: 'server-component',
          resolvedAuth: auth,
        });
        expect(member.success).toBe(true);
        expect(admin.success).toBe(false);
        expect(admin).not.toBe(member);

        const otherAuth = await getAuthorizedOrgContext(testOrganizationId, ['member'], {
          surface: 'server-component',
          resolvedAuth: cachedServerAuth(user, { webSessionId: 'other-session' }),
        });
        expect(otherAuth.success).toBe(true);
        expect(otherAuth).not.toBe(member);

        const unrestricted = await getAuthorizedOrgContext(testOrganizationId, undefined, {
          surface: 'server-component',
          resolvedAuth: auth,
        });
        const emptyRoles = await getAuthorizedOrgContext(testOrganizationId, [], {
          surface: 'server-component',
          resolvedAuth: auth,
        });
        expect(unrestricted.success).toBe(true);
        expect(emptyRoles.success).toBe(true);
        expect(emptyRoles).not.toBe(unrestricted);
      });
    });

    test('bypasses the cache and preserves payerFamily when requested', async () => {
      const user = await insertTestUser({ is_admin: false });
      await addTestMember(testOrganizationId, user.id);
      await db
        .update(organizations)
        .set({ microdollars_used: 12, total_microdollars_acquired: 50 })
        .where(eq(organizations.id, testOrganizationId));
      const auth = cachedServerAuth(user);

      await withinServerRender(async () => {
        const base = await getAuthorizedOrgContext(testOrganizationId, undefined, {
          surface: 'server-component',
          resolvedAuth: auth,
        });
        const withPayerFamily = await getAuthorizedOrgContext(testOrganizationId, undefined, {
          surface: 'server-component',
          resolvedAuth: auth,
          includePayerFamily: true,
        });
        const withPayerFamilyAgain = await getAuthorizedOrgContext(testOrganizationId, undefined, {
          surface: 'server-component',
          resolvedAuth: auth,
          includePayerFamily: true,
        });

        expect(base.success).toBe(true);
        if (base.success) expect(base.data.payerFamily).toBeUndefined();

        expect(withPayerFamily.success).toBe(true);
        if (withPayerFamily.success) {
          expect(withPayerFamily.data.payerFamily).toMatchObject({
            payerRootOrganizationId: testOrganizationId,
            payerMicrodollarsUsed: 12,
            payerTotalMicrodollarsAcquired: 50,
          });
        }
        expect(withPayerFamily).not.toBe(base);
        expect(withPayerFamilyAgain).not.toBe(withPayerFamily);
      });
    });

    test('bypasses the cache when options cannot be shared across the request', async () => {
      const user = await insertTestUser({ is_admin: false });
      await addTestMember(testOrganizationId, user.id);
      const options = {
        surface: 'server-component' as const,
        resolvedAuth: cachedServerAuth(user),
        requestMethod: 'GET',
      };

      await withinServerRender(async () => {
        const first = await getAuthorizedOrgContext(testOrganizationId, undefined, options);
        const second = await getAuthorizedOrgContext(testOrganizationId, undefined, options);
        expect(first.success).toBe(true);
        expect(second.success).toBe(true);
        expect(second).not.toBe(first);
      });
    });
  });
});
