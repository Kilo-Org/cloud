import { beforeAll, beforeEach, describe, expect, it } from '@jest/globals';
import { NextRequest } from 'next/server';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { connectWithPAT } from '@/lib/integrations/gitlab-service';
import {
  buildGitLabOAuthUrl,
  calculateTokenExpiry,
  exchangeGitLabOAuthCode,
  fetchGitLabProjects,
  fetchGitLabUser,
} from '@/lib/integrations/platforms/gitlab/adapter';
import { storeGitLabOAuthIntegration } from '@/lib/integrations/platforms/gitlab/oauth-integration-writer';
import { createGitLabOAuthState } from '@/lib/integrations/platforms/gitlab/oauth-state';
import {
  handleGitLabOAuthConnect,
  handleGitLabOAuthConnectPost,
} from '@/lib/integrations/oauth/platforms/gitlab-connect';
import { handleGitLabOAuthCallback } from '@/lib/integrations/oauth/platforms/gitlab-callback';
import { createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import { createCallerForRouter, type CallerForRouterOptions } from '@/routers/router-test-caller';
import { gitlabRouter } from '@/routers/gitlab-router';
import { organizationSecurityAgentRouter } from './organization-security-agent-router';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { addUserToOrganization } from '@kilocode/web-shared/lib/organizations/organizations';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { platform_integrations, type Organization, type User } from '@kilocode/db/schema';
import { eq } from 'drizzle-orm';
import { ORGANIZATION_BILLING_ROLES } from '@kilocode/app-shared/organizations';

const testRouter = createTRPCRouter({
  gitlab: gitlabRouter,
  organizations: createTRPCRouter({ securityAgent: organizationSecurityAgentRouter }),
});
const createCallerForUser = (userId: string, opts?: CallerForRouterOptions) =>
  createCallerForRouter(testRouter, userId, opts);

jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getUserFromAuth: jest.fn(),
}));
jest.mock('@/lib/integrations/gitlab-service', () => ({
  ...jest.requireActual('@/lib/integrations/gitlab-service'),
  connectWithPAT: jest.fn(),
}));
jest.mock('@/lib/integrations/platforms/gitlab/adapter', () => ({
  ...jest.requireActual('@/lib/integrations/platforms/gitlab/adapter'),
  buildGitLabOAuthUrl: jest.fn(),
  exchangeGitLabOAuthCode: jest.fn(),
  fetchGitLabUser: jest.fn(),
  fetchGitLabProjects: jest.fn(),
  calculateTokenExpiry: jest.fn(),
}));
jest.mock('@/lib/integrations/platforms/gitlab/oauth-credentials', () => ({
  storeGitLabOAuthCredentials: jest.fn(),
  getGitLabOAuthCredentials: jest.fn(),
}));
jest.mock('@/lib/integrations/platforms/gitlab/oauth-integration-writer', () => ({
  storeGitLabOAuthIntegration: jest.fn(),
}));

const mockedGetUserFromAuth = jest.mocked(getUserFromAuth);
const mockedConnectWithPAT = jest.mocked(connectWithPAT);
const mockedBuildGitLabOAuthUrl = jest.mocked(buildGitLabOAuthUrl);
const mockedExchangeGitLabOAuthCode = jest.mocked(exchangeGitLabOAuthCode);
const mockedFetchGitLabUser = jest.mocked(fetchGitLabUser);
const mockedFetchGitLabProjects = jest.mocked(fetchGitLabProjects);
const mockedCalculateTokenExpiry = jest.mocked(calculateTokenExpiry);
const mockedStoreGitLabOAuthIntegration = jest.mocked(storeGitLabOAuthIntegration);

const ROLE_KEYS = ['owner', 'admin', 'member', 'billing_manager', 'non_member'] as const;
type RoleKey = (typeof ROLE_KEYS)[number];

type Gate = 'member' | 'billing';

let organization: Organization;
let users: Record<RoleKey, User>;
let callers: Record<RoleKey, Awaited<ReturnType<typeof createCallerForUser>>>;

