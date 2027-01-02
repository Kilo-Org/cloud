import { describe, expect, it, jest, beforeAll, beforeEach, afterEach } from '@jest/globals';
import jwt from 'jsonwebtoken';
import { SignJWT } from 'jose';
import { randomUUID } from 'node:crypto';
import { TRPCError } from '@trpc/server';
import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
import { and, eq } from 'drizzle-orm';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  cli_sessions_v2,
  github_branch_pull_requests,
  organizations,
  organization_memberships,
  organization_sso_domains,
} from '@kilocode/db/schema';
import type { User, Organization } from '@kilocode/db/schema';
import type {
  CallerForRouterOptions,
  RouterCaller,
  SessionCallerForRouterOptions,
} from '@/routers/router-test-caller';
import type { activeSessionsRouter as ActiveSessionsRouterType } from './active-sessions-router';
import type * as KiloTokenSigning from '@/lib/auth/kilo-token-signing';
import { CONTROL_PLANE_UPSTREAM_BUDGET_MS } from '@/lib/bounded-service-fetch';
import {
  isExpectedSessionIngestCredentialFailure,
  isSessionIngestCredentialUnavailableError,
  type SessionIngestCredentialUnavailableError,
} from '@kilocode/web-shared/lib/trpc/session-ingest-credential-unavailable';
import {
  connectedInstancesResponseSchema,
  interruptTicketResponseSchema,
  producedConnectedInstancesResponseSchema,
  scopedRosterResponseSchema,
  webTicketResponseSchema,
} from '@kilocode/session-ingest-contracts';

let mockWorkerUrl = 'http://localhost:8821';
const mockBrowserSessionSetup = jest.fn<(...args: unknown[]) => unknown>();
const mockMintAccountToken = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockEffectiveMemberships = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockResolveEffectiveOrganizationSsoPolicies =
  jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockResolveEffectiveOrganizationSsoPoliciesFromRows =
  jest.fn<(...args: unknown[]) => Promise<unknown>>();

jest.mock('@kilocode/web-shared/lib/organizations/effective-membership', () => {
  const actual = jest.requireActual<Record<string, unknown>>(
    '@kilocode/web-shared/lib/organizations/effective-membership'
  );
  return {
    ...actual,
    loadEffectiveMembershipSsoRows: (...args: unknown[]) => mockEffectiveMemberships(...args),
  };
});

jest.mock('@kilocode/web-shared/lib/organizations/organization-sso-policy', () => {
  const actual = jest.requireActual<Record<string, unknown>>(
    '@kilocode/web-shared/lib/organizations/organization-sso-policy'
  );
  return {
    ...actual,
    resolveEffectiveOrganizationSsoPolicies: (...args: unknown[]) =>
      mockResolveEffectiveOrganizationSsoPolicies(...args),
    resolveEffectiveOrganizationSsoPoliciesFromRows: (...args: unknown[]) =>
      mockResolveEffectiveOrganizationSsoPoliciesFromRows(...args),
  };
});

const actualEffectiveMemberships = jest.requireActual<{
  loadEffectiveMembershipSsoRows: (...args: unknown[]) => Promise<unknown>;
}>('@kilocode/web-shared/lib/organizations/effective-membership');
const actualOrganizationSsoPolicy = jest.requireActual<{
  resolveEffectiveOrganizationSsoPolicies: (...args: unknown[]) => Promise<unknown>;
  resolveEffectiveOrganizationSsoPoliciesFromRows: (...args: unknown[]) => Promise<unknown>;
}>('@kilocode/web-shared/lib/organizations/organization-sso-policy');

jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  ...jest.requireActual<Record<string, unknown>>('@kilocode/web-shared/lib/config.server'),
  get SESSION_INGEST_WORKER_URL() {
    return mockWorkerUrl;
  },
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session', () => ({
  ...jest.requireActual<Record<string, unknown>>(
    '@kilocode/web-shared/lib/uts-bff/browser-session'
  ),
  browserSessionSetup: (...args: unknown[]) => mockBrowserSessionSetup(...args),
  existingBrowserSessionSetup: (...args: unknown[]) => mockBrowserSessionSetup(...args),
}));

jest.mock('@/lib/session-ingest-web-request', () => {
  const signing = jest.requireActual<typeof KiloTokenSigning>('@/lib/auth/kilo-token-signing');
  return {
    assertSessionIngestWebDestination: () => {},
    sessionIngestWebRequest: async (path: string, userId: string, request: { scope: string }) => {
      const token =
        request.scope === 'session-ingest:session-rename.notify'
          ? await signing.generatePurposeLabelledInternalServiceToken(userId, {
              audience: 'session-ingest',
              expiresIn: 60 * 60,
            })
          : await signing.generateBoundedInternalServiceToken(userId, {
              audience: 'session-ingest',
              expiresIn: 60 * 60,
            });
      return {
        url: `${mockWorkerUrl}${path}`,
        init: {
          headers: {
            Authorization: `Bearer ${token}`,
            'x-kilo-service-authorization': 'Bearer fixture-sts-service',
          },
          redirect: 'error' as const,
        },
      };
    },
  };
});

// NOTE: `activeSessionSchema` validation is covered in the sibling
// `active-sessions-router.schema.test.ts`. It is deliberately NOT imported
// here.
type ActiveSessionsTestCaller = {
  activeSessions: RouterCaller<typeof ActiveSessionsRouterType>;
};
let createCallerForUser: (
  userId: string,
  opts?: CallerForRouterOptions
) => Promise<ActiveSessionsTestCaller>;
let createSessionCallerForUser: (
  userId: string,
  opts?: SessionCallerForRouterOptions
) => Promise<ActiveSessionsTestCaller>;

let regularUser: User;
let testOrganization: Organization;

function authorizationToken(fetchSpy: jest.SpiedFunction<typeof fetch>): string {
  const init = fetchSpy.mock.calls[0]?.[1];
  const authorization = new Headers(init?.headers).get('authorization');
  expect(authorization).toMatch(/^Bearer .+$/);
  if (!authorization) throw new Error('expected authorization header');
  return authorization.slice('Bearer '.length);
}

async function expectMintFailure(
  mint: Promise<unknown>,
  code: TRPCError['code'],
  message: string
): Promise<void> {
  const error = await mint.then(
    () => undefined,
    (rejection: unknown) => rejection
  );
  expect(error).toBeInstanceOf(TRPCError);
  expect(error).toMatchObject({ code, message });
}

function expectSessionIngestAssertion(token: string, secret: string): void {
  const claims = jwt.verify(token, secret, { algorithms: ['HS256'] });
  if (typeof claims === 'string') throw new Error('expected JWT claims');

  expect(claims.exp! - claims.iat!).toBe(60 * 60);
  expect(claims.organizationId).toBeUndefined();
  expect(claims.apiTokenPepper).toBeUndefined();
  expect(claims.env).toBeUndefined();
  expect(claims).toMatchObject({
    aud: 'session-ingest',
    tokenPurpose: 'internal-service',
    credentialExchange: false,
  });
}

