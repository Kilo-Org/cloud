// Mock config.server so dolthub-service imports don't fail on missing env vars
import type * as ConfigServerModule from '@kilocode/web-shared/lib/config.server';
jest.mock('@kilocode/web-shared/lib/config.server', () => {
  const actual = jest.requireActual<typeof ConfigServerModule>(
    '@kilocode/web-shared/lib/config.server'
  );
  return {
    ...actual,
    DOLTHUB_APP_CLIENT_ID: 'dolthub-client-id-test',
    DOLTHUB_APP_CLIENT_SECRET: 'dolthub-client-secret-test',
  };
});

// Don't actually send Sentry events from the test suite — `getDoltHubUser`
// emits warnings when DoltHub is unreachable / returns malformed payloads,
// and the resolveUsername / verifyUpstream tests exercise both happy and
// unhappy paths. We only override the two capture helpers — the rest of
// the module (notably `trpcMiddleware`) must come through actual so the
// trpc init at `lib/trpc/init.ts` keeps working.
jest.mock('@sentry/nextjs', () => ({
  ...jest.requireActual<object>('@sentry/nextjs'),
  captureMessage: jest.fn(),
  captureException: jest.fn(),
}));

import { describe, test, expect, beforeAll, afterAll, afterEach } from '@jest/globals';
import type { Organization, User } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  organization_memberships,
  organizations,
  platform_integrations,
} from '@kilocode/db/schema';
import { eq, and } from 'drizzle-orm';
import { createCallerFactory, createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import { createCallerForRouter, type CallerForRouterOptions } from '@/routers/router-test-caller';
import { dolthubRouter } from './dolthub-router';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { PLATFORM, INTEGRATION_STATUS } from '@/lib/integrations/core/constants';

const testRouter = createTRPCRouter({ dolthub: dolthubRouter });
const createCallerForUser = (userId: string, opts?: CallerForRouterOptions) =>
  createCallerForRouter(testRouter, userId, opts);

describe('dolthubRouter', () => {
  const originalFetch = globalThis.fetch;
  let user: User;

  beforeAll(async () => {
    user = await insertTestUser({
      google_user_email: 'dolthub-router-test@example.com',
      google_user_name: 'DoltHub Router Test',
    });
  });

  afterEach(async () => {
    globalThis.fetch = originalFetch;
    await db
      .delete(platform_integrations)
      .where(
        and(
          eq(platform_integrations.platform, PLATFORM.DOLTHUB),
          eq(platform_integrations.owned_by_user_id, user.id)
        )
      );
  });

  describe('getInstallation', () => {
    test('returns the persisted row when present', async () => {
      await db.insert(platform_integrations).values({
        owned_by_user_id: user.id,
        owned_by_organization_id: null,
        platform: PLATFORM.DOLTHUB,
        integration_type: 'oauth',
        integration_status: INTEGRATION_STATUS.ACTIVE,
        scopes: ['api_read_write'],
        metadata: { access_token: 'token' },
        installed_at: new Date().toISOString(),
      });

      const caller = await createCallerForUser(user.id);
      const result = await caller.dolthub.getInstallation();
      expect(result.installed).toBe(true);
      expect(result.installation).toMatchObject({
        status: 'active',
        scopes: ['api_read_write'],
      });
      expect(result.installation?.installedAt).toBeTruthy();
    });

    test('returns installed: false when no integration exists', async () => {
      const caller = await createCallerForUser(user.id);
      const result = await caller.dolthub.getInstallation();
      expect(result).toEqual({ installed: false, installation: null });
    });

    test('reports an active row carrying suspended_at as not installed', async () => {
      await db.insert(platform_integrations).values({
        owned_by_user_id: user.id,
        owned_by_organization_id: null,
        platform: PLATFORM.DOLTHUB,
        integration_type: 'oauth',
        integration_status: INTEGRATION_STATUS.ACTIVE,
        suspended_at: '2026-06-25T18:00:00.000Z',
        scopes: ['api_read_write'],
        metadata: { access_token: 'token' },
        installed_at: new Date().toISOString(),
      });

      const caller = await createCallerForUser(user.id);
      const result = await caller.dolthub.getInstallation();
      expect(result.installed).toBe(false);
      expect(result.installation).toMatchObject({ status: 'active' });
    });
  });

  describe('disconnect', () => {
    test('removes the integration', async () => {
      await db.insert(platform_integrations).values({
        owned_by_user_id: user.id,
        owned_by_organization_id: null,
        platform: PLATFORM.DOLTHUB,
        integration_type: 'oauth',
        platform_account_login: 'testuser',
        integration_status: INTEGRATION_STATUS.ACTIVE,
        metadata: { access_token: 'token' },
      });

      const caller = await createCallerForUser(user.id);
      const result = await caller.dolthub.disconnect();
      expect(result.success).toBe(true);

      const rows = await db
        .select()
        .from(platform_integrations)
        .where(
          and(
            eq(platform_integrations.platform, PLATFORM.DOLTHUB),
            eq(platform_integrations.owned_by_user_id, user.id)
          )
        );
      expect(rows).toHaveLength(0);
    });
  });

  describe('getInstallationCredentials', () => {
    test('returns null when no integration exists', async () => {
      const caller = await createCallerForUser(user.id);
      const result = await caller.dolthub.getInstallationCredentials();
      expect(result).toBeNull();
    });

    test('returns the access token plus null username when nothing cached yet', async () => {
      await db.insert(platform_integrations).values({
        owned_by_user_id: user.id,
        owned_by_organization_id: null,
        platform: PLATFORM.DOLTHUB,
        integration_type: 'oauth',
        integration_status: INTEGRATION_STATUS.ACTIVE,
        scopes: ['api_read_write'],
        metadata: {
          access_token: 'live-access-token',
          refresh_token: 'r',
          scope: 'api_read_write',
        },
        installed_at: new Date().toISOString(),
      });

      const caller = await createCallerForUser(user.id);
      const result = await caller.dolthub.getInstallationCredentials();
      expect(result).toEqual({ token: 'live-access-token', dolthubUsername: null });
    });

    test('returns the cached username alongside the token when present', async () => {
      await db.insert(platform_integrations).values({
        owned_by_user_id: user.id,
        owned_by_organization_id: null,
        platform: PLATFORM.DOLTHUB,
        integration_type: 'oauth',
        integration_status: INTEGRATION_STATUS.ACTIVE,
        scopes: ['api_read_write'],
        metadata: { access_token: 'tok', dolthub_username: 'me-on-dolthub' },
        installed_at: new Date().toISOString(),
      });

      const caller = await createCallerForUser(user.id);
      const result = await caller.dolthub.getInstallationCredentials();
      expect(result).toEqual({ token: 'tok', dolthubUsername: 'me-on-dolthub' });
    });

    test('returns null when the integration is not active', async () => {
      // Mirrors the `installed` semantics on `getInstallation` so a stale,
      // non-active row never returns credentials through this endpoint.
      await db.insert(platform_integrations).values({
        owned_by_user_id: user.id,
        owned_by_organization_id: null,
        platform: PLATFORM.DOLTHUB,
        integration_type: 'oauth',
        integration_status: INTEGRATION_STATUS.SUSPENDED,
        scopes: ['api_read_write'],
        metadata: { access_token: 'should-not-leak' },
        installed_at: new Date().toISOString(),
      });

      const caller = await createCallerForUser(user.id);
      const result = await caller.dolthub.getInstallationCredentials();
      expect(result).toBeNull();
    });

    test('returns null when an active row carries a suspension timestamp', async () => {
      await db.insert(platform_integrations).values({
        owned_by_user_id: user.id,
        owned_by_organization_id: null,
        platform: PLATFORM.DOLTHUB,
        integration_type: 'oauth',
        integration_status: INTEGRATION_STATUS.ACTIVE,
        suspended_at: '2026-06-25T18:00:00.000Z',
        scopes: ['api_read_write'],
        metadata: { access_token: 'should-not-leak' },
        installed_at: new Date().toISOString(),
      });

      const caller = await createCallerForUser(user.id);
      const result = await caller.dolthub.getInstallationCredentials();
      expect(result).toBeNull();
    });
  });

  // An organization DoltHub token is a credential: only a real billing
  // membership reads it. A platform admin without one gets the ordinary
  // non-member refusal.

  describe('getInstallationCredentials for an organization', () => {
    let owner: User;
    let member: User;
    let staff: User;
    let organization: Organization;

    beforeAll(async () => {
      owner = await insertTestUser();

      member = await insertTestUser();
      staff = await insertTestUser({ is_admin: true });
      organization = await createTestOrganization(`DoltHub ${crypto.randomUUID()}`, owner.id, 0);
      await db
        .insert(organization_memberships)
        .values({ organization_id: organization.id, kilo_user_id: member.id, role: 'member' });
      await db.insert(platform_integrations).values({
        owned_by_organization_id: organization.id,
        platform: PLATFORM.DOLTHUB,
        integration_type: 'oauth',
        integration_status: INTEGRATION_STATUS.ACTIVE,
        scopes: ['api_read_write'],
        metadata: { access_token: 'org-fixture-token' },
        installed_at: new Date().toISOString(),
      });
    });

    afterAll(async () => {
      await db
        .delete(platform_integrations)
        .where(eq(platform_integrations.owned_by_organization_id, organization.id));
      await db.delete(organizations).where(eq(organizations.id, organization.id));
    });

    test('refuses a platform admin without a membership', async () => {
      const caller = await createCallerForUser(staff.id);
      await expect(
        caller.dolthub.getInstallationCredentials({ organizationId: organization.id })
      ).rejects.toMatchObject({
        code: 'UNAUTHORIZED',
        message: 'You do not have access to this organization',
      });
    });

    test('refuses an ordinary member', async () => {
      const caller = await createCallerForUser(member.id);
      await expect(
        caller.dolthub.getInstallationCredentials({ organizationId: organization.id })
      ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    });

    test('returns the token to the owner', async () => {
      const caller = await createCallerForUser(owner.id);
      const result = await caller.dolthub.getInstallationCredentials({
        organizationId: organization.id,
      });
      expect(result).toEqual({ token: 'org-fixture-token', dolthubUsername: null });
    });
  });

  describe('rememberUsername', () => {
    test('errors with PRECONDITION_FAILED when no integration exists', async () => {
      const caller = await createCallerForUser(user.id);
      await expect(caller.dolthub.rememberUsername({ username: 'me' })).rejects.toMatchObject({
        code: 'PRECONDITION_FAILED',
      });
    });

    test('rejects an active row with suspended_at set', async () => {
      await db.insert(platform_integrations).values({
        owned_by_user_id: user.id,
        owned_by_organization_id: null,
        platform: PLATFORM.DOLTHUB,
        integration_type: 'oauth',
        integration_status: INTEGRATION_STATUS.ACTIVE,
        suspended_at: '2026-09-04T00:00:00.000Z',
        metadata: { access_token: 'suspended-token' },
        installed_at: new Date().toISOString(),
      });

      const caller = await createCallerForUser(user.id);
      await expect(caller.dolthub.rememberUsername({ username: 'me' })).rejects.toMatchObject({
        code: 'PRECONDITION_FAILED',
      });
    });

    test('persists the username on the integration metadata', async () => {
      const [inserted] = await db
        .insert(platform_integrations)
        .values({
          owned_by_user_id: user.id,
          owned_by_organization_id: null,
          platform: PLATFORM.DOLTHUB,
          integration_type: 'oauth',
          integration_status: INTEGRATION_STATUS.ACTIVE,
          metadata: { access_token: 'tok', refresh_token: 'r' },
          installed_at: new Date().toISOString(),
        })
        .returning();

      const caller = await createCallerForUser(user.id);
      await caller.dolthub.rememberUsername({ username: 'me-on-dolthub' });

      const [reloaded] = await db
        .select()
        .from(platform_integrations)
        .where(eq(platform_integrations.id, inserted!.id));
      const meta = reloaded!.metadata as {
        access_token: string;
        refresh_token: string;
        dolthub_username: string;
      };
      expect(meta.access_token).toBe('tok');
      expect(meta.refresh_token).toBe('r');
      expect(meta.dolthub_username).toBe('me-on-dolthub');
    });

    test('rejects usernames with invalid characters', async () => {
      await db.insert(platform_integrations).values({
        owned_by_user_id: user.id,
        owned_by_organization_id: null,
        platform: PLATFORM.DOLTHUB,
        integration_type: 'oauth',
        integration_status: INTEGRATION_STATUS.ACTIVE,
        metadata: { access_token: 'tok' },
      });

      const caller = await createCallerForUser(user.id);
      await expect(caller.dolthub.rememberUsername({ username: 'has spaces' })).rejects.toThrow(
        /Invalid DoltHub username/
      );
      await expect(caller.dolthub.rememberUsername({ username: 'foo/bar' })).rejects.toThrow(
        /Invalid DoltHub username/
      );
    });
  });

  describe('resolveUsername', () => {
    test('returns null when no integration exists', async () => {
      const caller = await createCallerForUser(user.id);
      const result = await caller.dolthub.resolveUsername();
      expect(result).toBeNull();
    });

    test('returns the cached username when present', async () => {
      await db.insert(platform_integrations).values({
        owned_by_user_id: user.id,
        owned_by_organization_id: null,
        platform: PLATFORM.DOLTHUB,
        integration_type: 'oauth',
        integration_status: INTEGRATION_STATUS.ACTIVE,
        metadata: { access_token: 'tok', dolthub_username: 'cached-user' },
      });

      const caller = await createCallerForUser(user.id);
      const result = await caller.dolthub.resolveUsername();
      expect(result).toEqual({ username: 'cached-user' });
    });

    test('returns null when an active row carries a suspension timestamp', async () => {
      await db.insert(platform_integrations).values({
        owned_by_user_id: user.id,
        owned_by_organization_id: null,
        platform: PLATFORM.DOLTHUB,
        integration_type: 'oauth',
        integration_status: INTEGRATION_STATUS.ACTIVE,
        suspended_at: '2026-06-25T18:00:00.000Z',
        metadata: { access_token: 'tok', dolthub_username: 'cached-user' },
      });

      const caller = await createCallerForUser(user.id);
      const result = await caller.dolthub.resolveUsername();
      expect(result).toBeNull();
    });

    test('fetches /user when no cached username and persists the result', async () => {
      await db.insert(platform_integrations).values({
        owned_by_user_id: user.id,
        owned_by_organization_id: null,
        platform: PLATFORM.DOLTHUB,
        integration_type: 'oauth',
        integration_status: INTEGRATION_STATUS.ACTIVE,
        metadata: { access_token: 'tok' },
      });

      globalThis.fetch = jest.fn(
        async () => new Response(JSON.stringify({ username: 'fresh-user' }), { status: 200 })
      ) as unknown as typeof fetch;

      const caller = await createCallerForUser(user.id);
      const result = await caller.dolthub.resolveUsername();
      expect(result).toEqual({ username: 'fresh-user' });
    });
  });

  describe('verifyUpstream', () => {
    test('public-repo probe runs unauthenticated even when an OAuth token is installed', async () => {
      // Regression: forwarding the token directly trips DoltHub's
      // "Calls authenticated with a token must include a refName"
      // 400. The router resolves an installation but the service runs
      // a public probe first, escalating to auth only if needed.
      await db.insert(platform_integrations).values({
        owned_by_user_id: user.id,
        owned_by_organization_id: null,
        platform: PLATFORM.DOLTHUB,
        integration_type: 'oauth',
        integration_status: INTEGRATION_STATUS.ACTIVE,
        metadata: { access_token: 'oauth-token-1' },
      });

      const seenAuth: (string | null)[] = [];
      globalThis.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        seenAuth.push(new Headers(init?.headers).get('authorization'));
        expect(String(input)).toContain('/api/v1alpha1/foo/bar');
        return new Response(
          JSON.stringify({ query_execution_status: 'Success', commit_ref: 'main' }),
          { status: 200 }
        );
      }) as unknown as typeof fetch;

      const caller = await createCallerForUser(user.id);
      const result = await caller.dolthub.verifyUpstream({ upstream: 'foo/bar' });
      expect(result).toEqual({ exists: true, defaultBranch: 'main' });
      // Stage 1 is the only call that fires for a public hit, and it
      // must be unauthenticated.
      expect(seenAuth).toEqual([null]);
    });

    test('escalates to authenticated /main probe for private repos', async () => {
      await db.insert(platform_integrations).values({
        owned_by_user_id: user.id,
        owned_by_organization_id: null,
        platform: PLATFORM.DOLTHUB,
        integration_type: 'oauth',
        integration_status: INTEGRATION_STATUS.ACTIVE,
        metadata: { access_token: 'oauth-token-1' },
      });

      let call = 0;
      const seen: { url: string; auth: string | null }[] = [];
      globalThis.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        call += 1;
        seen.push({
          url: String(input),
          auth: new Headers(init?.headers).get('authorization'),
        });
        if (call === 1) {
          // Stage 1: anonymous probe sees private repo as missing.
          return new Response(
            JSON.stringify({
              query_execution_status: 'Error',
              query_execution_message: 'no such repository',
            }),
            { status: 400 }
          );
        }
        // Stage 2: authenticated /main probe resolves.
        return new Response(
          JSON.stringify({ query_execution_status: 'Success', commit_ref: 'main' }),
          { status: 200 }
        );
      }) as unknown as typeof fetch;

      const caller = await createCallerForUser(user.id);
      const result = await caller.dolthub.verifyUpstream({ upstream: 'me/private' });
      expect(result).toEqual({ exists: true, defaultBranch: 'main' });
      expect(seen[0]?.auth).toBeNull();
      expect(seen[1]?.auth).toBe('token oauth-token-1');
      expect(seen[1]?.url).toContain('/me/private/main?');
    });

    test('withholds the OAuth token for an active row carrying suspended_at', async () => {
      await db.insert(platform_integrations).values({
        owned_by_user_id: user.id,
        owned_by_organization_id: null,
        platform: PLATFORM.DOLTHUB,
        integration_type: 'oauth',
        integration_status: INTEGRATION_STATUS.ACTIVE,
        suspended_at: '2026-06-25T18:00:00.000Z',
        metadata: { access_token: 'oauth-token-1' },
      });

      const seenAuth: (string | null)[] = [];
      const fetchCalls = jest.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        seenAuth.push(new Headers(init?.headers).get('authorization'));
        return new Response(
          JSON.stringify({
            query_execution_status: 'Error',
            query_execution_message: 'no such repository',
          }),
          { status: 400 }
        );
      });
      globalThis.fetch = fetchCalls as unknown as typeof fetch;

      const caller = await createCallerForUser(user.id);
      const result = await caller.dolthub.verifyUpstream({ upstream: 'me/private' });
      expect(result).toEqual({ exists: false, reason: 'Repository not found (HTTP 400)' });
      expect(fetchCalls).toHaveBeenCalledTimes(1);
      expect(seenAuth).toEqual([null]);
    });

    test('still works without an installation (public-repo probe with no token)', async () => {
      const seenAuth: (string | null)[] = [];
      const fetchCalls = jest.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        seenAuth.push(headers.get('authorization'));
        return new Response(
          JSON.stringify({
            query_execution_status: 'Error',
            query_execution_message: 'no such repository: synthetic-dolthub-router-marker',
          }),
          { status: 400 }
        );
      });
      globalThis.fetch = fetchCalls as unknown as typeof fetch;

      const caller = await createCallerForUser(user.id);
      const result = await caller.dolthub.verifyUpstream({ upstream: 'never/exists' });
      expect(result).toEqual({ exists: false, reason: 'Repository not found (HTTP 400)' });
      // No installation → only the unauthenticated probe runs; no
      // authenticated fallback because we have no token to escalate
      // with.
      expect(fetchCalls).toHaveBeenCalledTimes(1);
      expect(seenAuth).toEqual([null]);
    });

    test('rejects malformed upstream input', async () => {
      const caller = await createCallerForUser(user.id);
      await expect(caller.dolthub.verifyUpstream({ upstream: 'no-slash' })).rejects.toThrow(
        /Must be in the format owner\/repo/
      );
    });
  });

  // A legacy API token or UTS bearer signs the organization it may read. A subject
  // who is a billing member of two organizations must not read the other one's
  // DoltHub token.
  describe('getInstallationCredentials credential-organization binding', () => {
    let organizationA: Organization;
    let organizationB: Organization;
    let orgAdmin: User;

    beforeAll(async () => {
      const owner = await insertTestUser();
      orgAdmin = await insertTestUser();
      organizationA = await createTestOrganization(
        `DoltHub bound A ${crypto.randomUUID()}`,
        owner.id,
        0
      );
      organizationB = await createTestOrganization(
        `DoltHub bound B ${crypto.randomUUID()}`,
        owner.id,
        0
      );
      // Admin membership of both organizations: the membership check alone admits either.
      await db.insert(organization_memberships).values([
        {
          organization_id: organizationA.id,
          kilo_user_id: orgAdmin.id,
          role: 'admin',
        },
        {
          organization_id: organizationB.id,
          kilo_user_id: orgAdmin.id,
          role: 'admin',
        },
      ]);
      await db.insert(platform_integrations).values([
        {
          owned_by_organization_id: organizationA.id,
          platform: PLATFORM.DOLTHUB,
          integration_type: 'oauth',
          integration_status: INTEGRATION_STATUS.ACTIVE,
          scopes: ['api_read_write'],
          metadata: { access_token: 'org-a-token' },
          installed_at: new Date().toISOString(),
        },
        {
          // The expired token makes the credential service refresh over the network
          // when it runs, so a request that reaches it cannot stay silent.
          owned_by_organization_id: organizationB.id,
          platform: PLATFORM.DOLTHUB,
          integration_type: 'oauth',
          integration_status: INTEGRATION_STATUS.ACTIVE,
          scopes: ['api_read_write'],
          metadata: {
            access_token: 'org-b-token',
            refresh_token: 'org-b-refresh',
            expires_at: Date.now() - 60_000,
          },
          installed_at: new Date().toISOString(),
        },
      ]);
    });

    afterAll(async () => {
      await db
        .delete(platform_integrations)
        .where(eq(platform_integrations.owned_by_organization_id, organizationA.id));
      await db
        .delete(platform_integrations)
        .where(eq(platform_integrations.owned_by_organization_id, organizationB.id));
      await db
        .delete(organization_memberships)
        .where(eq(organization_memberships.organization_id, organizationA.id));
      await db
        .delete(organization_memberships)
        .where(eq(organization_memberships.organization_id, organizationB.id));
      await db.delete(organizations).where(eq(organizations.id, organizationA.id));
      await db.delete(organizations).where(eq(organizations.id, organizationB.id));
      await db
        .delete(platform_integrations)
        .where(eq(platform_integrations.owned_by_user_id, orgAdmin.id));
    });

    /** A bearer whose own credential signs `signedOrganizationId`. */
    function signedCaller(user: User, signedOrganizationId: string) {
      return createCallerFactory(testRouter)({
        user,
        authViaToken: true,
        credential: 'human_bearer',
        signedOrganizationId,
      });
    }

    test('refuses the other organization before the token is read', async () => {
      const fetchSpy = jest.fn(async () => {
        throw new Error('the credential service must not run');
      });
      globalThis.fetch = fetchSpy as unknown as typeof fetch;

      await expect(
        signedCaller(orgAdmin, organizationA.id).dolthub.getInstallationCredentials({
          organizationId: organizationB.id,
        })
      ).rejects.toMatchObject({
        code: 'FORBIDDEN',
        message: 'Organization does not match the credential',
      });

      expect(fetchSpy).not.toHaveBeenCalled();
      const [stored] = await db
        .select()
        .from(platform_integrations)
        .where(eq(platform_integrations.owned_by_organization_id, organizationB.id));
      expect(stored?.metadata).toMatchObject({ access_token: 'org-b-token' });
    });

    test('decides the credential binding before the membership read', async () => {
      // A subject with no membership at all still fails on the credential binding, so
      // the guard cannot be an after-the-fact check on a membership that admitted it.
      const outsider = await insertTestUser();
      await expect(
        signedCaller(outsider, organizationA.id).dolthub.getInstallationCredentials({
          organizationId: organizationB.id,
        })
      ).rejects.toThrow('Organization does not match the credential');
    });

    test('reads the token of the organization the credential signs', async () => {
      const caller = signedCaller(orgAdmin, organizationA.id);
      const result = await caller.dolthub.getInstallationCredentials({
        organizationId: organizationA.id,
      });

      expect(result).toEqual({ token: 'org-a-token', dolthubUsername: null });
    });

    test('leaves a personal read unchanged', async () => {
      await db.insert(platform_integrations).values({
        owned_by_user_id: orgAdmin.id,
        owned_by_organization_id: null,
        platform: PLATFORM.DOLTHUB,
        integration_type: 'oauth',
        integration_status: INTEGRATION_STATUS.ACTIVE,
        scopes: ['api_read_write'],
        metadata: { access_token: 'personal-token' },
        installed_at: new Date().toISOString(),
      });

      const caller = await createCallerForUser(orgAdmin.id);
      await expect(caller.dolthub.getInstallationCredentials()).resolves.toEqual({
        token: 'personal-token',
        dolthubUsername: null,
      });
    });

    test('refuses a personal read when the signed credential omits its organization', async () => {
      await db.insert(platform_integrations).values({
        owned_by_user_id: orgAdmin.id,
        owned_by_organization_id: null,
        platform: PLATFORM.DOLTHUB,
        integration_type: 'oauth',
        integration_status: INTEGRATION_STATUS.ACTIVE,
        scopes: ['api_read_write'],
        metadata: { access_token: 'personal-token' },
        installed_at: new Date().toISOString(),
      });

      const fetchSpy = jest.fn(async () => {
        throw new Error('the credential service must not run');
      });
      globalThis.fetch = fetchSpy as unknown as typeof fetch;

      // The omitted target is the personal namespace, which the signed credential never covers.
      await expect(
        signedCaller(orgAdmin, organizationA.id).dolthub.getInstallationCredentials()
      ).rejects.toMatchObject({
        code: 'FORBIDDEN',
        message: 'Organization does not match the credential',
      });
      expect(fetchSpy).not.toHaveBeenCalled();
    });
  });

  // disconnect resolves the caller's own owner when organizationId is omitted. A credential
  // signed for an organization must not reach that personal owner, with a personal integration
  // and an organization integration both present to tell the two apart.
  describe('disconnect credential-organization binding', () => {
    let organizationA: Organization;
    let signedUser: User;

    beforeAll(async () => {
      const owner = await insertTestUser();
      signedUser = await insertTestUser();
      organizationA = await createTestOrganization(
        `DoltHub disconnect ${crypto.randomUUID()}`,
        owner.id,
        0
      );
      await db.insert(organization_memberships).values({
        organization_id: organizationA.id,
        kilo_user_id: signedUser.id,
        role: 'billing_manager',
      });
      await db.insert(platform_integrations).values([
        {
          owned_by_user_id: signedUser.id,
          owned_by_organization_id: null,
          platform: PLATFORM.DOLTHUB,
          integration_type: 'oauth',
          integration_status: INTEGRATION_STATUS.ACTIVE,
          metadata: { access_token: 'personal-token' },
          installed_at: new Date().toISOString(),
        },
        {
          owned_by_user_id: null,
          owned_by_organization_id: organizationA.id,
          platform: PLATFORM.DOLTHUB,
          integration_type: 'oauth',
          integration_status: INTEGRATION_STATUS.ACTIVE,
          metadata: { access_token: 'organization-token' },
          installed_at: new Date().toISOString(),
        },
      ]);
    });

    afterAll(async () => {
      await db
        .delete(platform_integrations)
        .where(
          and(
            eq(platform_integrations.platform, PLATFORM.DOLTHUB),
            eq(platform_integrations.owned_by_user_id, signedUser.id)
          )
        );
      await db
        .delete(platform_integrations)
        .where(
          and(
            eq(platform_integrations.platform, PLATFORM.DOLTHUB),
            eq(platform_integrations.owned_by_organization_id, organizationA.id)
          )
        );
      await db
        .delete(organization_memberships)
        .where(eq(organization_memberships.organization_id, organizationA.id));
      await db.delete(organizations).where(eq(organizations.id, organizationA.id));
    });

    test('refuses an omitted organization for a signed credential and deletes neither row', async () => {
      const caller = createCallerFactory(testRouter)({
        user: signedUser,
        authViaToken: true,
        credential: 'human_bearer',
        signedOrganizationId: organizationA.id,
      });

      await expect(caller.dolthub.disconnect()).rejects.toMatchObject({
        code: 'FORBIDDEN',
        message: 'Organization does not match the credential',
      });

      const [personal] = await db
        .select()
        .from(platform_integrations)
        .where(
          and(
            eq(platform_integrations.platform, PLATFORM.DOLTHUB),
            eq(platform_integrations.owned_by_user_id, signedUser.id)
          )
        );
      expect(personal).toBeDefined();
      const [organization] = await db
        .select()
        .from(platform_integrations)
        .where(
          and(
            eq(platform_integrations.platform, PLATFORM.DOLTHUB),
            eq(platform_integrations.owned_by_organization_id, organizationA.id)
          )
        );
      expect(organization).toBeDefined();
    });

    test('disconnects the personal integration for an unbound credential', async () => {
      const caller = await createCallerForUser(signedUser.id);

      await expect(caller.dolthub.disconnect()).resolves.toEqual({ success: true });

      const personalRows = await db
        .select()
        .from(platform_integrations)
        .where(
          and(
            eq(platform_integrations.platform, PLATFORM.DOLTHUB),
            eq(platform_integrations.owned_by_user_id, signedUser.id)
          )
        );
      expect(personalRows).toHaveLength(0);
      // The organization's integration is untouched by the personal disconnect.
      const [organization] = await db
        .select()
        .from(platform_integrations)
        .where(
          and(
            eq(platform_integrations.platform, PLATFORM.DOLTHUB),
            eq(platform_integrations.owned_by_organization_id, organizationA.id)
          )
        );
      expect(organization).toBeDefined();
    });
  });

  describe('organization management roles', () => {
    let owner: User;
    let orgAdmin: User;
    let billingManager: User;
    let organization: Organization;

    beforeAll(async () => {
      owner = await insertTestUser();
      orgAdmin = await insertTestUser();
      billingManager = await insertTestUser();
      organization = await createTestOrganization(
        `DoltHub roles ${crypto.randomUUID()}`,
        owner.id,
        0
      );
      await db.insert(organization_memberships).values([
        {
          organization_id: organization.id,
          kilo_user_id: orgAdmin.id,
          role: 'admin',
        },
        {
          organization_id: organization.id,
          kilo_user_id: billingManager.id,
          role: 'billing_manager',
        },
      ]);
      await db.insert(platform_integrations).values({
        owned_by_organization_id: organization.id,
        platform: PLATFORM.DOLTHUB,
        integration_type: 'oauth',
        integration_status: INTEGRATION_STATUS.ACTIVE,
        scopes: ['api_read_write'],
        metadata: { access_token: 'org-role-token', dolthub_username: 'org-user' },
        installed_at: new Date().toISOString(),
      });
    });

    afterAll(async () => {
      await db
        .delete(platform_integrations)
        .where(eq(platform_integrations.owned_by_organization_id, organization.id));
      await db
        .delete(organization_memberships)
        .where(eq(organization_memberships.organization_id, organization.id));
      await db.delete(organizations).where(eq(organizations.id, organization.id));
    });

    test('refuses billing managers on organization DoltHub procedures', async () => {
      const caller = await createCallerForUser(billingManager.id);
      const organizationId = organization.id;

      await expect(
        caller.dolthub.getInstallationCredentials({ organizationId })
      ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
      await expect(
        caller.dolthub.rememberUsername({ organizationId, username: 'billing-user' })
      ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
      await expect(caller.dolthub.resolveUsername({ organizationId })).rejects.toMatchObject({
        code: 'UNAUTHORIZED',
      });
      await expect(
        caller.dolthub.verifyUpstream({ organizationId, upstream: 'foo/bar' })
      ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
      await expect(caller.dolthub.disconnect({ organizationId })).rejects.toMatchObject({
        code: 'UNAUTHORIZED',
      });
    });

    test('admits admins on organization DoltHub procedures', async () => {
      const caller = await createCallerForUser(orgAdmin.id);
      const organizationId = organization.id;
      globalThis.fetch = jest.fn(
        async () =>
          new Response(JSON.stringify({ query_execution_status: 'Success', commit_ref: 'main' }), {
            status: 200,
          })
      ) as unknown as typeof fetch;

      await expect(caller.dolthub.getInstallationCredentials({ organizationId })).resolves.toEqual({
        token: 'org-role-token',
        dolthubUsername: 'org-user',
      });
      await expect(caller.dolthub.resolveUsername({ organizationId })).resolves.toEqual({
        username: 'org-user',
      });
      await expect(
        caller.dolthub.rememberUsername({ organizationId, username: 'admin-user' })
      ).resolves.toEqual({ success: true });
      await expect(
        caller.dolthub.verifyUpstream({ organizationId, upstream: 'foo/bar' })
      ).resolves.toEqual({ exists: true, defaultBranch: 'main' });
      await expect(caller.dolthub.disconnect({ organizationId })).resolves.toEqual({
        success: true,
      });
    });
  });
});