beforeAll(async () => {
  const owner = await insertTestUser();
  const admin = await insertTestUser();
  const member = await insertTestUser();
  const billingManager = await insertTestUser();
  const nonMember = await insertTestUser();

  // require_seats=false grants the trial bypass that the billing mutation
  // procedures need after their access check passes.
  organization = await createTestOrganization(
    `Security matrix ${crypto.randomUUID()}`,
    owner.id,
    0,
    {},
    false
  );
  await addUserToOrganization(organization.id, admin.id, 'admin');
  await addUserToOrganization(organization.id, member.id, 'member');
  await addUserToOrganization(organization.id, billingManager.id, 'billing_manager');

  users = { owner, admin, member, billing_manager: billingManager, non_member: nonMember };
  callers = {
    owner: await createCallerForUser(owner.id),
    admin: await createCallerForUser(admin.id),
    member: await createCallerForUser(member.id),
    billing_manager: await createCallerForUser(billingManager.id),
    non_member: await createCallerForUser(nonMember.id),
  };
});

function makeRequest(pathWithQuery: string): NextRequest {
  return new NextRequest(`http://localhost:3000${pathWithQuery}`);
}

function expectRedirect(response: Response, expectedPathWithQuery: string): void {
  const location = response.headers.get('location');
  expect(location).toBeTruthy();
  const url = new URL(location ?? '');
  expect(`${url.pathname}${url.search}`).toBe(expectedPathWithQuery);
}

async function seedGitLabIntegration(): Promise<void> {
  await db.insert(platform_integrations).values({
    owned_by_organization_id: organization.id,
    platform: 'gitlab',
    integration_type: 'oauth',
    platform_installation_id: crypto.randomUUID(),
    integration_status: 'active',
    repository_access: 'all',
  });
}

// ---------------------------------------------------------------------------
// Role matrix: every organization-security-agent-router procedure × five roles
// ---------------------------------------------------------------------------

const memberProcedures: Array<{ name: string; input: Record<string, unknown> }> = [
  { name: 'trackUiInteraction', input: { interaction: 'findings_filtered' } },
  { name: 'getPermissionStatus', input: {} },
  { name: 'getConfig', input: {} },
  { name: 'getRepositories', input: {} },
  { name: 'getRepositoryCount', input: {} },
  { name: 'listFindings', input: {} },
  { name: 'getFinding', input: { id: crypto.randomUUID() } },
  { name: 'getFindingStatuses', input: { findingIds: [crypto.randomUUID()] } },
  { name: 'getStats', input: {} },
  { name: 'getDashboardStats', input: {} },
  { name: 'getLastSyncTime', input: {} },
  { name: 'triggerSync', input: {} },
  { name: 'startAnalysis', input: { findingId: crypto.randomUUID() } },
  { name: 'startRemediation', input: { findingId: crypto.randomUUID() } },
  { name: 'retryRemediation', input: { findingId: crypto.randomUUID() } },
  { name: 'cancelRemediation', input: { attemptId: crypto.randomUUID() } },
  { name: 'getAnalysis', input: { findingId: crypto.randomUUID() } },
  { name: 'getCommandStatus', input: { commandId: crypto.randomUUID() } },
  { name: 'getCommandStatuses', input: { commandIds: [crypto.randomUUID()] } },
  { name: 'listActiveCommands', input: {} },
  { name: 'getOrphanedRepositories', input: {} },
  { name: 'getAutoDismissEligible', input: {} },
];

const billingProcedures: Array<{ name: string; input: Record<string, unknown> }> = [
  { name: 'saveConfig', input: { expectedRevision: null } },
  { name: 'setEnabled', input: { isEnabled: false } },
  { name: 'dismissFinding', input: { findingId: crypto.randomUUID(), reason: 'not_used' } },
  { name: 'deleteFindingsByRepository', input: { repoFullName: 'acme/api' } },
  { name: 'autoDismissEligible', input: {} },
  { name: 'getAuditReport', input: {} },
  { name: 'getAuditReportSummary', input: {} },
  {
    name: 'getAuditReportFindingEvents',
    input: {
      findingId: crypto.randomUUID(),
      startDate: '2026-07-01',
      endDate: '2026-07-31',
      dataThrough: '2026-07-31T00:00:00.000000Z',
    },
  },
];

function expectsDeny(gate: Gate, roleKey: RoleKey): boolean {
  if (roleKey === 'non_member') return true;
  return gate === 'billing' && !(ORGANIZATION_BILLING_ROLES as readonly string[]).includes(roleKey);
}