describe('active-sessions-router', () => {
  beforeAll(async () => {
    const [
      { createTRPCRouter },
      { createCallerForRouter, createSessionCallerForRouter },
      { activeSessionsRouter },
    ] = await Promise.all([
      import('@kilocode/web-shared/lib/trpc/init'),
      import('@/routers/router-test-caller'),
      import('./active-sessions-router'),
    ]);
    const testRouter = createTRPCRouter({ activeSessions: activeSessionsRouter });
    createCallerForUser = (userId, opts) => createCallerForRouter(testRouter, userId, opts);
    createSessionCallerForUser = (userId, opts) =>
      createSessionCallerForRouter(testRouter, userId, opts);

    regularUser = await insertTestUser({
      google_user_email: 'active-sessions-user@example.com',
      google_user_name: 'Active Sessions User',
      is_admin: false,
    });

    const [org] = await db
      .insert(organizations)
      .values({
        name: 'Active Sessions Test Org',
        created_by_kilo_user_id: regularUser.id,
      })
      .returning();
    testOrganization = org;

    await db.insert(organization_memberships).values({
      organization_id: testOrganization.id,
      kilo_user_id: regularUser.id,
      role: 'owner',
    });
    // kilocode_change - the dynamic `import()` above resolves a module graph on
    // its first hit rather than reusing a build-time-hoisted static import,
    // which can push this hook past Jest's default 5s under full-suite
    // parallel load even though it is comfortably fast in isolation. Give it
    // real headroom rather than a fragile default.
  }, 30_000);

  beforeEach(() => {
    mockEffectiveMemberships.mockReset();
    mockEffectiveMemberships.mockImplementation((...args: unknown[]) =>
      actualEffectiveMemberships.loadEffectiveMembershipSsoRows(...args)
    );
    mockResolveEffectiveOrganizationSsoPolicies.mockReset();
    mockResolveEffectiveOrganizationSsoPolicies.mockImplementation((...args: unknown[]) =>
      actualOrganizationSsoPolicy.resolveEffectiveOrganizationSsoPolicies(...args)
    );
    mockResolveEffectiveOrganizationSsoPoliciesFromRows.mockReset();
    mockResolveEffectiveOrganizationSsoPoliciesFromRows.mockImplementation((...args: unknown[]) =>
      actualOrganizationSsoPolicy.resolveEffectiveOrganizationSsoPoliciesFromRows(...args)
    );
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('bounded Session Ingest assertions', () => {
    it.each([
      {
        name: 'mintWebTicket',
        path: '/api/user/web-ticket',
        response: { ticket: 'opaque-web-ticket', expiresAt: 1_700_000_060 },
        invoke: (caller: Awaited<ReturnType<typeof createCallerForUser>>) =>
          caller.activeSessions.createWebTicket(),
      },
      {
        name: 'list',
        path: '/api/sessions/active',
        response: { sessions: [] },
        invoke: (caller: Awaited<ReturnType<typeof createCallerForUser>>) =>
          caller.activeSessions.list(),
      },
      {
        name: 'listInstances',
        path: '/api/instances/active',
        response: { instances: [] },
        invoke: (caller: Awaited<ReturnType<typeof createCallerForUser>>) =>
          caller.activeSessions.listInstances(),
      },
    ])('signs the $name request with the expected claims', async ({ path, response, invoke }) => {
      const fetchSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValue(
        new Response(JSON.stringify(response), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      );
      const secret = getEnvVariable('NEXTAUTH_SECRET');
      const caller = await createCallerForUser(regularUser.id);

      const result = await invoke(caller);

      expect(fetchSpy.mock.calls[0]?.[0]).toBe(`http://localhost:8821${path}`);
      const token = authorizationToken(fetchSpy);
      expectSessionIngestAssertion(token, secret);
      if (path === '/api/user/web-ticket') {
        expect(result).toEqual({ token: 'opaque-web-ticket', expiresAt: 1_700_000_060 });
        expect(() => jwt.verify('opaque-web-ticket', secret)).toThrow();
      }
    });
  });

  describe('organization-scoped credentials', () => {
    async function orgScopedCaller(scope: {
      signedOrganizationId?: string;
      utsSignedOrganizationId?: string;
    }) {
      const { activeSessionsRouter } = await import('./active-sessions-router');
      return activeSessionsRouter.createCaller({ user: regularUser, ...scope });
    }

    it.each([
      {
        name: 'createWebTicket',
        invoke: (caller: Awaited<ReturnType<typeof orgScopedCaller>>) => caller.createWebTicket(),
      },
      {
        name: 'getToken',
        invoke: (caller: Awaited<ReturnType<typeof orgScopedCaller>>) => caller.getToken(),
      },
      {
        name: 'listInstances',
        invoke: (caller: Awaited<ReturnType<typeof orgScopedCaller>>) => caller.listInstances(),
      },
    ])('refuses $name for a signed-organization credential', async ({ invoke }) => {
      const fetchSpy = jest.spyOn(global, 'fetch');

      await expectMintFailure(
        invoke(await orgScopedCaller({ signedOrganizationId: testOrganization.id })),
        'FORBIDDEN',
        'Organization does not match the credential'
      );
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it.each([
      {
        name: 'createWebTicket',
        invoke: (caller: Awaited<ReturnType<typeof orgScopedCaller>>) => caller.createWebTicket(),
      },
      {
        name: 'getToken',
        invoke: (caller: Awaited<ReturnType<typeof orgScopedCaller>>) => caller.getToken(),
      },
      {
        name: 'listInstances',
        invoke: (caller: Awaited<ReturnType<typeof orgScopedCaller>>) => caller.listInstances(),
      },
    ])('refuses $name for a UTS signed-organization credential', async ({ invoke }) => {
      const fetchSpy = jest.spyOn(global, 'fetch');

      await expectMintFailure(
        invoke(await orgScopedCaller({ utsSignedOrganizationId: testOrganization.id })),
        'FORBIDDEN',
        'Organization does not match the credential'
      );
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('resolves an interactive UTS SSO proof through the canonical signed-organization field', async () => {
      const { ssoProofFromContext } =
        await import('@/lib/organizations/organization-sso-admission');
      const canonical = randomUUID();
      const legacy = { amr: ['sso'] };

      expect(
        ssoProofFromContext({
          userBearerFamily: 'uts',
          utsSignedOrganizationId: testOrganization.id,
          utsInteractiveSso: legacy,
        })
      ).toMatchObject({ kind: 'interactive', tokenOrganizationId: testOrganization.id });
      expect(
        ssoProofFromContext({
          userBearerFamily: 'uts',
          signedOrganizationId: canonical,
          utsSignedOrganizationId: testOrganization.id,
          utsInteractiveSso: legacy,
        })
      ).toMatchObject({ kind: 'interactive', tokenOrganizationId: canonical });
    });
  });

  describe('account-wide organization SSO', () => {
    let ssoUser: User;
    let ssoOrganization: Organization;
    let otherOrganization: Organization;

    async function addSsoDomain(organizationId: string, domain: string): Promise<void> {
      await db.insert(organization_sso_domains).values({ organization_id: organizationId, domain });
    }

    beforeAll(async () => {
      ssoUser = await insertTestUser({
        google_user_email: 'active-sessions-account-sso@example.com',
        google_user_name: 'Active Sessions Account SSO',
        is_admin: false,
      });
      ssoOrganization = await db
        .insert(organizations)
        .values({ name: 'Active Sessions Account SSO Org', created_by_kilo_user_id: ssoUser.id })
        .returning()
        .then(([organization]) => organization);
      await db.insert(organization_memberships).values({
        organization_id: ssoOrganization.id,
        kilo_user_id: ssoUser.id,
        role: 'owner',
      });
      await addSsoDomain(ssoOrganization.id, 'active-sessions-account-sso.example');

      otherOrganization = await db
        .insert(organizations)
        .values({ name: 'Active Sessions Account Other Org', created_by_kilo_user_id: ssoUser.id })
        .returning()
        .then(([organization]) => organization);
      await db.insert(organization_memberships).values({
        organization_id: otherOrganization.id,
        kilo_user_id: ssoUser.id,
        role: 'owner',
      });
    });

    it.each([
      {
        name: 'createWebTicket',
        invoke: (caller: Awaited<ReturnType<typeof createCallerForUser>>) =>
          caller.activeSessions.createWebTicket(),
      },
      {
        name: 'getToken',
        invoke: (caller: Awaited<ReturnType<typeof createCallerForUser>>) =>
          caller.activeSessions.getToken(),
      },
      {
        name: 'listInstances',
        invoke: (caller: Awaited<ReturnType<typeof createCallerForUser>>) =>
          caller.activeSessions.listInstances(),
      },
    ])('refuses $name for a non-SSO credential in an SSO organization', async ({ invoke }) => {
      const fetchSpy = jest.spyOn(global, 'fetch');
      const caller = await createCallerForUser(ssoUser.id);

      await expectMintFailure(
        invoke(caller),
        'FORBIDDEN',
        'This organization requires SSO sign-in'
      );
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('refuses a mismatched browser SSO session from minting an account-wide ticket', async () => {
      const { activeSessionsRouter } = await import('./active-sessions-router');
      const fetchSpy = jest.spyOn(global, 'fetch');
      const caller = activeSessionsRouter.createCaller({
        user: ssoUser,
        browserSso: { ssoOrganizationId: otherOrganization.id },
      });

      await expectMintFailure(
        caller.createWebTicket(),
        'FORBIDDEN',
        'This organization requires SSO sign-in'
      );
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('allows a browser SSO session matching the organization policy', async () => {
      const { activeSessionsRouter } = await import('./active-sessions-router');
      const fetchSpy = jest
        .spyOn(global, 'fetch')
        .mockResolvedValue(Response.json({ ticket: 'sso-ticket', expiresAt: 1_700_000_060 }));
      const caller = activeSessionsRouter.createCaller({
        user: ssoUser,
        browserSso: { ssoOrganizationId: ssoOrganization.id },
      });

      await expect(caller.createWebTicket()).resolves.toEqual({
        token: 'sso-ticket',
        expiresAt: 1_700_000_060,
      });
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });

    it('fails closed with SERVICE_UNAVAILABLE when effective memberships cannot be loaded', async () => {
      const fetchSpy = jest.spyOn(global, 'fetch');
      const caller = await createCallerForUser(regularUser.id);
      mockEffectiveMemberships.mockRejectedValueOnce(new Error('membership db unavailable'));

      await expectMintFailure(
        caller.activeSessions.createWebTicket(),
        'SERVICE_UNAVAILABLE',
        'Organization SSO policy is unavailable'
      );
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('fails closed with SERVICE_UNAVAILABLE when an organization SSO policy cannot be resolved', async () => {
      const fetchSpy = jest.spyOn(global, 'fetch');
      const caller = await createCallerForUser(regularUser.id);
      mockResolveEffectiveOrganizationSsoPoliciesFromRows.mockRejectedValueOnce(
        new Error('sso policy db unavailable')
      );

      await expectMintFailure(
        caller.activeSessions.listInstances(),
        'SERVICE_UNAVAILABLE',
        'Organization SSO policy is unavailable'
      );
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('refuses an account-wide ticket when an effective organization SSO policy is misconfigured', async () => {
      const misconfiguredUser = await insertTestUser({
        google_user_email: 'active-sessions-misconfigured-sso@example.com',
        google_user_name: 'Active Sessions Misconfigured SSO',
        is_admin: false,
      });
      const parent = await db
        .insert(organizations)
        .values({
          name: 'Active Sessions Misconfigured SSO Parent',
          created_by_kilo_user_id: misconfiguredUser.id,
        })
        .returning()
        .then(([organization]) => organization);
      const child = await db
        .insert(organizations)
        .values({
          name: 'Active Sessions Misconfigured SSO Child',
          created_by_kilo_user_id: misconfiguredUser.id,
          parent_organization_id: parent.id,
        })
        .returning()
        .then(([organization]) => organization);
      await db.insert(organization_memberships).values({
        organization_id: child.id,
        kilo_user_id: misconfiguredUser.id,
        role: 'owner',
      });
      await addSsoDomain(child.id, 'active-sessions-misconfigured-sso.example');
      const fetchSpy = jest.spyOn(global, 'fetch');
      const caller = await createCallerForUser(misconfiguredUser.id);

      try {
        await expectMintFailure(
          caller.activeSessions.createWebTicket(),
          'FORBIDDEN',
          'This organization requires SSO sign-in'
        );
        expect(fetchSpy).not.toHaveBeenCalled();
      } finally {
        await db
          .delete(organization_sso_domains)
          .where(eq(organization_sso_domains.organization_id, child.id));
        await db
          .delete(organization_memberships)
          .where(eq(organization_memberships.organization_id, child.id));
        await db.delete(organizations).where(eq(organizations.id, child.id));
        await db.delete(organizations).where(eq(organizations.id, parent.id));
      }
    });

    it('refuses an interactive UTS bearer without SSO amr in an SSO organization', async () => {
      const { activeSessionsRouter } = await import('./active-sessions-router');
      const fetchSpy = jest.spyOn(global, 'fetch');
      const caller = activeSessionsRouter.createCaller({
        user: ssoUser,
        userBearerFamily: 'uts',
        utsInteractiveSso: { amr: ['pwd'] },
      });

      await expectMintFailure(
        caller.createWebTicket(),
        'FORBIDDEN',
        'This organization requires SSO sign-in'
      );
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('allows an interactive UTS bearer with SSO amr in an SSO organization', async () => {
      const { activeSessionsRouter } = await import('./active-sessions-router');
      const now = Math.floor(Date.now() / 1000);
      const grant = { sid: randomUUID(), issuedAt: now - 1, expiresAt: now + 120 };
      const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue(
        Response.json({
          ticket: 'interactive-sso-ticket',
          expiresAt: now + 30,
          scope: 'account',
          sid: grant.sid,
        })
      );
      const caller = activeSessionsRouter.createCaller({
        user: ssoUser,
        userBearerFamily: 'uts',
        utsGrant: grant,
        utsInteractiveSso: { amr: ['sso'] },
      });

      await expect(caller.createWebTicket()).resolves.toMatchObject({
        token: 'interactive-sso-ticket',
      });
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });

    it('refuses a non-interactive UTS bearer even when browser SSO proof is present', async () => {
      const { activeSessionsRouter } = await import('./active-sessions-router');
      const now = Math.floor(Date.now() / 1000);
      const grant = { sid: randomUUID(), issuedAt: now - 1, expiresAt: now + 120 };
      const fetchSpy = jest.spyOn(global, 'fetch');
      const caller = activeSessionsRouter.createCaller({
        user: ssoUser,
        userBearerFamily: 'uts',
        utsGrant: grant,
        browserSso: { ssoOrganizationId: ssoOrganization.id },
      });

      await expectMintFailure(
        caller.createWebTicket(),
        'FORBIDDEN',
        'This organization requires SSO sign-in'
      );
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('refuses a credential that only inherits SSO from a parent organization', async () => {
      const inheritedSsoUser = await insertTestUser({
        google_user_email: 'active-sessions-inherited-sso@example.com',
        google_user_name: 'Active Sessions Inherited SSO',
        is_admin: false,
      });
      const parent = await db
        .insert(organizations)
        .values({
          name: 'Active Sessions Inherited SSO Parent',
          created_by_kilo_user_id: inheritedSsoUser.id,
        })
        .returning()
        .then(([organization]) => organization);
      await addSsoDomain(parent.id, 'active-sessions-inherited-sso.example');
      const child = await db
        .insert(organizations)
        .values({
          name: 'Active Sessions Inherited SSO Child',
          created_by_kilo_user_id: inheritedSsoUser.id,
          parent_organization_id: parent.id,
        })
        .returning()
        .then(([organization]) => organization);
      await db.insert(organization_memberships).values({
        organization_id: child.id,
        kilo_user_id: inheritedSsoUser.id,
        role: 'owner',
      });
      const fetchSpy = jest.spyOn(global, 'fetch');
      const caller = await createCallerForUser(inheritedSsoUser.id);

      try {
        await expectMintFailure(
          caller.activeSessions.listInstances(),
          'FORBIDDEN',
          'This organization requires SSO sign-in'
        );
        expect(fetchSpy).not.toHaveBeenCalled();
      } finally {
        await db
          .delete(organization_memberships)
          .where(eq(organization_memberships.organization_id, child.id));
        await db
          .delete(organization_sso_domains)
          .where(eq(organization_sso_domains.organization_id, parent.id));
        await db.delete(organizations).where(eq(organizations.id, child.id));
        await db.delete(organizations).where(eq(organizations.id, parent.id));
      }
    });

    it('does not resolve organization SSO policies when the caller has no memberships', async () => {
      const noOrgUser = await insertTestUser({
        google_user_email: 'active-sessions-no-org@example.com',
        google_user_name: 'Active Sessions No Org',
        is_admin: false,
      });
      const fetchSpy = jest
        .spyOn(global, 'fetch')
        .mockResolvedValue(Response.json({ instances: [] }));
      mockEffectiveMemberships.mockResolvedValueOnce([]);
      const caller = await createCallerForUser(noOrgUser.id);

      await expect(caller.activeSessions.listInstances()).resolves.toEqual({ instances: [] });
      expect(mockEffectiveMemberships).toHaveBeenCalledTimes(1);
      expect(mockResolveEffectiveOrganizationSsoPolicies).not.toHaveBeenCalled();
      expect(mockResolveEffectiveOrganizationSsoPoliciesFromRows).not.toHaveBeenCalled();
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });

    it('reads memberships with inline SSO inputs once and deduplicates repeated organization rows', async () => {
      const fetchSpy = jest
        .spyOn(global, 'fetch')
        .mockResolvedValue(Response.json({ instances: [] }));
      const rows = (await actualEffectiveMemberships.loadEffectiveMembershipSsoRows(
        regularUser.id
      )) as Array<{ organizationId: string; [key: string]: unknown }>;
      const [firstRow] = rows;
      if (!firstRow) throw new Error('expected effective membership rows');
      const duplicate = {
        ...firstRow,
        organizationId: firstRow.organizationId.toUpperCase(),
      };
      mockEffectiveMemberships.mockResolvedValueOnce([...rows, duplicate]);
      const caller = await createCallerForUser(regularUser.id);

      await expect(caller.activeSessions.listInstances()).resolves.toEqual({ instances: [] });
      expect(mockEffectiveMemberships).toHaveBeenCalledTimes(1);
      expect(mockEffectiveMemberships).toHaveBeenCalledWith(regularUser.id);
      expect(mockResolveEffectiveOrganizationSsoPolicies).not.toHaveBeenCalled();
      expect(mockResolveEffectiveOrganizationSsoPoliciesFromRows).toHaveBeenCalledTimes(1);
      const fromRowsCall = mockResolveEffectiveOrganizationSsoPoliciesFromRows.mock.calls[0];
      const policyRows = fromRowsCall?.[0] as Array<{ id: string }>;
      const canonicalIds = fromRowsCall?.[1] as string[];
      expect(policyRows).toHaveLength(rows.length);
      expect(canonicalIds).toEqual(rows.map(row => row.organizationId.toLowerCase()));
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });

    it('starts the unfiltered membership preload before a deferred list fetch resolves and reuses its policies', async () => {
      const sessionId = 'ses_overlap_preload_1234';
      await db.insert(cli_sessions_v2).values({
        session_id: sessionId,
        kilo_user_id: ssoUser.id,
        created_on_platform: 'cli',
        organization_id: ssoOrganization.id,
      });
      let resolveFetch: (response: Response) => void = () => {};
      let markFetchStarted: () => void = () => {};
      const fetchStarted = new Promise<void>(resolve => {
        markFetchStarted = resolve;
      });
      const fetchSpy = jest.spyOn(global, 'fetch').mockImplementation(() => {
        markFetchStarted();
        return new Promise<Response>(resolve => {
          resolveFetch = resolve;
        });
      });

      try {
        const { activeSessionsRouter } = await import('./active-sessions-router');
        const caller = activeSessionsRouter.createCaller({
          user: ssoUser,
          browserSso: { ssoOrganizationId: ssoOrganization.id },
        });
        const pending = caller.list();

        await fetchStarted;
        await new Promise<void>(resolve => setImmediate(resolve));
        // The speculative membership read has started before the upstream
        // list fetch settles, so the two overlap instead of serializing.
        expect(mockEffectiveMemberships).toHaveBeenCalledTimes(1);

        resolveFetch(
          Response.json({
            sessions: [
              {
                id: sessionId,
                status: 'busy',
                title: 'overlapped preload',
                connectionId: randomUUID(),
              },
            ],
          })
        );

        await expect(pending).resolves.toMatchObject({ sessions: [{ id: sessionId }] });
        expect(mockResolveEffectiveOrganizationSsoPoliciesFromRows).toHaveBeenCalledTimes(1);
      } finally {
        fetchSpy.mockRestore();
        await db.delete(cli_sessions_v2).where(eq(cli_sessions_v2.session_id, sessionId));
      }
    });

    it('fails closed when enrichment fails before SSO filtering can run', async () => {
      const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue(
        Response.json({
          sessions: [
            {
              id: 'ses_unenriched_preload_fail_1234',
              status: 'running',
              title: 'unenriched',
              connectionId: randomUUID(),
            },
          ],
        })
      );
      mockEffectiveMemberships.mockRejectedValueOnce(new Error('membership db unavailable'));
      const caller = await createCallerForUser(regularUser.id);
      const originalSelect = db.select.bind(db);
      const selectSpy = jest.spyOn(db, 'select').mockImplementation((fields?: unknown) => {
        if (fields !== null && typeof fields === 'object' && 'session_id' in fields) {
          throw new Error('synthetic enrichment db failure');
        }
        return Reflect.apply(originalSelect, db, fields === undefined ? [] : [fields]);
      });

      try {
        await expect(caller.activeSessions.list()).rejects.toMatchObject({
          code: 'INTERNAL_SERVER_ERROR',
          message: 'Failed to resolve the organization context for active sessions',
        });
        expect(fetchSpy).toHaveBeenCalledTimes(1);
      } finally {
        selectSpy.mockRestore();
        fetchSpy.mockRestore();
      }
    });

    it('falls back to direct policy resolution for attributed rows when the speculative preload fails', async () => {
      const sessionId = 'ses_attributed_preload_fallback_1234';
      await db.insert(cli_sessions_v2).values({
        session_id: sessionId,
        kilo_user_id: ssoUser.id,
        created_on_platform: 'cli',
        organization_id: ssoOrganization.id,
      });
      const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue(
        Response.json({
          sessions: [
            {
              id: sessionId,
              status: 'busy',
              title: 'attributed fallback',
              connectionId: randomUUID(),
            },
          ],
        })
      );
      mockEffectiveMemberships.mockRejectedValueOnce(new Error('membership db unavailable'));

      try {
        const { activeSessionsRouter } = await import('./active-sessions-router');
        const caller = activeSessionsRouter.createCaller({
          user: ssoUser,
          browserSso: { ssoOrganizationId: ssoOrganization.id },
        });

        const result = await caller.list();

        expect(result.sessions.map(session => session.id)).toEqual([sessionId]);
        expect(mockResolveEffectiveOrganizationSsoPolicies).toHaveBeenCalledWith([
          ssoOrganization.id,
        ]);
        expect(fetchSpy).toHaveBeenCalledTimes(1);
      } finally {
        fetchSpy.mockRestore();
        await db.delete(cli_sessions_v2).where(eq(cli_sessions_v2.session_id, sessionId));
      }
    });

    it('settles a failing preload when the unfiltered list is empty or the fetch fails', async () => {
      const caller = await createCallerForUser(regularUser.id);
      const emptyFetch = jest
        .spyOn(global, 'fetch')
        .mockResolvedValue(Response.json({ sessions: [] }));
      mockEffectiveMemberships.mockRejectedValueOnce(new Error('membership db unavailable'));

      try {
        await expect(caller.activeSessions.list()).resolves.toEqual({ sessions: [] });
        await new Promise<void>(resolve => setImmediate(resolve));
      } finally {
        emptyFetch.mockRestore();
      }

      const failingFetch = jest
        .spyOn(global, 'fetch')
        .mockResolvedValue(new Response('bad gateway', { status: 502 }));
      mockEffectiveMemberships.mockRejectedValueOnce(new Error('membership db unavailable'));

      try {
        await expect(caller.activeSessions.list()).rejects.toMatchObject({
          code: 'SERVICE_UNAVAILABLE',
          message: 'Session ingest is unavailable',
        });
        await new Promise<void>(resolve => setImmediate(resolve));
      } finally {
        failingFetch.mockRestore();
      }
    });

    it('does not start the speculative preload for filtered or aborted requests', async () => {
      const fetchSpy = jest
        .spyOn(global, 'fetch')
        .mockResolvedValue(Response.json({ sessions: [] }));

      try {
        const caller = await createCallerForUser(regularUser.id);

        await expect(caller.activeSessions.list({ organizationId: null })).resolves.toEqual({
          sessions: [],
        });
        expect(mockEffectiveMemberships).not.toHaveBeenCalled();

        const controller = new AbortController();
        controller.abort();
        const abortedCaller = await createCallerForUser(regularUser.id, {
          signal: controller.signal,
        });
        await expect(abortedCaller.activeSessions.list()).rejects.toMatchObject({
          code: 'SERVICE_UNAVAILABLE',
          message: 'Session ingest is unavailable',
        });
        expect(mockEffectiveMemberships).not.toHaveBeenCalled();
      } finally {
        fetchSpy.mockRestore();
      }
    });

    it('answers personal-only rows without waiting for a stalled speculative preload', async () => {
      const sessionId = 'ses_personal_preload_stall_1234';
      const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue(
        Response.json({
          sessions: [
            {
              id: sessionId,
              status: 'busy',
              title: 'personal stalled preload',
              connectionId: randomUUID(),
            },
          ],
        })
      );
      let releaseMemberships: (rows: unknown) => void = () => {};
      mockEffectiveMemberships.mockImplementationOnce(
        () =>
          new Promise(resolve => {
            releaseMemberships = resolve;
          })
      );
      let timeoutHandle: ReturnType<typeof setTimeout> | undefined;

      try {
        const caller = await createCallerForUser(regularUser.id);
        const result = await Promise.race([
          caller.activeSessions.list(),
          new Promise<never>((_, reject) => {
            timeoutHandle = setTimeout(
              () => reject(new Error('personal-only list waited for the speculative preload')),
              2_000
            );
          }),
        ]);

        expect(result.sessions.map(session => session.id)).toEqual([sessionId]);
      } finally {
        if (timeoutHandle !== undefined) clearTimeout(timeoutHandle);
        releaseMemberships([]);
        await new Promise<void>(resolve => setImmediate(resolve));
        fetchSpy.mockRestore();
      }
    });

    it('resolves attributed rows directly when the speculative preload is stalled', async () => {
      const sessionId = 'ses_attributed_preload_stall_1234';
      await db.insert(cli_sessions_v2).values({
        session_id: sessionId,
        kilo_user_id: ssoUser.id,
        created_on_platform: 'cli',
        organization_id: ssoOrganization.id,
      });
      const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue(
        Response.json({
          sessions: [
            {
              id: sessionId,
              status: 'busy',
              title: 'attributed stalled preload',
              connectionId: randomUUID(),
            },
          ],
        })
      );
      let releaseMemberships: (rows: unknown) => void = () => {};
      mockEffectiveMemberships.mockImplementationOnce(
        () =>
          new Promise(resolve => {
            releaseMemberships = resolve;
          })
      );
      let timeoutHandle: ReturnType<typeof setTimeout> | undefined;

      try {
        const { activeSessionsRouter } = await import('./active-sessions-router');
        const caller = activeSessionsRouter.createCaller({
          user: ssoUser,
          browserSso: { ssoOrganizationId: ssoOrganization.id },
        });
        const result = await Promise.race([
          caller.list(),
          new Promise<never>((_, reject) => {
            timeoutHandle = setTimeout(
              () => reject(new Error('attributed list waited for the speculative preload')),
              2_000
            );
          }),
        ]);

        expect(result.sessions.map(session => session.id)).toEqual([sessionId]);
        expect(mockResolveEffectiveOrganizationSsoPolicies).toHaveBeenCalledWith([
          ssoOrganization.id,
        ]);
      } finally {
        if (timeoutHandle !== undefined) clearTimeout(timeoutHandle);
        releaseMemberships([]);
        await new Promise<void>(resolve => setImmediate(resolve));
        fetchSpy.mockRestore();
        await db.delete(cli_sessions_v2).where(eq(cli_sessions_v2.session_id, sessionId));
      }
    });

    it.each([
      {
        name: 'listInstances',
        invoke: (caller: Awaited<ReturnType<typeof createCallerForUser>>) =>
          caller.activeSessions.listInstances(),
      },
      {
        name: 'createWebTicket',
        invoke: (caller: Awaited<ReturnType<typeof createCallerForUser>>) =>
          caller.activeSessions.createWebTicket(),
      },
    ])('bounds the organization SSO membership read for $name', async ({ invoke }) => {
      const fetchSpy = jest.spyOn(global, 'fetch');
      const caller = await createCallerForUser(regularUser.id);
      let lookupStarted: () => void = () => {};
      const started = new Promise<void>(resolve => {
        lookupStarted = resolve;
      });
      mockEffectiveMemberships.mockImplementationOnce(() => {
        lookupStarted();
        return new Promise(() => {});
      });

      jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
      try {
        const failure = expectMintFailure(
          invoke(caller),
          'SERVICE_UNAVAILABLE',
          'Organization SSO policy is unavailable'
        );
        await started;
        await jest.advanceTimersByTimeAsync(CONTROL_PLANE_UPSTREAM_BUDGET_MS);
        await failure;
        expect(fetchSpy).not.toHaveBeenCalled();
      } finally {
        jest.useRealTimers();
      }
    });
  });

  describe('web ticket minting', () => {
    it('mints the same ticket through the createWebTicket mutation', async () => {
      jest.spyOn(global, 'fetch').mockResolvedValue(
        new Response(JSON.stringify({ ticket: 'ticket-abc', expiresAt: 1_700_000_060 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      );

      const caller = await createCallerForUser(regularUser.id);

      await expect(caller.activeSessions.createWebTicket()).resolves.toEqual({
        token: 'ticket-abc',
        expiresAt: 1_700_000_060,
      });
    });

    it('signs a bearer grant key outside the strict relay claim for older workers', async () => {
      const { activeSessionsRouter } = await import('./active-sessions-router');
      const now = Math.floor(Date.now() / 1000);
      const grant = { sid: randomUUID(), issuedAt: now - 1, expiresAt: now + 120 };
      const kid = 'uts-token-00-fixture';
      const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue(
        Response.json({
          ticket: 'opaque-ticket',
          expiresAt: now + 30,
          scope: 'account',
          sid: grant.sid,
        })
      );
      const caller = activeSessionsRouter.createCaller({
        user: regularUser,
        userBearerFamily: 'uts',
        utsGrant: { ...grant, authenticatedAt: now - 2, kid },
      });

      await expect(caller.createWebTicket()).resolves.toMatchObject({ token: 'opaque-ticket' });
      const claims = jwt.verify(authorizationToken(fetchSpy), getEnvVariable('NEXTAUTH_SECRET'), {
        algorithms: ['HS256'],
      });
      expect(claims).toMatchObject({ relayGrantKid: kid });
      if (typeof claims === 'string') throw new Error('Expected JWT claims');
      expect(claims.relayGrant).toEqual(grant);
    });

    it('signs interactive UTS grant SSO proof as sibling claims beside the strict relay claim', async () => {
      const { activeSessionsRouter } = await import('./active-sessions-router');
      const now = Math.floor(Date.now() / 1000);
      const grant = { sid: randomUUID(), issuedAt: now - 1, expiresAt: now + 120 };
      const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue(
        Response.json({
          ticket: 'opaque-ticket',
          expiresAt: now + 30,
          scope: 'account',
          sid: grant.sid,
        })
      );
      const caller = activeSessionsRouter.createCaller({
        user: regularUser,
        userBearerFamily: 'uts',
        utsGrant: grant,
        utsInteractiveSso: { amr: ['sso'], ssoOrganizationId: 'org_workos_match' },
      });

      await expect(caller.createWebTicket()).resolves.toMatchObject({ token: 'opaque-ticket' });
      const claims = jwt.verify(authorizationToken(fetchSpy), getEnvVariable('NEXTAUTH_SECRET'), {
        algorithms: ['HS256'],
      });
      if (typeof claims === 'string') throw new Error('Expected JWT claims');
      expect(claims).toMatchObject({
        relayGrant: grant,
        relayGrantSsoAuthenticated: true,
        relayGrantSsoOrganizationId: 'org_workos_match',
      });
    });

    it('omits interactive UTS grant SSO sibling claims without SSO proof', async () => {
      const { activeSessionsRouter } = await import('./active-sessions-router');
      const now = Math.floor(Date.now() / 1000);
      const grant = { sid: randomUUID(), issuedAt: now - 1, expiresAt: now + 120 };
      const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue(
        Response.json({
          ticket: 'opaque-ticket',
          expiresAt: now + 30,
          scope: 'account',
          sid: grant.sid,
        })
      );
      const caller = activeSessionsRouter.createCaller({
        user: regularUser,
        userBearerFamily: 'uts',
        utsGrant: grant,
        utsInteractiveSso: { amr: ['pwd'], ssoOrganizationId: 'org_workos_other' },
      });

      await expect(caller.createWebTicket()).resolves.toMatchObject({ token: 'opaque-ticket' });
      const claims = jwt.verify(authorizationToken(fetchSpy), getEnvVariable('NEXTAUTH_SECRET'), {
        algorithms: ['HS256'],
      });
      if (typeof claims === 'string') throw new Error('Expected JWT claims');
      expect(claims).not.toHaveProperty('relayGrantSsoAuthenticated');
      expect(claims).not.toHaveProperty('relayGrantSsoOrganizationId');
    });

    it('throws SERVICE_UNAVAILABLE when fetch itself fails (network error)', async () => {
      jest.spyOn(global, 'fetch').mockRejectedValue(new Error('socket hang up'));

      const caller = await createCallerForUser(regularUser.id);

      await expectMintFailure(
        caller.activeSessions.createWebTicket(),
        'SERVICE_UNAVAILABLE',
        'Session ingest is unavailable'
      );
    });

    it('throws SERVICE_UNAVAILABLE when the worker does not answer inside the budget', async () => {
      let fetchCalled: () => void = () => {};
      const fetchStarted = new Promise<void>(resolve => {
        fetchCalled = resolve;
      });
      jest.spyOn(global, 'fetch').mockImplementation(() => {
        fetchCalled();
        return new Promise<Response>(() => {});
      });
      const caller = await createCallerForUser(regularUser.id);
      mockEffectiveMemberships.mockResolvedValue([]);

      jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
      try {
        const rejection = caller.activeSessions.createWebTicket();
        const failure = expectMintFailure(
          rejection,
          'SERVICE_UNAVAILABLE',
          'Session ingest is unavailable'
        );
        await fetchStarted;
        await jest.advanceTimersByTimeAsync(CONTROL_PLANE_UPSTREAM_BUDGET_MS);
        await failure;
      } finally {
        jest.useRealTimers();
      }
    });

    it.each([500, 401])('throws BAD_GATEWAY when the worker answers %i', async status => {
      jest.spyOn(global, 'fetch').mockResolvedValue(new Response('upstream failed', { status }));

      const caller = await createCallerForUser(regularUser.id);

      await expectMintFailure(
        caller.activeSessions.createWebTicket(),
        'BAD_GATEWAY',
        `Session ingest failed to mint a ticket (status ${status})`
      );
    });

    it.each([503, 504])(
      'keeps the worker %i retryable instead of flattening it into a gateway error',
      async status => {
        jest.spyOn(global, 'fetch').mockResolvedValue(new Response('upstream failed', { status }));

        const caller = await createCallerForUser(regularUser.id);

        await expectMintFailure(
          caller.activeSessions.createWebTicket(),
          'SERVICE_UNAVAILABLE',
          'Session ingest is unavailable'
        );
      }
    );

    it('answers a 503 with a stalled body without waiting for the body read', async () => {
      // A worker that sends the 503 status line and then never finishes the
      // body: its `pull` never resolves, so any read of it would hang. The
      // status alone decides the answer, so the mint must settle on that and
      // release the body instead of spending the rest of the budget on it.
      const cancel = jest.fn(async () => undefined);
      const stream = new ReadableStream<Uint8Array>({
        pull: () => new Promise<void>(() => {}),
        cancel,
      });
      // Reading the body takes it over through `getReader`; the release is a
      // plain `cancel`, so the reader must never appear.
      const getReader = jest.spyOn(stream, 'getReader');
      const stalled = new Response(stream, { status: 503 });
      jest.spyOn(global, 'fetch').mockResolvedValue(stalled);
      const caller = await createCallerForUser(regularUser.id);
      mockEffectiveMemberships.mockResolvedValue([]);

      jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
      try {
        const rejection = caller.activeSessions.createWebTicket();
        // No timer advance at all: settling here proves the answer came from
        // the status line, not from the budget expiring.
        await expectMintFailure(rejection, 'SERVICE_UNAVAILABLE', 'Session ingest is unavailable');
        // The body was never read, and it was released instead of being left
        // checked out: `cancel` disturbs it (hence `bodyUsed`), which is what
        // ends the transfer, and it ran exactly once.
        expect(getReader).not.toHaveBeenCalled();
        expect(cancel).toHaveBeenCalledTimes(1);
        expect(stalled.bodyUsed).toBe(true);
        expect(jest.getTimerCount()).toBe(0);
      } finally {
        jest.useRealTimers();
      }
    });

    it('answers a 502 with a stalled body as BAD_GATEWAY without reading the body', async () => {
      // Any other non-2xx is a gateway answer, and it is decided by the status
      // line too: the stalled body is cancelled, never read, so a retrying mint
      // cannot pin a connection on a stuck worker.
      const cancel = jest.fn(async () => undefined);
      const stream = new ReadableStream<Uint8Array>({
        pull: () => new Promise<void>(() => {}),
        cancel,
      });
      const getReader = jest.spyOn(stream, 'getReader');
      const stalled = new Response(stream, { status: 502 });
      jest.spyOn(global, 'fetch').mockResolvedValue(stalled);
      const caller = await createCallerForUser(regularUser.id);
      mockEffectiveMemberships.mockResolvedValue([]);

      jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
      try {
        await expectMintFailure(
          caller.activeSessions.createWebTicket(),
          'BAD_GATEWAY',
          'Session ingest failed to mint a ticket (status 502)'
        );
        expect(getReader).not.toHaveBeenCalled();
        expect(cancel).toHaveBeenCalledTimes(1);
        expect(stalled.bodyUsed).toBe(true);
        expect(jest.getTimerCount()).toBe(0);
      } finally {
        jest.useRealTimers();
      }
    });

    it.each([
      ['a malformed', JSON.stringify({ ticket: '', expiresAt: 'not-a-number' })],
      ['a non-JSON', '<html>gateway</html>'],
    ])('throws BAD_GATEWAY when the worker returns %s 200 body', async (_label, body) => {
      jest.spyOn(global, 'fetch').mockResolvedValue(
        new Response(body, {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      );

      const caller = await createCallerForUser(regularUser.id);

      await expectMintFailure(
        caller.activeSessions.createWebTicket(),
        'BAD_GATEWAY',
        'Invalid ticket response from session ingest'
      );
    });

    it('reports a 200 body that never completes as SERVICE_UNAVAILABLE', async () => {
      jest
        .spyOn(global, 'fetch')
        .mockResolvedValue(new Response(new ReadableStream({ start() {} }), { status: 200 }));
      const caller = await createCallerForUser(regularUser.id);
      mockEffectiveMemberships.mockResolvedValue([]);

      jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
      try {
        const rejection = caller.activeSessions.createWebTicket();
        const failure = expectMintFailure(
          rejection,
          'SERVICE_UNAVAILABLE',
          'Session ingest is unavailable'
        );
        await jest.advanceTimersByTimeAsync(CONTROL_PLANE_UPSTREAM_BUDGET_MS);
        await failure;
      } finally {
        jest.useRealTimers();
      }
    });

    it('reports a 200 body that fails mid-transfer as SERVICE_UNAVAILABLE', async () => {
      // The transfer is torn down after the headers (a reset connection or a
      // premature close), so the read rejects with a stream error rather than a
      // timeout. That is the same transport failure the fetch stage maps to
      // SERVICE_UNAVAILABLE, not a malformed body.
      jest.spyOn(global, 'fetch').mockResolvedValue(
        new Response(
          new ReadableStream({
            pull() {
              throw new Error('network error');
            },
          }),
          { status: 200 }
        )
      );
      const caller = await createCallerForUser(regularUser.id);

      await expectMintFailure(
        caller.activeSessions.createWebTicket(),
        'SERVICE_UNAVAILABLE',
        'Session ingest is unavailable'
      );
    });
  });

  describe('listInstances', () => {
    it('returns the instances from the worker when the upstream call succeeds', async () => {
      const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue(
        new Response(
          JSON.stringify({
            instances: [
              { connectionId: 'cli-A', name: 'laptop-A', projectName: 'kilo', version: '0.1.2' },
              { connectionId: 'cli-B', name: 'laptop-B', projectName: 'kilo' },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      );

      const caller = await createCallerForUser(regularUser.id);
      const result = await caller.activeSessions.listInstances();

      expect(result).toEqual({
        instances: [
          {
            connectionId: 'cli-A',
            name: 'laptop-A',
            projectName: 'kilo',
            version: '0.1.2',
            kind: 'cli',
            startedAt: null,
            gitBranch: null,
          },
          {
            connectionId: 'cli-B',
            name: 'laptop-B',
            projectName: 'kilo',
            kind: 'cli',
            startedAt: null,
            gitBranch: null,
          },
        ],
      });
      // Verify it actually called the worker with the right path.
      const calledUrl = fetchSpy.mock.calls[0][0] as unknown as string;
      expect(calledUrl).toBe('http://localhost:8821/api/instances/active');
    });

    it('returns the empty `instances` array when the worker has no live CLIs', async () => {
      jest.spyOn(global, 'fetch').mockResolvedValue(
        new Response(JSON.stringify({ instances: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      );

      const caller = await createCallerForUser(regularUser.id);
      const result = await caller.activeSessions.listInstances();
      expect(result).toEqual({ instances: [] });
    });

    it('passes through capabilities when the worker advertises them', async () => {
      jest.spyOn(global, 'fetch').mockResolvedValue(
        new Response(
          JSON.stringify({
            instances: [
              {
                connectionId: 'cli-cap',
                name: 'laptop-cap',
                projectName: 'kilo',
                capabilities: { attachments: true },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      );

      const caller = await createCallerForUser(regularUser.id);
      const result = await caller.activeSessions.listInstances();
      expect(result).toEqual({
        instances: [
          {
            connectionId: 'cli-cap',
            name: 'laptop-cap',
            projectName: 'kilo',
            kind: 'cli',
            startedAt: null,
            gitBranch: null,
            capabilities: { attachments: true },
          },
        ],
      });
    });

    it('keeps capabilities absent when the worker omits them (legacy CLI)', async () => {
      jest.spyOn(global, 'fetch').mockResolvedValue(
        new Response(
          JSON.stringify({
            instances: [{ connectionId: 'cli-legacy', name: 'laptop-legacy', projectName: 'kilo' }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      );

      const caller = await createCallerForUser(regularUser.id);
      const result = await caller.activeSessions.listInstances();
      expect(result).toEqual({
        instances: [
          {
            connectionId: 'cli-legacy',
            name: 'laptop-legacy',
            projectName: 'kilo',
            kind: 'cli',
            startedAt: null,
            gitBranch: null,
          },
        ],
      });
      expect(result.instances[0]).not.toHaveProperty('capabilities');
    });

    it.each([
      {
        kind: 'remote',
        startedAt: '2026-08-28T19:30:00.123Z',
        gitBranch: 'feature/metadata-routing',
      },
      { kind: 'cli', startedAt: null, gitBranch: null },
    ])('preserves $kind metadata and every existing instance field', async metadata => {
      const instance = {
        connectionId: 'cli-metadata',
        name: 'laptop-metadata',
        projectName: 'kilo',
        version: '0.1.2',
        capabilities: { attachments: true, sessionClone: true, sessionCloneAtMessage: true },
        ...metadata,
      };
      jest.spyOn(global, 'fetch').mockResolvedValue(
        new Response(JSON.stringify({ instances: [instance] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      );

      const caller = await createCallerForUser(regularUser.id);
      await expect(caller.activeSessions.listInstances()).resolves.toEqual({
        instances: [instance],
      });
    });

    it('keeps a branch name longer than 24 characters', async () => {
      const gitBranch = 'feature/instance-branch-with-a-long-name';
      const instance = {
        connectionId: 'cli-long-branch',
        name: 'laptop-long-branch',
        projectName: 'kilo',
        gitBranch,
      };
      jest.spyOn(global, 'fetch').mockResolvedValue(
        new Response(JSON.stringify({ instances: [instance] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      );

      const caller = await createCallerForUser(regularUser.id);
      const result = await caller.activeSessions.listInstances();

      expect(result.instances[0].gitBranch).toBe(gitBranch);
      expect(result).toEqual({
        instances: [
          {
            connectionId: 'cli-long-branch',
            name: 'laptop-long-branch',
            projectName: 'kilo',
            kind: 'cli',
            startedAt: null,
            gitBranch,
          },
        ],
      });
    });

    it('shortens a branch longer than the shared bound to 256 characters', async () => {
      const longBranch = 'b'.repeat(257);
      const instance = {
        connectionId: 'cli-too-long-branch',
        name: 'laptop-too-long-branch',
        projectName: 'kilo',
        gitBranch: longBranch,
      };
      jest.spyOn(global, 'fetch').mockResolvedValue(
        new Response(JSON.stringify({ instances: [instance] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      );

      const caller = await createCallerForUser(regularUser.id);
      const result = await caller.activeSessions.listInstances();

      expect(result.instances[0].gitBranch).toHaveLength(256);
      expect(result.instances[0].gitBranch).toBe('b'.repeat(256));
    });

    it.each([
      { kind: 'cloud' },
      { kind: null },
      { startedAt: 'not-a-date' },
      { startedAt: '2026-08-28T19:30:00Z' },
      { startedAt: '2026-08-28T19:30:00.1234Z' },
      { startedAt: '2026-08-28T19:30:00.123+00:00' },
      { gitBranch: 42 },
    ])('rejects invalid instance metadata %j instead of returning empty', async metadata => {
      jest.spyOn(global, 'fetch').mockResolvedValue(
        new Response(
          JSON.stringify({
            instances: [
              {
                connectionId: 'cli-invalid',
                name: 'laptop-invalid',
                projectName: 'kilo',
                ...metadata,
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      );

      const caller = await createCallerForUser(regularUser.id);
      await expect(caller.activeSessions.listInstances()).rejects.toMatchObject({
        code: 'BAD_GATEWAY',
        cause: expect.objectContaining({ name: 'ZodError' }),
      });
    });

    it('throws BAD_GATEWAY when the upstream worker returns a non-2xx response', async () => {
      jest
        .spyOn(global, 'fetch')
        .mockResolvedValue(new Response('upstream failed', { status: 502 }));

      const caller = await createCallerForUser(regularUser.id);
      const rejection = caller.activeSessions.listInstances();
      await expect(rejection).rejects.toBeInstanceOf(TRPCError);
      try {
        await rejection;
      } catch (err) {
        if (!(err instanceof TRPCError)) throw err;
        expect(err.code).toBe('BAD_GATEWAY');
        // Mobile uses the thrown status to render a retryable error state;
        // verify the contract is "throws, never returns empty".
        expect(err.message).toContain('502');
      }
    });

    it('throws SERVICE_UNAVAILABLE when fetch itself fails (network error)', async () => {
      jest.spyOn(global, 'fetch').mockRejectedValue(new Error('socket hang up'));

      const caller = await createCallerForUser(regularUser.id);

      await expect(caller.activeSessions.listInstances()).rejects.toMatchObject({
        code: 'SERVICE_UNAVAILABLE',
        message: 'Session ingest is unavailable',
      });
    });

    it('throws BAD_GATEWAY when the worker returns an unexpected payload shape', async () => {
      jest.spyOn(global, 'fetch').mockResolvedValue(
        new Response(JSON.stringify({ wrong: 'shape' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      );

      const caller = await createCallerForUser(regularUser.id);

      await expect(caller.activeSessions.listInstances()).rejects.toMatchObject({
        code: 'BAD_GATEWAY',
        message: 'Invalid instance response from session ingest',
      });
    });

    it.each([503, 504])('keeps the worker %i retryable as SERVICE_UNAVAILABLE', async status => {
      jest.spyOn(global, 'fetch').mockResolvedValue(new Response('upstream failed', { status }));

      const caller = await createCallerForUser(regularUser.id);

      await expect(caller.activeSessions.listInstances()).rejects.toMatchObject({
        code: 'SERVICE_UNAVAILABLE',
        message: 'Session ingest is unavailable',
      });
    });

    it('answers a 503 with a stalled body without waiting for the body read', async () => {
      // A worker that sends the 503 status line and then never finishes the
      // body: its `pull` never resolves, so any read of it would hang. The
      // status alone decides the answer, so the procedure must settle on that
      // instead of spending the rest of the poll's budget on a body it will not
      // use.
      const cancel = jest.fn(async () => undefined);
      const stream = new ReadableStream<Uint8Array>({
        pull: () => new Promise<void>(() => {}),
        cancel,
      });
      // Reading the body takes it over through `getReader`; the release is a
      // plain `cancel`, so the reader must never appear.
      const getReader = jest.spyOn(stream, 'getReader');
      const stalled = new Response(stream, { status: 503 });
      jest.spyOn(global, 'fetch').mockResolvedValue(stalled);
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
      const caller = await createCallerForUser(regularUser.id);
      mockEffectiveMemberships.mockResolvedValue([]);

      jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
      try {
        const rejection = caller.activeSessions.listInstances();
        // No timer advance at all: settling here proves the answer came from
        // the status line, not from the budget expiring.
        await expect(rejection).rejects.toMatchObject({
          code: 'SERVICE_UNAVAILABLE',
          message: 'Session ingest is unavailable',
        });
        // The body was never read, and it was released instead of being left
        // checked out: `cancel` disturbs it (hence `bodyUsed`), which is what
        // ends the transfer, and it ran exactly once.
        expect(getReader).not.toHaveBeenCalled();
        expect(cancel).toHaveBeenCalledTimes(1);
        expect(stalled.bodyUsed).toBe(true);
        expect(jest.getTimerCount()).toBe(0);
        // Status only: the 503 log line carries no excerpt argument.
        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn.mock.calls[0]?.[0]).toMatch(/^\[active-sessions\.instances\] non-2xx: 503/);
        expect(warn.mock.calls[0]?.length).toBe(1);
      } finally {
        jest.useRealTimers();
        warn.mockRestore();
      }
    });

    it('reports a body that never completes as SERVICE_UNAVAILABLE instead of hanging', async () => {
      jest
        .spyOn(global, 'fetch')
        .mockResolvedValue(new Response(new ReadableStream({ start() {} }), { status: 200 }));
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
      const caller = await createCallerForUser(regularUser.id);
      mockEffectiveMemberships.mockResolvedValue([]);

      jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
      try {
        const rejection = caller.activeSessions.listInstances();
        const assertion = expect(rejection).rejects.toMatchObject({
          code: 'SERVICE_UNAVAILABLE',
          message: 'Session ingest is unavailable',
        });
        await jest.advanceTimersByTimeAsync(CONTROL_PLANE_UPSTREAM_BUDGET_MS);
        await assertion;
        expect(warn).toHaveBeenCalledWith({
          event: 'active_sessions_upstream_timeout',
          operation: 'instances',
          stage: 'response_body',
          budget: 'control_plane_upstream',
        });
      } finally {
        jest.useRealTimers();
        warn.mockRestore();
      }
    });

    it('reports a body that fails mid-transfer as SERVICE_UNAVAILABLE', async () => {
      // The upstream sends headers and then the transfer breaks (a reset
      // connection or a premature close). `reader.read()` rejects with a
      // TypeError, which is the same transport failure the fetch stage maps to
      // SERVICE_UNAVAILABLE — not a malformed body, so not BAD_GATEWAY.
      jest.spyOn(global, 'fetch').mockResolvedValue(
        new Response(
          new ReadableStream({
            pull() {
              throw new Error('network error');
            },
          }),
          { status: 200 }
        )
      );
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);

      const caller = await createCallerForUser(regularUser.id);

      try {
        await expect(caller.activeSessions.listInstances()).rejects.toMatchObject({
          code: 'SERVICE_UNAVAILABLE',
          message: 'Session ingest is unavailable',
        });
      } finally {
        warn.mockRestore();
      }
    });

    it('logs a bounded excerpt of a non-2xx body instead of the whole payload', async () => {
      const longRun = 'x'.repeat(500);
      jest.spyOn(global, 'fetch').mockResolvedValue(
        new Response(JSON.stringify({ error: longRun }), {
          status: 500,
          headers: { 'Content-Type': 'application/json' },
        })
      );
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);

      const caller = await createCallerForUser(regularUser.id);
      await expect(caller.activeSessions.listInstances()).rejects.toMatchObject({
        code: 'BAD_GATEWAY',
      });

      const logged = warn.mock.calls[0];
      // `Response` constructed in-process carries no status text; the status
      // alone is the report.
      expect(logged[0]).toMatch(/^\[active-sessions\.instances\] non-2xx: 500/);
      const excerpt = logged[1];
      expect(typeof excerpt).toBe('string');
      expect((excerpt as string).length).toBeLessThanOrEqual(200);
      for (const argument of logged) {
        expect(String(argument)).not.toContain(longRun);
      }
    });

    it('logs a capped excerpt of a non-2xx non-JSON body', async () => {
      // The upstream error body is unclassified text, so a JSON-only read would
      // add no note at all for an HTML error page. The excerpt is the first 200
      // characters of whatever the body is.
      const longRun = 'y'.repeat(500);
      jest.spyOn(global, 'fetch').mockResolvedValue(
        new Response(`<html>${longRun}</html>`, {
          status: 502,
          headers: { 'Content-Type': 'text/html' },
        })
      );
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);

      const caller = await createCallerForUser(regularUser.id);
      await expect(caller.activeSessions.listInstances()).rejects.toMatchObject({
        code: 'BAD_GATEWAY',
      });

      const logged = warn.mock.calls[0];
      expect(logged[0]).toMatch(/^\[active-sessions\.instances\] non-2xx: 502/);
      const excerpt = logged[1];
      expect(typeof excerpt).toBe('string');
      expect((excerpt as string).length).toBeLessThanOrEqual(200);
      expect(excerpt as string).toContain('<html>');
      for (const argument of logged) {
        expect(String(argument)).not.toContain(longRun);
      }
    });

    it('reports a 502 as SERVICE_UNAVAILABLE for list and BAD_GATEWAY for listInstances', async () => {
      jest
        .spyOn(global, 'fetch')
        .mockImplementation(() => Promise.resolve(new Response('bad gateway', { status: 502 })));

      const caller = await createCallerForUser(regularUser.id);

      await expect(caller.activeSessions.list()).rejects.toMatchObject({
        code: 'SERVICE_UNAVAILABLE',
        message: 'Session ingest is unavailable',
      });
      await expect(caller.activeSessions.listInstances()).rejects.toMatchObject({
        code: 'BAD_GATEWAY',
      });
    });
  });

  describe('scoped UTS browser reads and command tickets', () => {
    const UTS_ISSUER = 'http://localhost:8800';
    const UTS_COOKIE = 'kilo-uts-session=test-session';
    const HANDLE = 'A'.repeat(43);
    const utsSessionId = randomUUID();

    function utsCaller(headers: Record<string, string> = { cookie: UTS_COOKIE }, scoped = true) {
      return createSessionCallerForUser(regularUser.id, {
        webSessionId: utsSessionId,
        browserSessionFamily: 'uts',
        interactiveUtsBrowser: true,
        utsBrowserSession: scoped
          ? {
              handle: HANDLE,
              expiresAt: nowSeconds() + 3600,
              generation: utsSessionId,
              reservationLive: false,
              sso: null,
            }
          : undefined,
        // A browser-session mutation must prove app origin, like a real page request.
        headers: { 'sec-fetch-site': 'same-origin', ...headers },
      });
    }

    function nowSeconds() {
      return Math.floor(Date.now() / 1000);
    }

    async function instancesToken(overrides: Record<string, unknown> = {}) {
      const now = Math.floor(Date.now() / 1000);
      return new SignJWT({
        iss: UTS_ISSUER,
        aud: 'session-ingest',
        sub: regularUser.id,
        client_id: 'kilo-web',
        sid: utsSessionId,
        scope: 'session-ingest:instances.read',
        env: 'development',
        iat: now,
        exp: now + 600,
        jti: randomUUID(),
        ...overrides,
      })
        .setProtectedHeader({ alg: 'HS256' })
        .sign(new Uint8Array(32));
    }

    beforeEach(() => {
      mockBrowserSessionSetup.mockReset();
      mockMintAccountToken.mockReset();
      mockBrowserSessionSetup.mockReturnValue({
        environment: 'development',
        issuer: UTS_ISSUER,
        client: {
          mintAccountTokenWithDeadline: mockMintAccountToken,
        },
      });
    });

    afterEach(() => {
      mockWorkerUrl = 'http://localhost:8821';
    });

    it('refuses the scoped roster without a UTS browser session', async () => {
      const fetchSpy = jest.spyOn(global, 'fetch');
      const caller = await createCallerForUser(regularUser.id);

      await expect(
        caller.activeSessions.scopedRoster({ organizationId: null })
      ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('defaults an omitted organizationId to the personal scoped roster and merges personal UserConnectionDO sessions', async () => {
      const token = await instancesToken({ scope: 'session-ingest:active-sessions.read' });
      mockMintAccountToken.mockResolvedValue({
        kind: 'ok',
        value: { token, sessionDeadline: nowSeconds() + 600 },
      });
      const legacySession = {
        id: 'ses_legacy_personal',
        title: 'VS Code CLI',
        status: 'busy',
        connectionId: randomUUID(),
      };
      const fetchSpy = jest.spyOn(global, 'fetch').mockImplementation(async url => {
        const href = String(url);
        if (href.includes('/api/sessions/active/scoped')) {
          return Response.json({ sessions: [] });
        }
        return Response.json({ sessions: [legacySession] });
      });
      const caller = await utsCaller();

      await expect(caller.activeSessions.list()).resolves.toMatchObject({
        sessions: [
          {
            id: legacySession.id,
            title: legacySession.title,
            status: legacySession.status,
            connectionId: legacySession.connectionId,
          },
        ],
      });
      expect(mockMintAccountToken).toHaveBeenCalledWith(
        HANDLE,
        { scope: 'session-ingest:active-sessions.read' },
        expect.any(AbortSignal)
      );
      expect(fetchSpy.mock.calls.map(([url]) => url)).toEqual(
        expect.arrayContaining([
          `${mockWorkerUrl}/api/sessions/active/scoped`,
          `${mockWorkerUrl}/api/sessions/active`,
        ])
      );
      const scoped = fetchSpy.mock.calls.find(([url]) => String(url).endsWith('/active/scoped'));
      expect(new Headers(scoped?.[1]?.headers).get('authorization')).toBe(`Bearer ${token}`);
      expect(scoped?.[1]?.redirect).toBe('error');
    });

    it('uses the selected tenant roster, prefers scoped rows on ID collision, and fails closed when unavailable', async () => {
      const organizationId = testOrganization.id;
      const token = await instancesToken({
        scope: 'session-ingest:active-sessions.read',
        org: organizationId,
      });
      mockMintAccountToken.mockResolvedValue({
        kind: 'ok',
        value: { token, sessionDeadline: nowSeconds() + 600 },
      });
      const row = {
        sessionId: `ses_scoped_${randomUUID().slice(0, 8)}`,
        organizationId,
        title: 'Scoped CLI',
        status: 'busy',
        worktreeId: null,
        connectionId: randomUUID(),
        fence: randomUUID(),
        leaseExpiresAt: new Date().toISOString(),
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        lastActivityAt: null,
        createdOnPlatform: 'cli',
        parentSessionId: null,
      };
      await db.insert(cli_sessions_v2).values({
        session_id: row.sessionId,
        kilo_user_id: regularUser.id,
        organization_id: organizationId,
        title: 'Legacy duplicate',
        status: 'idle',
        created_on_platform: 'cli',
      });
      let scopedCall = 0;
      const fetchSpy = jest.spyOn(global, 'fetch').mockImplementation(async url => {
        const href = String(url);
        if (href.includes('/api/sessions/active/scoped')) {
          scopedCall += 1;
          if (scopedCall === 1) return Response.json({ sessions: [row] });
          if (scopedCall === 2) return new Response(null, { status: 503 });
          return Response.json({ sessions: [{ ...row, organizationId: null }] });
        }
        return Response.json({
          sessions: [
            {
              id: row.sessionId,
              title: 'Legacy duplicate',
              status: 'idle',
              connectionId: randomUUID(),
            },
          ],
        });
      });
      const caller = await utsCaller();
      await expect(caller.activeSessions.list({ organizationId })).resolves.toMatchObject({
        sessions: [
          {
            id: row.sessionId,
            organizationId,
            connectionId: row.connectionId,
            scopedRosterWorktreeId: null,
            scopedRosterFence: row.fence,
          },
        ],
      });
      await expect(caller.activeSessions.list({ organizationId })).rejects.toMatchObject({
        code: 'SERVICE_UNAVAILABLE',
      });
      expect(mockMintAccountToken).toHaveBeenCalledWith(
        HANDLE,
        { scope: 'session-ingest:active-sessions.read', org: organizationId },
        expect.any(AbortSignal)
      );
      expect(
        fetchSpy.mock.calls
          .map(([url]) => String(url))
          .filter(href => href.includes('/api/sessions/active/scoped'))
      ).toEqual([
        `http://localhost:8821/api/sessions/active/scoped?organizationId=${organizationId}`,
        `http://localhost:8821/api/sessions/active/scoped?organizationId=${organizationId}`,
      ]);
      // A malformed cross-tenant response cannot fall back to the matching legacy row.
      await expect(caller.activeSessions.list({ organizationId })).rejects.toMatchObject({
        code: 'BAD_GATEWAY',
      });
    });

    it('keeps scoped roster rows when the legacy read fails, and rethrows when scoped is empty', async () => {
      const token = await instancesToken({ scope: 'session-ingest:active-sessions.read' });
      mockMintAccountToken.mockResolvedValue({
        kind: 'ok',
        value: { token, sessionDeadline: nowSeconds() + 600 },
      });
      const row = {
        sessionId: `ses_scoped_fallback_${randomUUID().slice(0, 8)}`,
        organizationId: null,
        title: 'Scoped CLI',
        status: 'busy',
        worktreeId: null,
        connectionId: randomUUID(),
        fence: randomUUID(),
        leaseExpiresAt: new Date().toISOString(),
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        lastActivityAt: null,
        createdOnPlatform: 'cli',
        parentSessionId: null,
      };
      let scopedCall = 0;
      jest.spyOn(global, 'fetch').mockImplementation(async url => {
        const href = String(url);
        if (href.includes('/api/sessions/active/scoped')) {
          scopedCall += 1;
          return Response.json({ sessions: scopedCall === 1 ? [row] : [] });
        }
        return new Response(null, { status: 503 });
      });
      const caller = await utsCaller();

      await expect(caller.activeSessions.list()).resolves.toMatchObject({
        sessions: [{ id: row.sessionId, scopedRosterFence: row.fence }],
      });
      await expect(caller.activeSessions.list()).rejects.toMatchObject({
        code: 'SERVICE_UNAVAILABLE',
      });
    });

    it('maps a legacy database enrichment failure to retryable SERVICE_UNAVAILABLE when scoped is empty', async () => {
      const token = await instancesToken({ scope: 'session-ingest:active-sessions.read' });
      mockMintAccountToken.mockResolvedValue({
        kind: 'ok',
        value: { token, sessionDeadline: nowSeconds() + 600 },
      });
      const legacySession = {
        id: `ses_db_fail_${randomUUID().slice(0, 8)}`,
        title: 'VS Code CLI',
        status: 'busy',
        connectionId: randomUUID(),
      };
      jest.spyOn(global, 'fetch').mockImplementation(async url => {
        const href = String(url);
        if (href.includes('/api/sessions/active/scoped')) {
          return Response.json({ sessions: [] });
        }
        return Response.json({ sessions: [legacySession] });
      });
      const selectSpy = jest.spyOn(db, 'select').mockImplementationOnce(() => {
        throw new Error('connection terminated unexpectedly');
      });
      const caller = await utsCaller();

      await expect(caller.activeSessions.list()).rejects.toMatchObject({
        code: 'SERVICE_UNAVAILABLE',
      });
      expect(selectSpy).toHaveBeenCalledTimes(1);
    });

    it('mints the instance roster from the UTS browser session', async () => {
      const minted = await instancesToken({ scope: 'session-ingest:instances.read' });
      mockMintAccountToken.mockResolvedValue({
        kind: 'ok',
        value: { token: minted, sessionDeadline: nowSeconds() + 600 },
      });
      const fetchSpy = jest
        .spyOn(global, 'fetch')
        .mockResolvedValue(Response.json({ instances: [] }));

      const caller = await utsCaller();
      await caller.activeSessions.listInstances();

      expect(mockMintAccountToken).toHaveBeenCalledWith(
        HANDLE,
        { scope: 'session-ingest:instances.read' },
        expect.any(AbortSignal)
      );
      expect(authorizationToken(fetchSpy)).toBe(minted);
    });

    it('binds createWebTicket to the current browser grant', async () => {
      const minted = await instancesToken({ scope: 'session-ingest:live.connect' });
      const expiresAt = nowSeconds() + 45;
      mockMintAccountToken.mockResolvedValue({
        kind: 'ok',
        value: { token: minted, sessionDeadline: nowSeconds() + 600 },
      });
      const fetchSpy = jest
        .spyOn(global, 'fetch')
        .mockResolvedValue(
          Response.json({ ticket: 'test-ticket', expiresAt, scope: 'account', sid: utsSessionId })
        );
      const caller = await utsCaller();

      await expect(caller.activeSessions.createWebTicket()).resolves.toEqual({
        token: 'test-ticket',
        expiresAt,
        scope: 'account',
        sid: utsSessionId,
      });
      expect(mockMintAccountToken).toHaveBeenCalledWith(
        HANDLE,
        { scope: 'session-ingest:live.connect' },
        expect.any(AbortSignal)
      );
      expect(authorizationToken(fetchSpy)).toBe(minted);
      expect(fetchSpy).toHaveBeenCalledWith(
        'http://localhost:8821/api/user/web-ticket',
        expect.objectContaining({ method: 'POST', redirect: 'error' })
      );
    });

    it('keeps createWebTicket available to the compatibility cohort after browser activation', async () => {
      const fetchSpy = jest
        .spyOn(global, 'fetch')
        .mockResolvedValue(
          Response.json({ ticket: 'compat-ticket', expiresAt: nowSeconds() + 45 })
        );
      const caller = await createCallerForUser(regularUser.id);

      await expect(caller.activeSessions.createWebTicket()).resolves.toMatchObject({
        token: 'compat-ticket',
      });
      expect(mockMintAccountToken).not.toHaveBeenCalled();
      expect(
        jwt.verify(authorizationToken(fetchSpy), getEnvVariable('NEXTAUTH_SECRET'), {
          algorithms: ['HS256'],
        })
      ).toBeTruthy();
    });

    it('refuses a ticket from a different grant without retrying with a legacy credential', async () => {
      const minted = await instancesToken({ scope: 'session-ingest:live.connect' });
      mockMintAccountToken.mockResolvedValue({
        kind: 'ok',
        value: { token: minted, sessionDeadline: nowSeconds() + 600 },
      });
      const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue(
        Response.json({
          ticket: 'wrong-ticket',
          expiresAt: nowSeconds() + 45,
          scope: 'account',
          sid: randomUUID(),
        })
      );
      const caller = await utsCaller();
      await expect(caller.activeSessions.createWebTicket()).rejects.toMatchObject({
        code: 'BAD_GATEWAY',
      });
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(authorizationToken(fetchSpy)).toBe(minted);
    });

    it('does not fall back through createWebTicket when the browser grant expired', async () => {
      mockMintAccountToken.mockResolvedValue({ kind: 'invalid_session' });
      const fetchSpy = jest.spyOn(global, 'fetch');
      const caller = await utsCaller();
      await expect(caller.activeSessions.createWebTicket()).rejects.toMatchObject({
        code: 'UNAUTHORIZED',
      });
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('mints one account-wide instances.read bearer and sends it to the worker', async () => {
      const minted = await instancesToken();
      mockMintAccountToken.mockResolvedValue({
        kind: 'ok',
        value: { token: minted, sessionDeadline: nowSeconds() + 600 },
      });
      const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue(
        new Response(
          JSON.stringify({
            instances: [
              { connectionId: 'cli-A', name: 'laptop-A', projectName: 'kilo', version: '0.1.2' },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      );

      const caller = await utsCaller();
      const result = await caller.activeSessions.listInstances();

      expect(result).toEqual({
        instances: [
          {
            connectionId: 'cli-A',
            name: 'laptop-A',
            projectName: 'kilo',
            version: '0.1.2',
            kind: 'cli',
            startedAt: null,
            gitBranch: null,
          },
        ],
      });
      expect(mockBrowserSessionSetup).toHaveBeenCalledTimes(1);
      expect(mockMintAccountToken).toHaveBeenCalledTimes(1);
      expect(mockMintAccountToken).toHaveBeenCalledWith(
        HANDLE,
        { scope: 'session-ingest:instances.read' },
        expect.any(AbortSignal)
      );
      expect(authorizationToken(fetchSpy)).toBe(minted);
      const budgetSignal = mockMintAccountToken.mock.calls[0]?.[2];
      expect(budgetSignal).toBeInstanceOf(AbortSignal);
      const transport = fetchSpy.mock.calls[0]?.[1];
      expect(transport?.redirect).toBe('error');
      expect(transport?.signal).toBeInstanceOf(AbortSignal);
    });

    it('refuses without a scoped UTS browser session and never falls back', async () => {
      const fetchSpy = jest.spyOn(global, 'fetch');

      const caller = await utsCaller(undefined, false);
      await expect(caller.activeSessions.listInstances()).rejects.toMatchObject({
        code: 'UNAUTHORIZED',
      });
      expect(mockMintAccountToken).not.toHaveBeenCalled();
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('refuses a request that also carries an Authorization bearer', async () => {
      const fetchSpy = jest.spyOn(global, 'fetch');

      const caller = await utsCaller({
        cookie: UTS_COOKIE,
        authorization: 'Bearer external',
      });
      await expect(caller.activeSessions.listInstances()).rejects.toMatchObject({
        code: 'UNAUTHORIZED',
      });
      expect(mockMintAccountToken).not.toHaveBeenCalled();
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('treats an ended UTS session as a final refusal', async () => {
      mockMintAccountToken.mockResolvedValue({ kind: 'invalid_session' });
      const fetchSpy = jest.spyOn(global, 'fetch');

      const caller = await utsCaller();
      await expect(caller.activeSessions.listInstances()).rejects.toMatchObject({
        code: 'UNAUTHORIZED',
      });
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    describe('a transient UTS mint', () => {
      beforeEach(() => {
        jest.spyOn(console, 'log').mockImplementation(() => undefined);
      });

      function countedLines(): Record<string, unknown>[] {
        return jest
          .mocked(console.log)
          .mock.calls.map(([line]) => JSON.parse(String(line)) as Record<string, unknown>);
      }

      async function mintFailure(): Promise<unknown> {
        const caller = await utsCaller();
        return caller.activeSessions.listInstances().then(
          () => undefined,
          (rejection: unknown) => rejection
        );
      }

      it.each([
        {
          name: 'a rate limit',
          reason: 'rate_limited',
          retryAfterSeconds: 34,
          droppedFromTracker: true,
        },
        {
          name: 'an issuer 503',
          reason: 'unavailable',
          retryAfterSeconds: 60,
          droppedFromTracker: false,
        },
        {
          name: 'a timeout',
          reason: 'timeout',
          retryAfterSeconds: null,
          droppedFromTracker: false,
        },
      ])(
        'answers $name as the typed retryable with one counted line',
        async ({ reason, retryAfterSeconds, droppedFromTracker }) => {
          mockMintAccountToken.mockResolvedValue({
            kind: 'retryable',
            reason,
            retryAfterSeconds,
          });
          const fetchSpy = jest.spyOn(global, 'fetch');

          const error = await mintFailure();
          // Loaded here, after the worker URL is configured, so the module's
          // settings do not freeze the test setup's value.
          const { sessionIngestResponseHeaders } = await import('@/lib/session-ingest-client');

          expect(isSessionIngestCredentialUnavailableError(error)).toBe(true);
          const typed = error as SessionIngestCredentialUnavailableError;
          expect(typed.code).toBe('SERVICE_UNAVAILABLE');
          expect(typed.stage).toBe('mint');
          expect(typed.reason).toBe(reason);
          expect(typed.retryAfterSeconds).toBe(retryAfterSeconds);
          expect(sessionIngestResponseHeaders([typed])).toEqual(
            retryAfterSeconds === null ? {} : { 'Retry-After': String(retryAfterSeconds) }
          );
          // Only the confirmed rate limit leaves the error tracker; an issuer 503 and a
          // timeout keep reporting, as they do for the cliSessionsV2 credential.
          expect(isExpectedSessionIngestCredentialFailure(error)).toBe(droppedFromTracker);
          expect(countedLines()).toEqual([
            {
              type: 'session_ingest_credential_unavailable',
              operation: 'active_sessions',
              stage: 'mint',
              reason,
              ...(retryAfterSeconds === null ? {} : { retryAfterSeconds }),
            },
          ]);
          expect(fetchSpy).not.toHaveBeenCalled();
        }
      );

      it('keeps a refused scope and a rejected claim as distinct final answers', async () => {
        const fetchSpy = jest.spyOn(global, 'fetch');
        const caller = await utsCaller();

        mockMintAccountToken.mockResolvedValue({
          kind: 'failed',
          reason: 'refused',
          error: 'access_denied',
          httpStatus: 403,
        });
        const refused = await caller.activeSessions.listInstances().then(
          () => undefined,
          (rejection: unknown) => rejection
        );
        expect(refused).toMatchObject({
          code: 'FORBIDDEN',
          message: 'Session Ingest browser scope denied',
        });
        expect(isSessionIngestCredentialUnavailableError(refused)).toBe(false);

        mockMintAccountToken.mockResolvedValue({
          kind: 'ok',
          value: {
            token: await instancesToken({ scope: 'session-ingest:live.connect' }),
            sessionDeadline: nowSeconds() + 600,
          },
        });
        const mismatched = await caller.activeSessions.listInstances().then(
          () => undefined,
          (rejection: unknown) => rejection
        );
        expect(mismatched).toMatchObject({
          code: 'BAD_GATEWAY',
          message: 'Invalid Session Ingest browser token',
        });
        expect(isSessionIngestCredentialUnavailableError(mismatched)).toBe(false);

        expect(countedLines()).toHaveLength(0);
        expect(fetchSpy).not.toHaveBeenCalled();
      });
    });

    it('fails closed when this deployment has no browser-session setup', async () => {
      mockBrowserSessionSetup.mockReturnValue(null);
      const fetchSpy = jest.spyOn(global, 'fetch');

      const caller = await utsCaller();
      await expect(caller.activeSessions.listInstances()).rejects.toMatchObject({
        code: 'SERVICE_UNAVAILABLE',
      });
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('refuses a minted token that outlives the browser session', async () => {
      const now = Math.floor(Date.now() / 1000);
      mockMintAccountToken.mockResolvedValue({
        kind: 'ok',
        value: { token: await instancesToken({ exp: now + 600 }), sessionDeadline: now + 60 },
      });
      const fetchSpy = jest.spyOn(global, 'fetch');

      const caller = await utsCaller();
      await expect(caller.activeSessions.listInstances()).rejects.toMatchObject({
        code: 'BAD_GATEWAY',
      });
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('refuses a minted token whose issuer omits the session deadline', async () => {
      const now = Math.floor(Date.now() / 1000);
      mockMintAccountToken.mockResolvedValue({
        kind: 'ok',
        value: { token: await instancesToken({ exp: now + 600 }), sessionDeadline: null },
      });
      const fetchSpy = jest.spyOn(global, 'fetch');

      const caller = await utsCaller();
      await expect(caller.activeSessions.listInstances()).rejects.toMatchObject({
        code: 'BAD_GATEWAY',
      });
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('reports a refused scope or target as BAD_GATEWAY', async () => {
      mockMintAccountToken.mockResolvedValue({
        kind: 'failed',
        reason: 'refused',
        error: 'invalid_target',
        httpStatus: 400,
      });
      const fetchSpy = jest.spyOn(global, 'fetch');

      const caller = await utsCaller();
      await expect(caller.activeSessions.listInstances()).rejects.toMatchObject({
        code: 'BAD_GATEWAY',
      });
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('reports a malformed mint success as BAD_GATEWAY, not a retryable outage', async () => {
      mockMintAccountToken.mockResolvedValue({
        kind: 'failed',
        reason: 'malformed_response',
        error: null,
        httpStatus: 200,
      });
      const fetchSpy = jest.spyOn(global, 'fetch');

      const caller = await utsCaller();
      await expect(caller.activeSessions.listInstances()).rejects.toMatchObject({
        code: 'BAD_GATEWAY',
      });
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('refuses before minting when the Worker URL is not the registered origin', async () => {
      mockWorkerUrl = 'https://wrong.example.com';
      const fetchSpy = jest.spyOn(global, 'fetch');

      const caller = await utsCaller();
      await expect(caller.activeSessions.listInstances()).rejects.toMatchObject({
        code: 'SERVICE_UNAVAILABLE',
      });
      expect(mockMintAccountToken).not.toHaveBeenCalled();
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('keeps the legacy token for a transition UTS session without interactive provenance', async () => {
      const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue(
        new Response(JSON.stringify({ instances: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      );

      const caller = await createSessionCallerForUser(regularUser.id, {
        webSessionId: utsSessionId,
        webSessionPepper: null,
        browserSessionFamily: 'uts',
        headers: { cookie: UTS_COOKIE, 'sec-fetch-site': 'same-origin' },
      });
      await caller.activeSessions.listInstances();

      expect(mockMintAccountToken).not.toHaveBeenCalled();
      const token = authorizationToken(fetchSpy);
      expect(
        jwt.verify(token, getEnvVariable('NEXTAUTH_SECRET'), { algorithms: ['HS256'] })
      ).toBeTruthy();
    });

    it('keeps a failed upstream mint retryable', async () => {
      mockMintAccountToken.mockResolvedValue({
        kind: 'failed',
        reason: 'upstream_error',
        error: null,
        httpStatus: 503,
      });
      const fetchSpy = jest.spyOn(global, 'fetch');

      const caller = await utsCaller();
      await expect(caller.activeSessions.listInstances()).rejects.toMatchObject({
        code: 'SERVICE_UNAVAILABLE',
      });
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('does not retry with the legacy token when the worker refuses the UTS bearer', async () => {
      const minted = await instancesToken();
      mockMintAccountToken.mockResolvedValue({
        kind: 'ok',
        value: { token: minted, sessionDeadline: nowSeconds() + 600 },
      });
      const fetchSpy = jest
        .spyOn(global, 'fetch')
        .mockResolvedValue(new Response('{"error":"invalid_token"}', { status: 401 }));

      const caller = await utsCaller();
      await expect(caller.activeSessions.listInstances()).rejects.toMatchObject({
        code: 'BAD_GATEWAY',
      });
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(authorizationToken(fetchSpy)).toBe(minted);
    });

    it('returns the same roster bytes as the legacy arm for one worker answer', async () => {
      const payload = {
        instances: [
          { connectionId: 'cli-A', name: 'laptop-A', projectName: 'kilo', version: '0.1.2' },
          {
            connectionId: 'cli-remote',
            name: 'remote-host',
            projectName: 'kilo',
            kind: 'remote',
            startedAt: '2026-08-28T12:34:56.789Z',
            gitBranch: 'feature/identity',
            capabilities: { attachments: true, sessionClone: true },
          },
        ],
      };
      jest.spyOn(global, 'fetch').mockImplementation(
        async () =>
          new Response(JSON.stringify(payload), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          })
      );

      const legacyResult = await (
        await createCallerForUser(regularUser.id)
      ).activeSessions.listInstances();

      mockMintAccountToken.mockResolvedValue({
        kind: 'ok',
        value: { token: await instancesToken(), sessionDeadline: nowSeconds() + 600 },
      });
      const utsResult = await (await utsCaller()).activeSessions.listInstances();

      expect(JSON.stringify(utsResult)).toBe(JSON.stringify(legacyResult));
    });

    it('dispatches a scoped interrupt in one authenticated upstream request', async () => {
      const minted = await instancesToken({ scope: 'session-ingest:live.command' });
      mockMintAccountToken.mockResolvedValue({
        kind: 'ok',
        value: { token: minted, sessionDeadline: nowSeconds() + 600 },
      });
      const fetchSpy = jest
        .spyOn(global, 'fetch')
        .mockResolvedValue(new Response(null, { status: 204 }));
      const caller = await utsCaller();
      const input = {
        organizationId: null,
        sessionId: 'ses_12345678901234567890123456',
        worktreeId: null,
        connectionId: randomUUID(),
        fence: randomUUID(),
      };

      await expect(caller.activeSessions.interruptScopedSession(input)).resolves.toEqual({
        interrupted: true,
      });
      expect(mockMintAccountToken).toHaveBeenCalledWith(
        HANDLE,
        { scope: 'session-ingest:live.command' },
        expect.any(AbortSignal)
      );
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(fetchSpy.mock.calls[0]?.[0]).toBe(
        `${mockWorkerUrl}/api/sessions/active/scoped/interrupt`
      );
      expect(authorizationToken(fetchSpy)).toBe(minted);
      expect(JSON.parse(String(fetchSpy.mock.calls[0]?.[1]?.body))).toEqual({
        ...input,
        command: 'interrupt',
      });
    });

    it('rejects malformed session ids before calling upstream', async () => {
      const fetchSpy = jest
        .spyOn(global, 'fetch')
        .mockResolvedValue(new Response(null, { status: 204 }));
      const caller = await utsCaller();
      const input = {
        organizationId: null,
        sessionId: 'bad/session',
        worktreeId: null,
        connectionId: randomUUID(),
        fence: randomUUID(),
      };

      await expect(caller.activeSessions.interruptScopedSession(input)).rejects.toMatchObject({
        code: 'BAD_REQUEST',
      });
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('accepts legacy stored session ids', async () => {
      const minted = await instancesToken({ scope: 'session-ingest:live.command' });
      mockMintAccountToken.mockResolvedValue({
        kind: 'ok',
        value: { token: minted, sessionDeadline: nowSeconds() + 600 },
      });
      const fetchSpy = jest
        .spyOn(global, 'fetch')
        .mockResolvedValue(new Response(null, { status: 204 }));
      const caller = await utsCaller();
      const input = {
        organizationId: null,
        sessionId: 'legacy_session-1',
        worktreeId: null,
        connectionId: randomUUID(),
        fence: randomUUID(),
      };

      await expect(caller.activeSessions.interruptScopedSession(input)).resolves.toEqual({
        interrupted: true,
      });
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(JSON.parse(String(fetchSpy.mock.calls[0]?.[1]?.body))).toEqual({
        ...input,
        command: 'interrupt',
      });
    });

    it.each([
      ['legacy', () => `${'a'.repeat(64)}.${randomUUID()}`],
      [
        'current-format',
        () => {
          const expires = (nowSeconds() + 5).toString(16);
          return `${'b'.repeat(64)}_${expires}_${'c'.repeat(64)}.${randomUUID()}`;
        },
      ],
    ])(
      'falls back to the ticket flow for a %s ticket on direct-body rejection',
      async (_label, makeTicket) => {
        const minted = await instancesToken({ scope: 'session-ingest:live.command' });
        mockMintAccountToken.mockResolvedValue({
          kind: 'ok',
          value: { token: minted, sessionDeadline: nowSeconds() + 600 },
        });
        const ticket = makeTicket();
        const fetchSpy = jest
          .spyOn(global, 'fetch')
          .mockResolvedValueOnce(
            new Response('{"error":"Invalid interrupt request"}', { status: 400 })
          )
          .mockResolvedValueOnce(
            new Response(JSON.stringify({ ticket }), {
              status: 201,
              headers: { 'Content-Type': 'application/json' },
            })
          )
          .mockResolvedValueOnce(new Response(null, { status: 204 }));
        const caller = await utsCaller();
        const input = {
          organizationId: null,
          sessionId: 'ses_12345678901234567890123456',
          worktreeId: null,
          connectionId: randomUUID(),
          fence: randomUUID(),
        };

        await expect(caller.activeSessions.interruptScopedSession(input)).resolves.toEqual({
          interrupted: true,
        });
        expect(fetchSpy).toHaveBeenCalledTimes(3);
        expect(fetchSpy.mock.calls.map(call => call[0])).toEqual([
          `${mockWorkerUrl}/api/sessions/active/scoped/interrupt`,
          `${mockWorkerUrl}/api/sessions/active/scoped/interrupt-ticket`,
          `${mockWorkerUrl}/api/sessions/active/scoped/interrupt`,
        ]);
        expect(JSON.parse(String(fetchSpy.mock.calls[2]?.[1]?.body))).toEqual({ ticket });
      }
    );
  });

  describe('list enrichment associatedPr', () => {
    const sessionWithPr = 'ses_active_pr_present_0001';
    const sessionWithoutPr = 'ses_active_pr_absent_0001';
    const sessionBranchOnly = 'ses_active_pr_branch_only_0001';
    const CACHE_GIT_URL = 'https://github.com/kilo/active-provenance-repo';

    beforeEach(async () => {
      await db.insert(cli_sessions_v2).values([
        {
          session_id: sessionWithPr,
          kilo_user_id: regularUser.id,
          created_on_platform: 'cli',
          title: 'active with PR',
          git_url: CACHE_GIT_URL,
          git_branch: 'feature/active-x',
          platform: 'github',
          pr_url: 'https://github.com/kilo/active-provenance-repo/pull/42',
          pr_number: 42,
          pr_head_ref: 'feature/active-x',
          pr_link_verified_at: '2026-01-01T00:00:00.000Z',
        },
        {
          session_id: sessionWithoutPr,
          kilo_user_id: regularUser.id,
          created_on_platform: 'cli',
          title: 'active without PR',
          git_url: CACHE_GIT_URL,
          git_branch: 'feature/active-y',
        },
        {
          // Same repo + branch as the cache row but no verified link of its own.
          session_id: sessionBranchOnly,
          kilo_user_id: regularUser.id,
          created_on_platform: 'cli',
          title: 'active branch only',
          git_url: CACHE_GIT_URL,
          git_branch: 'feature/active-x',
        },
      ]);
      await db.insert(github_branch_pull_requests).values({
        git_url: CACHE_GIT_URL,
        git_branch: 'feature/active-x',
        owned_by_user_id: regularUser.id,
        pr_url: 'https://github.com/kilo/active-provenance-repo/pull/42',
        pr_number: 42,
        pr_state: 'open',
        pr_title: 'Active PR title',
        pr_head_sha: 'beefcafe',
      });
    });

    afterEach(async () => {
      await db
        .delete(github_branch_pull_requests)
        .where(
          and(
            eq(github_branch_pull_requests.git_url, CACHE_GIT_URL),
            eq(github_branch_pull_requests.owned_by_user_id, regularUser.id)
          )
        );
      await db
        .delete(cli_sessions_v2)
        .where(
          and(
            eq(cli_sessions_v2.kilo_user_id, regularUser.id),
            eq(cli_sessions_v2.git_url, CACHE_GIT_URL)
          )
        );
    });

    async function mockHeartbeats(sessionIds: string[]) {
      jest.spyOn(global, 'fetch').mockResolvedValue(
        new Response(
          JSON.stringify({
            sessions: sessionIds.map(id => ({
              id,
              status: 'live',
              title: `heartbeat ${id}`,
              connectionId: `conn-${id}`,
            })),
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      );
    }

    it('includes associatedPr number and title for a joined cache PR', async () => {
      await mockHeartbeats([sessionWithPr, sessionWithoutPr]);

      const caller = await createCallerForUser(regularUser.id);
      const result = await caller.activeSessions.list();

      const withPr = result.sessions.find(s => s.id === sessionWithPr);
      expect(withPr?.associatedPr).toMatchObject({ number: 42, title: 'Active PR title' });
    });

    it('omits associatedPr for a row without a cache PR', async () => {
      await mockHeartbeats([sessionWithPr, sessionWithoutPr]);

      const caller = await createCallerForUser(regularUser.id);
      const result = await caller.activeSessions.list();

      const withoutPr = result.sessions.find(s => s.id === sessionWithoutPr);
      expect(withoutPr).toBeDefined();
      expect(withoutPr).not.toHaveProperty('associatedPr');
    });

    it('omits associatedPr for a session with no verified link even on a branch with a cache row', async () => {
      await mockHeartbeats([sessionBranchOnly]);

      const caller = await createCallerForUser(regularUser.id);
      const result = await caller.activeSessions.list();

      const branchOnly = result.sessions.find(s => s.id === sessionBranchOnly);
      expect(branchOnly).toBeDefined();
      expect(branchOnly).not.toHaveProperty('associatedPr');
    });
  });
});

describe('Session Ingest wire contracts', () => {
  it('keeps producer rows byte-compatible while the consumer applies legacy defaults', () => {
    const producerRow = {
      connectionId: 'cli-legacy',
      name: 'laptop-legacy',
      projectName: 'kilo',
    };

    expect(producedConnectedInstancesResponseSchema.parse({ instances: [producerRow] })).toEqual({
      instances: [producerRow],
    });
    expect(connectedInstancesResponseSchema.parse({ instances: [producerRow] })).toEqual({
      instances: [
        {
          ...producerRow,
          kind: 'cli',
          startedAt: null,
          gitBranch: null,
        },
      ],
    });
  });

  it('shares strict ticket and scoped roster response contracts', () => {
    expect(webTicketResponseSchema.safeParse({ ticket: '', expiresAt: 1 }).success).toBe(false);
    expect(webTicketResponseSchema.safeParse({ ticket: 't', expiresAt: 1 }).success).toBe(true);
    expect(interruptTicketResponseSchema.safeParse({ ticket: '' }).success).toBe(false);
    expect(interruptTicketResponseSchema.safeParse({ ticket: 't' }).success).toBe(true);
    expect(scopedRosterResponseSchema.safeParse({ sessions: [] }).success).toBe(true);
    expect(scopedRosterResponseSchema.safeParse({ sessions: [{ sessionId: 's' }] }).success).toBe(
      false
    );
  });
});