async function expectGateAllows(promise: Promise<unknown>): Promise<void> {
  try {
    await promise;
  } catch (error) {
    expect((error as { code?: string } | null)?.code).not.toBe('UNAUTHORIZED');
  }
}

describe('organization security agent router role matrix', () => {
  it.each([
    ...memberProcedures.map(p => ({ ...p, gate: 'member' as const })),
    ...billingProcedures.map(p => ({ ...p, gate: 'billing' as const })),
  ])('$name ($gate gate) allows and denies the five roles', async ({ name, gate, input }) => {
    for (const roleKey of ROLE_KEYS) {
      const securityAgent = callers[roleKey].organizations.securityAgent as unknown as Record<
        string,
        (input: unknown) => Promise<unknown>
      >;
      const promise = securityAgent[name]({ organizationId: organization.id, ...input });

      if (expectsDeny(gate, roleKey)) {
        await expect(promise).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
      } else {
        await expectGateAllows(promise);
      }
    }
  });
});

// ---------------------------------------------------------------------------
// connectWithPAT: rejects roles outside ORGANIZATION_BILLING_ROLES
// ---------------------------------------------------------------------------

describe('gitlabRouter.connectWithPAT role gate', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockedConnectWithPAT.mockResolvedValue({
      success: true,
      integration: {
        id: crypto.randomUUID(),
        accountLogin: 'gitlab-user',
        accountId: '42',
        instanceUrl: 'https://gitlab.com',
      },
    });
  });

  it.each([
    ['owner', false],
    ['admin', false],
    ['billing_manager', false],
    ['member', true],
    ['non_member', true],
  ] as const)('role %s is %s', async (roleKey, shouldDeny) => {
    const promise = callers[roleKey].gitlab.connectWithPAT({
      token: 'glpat-test-token',
      instanceUrl: 'https://gitlab.com',
      organizationId: organization.id,
    });

    if (shouldDeny) {
      await expect(promise).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
      expect(mockedConnectWithPAT).not.toHaveBeenCalled();
    } else {
      await expect(promise).resolves.toMatchObject({ success: true });
      expect(mockedConnectWithPAT).toHaveBeenCalledTimes(1);
    }
  });

  it('refuses a platform admin without a membership before storing the credential', async () => {
    const staff = await insertTestUser({ is_admin: true });
    const caller = await createCallerForUser(staff.id);

    await expect(
      caller.gitlab.connectWithPAT({
        token: 'glpat-test-token',
        instanceUrl: 'https://gitlab.com',
        organizationId: organization.id,
      })
    ).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
      message: 'You do not have access to this organization',
    });
    expect(mockedConnectWithPAT).not.toHaveBeenCalled();
  });

  it('keeps a personal connection without an organization unchanged', async () => {
    await expect(
      callers.non_member.gitlab.connectWithPAT({
        token: 'glpat-test-token',
        instanceUrl: 'https://gitlab.com',
      })
    ).resolves.toMatchObject({ success: true });
    expect(mockedConnectWithPAT).toHaveBeenCalledWith(
      { type: 'user', id: users.non_member.id },
      'glpat-test-token',
      'https://gitlab.com',
      users.non_member.id
    );
  });
});

// ---------------------------------------------------------------------------
// GitLab OAuth role gate: start and callback both require a role in
// ORGANIZATION_BILLING_ROLES, with or without a stored integration row.
// ---------------------------------------------------------------------------

describe('GitLab OAuth connect billing role gate', () => {
  const firstConnect: Array<{ roleKey: RoleKey; denial: string | null }> = [
    { roleKey: 'owner', denial: null },
    { roleKey: 'admin', denial: null },
    { roleKey: 'billing_manager', denial: null },
    { roleKey: 'member', denial: 'permission_required' },
    { roleKey: 'non_member', denial: 'organization_access_required' },
  ];

  beforeEach(async () => {
    jest.clearAllMocks();
    await db
      .delete(platform_integrations)
      .where(eq(platform_integrations.owned_by_organization_id, organization.id));
    mockedGetUserFromAuth.mockResolvedValue({ user: users.member, authFailedResponse: null });
    mockedBuildGitLabOAuthUrl.mockReturnValue('https://gitlab.com/oauth/authorize?state=signed');
  });

  it('denies a member when the org already has a GitLab integration', async () => {
    await seedGitLabIntegration();

    const response = await handleGitLabOAuthConnect(
      makeRequest(`/api/integrations/gitlab/connect?organizationId=${organization.id}`)
    );

    expectRedirect(
      response,
      `/organizations/${organization.id}/integrations/gitlab?error=permission_required`
    );
    expect(mockedBuildGitLabOAuthUrl).not.toHaveBeenCalled();
  });

  it('allows a billing role to replace an existing GitLab integration', async () => {
    await seedGitLabIntegration();
    mockedGetUserFromAuth.mockResolvedValue({ user: users.owner, authFailedResponse: null });

    const response = await handleGitLabOAuthConnect(
      makeRequest(`/api/integrations/gitlab/connect?organizationId=${organization.id}`)
    );

    expect(response.headers.get('location')).toBe(
      'https://gitlab.com/oauth/authorize?state=signed'
    );
    expect(mockedBuildGitLabOAuthUrl).toHaveBeenCalledTimes(1);
  });

  function postConnectRequest(): NextRequest {
    return new NextRequest('http://localhost:3000/api/integrations/gitlab/connect', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ organizationId: organization.id }),
    });
  }

  it.each(firstConnect)(
    'gates a first connect with no integration row by billing role: $roleKey',
    async ({ roleKey, denial }) => {
      mockedGetUserFromAuth.mockResolvedValue({ user: users[roleKey], authFailedResponse: null });

      const response = await handleGitLabOAuthConnect(
        makeRequest(`/api/integrations/gitlab/connect?organizationId=${organization.id}`)
      );

      if (!denial) {
        expect(response.headers.get('location')).toBe(
          'https://gitlab.com/oauth/authorize?state=signed'
        );
        expect(mockedBuildGitLabOAuthUrl).toHaveBeenCalledTimes(1);
        return;
      }

      expectRedirect(
        response,
        `/organizations/${organization.id}/integrations/gitlab?error=${denial}`
      );
      expect(mockedBuildGitLabOAuthUrl).not.toHaveBeenCalled();
    }
  );

  it('denies a member on the POST path with a permission error and non-5xx status', async () => {
    // A stored row does not make the role requirement weaker.
    await seedGitLabIntegration();

    const response = await handleGitLabOAuthConnectPost(postConnectRequest());

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({ error: 'permission_required' });
    expect(mockedBuildGitLabOAuthUrl).not.toHaveBeenCalled();
  });

  it.each([
    { roleKey: 'member' as const, expectedStatus: 403 },
    { roleKey: 'owner' as const, expectedStatus: 200 },
  ])(
    'gates a first connect on the POST path: $roleKey returns $expectedStatus',
    async ({ roleKey, expectedStatus }) => {
      mockedGetUserFromAuth.mockResolvedValue({ user: users[roleKey], authFailedResponse: null });

      const response = await handleGitLabOAuthConnectPost(postConnectRequest());

      expect(response.status).toBe(expectedStatus);

      if (expectedStatus === 403) {
        await expect(response.json()).resolves.toEqual({ error: 'permission_required' });
        expect(mockedBuildGitLabOAuthUrl).not.toHaveBeenCalled();
        return;
      }

      expect(mockedBuildGitLabOAuthUrl).toHaveBeenCalledTimes(1);
    }
  );
});

describe('GitLab OAuth callback billing role gate', () => {
  beforeEach(async () => {
    jest.clearAllMocks();
    await db
      .delete(platform_integrations)
      .where(eq(platform_integrations.owned_by_organization_id, organization.id));
    mockedGetUserFromAuth.mockResolvedValue({ user: users.member, authFailedResponse: null });
  });

  async function makeOrgState(userId: string = users.member.id): Promise<string> {
    return await createGitLabOAuthState({ owner: { type: 'org', id: organization.id } }, userId);
  }

  function mockSuccessfulGitLabOAuthExchange(): void {
    mockedExchangeGitLabOAuthCode.mockResolvedValue({
      access_token: 'access-token',
      refresh_token: 'refresh-token',
      token_type: 'Bearer',
      expires_in: 7200,
      created_at: 1234567890,
      scope: 'api read_user',
    });
    mockedFetchGitLabUser.mockResolvedValue({
      id: 42,
      username: 'gitlab-user',
      name: 'GitLab User',
      email: 'user@example.com',
      avatar_url: 'https://example.com/avatar.png',
      web_url: 'https://gitlab.com/gitlab-user',
    });
    mockedFetchGitLabProjects.mockResolvedValue([]);
    mockedCalculateTokenExpiry.mockReturnValue('2026-01-01T00:00:00.000Z');
    mockedStoreGitLabOAuthIntegration.mockResolvedValue({
      integrationId: crypto.randomUUID(),
      instanceChanged: false,
      accountChanged: false,
    });
  }

  it('denies a member when the org already has a GitLab integration', async () => {
    await seedGitLabIntegration();

    const state = await makeOrgState();
    const response = await handleGitLabOAuthCallback(
      makeRequest(`/api/integrations/gitlab/callback?code=abc&state=${encodeURIComponent(state)}`)
    );

    expectRedirect(
      response,
      `/organizations/${organization.id}/integrations/gitlab?error=permission_required`
    );
    expect(mockedExchangeGitLabOAuthCode).not.toHaveBeenCalled();
  });

  it('denies a member for a first-time connect', async () => {
    const state = await makeOrgState();
    const response = await handleGitLabOAuthCallback(
      makeRequest(`/api/integrations/gitlab/callback?code=abc&state=${encodeURIComponent(state)}`)
    );

    expectRedirect(
      response,
      `/organizations/${organization.id}/integrations/gitlab?error=permission_required`
    );
    expect(mockedExchangeGitLabOAuthCode).not.toHaveBeenCalled();
    expect(mockedStoreGitLabOAuthIntegration).not.toHaveBeenCalled();
  });

  it('denies a callback when the caller lost the role after the start', async () => {
    // Role removed mid flow. The state belongs to this caller and no row
    // exists, so the live role check is the only guard. The exchange would
    // succeed if the callback reached it.
    mockedGetUserFromAuth.mockResolvedValue({ user: users.member, authFailedResponse: null });
    mockSuccessfulGitLabOAuthExchange();

    const state = await makeOrgState();
    const response = await handleGitLabOAuthCallback(
      makeRequest(`/api/integrations/gitlab/callback?code=abc&state=${encodeURIComponent(state)}`)
    );

    expectRedirect(
      response,
      `/organizations/${organization.id}/integrations/gitlab?error=permission_required`
    );
    expect(mockedExchangeGitLabOAuthCode).not.toHaveBeenCalled();
    expect(mockedStoreGitLabOAuthIntegration).not.toHaveBeenCalled();
  });

  it.each([{ roleKey: 'admin' as const }, { roleKey: 'billing_manager' as const }])(
    'allows $roleKey to complete a first connect',
    async ({ roleKey }) => {
      mockedGetUserFromAuth.mockResolvedValue({ user: users[roleKey], authFailedResponse: null });
      mockSuccessfulGitLabOAuthExchange();

      const state = await makeOrgState(users[roleKey].id);
      const response = await handleGitLabOAuthCallback(
        makeRequest(`/api/integrations/gitlab/callback?code=abc&state=${encodeURIComponent(state)}`)
      );

      expectRedirect(
        response,
        `/organizations/${organization.id}/integrations/gitlab?success=connected`
      );
      expect(mockedExchangeGitLabOAuthCode).toHaveBeenCalledTimes(1);
      expect(mockedStoreGitLabOAuthIntegration).toHaveBeenCalledTimes(1);
      expect(mockedStoreGitLabOAuthIntegration).toHaveBeenCalledWith(
        expect.objectContaining({
          owner: { type: 'org', id: organization.id },
          authorizedByUserId: users[roleKey].id,
        })
      );
    }
  );

  it('allows a billing role to replace an existing GitLab integration', async () => {
    await seedGitLabIntegration();
    mockedGetUserFromAuth.mockResolvedValue({ user: users.owner, authFailedResponse: null });
    mockSuccessfulGitLabOAuthExchange();

    const state = await makeOrgState(users.owner.id);
    const response = await handleGitLabOAuthCallback(
      makeRequest(`/api/integrations/gitlab/callback?code=abc&state=${encodeURIComponent(state)}`)
    );

    expectRedirect(
      response,
      `/organizations/${organization.id}/integrations/gitlab?success=connected`
    );
    expect(mockedExchangeGitLabOAuthCode).toHaveBeenCalledTimes(1);
  });
});
