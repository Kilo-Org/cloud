import { beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createCallerFactory } from '@kilocode/web-shared/lib/trpc/init';
import { TRPCError } from '@trpc/server';
import type { PlatformIntegration, User } from '@kilocode/db/schema';
import type { Owner } from '@/lib/integrations/core/types';
import type { GitHubAppType } from '@/lib/integrations/platforms/github/app-selector';
import type { UpsertPlatformIntegrationResult } from '@/lib/integrations/db/platform-integrations';
import type { OrganizationRole } from '@kilocode/web-shared/lib/organizations/organization-types';
import type * as OrganizationAuditLogsModule from '@kilocode/web-shared/lib/organizations/organization-audit-logs';
import {
  GITHUB_LISTING_BUDGET_MESSAGE,
  GitHubListingBudgetExceededError,
} from '@/lib/integrations/platforms/github/listing-budget';

type TestIntegration = {
  id: string;
  platform_installation_id: string;
  platform_account_login: string;
  github_app_type: GitHubAppType | null;
  owned_by_user_id?: string | null;
  owned_by_organization_id?: string | null;
};

type InstallationDetails = {
  account: { id: number; login: string };
  permissions: Record<string, string>;
  events: string[];
  repository_selection: string;
  created_at: string;
};

const mockGetIntegrationForOwner =
  jest.fn<(owner: Owner, platform: string) => Promise<TestIntegration | null>>();
// Records the id the router asks for, so a test can prove the lookup matched
// the requested request instead of returning any row of the owner.
const mockGetGitHubIntegrationById = jest.fn<
  (owner: Owner, integrationId: string) => Promise<TestIntegration | null>
>(async (owner, _integrationId) => mockGetIntegrationForOwner(owner, 'github'));
const mockFindIntegrationByInstallationId =
  jest.fn<
    (
      platform: string,
      installationId: string,
      appType: GitHubAppType
    ) => Promise<TestIntegration | null>
  >();
const mockUpsertPlatformIntegrationForOwner =
  jest.fn<
    (owner: Owner, details: Record<string, unknown>) => Promise<UpsertPlatformIntegrationResult>
  >();
const mockUpdateRepositoriesForIntegration =
  jest.fn<(integrationId: string, repositories: unknown[]) => Promise<void>>();
const mockSyncIntegrationInstallationDetails =
  jest.fn<(integrationId: string, details: Record<string, unknown>) => Promise<void>>();
const mockFetchGitHubInstallationDetails =
  jest.fn<(installationId: string, appType: GitHubAppType) => Promise<InstallationDetails>>();
const mockFetchGitHubRepositories =
  jest.fn<
    (
      installationId: string,
      appType: GitHubAppType,
      expectedIntegrationId?: string
    ) => Promise<unknown[]>
  >();
const mockSeedUserGithubToken =
  jest.fn<
    (input: Record<string, unknown>) => Promise<{ upserted: boolean; githubLogin: string }>
  >();
const mockListIntegrations = jest.fn<(owner: Owner) => Promise<PlatformIntegration[]>>();
const mockListNativelyUninstallableIds =
  jest.fn<(integrations: readonly PlatformIntegration[]) => Promise<Set<string>>>();
const mockGetPrimaryGitHubIntegrationForOrganization =
  jest.fn<(organizationId: string) => Promise<PlatformIntegration | null>>();
const mockGetOrganizationGitHubInstallationSlots =
  jest.fn<
    (organizationId: string) => Promise<{ installationId: string | null; appType: string | null }[]>
  >();
const mockUninstallApp = jest.fn<() => Promise<{ success: boolean; message: string }>>();
const mockCheckUserPendingInstallation = jest.fn<
  (userId: string) => Promise<{
    id: string;
    owned_by_organization_id: string | null;
    integration_status: string;
    metadata?: Record<string, unknown> | null;
  } | null>
>();
const mockCancelPendingInstallation =
  jest.fn<(owner: Owner, integrationId: string) => Promise<{ success: boolean }>>();
const mockEnsureOrganizationAccess =
  jest.fn<
    (
      ctx: { user: User },
      organizationId: string,
      roles?: readonly OrganizationRole[]
    ) => Promise<OrganizationRole>
  >();
const mockRequireOrganizationStaffAuthority =
  jest.fn<(ctx: { user: User }, organizationId: string) => Promise<unknown>>();
type CreateAuditLog = typeof OrganizationAuditLogsModule.createAuditLog;
const mockCreateAuditLog = jest.fn<CreateAuditLog>();
let mockRealCreateAuditLog: CreateAuditLog;
const mockGetGitHubAppTypeForOrganization =
  jest.fn<(organizationId: string | null) => Promise<GitHubAppType>>();
const mockCreateInstallState =
  jest.fn<
    (input: {
      kiloUserId: string;
      ownerType: Owner['type'];
      ownerId: string;
      githubAppType: GitHubAppType;
      returnTo: string | null;
    }) => Promise<string>
  >();
const mockObserveGitHubInstallationLifecycle = jest.fn();
const mockBindGitHubIntegrationToCanonicalInstallation = jest.fn();

jest.mock('@/lib/integrations/github-apps-service', () => ({
  listIntegrations: (owner: Owner) => mockListIntegrations(owner),
  listNativelyUninstallableIds: (integrations: readonly PlatformIntegration[]) =>
    mockListNativelyUninstallableIds(integrations),
  uninstallApp: () => mockUninstallApp(),
  checkUserPendingInstallation: (userId: string) => mockCheckUserPendingInstallation(userId),
  cancelPendingInstallation: (owner: Owner, integrationId: string) =>
    mockCancelPendingInstallation(owner, integrationId),
}));

jest.mock('@kilocode/web-shared/routers/organizations/utils', () => ({
  ensureOrganizationAccess: (
    ctx: { user: User },
    organizationId: string,
    roles?: readonly OrganizationRole[]
  ) => mockEnsureOrganizationAccess(ctx, organizationId, roles),
  requireOrganizationStaffAuthority: (ctx: { user: User }, organizationId: string) =>
    mockRequireOrganizationStaffAuthority(ctx, organizationId),
  ensureMemberOrganizationAccess: (
    user: User,
    organizationId: string,
    roles?: readonly OrganizationRole[]
  ) => mockEnsureOrganizationAccess({ user }, organizationId, roles),
}));

// Pass through to the real audit writer; only the isolated organization cancel
// cases below replace it.
jest.mock('@kilocode/web-shared/lib/organizations/organization-audit-logs', () => {
  const actual = jest.requireActual<typeof OrganizationAuditLogsModule>(
    '@kilocode/web-shared/lib/organizations/organization-audit-logs'
  );
  mockRealCreateAuditLog = actual.createAuditLog;
  mockCreateAuditLog.mockImplementation(mockRealCreateAuditLog);
  return {
    ...actual,
    createAuditLog: (entry: Parameters<typeof actual.createAuditLog>[0]) =>
      mockCreateAuditLog(entry),
  };
});

jest.mock('@/lib/integrations/platforms/github/app-selector', () => ({
  getGitHubAppCredentials: jest.fn(),
  getGitHubAppTypeForOrganization: (organizationId: string | null) =>
    mockGetGitHubAppTypeForOrganization(organizationId),
}));

jest.mock('@/lib/integrations/github/install-state', () => ({
  createInstallState: (input: Parameters<typeof mockCreateInstallState>[0]) =>
    mockCreateInstallState(input),
}));

jest.mock('@/lib/integrations/db/platform-integrations', () => {
  const actual = jest.requireActual<{
    resolvePendingRequestState: (
      storedStatus: string,
      slots: unknown,
      organizationCanUseMultipleInstallations: boolean
    ) => string;
  }>('@/lib/integrations/db/platform-integrations');
  return {
    resolvePendingRequestState: actual.resolvePendingRequestState,
    getIntegrationForOwner: (owner: Owner, platform: string) =>
      mockGetIntegrationForOwner(owner, platform),
    getGitHubIntegrationById: (owner: Owner, integrationId: string) =>
      mockGetGitHubIntegrationById(owner, integrationId),
    upsertPlatformIntegrationForOwner: (owner: Owner, details: Record<string, unknown>) =>
      mockUpsertPlatformIntegrationForOwner(owner, details),
    updateRepositoriesForIntegration: (integrationId: string, repositories: unknown[]) =>
      mockUpdateRepositoriesForIntegration(integrationId, repositories),
    findIntegrationByInstallationId: (
      platform: string,
      installationId: string,
      appType: GitHubAppType
    ) => mockFindIntegrationByInstallationId(platform, installationId, appType),
    syncIntegrationInstallationDetails: (integrationId: string, details: Record<string, unknown>) =>
      mockSyncIntegrationInstallationDetails(integrationId, details),
    getPrimaryGitHubIntegrationForOrganization: (organizationId: string) =>
      mockGetPrimaryGitHubIntegrationForOrganization(organizationId),
  };
});
jest.mock('@/lib/integrations/db/predicates', () => ({
  getOrganizationGitHubInstallationSlots: (organizationId: string) =>
    mockGetOrganizationGitHubInstallationSlots(organizationId),
}));
jest.mock('@/lib/integrations/db/github-installations', () => ({
  canUninstallGitHubInstallation: jest.fn(
    async (integration: PlatformIntegration) => integration.github_connection_role === 'workflow'
  ),
  disconnectGitHubInstallation: jest.fn(),
  bindGitHubIntegrationToCanonicalInstallation: (input: unknown) =>
    mockBindGitHubIntegrationToCanonicalInstallation(input),
  observeGitHubInstallationLifecycle: (input: unknown) =>
    mockObserveGitHubInstallationLifecycle(input),
}));

jest.mock('@/lib/integrations/platforms/github/adapter', () => ({
  ...(jest.requireActual('@/lib/integrations/platforms/github/adapter') as object),
  fetchGitHubInstallationDetails: (installationId: string, appType: GitHubAppType) =>
    mockFetchGitHubInstallationDetails(installationId, appType),
  fetchGitHubRepositories: (
    installationId: string,
    appType: GitHubAppType,
    expectedIntegrationId?: string
  ) => mockFetchGitHubRepositories(installationId, appType, expectedIntegrationId),
}));

jest.mock('@/lib/github-pr-review/dev-seed', () => ({
  seedUserGithubToken: (...args: [Record<string, unknown>]) => mockSeedUserGithubToken(...args),
}));

let createCaller: (ctx: { user: User }) => {
  provideUserToken: (input: unknown) => Promise<unknown>;
  listIntegrations: (input?: { organizationId?: string }) => Promise<unknown[]>;
  listOrganizationInstallations: (input: { organizationId: string }) => Promise<{
    canAdd: boolean;
    canConnectExisting: boolean;
    existingConnectionAdmission: {
      allowed: boolean;
      reason:
        | 'not_authorized'
        | 'sharing_not_approved'
        | 'multiple_installations_not_approved'
        | null;
    };
    installations: Array<{ id: string }>;
  }>;
  mintInstallState: (input: {
    organizationId?: string;
    returnTo?: string;
  }) => Promise<{ token: string }>;
  refreshInstallation: (input?: { organizationId?: string }) => Promise<{ success: boolean }>;
  devSeedUserGithubToken: (input: {
    token: string;
    githubLogin: string;
    githubUserId: string;
  }) => Promise<{ success: boolean; githubLogin: string }>;
  devAddInstallation: (input: {
    organizationId?: string;
    installationId: string;
    accountLogin: string;
    appType?: 'standard' | 'lite';
  }) => Promise<{ success: boolean }>;
  uninstallApp: (input: {
    organizationId?: string;
    integrationId?: string;
  }) => Promise<{ success: boolean }>;
  beginConnection: (input: { organizationId: string }) => Promise<{ authorizationUrl: string }>;
  getConnectionAttempt: (input: { organizationId: string; attemptId: string }) => Promise<unknown>;
  selectConnectionInstallation: (input: {
    attemptId: string;
    installationId: string;
  }) => Promise<{ authorizationUrl: string }>;
  disconnectConnection: (input: {
    organizationId: string;
    integrationId: string;
  }) => Promise<{ success: boolean }>;
  checkUserPendingInstallation: (input?: { organizationId?: string }) => Promise<{
    hasPending: boolean;
    pendingOrganizationId: string | null;
    pendingIntegrationId: string | null;
    pendingRequestState:
      | 'awaiting_approval'
      | 'blocked_by_existing_installation'
      | 'start_again'
      | null;
  }>;
  cancelPendingInstallation: (input: {
    organizationId?: string;
    integrationId: string;
  }) => Promise<{ success: boolean }>;
};

describe('personal GitHub token submission', () => {
  it('returns a fixed error without reflecting secret input or accepting organization ownership', async () => {
    const caller = createCaller({ user: { id: 'personal-user', is_admin: false } as User });
    for (const input of [
      {
        token: 'ghs_SENTINELSECRET',
        expected: { authorizationId: null, credentialVersion: null },
      },
      {
        token: 'ghp_SENTINELSECRET',
        expected: { authorizationId: null, credentialVersion: null },
        organizationId: 'organization',
      },
    ]) {
      await expect(caller.provideUserToken(input)).rejects.toMatchObject({
        code: 'BAD_REQUEST',
        message: 'invalid_github_token_request',
      });
    }
  });

  it('reports GitHub throttling as too many requests', async () => {
    const fetchSpy = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(null, { status: 429 }));
    try {
      const caller = createCaller({ user: { id: 'personal-user', is_admin: false } as User });
      await expect(
        caller.provideUserToken({
          token: 'ghp_SENTINELSECRET',
          expected: { authorizationId: null, credentialVersion: null },
        })
      ).rejects.toMatchObject({ code: 'TOO_MANY_REQUESTS', message: 'rate_limited' });
    } finally {
      fetchSpy.mockRestore();
    }
  });
});

beforeAll(async () => {
  const mod = await import('./github-apps-router');
  createCaller = createCallerFactory(mod.githubAppsRouter);
});

const organizationId = '00000000-0000-4000-8000-000000000001';
const multiInstallationOrganizationId = '9d278969-5453-4ae3-a51f-a8d2274a7b56';
const integrationId = '00000000-0000-4000-8000-000000000002';
const organizationRoles = [
  'owner',
  'admin',
  'billing_manager',
  'member',
] satisfies OrganizationRole[];
const organizationManageRoles = ['owner', 'admin'] satisfies OrganizationRole[];

function organizationIntegration(): PlatformIntegration {
  const timestamp = '2026-01-01T00:00:00.000Z';
  return {
    id: integrationId,
    owned_by_organization_id: organizationId,
    owned_by_user_id: null,
    created_by_user_id: 'user-1',
    platform: 'github',
    integration_type: 'app',
    platform_installation_id: '98765',
    platform_account_id: '123',
    platform_account_login: 'existing-org',
    permissions: null,
    scopes: [],
    repository_access: 'all',
    repositories: [],
    repositories_synced_at: null,
    auth_invalid_at: null,
    auth_invalid_reason: null,
    metadata: null,
    kilo_requester_user_id: 'user-1',
    platform_requester_account_id: null,
    integration_status: 'active',
    suspended_at: null,
    suspended_by: null,
    github_app_type: 'standard',
    github_installation_id: null,
    github_disconnected_at: null,
    github_connection_role: 'workflow',
    github_authorized_by_user_id: null,
    github_authorized_user_id: null,
    github_authorized_at: null,
    installed_at: timestamp,
    created_at: timestamp,
    updated_at: timestamp,
  };
}

describe('githubAppsRouter organization install capability', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    process.env.GITHUB_CONNECTION_MANAGEMENT_ENABLED = 'true';
    process.env.GITHUB_MULTIPLE_INSTALLATION_ORGANIZATION_IDS =
      '9d278969-5453-4ae3-a51f-a8d2274a7b56,30f1620a-4aad-4456-bf4d-550f335e6f55';
    process.env.GITHUB_SHARED_INSTALLATION_ORGANIZATION_IDS = '';
    mockEnsureOrganizationAccess.mockResolvedValue('member');
    mockGetGitHubAppTypeForOrganization.mockResolvedValue('standard');
    mockCreateInstallState.mockResolvedValue('install-token');
    mockListIntegrations.mockResolvedValue([]);
    mockGetPrimaryGitHubIntegrationForOrganization.mockResolvedValue(null);
    mockGetOrganizationGitHubInstallationSlots.mockResolvedValue([]);
    mockUninstallApp.mockResolvedValue({ success: true, message: 'GitHub App uninstalled' });
  });

  it('returns the integration display contract', async () => {
    const integration = organizationIntegration();
    integration.metadata = {
      pending_approval: {
        requester: { kilo_user_email: 'fixture@example.com', kilo_user_name: 'Fixture' },
        github_requester: { login: 'fixture-requester' },
      },
      completed_installation: {
        requester: { kilo_user_email: 'fixture@example.com', kilo_user_name: 'Fixture' },
        github_requester: { login: 'fixture-requester' },
      },
    };
    mockListIntegrations.mockResolvedValue([integration]);
    mockListNativelyUninstallableIds.mockResolvedValue(new Set([integration.id]));
    const caller = createCaller({ user: { id: 'member-user', is_admin: false } as User });
    const expected = {
      id: integration.id,
      platform: integration.platform,
      integration_status: integration.integration_status,
      platform_account_id: integration.platform_account_id,
      platform_account_login: integration.platform_account_login,
      repository_access: integration.repository_access,
      repositories: integration.repositories,
      repositories_synced_at: integration.repositories_synced_at,
      suspended_at: integration.suspended_at,
      installed_at: integration.installed_at,
      created_at: integration.created_at,
      updated_at: integration.updated_at,
      canUninstallNatively: true,
    };

    await expect(caller.listIntegrations({ organizationId })).resolves.toEqual([expected]);
    expect(mockListNativelyUninstallableIds).toHaveBeenCalledWith([integration]);
    expect(mockEnsureOrganizationAccess).toHaveBeenCalledWith(
      expect.objectContaining({ user: expect.objectContaining({ id: 'member-user' }) }),
      organizationId,
      undefined
    );
    await expect(caller.listIntegrations()).resolves.toEqual([expected]);
  });

  it.each(organizationManageRoles)(
    'allows organization %s roles to start an install',
    async role => {
      mockEnsureOrganizationAccess.mockResolvedValue(role);
      const caller = createCaller({ user: { id: 'user-1', is_admin: false } as User });

      await expect(caller.mintInstallState({ organizationId })).resolves.toEqual({
        token: 'install-token',
      });

      expect(mockEnsureOrganizationAccess).toHaveBeenCalledWith(
        expect.objectContaining({ user: expect.objectContaining({ id: 'user-1' }) }),
        organizationId,
        organizationManageRoles
      );
      expect(mockCreateInstallState).toHaveBeenCalledWith({
        kiloUserId: 'user-1',
        ownerType: 'org',
        ownerId: organizationId,
        githubAppType: 'standard',
        returnTo: null,
      });
    }
  );

  it.each(['billing_manager', 'member'] satisfies OrganizationRole[])(
    'denies organization %s roles before minting install state',
    async role => {
      mockEnsureOrganizationAccess.mockImplementation(async (_ctx, _organizationId, roles) => {
        if (roles && !roles.includes(role)) {
          throw new TRPCError({ code: 'UNAUTHORIZED', message: 'Organization role required' });
        }
        return role;
      });
      const caller = createCaller({ user: { id: 'user-1', is_admin: false } as User });

      await expect(caller.mintInstallState({ organizationId })).rejects.toMatchObject({
        code: 'UNAUTHORIZED',
      });

      expect(mockCreateInstallState).not.toHaveBeenCalled();
    }
  );

  it.each(organizationRoles)(
    'reports first-install capability for organization %s roles',
    async role => {
      mockEnsureOrganizationAccess.mockResolvedValue(role);
      const caller = createCaller({ user: { id: 'user-1', is_admin: false } as User });

      const listed = await caller.listOrganizationInstallations({ organizationId });

      expect(listed.canAdd).toBe(role === 'owner' || role === 'admin');
      expect(listed.canConnectExisting).toBe(false);
      expect(listed.installations).toHaveLength(0);
    }
  );

  it('hides additional installation capability for organizations outside the allowlist', async () => {
    mockEnsureOrganizationAccess.mockResolvedValue('owner');
    mockListIntegrations.mockResolvedValue([organizationIntegration()]);
    const caller = createCaller({ user: { id: 'user-1', is_admin: false } as User });

    const listed = await caller.listOrganizationInstallations({ organizationId });

    expect(listed.canAdd).toBe(false);
    expect(listed.installations).toHaveLength(1);
  });

  it('resolves a blocked pending request as blocked while the organization holds an installation', async () => {
    mockEnsureOrganizationAccess.mockResolvedValue('member');
    mockGetOrganizationGitHubInstallationSlots.mockResolvedValue([
      { installationId: '98765', appType: 'standard' },
    ]);
    const pending = organizationIntegration();
    pending.integration_status = 'pending';
    pending.platform_installation_id = null;
    pending.metadata = {
      pending_approval: {
        status: 'blocked_by_existing_installation',
        requester: {
          kilo_user_id: 'user-1',
          kilo_user_email: 'requester@example.com',
          kilo_user_name: 'Requester',
          requested_at: '2026-01-01T00:00:00.000Z',
        },
      },
    };
    mockListIntegrations.mockResolvedValue([pending]);
    const caller = createCaller({ user: { id: 'user-1', is_admin: false } as User });

    const listed = await caller.listOrganizationInstallations({ organizationId });

    expect(listed.installations[0]).toMatchObject({
      status: 'pending',
      pendingRequestState: 'blocked_by_existing_installation',
      canCancel: true,
    });
  });

  it('resolves a blocked pending request as start-again once the organization holds no installation', async () => {
    mockEnsureOrganizationAccess.mockResolvedValue('member');
    mockGetOrganizationGitHubInstallationSlots.mockResolvedValue([
      { installationId: null, appType: 'standard' },
    ]);
    const pending = organizationIntegration();
    pending.integration_status = 'pending';
    pending.platform_installation_id = null;
    pending.metadata = {
      pending_approval: {
        status: 'blocked_by_existing_installation',
        requester: {
          kilo_user_id: 'user-1',
          kilo_user_email: 'requester@example.com',
          kilo_user_name: 'Requester',
          requested_at: '2026-01-01T00:00:00.000Z',
        },
      },
    };
    mockListIntegrations.mockResolvedValue([pending]);
    const caller = createCaller({ user: { id: 'user-1', is_admin: false } as User });

    const listed = await caller.listOrganizationInstallations({ organizationId });

    expect(listed.installations[0]).toMatchObject({
      status: 'pending',
      pendingRequestState: 'start_again',
      canCancel: true,
    });
  });

  it('resolves an awaiting pending request as awaiting approval', async () => {
    mockEnsureOrganizationAccess.mockResolvedValue('member');
    mockGetOrganizationGitHubInstallationSlots.mockResolvedValue([
      { installationId: '98765', appType: 'standard' },
    ]);
    const pending = organizationIntegration();
    pending.integration_status = 'pending';
    pending.platform_installation_id = null;
    pending.metadata = {
      pending_approval: {
        status: 'awaiting_installation',
        requester: {
          kilo_user_id: 'user-1',
          kilo_user_email: 'requester@example.com',
          kilo_user_name: 'Requester',
          requested_at: '2026-01-01T00:00:00.000Z',
        },
      },
    };
    mockListIntegrations.mockResolvedValue([pending]);
    const caller = createCaller({ user: { id: 'user-1', is_admin: false } as User });

    const listed = await caller.listOrganizationInstallations({ organizationId });

    expect(listed.installations[0]).toMatchObject({
      status: 'pending',
      pendingRequestState: 'awaiting_approval',
    });
  });

  it('reports no pending request state for a row whose metadata does not parse', async () => {
    mockEnsureOrganizationAccess.mockResolvedValue('owner');
    const pending = organizationIntegration();
    pending.integration_status = 'pending';
    pending.platform_installation_id = null;
    pending.metadata = { pending_approval: { status: 'unknown_status' } };
    mockListIntegrations.mockResolvedValue([pending]);
    const caller = createCaller({ user: { id: 'user-1', is_admin: false } as User });

    const listed = await caller.listOrganizationInstallations({ organizationId });

    expect(listed.installations[0]).toMatchObject({
      status: 'pending',
      pendingRequestState: null,
    });
  });

  it('resolves a blocked request of a multiple-installation organization as start-again while it holds an installation', async () => {
    mockEnsureOrganizationAccess.mockResolvedValue('member');
    mockGetOrganizationGitHubInstallationSlots.mockResolvedValue([
      { installationId: '98765', appType: 'standard' },
    ]);
    const pending = organizationIntegration();
    pending.owned_by_organization_id = multiInstallationOrganizationId;
    pending.integration_status = 'pending';
    pending.platform_installation_id = null;
    pending.metadata = {
      pending_approval: {
        status: 'blocked_by_existing_installation',
        requester: {
          kilo_user_id: 'user-1',
          kilo_user_email: 'requester@example.com',
          kilo_user_name: 'Requester',
          requested_at: '2026-01-01T00:00:00.000Z',
        },
      },
    };
    mockListIntegrations.mockResolvedValue([pending]);
    const caller = createCaller({ user: { id: 'user-1', is_admin: false } as User });

    const listed = await caller.listOrganizationInstallations({
      organizationId: multiInstallationOrganizationId,
    });

    expect(listed.installations[0]).toMatchObject({
      status: 'pending',
      pendingRequestState: 'start_again',
    });
  });

  it('reports no pending request state for a connected row that kept its pending metadata', async () => {
    mockEnsureOrganizationAccess.mockResolvedValue('member');
    mockGetOrganizationGitHubInstallationSlots.mockResolvedValue([
      { installationId: '98765', appType: 'standard' },
    ]);
    const connected = organizationIntegration();
    connected.integration_status = 'active';
    connected.metadata = {
      pending_approval: {
        status: 'blocked_by_existing_installation',
        requester: {
          kilo_user_id: 'user-1',
          kilo_user_email: 'requester@example.com',
          kilo_user_name: 'Requester',
          requested_at: '2026-01-01T00:00:00.000Z',
        },
      },
    };
    mockListIntegrations.mockResolvedValue([connected]);
    const caller = createCaller({ user: { id: 'user-1', is_admin: false } as User });

    const listed = await caller.listOrganizationInstallations({ organizationId });

    expect(listed.installations[0]).toMatchObject({
      status: 'connected',
      pendingRequestState: null,
    });
  });

  it('skips the organization installation slots read when no row is pending', async () => {
    mockEnsureOrganizationAccess.mockResolvedValue('owner');
    mockListIntegrations.mockResolvedValue([
      organizationIntegration(),
      { ...organizationIntegration(), id: '00000000-0000-4000-8000-000000000003' },
      { ...organizationIntegration(), id: '00000000-0000-4000-8000-000000000004' },
    ]);
    const caller = createCaller({ user: { id: 'user-1', is_admin: false } as User });

    await caller.listOrganizationInstallations({ organizationId });

    expect(mockGetOrganizationGitHubInstallationSlots).not.toHaveBeenCalled();
  });

  it('reads the organization installation slots once for a list that holds pending rows', async () => {
    mockEnsureOrganizationAccess.mockResolvedValue('owner');
    mockGetOrganizationGitHubInstallationSlots.mockResolvedValue([
      { installationId: '98765', appType: 'standard' },
    ]);
    const pending = organizationIntegration();
    pending.integration_status = 'pending';
    pending.platform_installation_id = null;
    pending.metadata = {
      pending_approval: {
        status: 'blocked_by_existing_installation',
        requester: {
          kilo_user_id: 'user-1',
          kilo_user_email: 'requester@example.com',
          kilo_user_name: 'Requester',
          requested_at: '2026-01-01T00:00:00.000Z',
        },
      },
    };
    mockListIntegrations.mockResolvedValue([
      pending,
      { ...pending, id: '00000000-0000-4000-8000-000000000003' },
      { ...organizationIntegration(), id: '00000000-0000-4000-8000-000000000004' },
    ]);
    const caller = createCaller({ user: { id: 'user-1', is_admin: false } as User });

    await caller.listOrganizationInstallations({ organizationId });

    expect(mockGetOrganizationGitHubInstallationSlots).toHaveBeenCalledTimes(1);
    expect(mockGetOrganizationGitHubInstallationSlots).toHaveBeenCalledWith(organizationId);
  });

  it('exposes local disconnect independently from upstream uninstall for an agent connection', async () => {
    mockEnsureOrganizationAccess.mockResolvedValue('owner');
    mockListIntegrations.mockResolvedValue([
      { ...organizationIntegration(), github_connection_role: 'agent_only' },
    ]);
    const caller = createCaller({ user: { id: 'user-1', is_admin: false } as User });
    const listed = await caller.listOrganizationInstallations({ organizationId });
    expect(listed.installations[0]).toMatchObject({
      connectionRole: 'agent_only',
      canDisconnect: true,
      canUninstall: false,
      canManageModel: true,
    });
  });

  it('does not offer refresh for an unassigned connection role', async () => {
    mockEnsureOrganizationAccess.mockResolvedValue('owner');
    mockListIntegrations.mockResolvedValue([
      { ...organizationIntegration(), github_connection_role: null },
    ]);
    const caller = createCaller({ user: { id: 'user-1', is_admin: false } as User });

    await expect(caller.listOrganizationInstallations({ organizationId })).resolves.toMatchObject({
      installations: [{ status: 'connected', connectionRole: null, canRefresh: false }],
    });
  });

  it('does not let a locally disconnected connection block adding another installation', async () => {
    mockEnsureOrganizationAccess.mockResolvedValue('owner');
    mockListIntegrations.mockResolvedValue([
      { ...organizationIntegration(), github_disconnected_at: '2026-01-02T00:00:00.000Z' },
    ]);
    const caller = createCaller({ user: { id: 'user-1', is_admin: false } as User });

    const listed = await caller.listOrganizationInstallations({ organizationId });

    expect(listed.canAdd).toBe(true);
    expect(listed.installations).toHaveLength(1);
    expect(listed.installations[0]).toMatchObject({ status: 'disconnected' });
  });

  it('does not let a locally disconnected connection block starting a fresh connect-existing flow', async () => {
    mockEnsureOrganizationAccess.mockResolvedValue('owner');
    process.env.GITHUB_SHARED_INSTALLATION_ORGANIZATION_IDS = organizationId;
    mockListIntegrations.mockResolvedValue([
      { ...organizationIntegration(), github_disconnected_at: '2026-01-02T00:00:00.000Z' },
    ]);
    const caller = createCaller({ user: { id: 'user-1', is_admin: false } as User });

    const listed = await caller.listOrganizationInstallations({ organizationId });

    expect(listed.canConnectExisting).toBe(true);
    expect(listed.existingConnectionAdmission).toEqual({ allowed: true, reason: null });
  });

  it('reports additional installation capability for allowlisted organizations', async () => {
    mockEnsureOrganizationAccess.mockResolvedValue('owner');
    process.env.GITHUB_SHARED_INSTALLATION_ORGANIZATION_IDS = multiInstallationOrganizationId;
    mockListIntegrations.mockResolvedValue([
      { ...organizationIntegration(), owned_by_organization_id: multiInstallationOrganizationId },
    ]);
    const caller = createCaller({ user: { id: 'user-1', is_admin: false } as User });

    const listed = await caller.listOrganizationInstallations({
      organizationId: multiInstallationOrganizationId,
    });

    expect(listed.canAdd).toBe(true);
    expect(listed.existingConnectionAdmission).toEqual({ allowed: true, reason: null });
  });

  it('reports why an existing connection cannot be started without both destination flags', async () => {
    mockEnsureOrganizationAccess.mockResolvedValue('owner');
    mockListIntegrations.mockResolvedValue([organizationIntegration()]);
    process.env.GITHUB_SHARED_INSTALLATION_ORGANIZATION_IDS = organizationId;
    process.env.GITHUB_MULTIPLE_INSTALLATION_ORGANIZATION_IDS = '';
    const caller = createCaller({ user: { id: 'user-1', is_admin: false } as User });

    const listed = await caller.listOrganizationInstallations({ organizationId });

    expect(listed.canConnectExisting).toBe(false);
    expect(listed.existingConnectionAdmission).toEqual({
      allowed: false,
      reason: 'multiple_installations_not_approved',
    });
  });

  it('refuses to mint another install state while the live workflow connection holds the slot', async () => {
    mockEnsureOrganizationAccess.mockResolvedValue('owner');
    mockGetOrganizationGitHubInstallationSlots.mockResolvedValue([
      { installationId: '12345', appType: 'standard' },
    ]);
    const caller = createCaller({ user: { id: 'user-1', is_admin: false } as User });

    await expect(caller.mintInstallState({ organizationId })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(mockGetOrganizationGitHubInstallationSlots).toHaveBeenCalledWith(organizationId);
    expect(mockCreateInstallState).not.toHaveBeenCalled();
  });

  it('mints an install state when the organization has no live workflow connection', async () => {
    // A pending request awaiting a GitHub organization admin's approval carries no
    // installation id yet, and a locally disconnected association has relinquished
    // its slot, so both leave the slot free; a suspended or auth-invalid association
    // keeps its installation id and holds the slot until it is disconnected.
    mockEnsureOrganizationAccess.mockResolvedValue('owner');
    mockGetOrganizationGitHubInstallationSlots.mockResolvedValue([
      { installationId: null, appType: 'standard' },
    ]);
    const caller = createCaller({ user: { id: 'user-1', is_admin: false } as User });

    await expect(caller.mintInstallState({ organizationId })).resolves.toEqual({
      token: 'install-token',
    });
    expect(mockGetOrganizationGitHubInstallationSlots).toHaveBeenCalledWith(organizationId);
    expect(mockCreateInstallState).toHaveBeenCalledWith(
      expect.objectContaining({ ownerId: organizationId })
    );
  });

  it('mints another install state for an allowlisted organization', async () => {
    mockEnsureOrganizationAccess.mockResolvedValue('owner');
    mockListIntegrations.mockResolvedValue([
      { ...organizationIntegration(), owned_by_organization_id: multiInstallationOrganizationId },
    ]);
    const caller = createCaller({ user: { id: 'user-1', is_admin: false } as User });

    await expect(
      caller.mintInstallState({ organizationId: multiInstallationOrganizationId })
    ).resolves.toEqual({ token: 'install-token' });
    expect(mockCreateInstallState).toHaveBeenCalledWith(
      expect.objectContaining({ ownerId: multiInstallationOrganizationId })
    );
  });

  it('still denies callers outside the organization role matrix before minting state', async () => {
    mockEnsureOrganizationAccess.mockRejectedValue(
      new TRPCError({ code: 'UNAUTHORIZED', message: 'Organization access required' })
    );
    const caller = createCaller({ user: { id: 'user-1', is_admin: false } as User });

    await expect(caller.mintInstallState({ organizationId })).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
    });

    expect(mockGetGitHubAppTypeForOrganization).not.toHaveBeenCalled();
    expect(mockCreateInstallState).not.toHaveBeenCalled();
  });

  it('preserves upstream uninstall behavior while connection management is disabled', async () => {
    delete process.env.GITHUB_CONNECTION_MANAGEMENT_ENABLED;
    mockEnsureOrganizationAccess.mockResolvedValue('owner');
    const caller = createCaller({
      user: {
        id: 'user-1',
        google_user_email: 'owner@example.com',
        google_user_name: 'Owner',
      } as User,
    });
    await expect(caller.uninstallApp({ organizationId, integrationId })).resolves.toMatchObject({
      success: true,
    });
    expect(mockUninstallApp).toHaveBeenCalledTimes(1);
  });

  it.each([
    [
      'begin',
      (caller: ReturnType<typeof createCaller>) => caller.beginConnection({ organizationId }),
    ],
    [
      'read',
      (caller: ReturnType<typeof createCaller>) =>
        caller.getConnectionAttempt({ organizationId, attemptId: integrationId }),
    ],
    [
      'select',
      (caller: ReturnType<typeof createCaller>) =>
        caller.selectConnectionInstallation({ attemptId: integrationId, installationId: '98765' }),
    ],
    [
      'disconnect',
      (caller: ReturnType<typeof createCaller>) =>
        caller.disconnectConnection({ organizationId, integrationId }),
    ],
  ])('forbids %s connection management while the flag is off', async (_name, invoke) => {
    delete process.env.GITHUB_CONNECTION_MANAGEMENT_ENABLED;
    const caller = createCaller({ user: { id: 'user-1', is_admin: false } as User });
    await expect(invoke(caller)).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });
});

describe('githubAppsRouter.refreshInstallation', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetIntegrationForOwner.mockResolvedValue({
      id: 'integration-1',
      platform_installation_id: '98765',
      platform_account_login: 'old-owner',
      github_app_type: 'standard',
    });
    mockFetchGitHubInstallationDetails.mockResolvedValue({
      account: { id: 123, login: 'renamed-owner' },
      permissions: {},
      events: [],
      repository_selection: 'all',
      created_at: '2026-01-01T00:00:00.000Z',
    });
    mockFetchGitHubRepositories.mockResolvedValue([]);
    mockUpsertPlatformIntegrationForOwner.mockResolvedValue({ ok: true });
    mockUpdateRepositoriesForIntegration.mockResolvedValue(undefined);
    mockSyncIntegrationInstallationDetails.mockResolvedValue(undefined);
  });

  it('refreshes the selected association through canonical installation state', async () => {
    const caller = createCaller({ user: { id: 'user-1' } as User });

    await caller.refreshInstallation();

    expect(mockObserveGitHubInstallationLifecycle).toHaveBeenCalledWith(
      expect.objectContaining({
        installationId: '98765',
        accountLogin: 'renamed-owner',
        state: 'active',
      })
    );
    expect(mockBindGitHubIntegrationToCanonicalInstallation).toHaveBeenCalledWith({
      integrationId: 'integration-1',
      installationId: '98765',
      appType: 'standard',
    });
    // The association row itself must also be refreshed, since
    // `githubAppsService.getInstallation`/`listIntegrations` read account,
    // permissions, scopes, and repository-access fields straight off
    // `platform_integrations`, not the canonical `github_app_installations` row.
    expect(mockSyncIntegrationInstallationDetails).toHaveBeenCalledWith('integration-1', {
      platformAccountId: '123',
      platformAccountLogin: 'renamed-owner',
      permissions: {},
      scopes: [],
      repositoryAccess: 'all',
      installedAt: '2026-01-01T00:00:00.000Z',
    });
    expect(mockFetchGitHubRepositories).toHaveBeenCalledWith('98765', 'standard', 'integration-1');
  });

  it('does not clear stored identity when GitHub returns no current account login', async () => {
    mockFetchGitHubInstallationDetails.mockResolvedValue({
      account: { id: 0, login: '' },
      permissions: {},
      events: [],
      repository_selection: 'all',
      created_at: '2026-01-01T00:00:00.000Z',
    });
    const caller = createCaller({ user: { id: 'user-1' } as User });

    await expect(caller.refreshInstallation()).rejects.toThrow(
      'GitHub installation account identity unavailable'
    );

    expect(mockObserveGitHubInstallationLifecycle).not.toHaveBeenCalled();
    expect(mockSyncIntegrationInstallationDetails).not.toHaveBeenCalled();
    expect(mockFetchGitHubRepositories).not.toHaveBeenCalled();
    expect(mockUpdateRepositoriesForIntegration).not.toHaveBeenCalled();
  });

  it('canonically binds an unbound legacy Standard row during refresh', async () => {
    mockGetIntegrationForOwner.mockResolvedValue({
      id: 'integration-1',
      platform_installation_id: '98765',
      platform_account_login: 'old-owner',
      github_app_type: null,
    });
    const caller = createCaller({ user: { id: 'user-1' } as User });
    await caller.refreshInstallation();
    expect(mockBindGitHubIntegrationToCanonicalInstallation).toHaveBeenCalledWith({
      integrationId: 'integration-1',
      installationId: '98765',
      appType: 'standard',
    });
  });

  it('answers a listing past the pagination budget as PAYLOAD_TOO_LARGE', async () => {
    mockFetchGitHubRepositories.mockRejectedValue(
      new GitHubListingBudgetExceededError(
        'GitHub pagination limit exceeded: repository listing returned more than 100 pages'
      )
    );
    const caller = createCaller({ user: { id: 'user-1' } as User });

    await expect(caller.refreshInstallation()).rejects.toMatchObject({
      code: 'PAYLOAD_TOO_LARGE',
      message: GITHUB_LISTING_BUDGET_MESSAGE,
    });

    expect(mockUpdateRepositoriesForIntegration).not.toHaveBeenCalled();
  });
});

describe('githubAppsRouter.devSeedUserGithubToken', () => {
  const originalNodeEnv = process.env.NODE_ENV;

  beforeEach(() => {
    jest.clearAllMocks();
  });

  afterEach(() => {
    Object.assign(process.env, { NODE_ENV: originalNodeEnv });
  });

  it('throws FORBIDDEN when NODE_ENV is not development', async () => {
    Object.assign(process.env, { NODE_ENV: 'production' });
    const caller = createCaller({ user: { id: 'user-1' } as User });

    await expect(
      caller.devSeedUserGithubToken({
        token: 'fake-token',
        githubLogin: 'octocat',
        githubUserId: '42',
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    expect(mockSeedUserGithubToken).not.toHaveBeenCalled();
  });

  it('in development, encrypts + upserts the row for ctx.user', async () => {
    Object.assign(process.env, { NODE_ENV: 'development' });
    mockSeedUserGithubToken.mockResolvedValueOnce({ upserted: true, githubLogin: 'octocat' });
    const caller = createCaller({ user: { id: 'user-1' } as User });

    const result = await caller.devSeedUserGithubToken({
      token: 'fake-token',
      githubLogin: 'octocat',
      githubUserId: '42',
    });

    expect(result).toEqual({ success: true, githubLogin: 'octocat' });
    expect(mockSeedUserGithubToken).toHaveBeenCalledWith({
      kiloUserId: 'user-1',
      token: 'fake-token',
      githubLogin: 'octocat',
      githubUserId: '42',
    });
  });

  it('returns success=false when the helper reports no row was upserted', async () => {
    Object.assign(process.env, { NODE_ENV: 'development' });
    mockSeedUserGithubToken.mockResolvedValueOnce({ upserted: false, githubLogin: 'octocat' });
    const caller = createCaller({ user: { id: 'user-1' } as User });

    const result = await caller.devSeedUserGithubToken({
      token: 'fake-token',
      githubLogin: 'octocat',
      githubUserId: '42',
    });

    expect(result.success).toBe(false);
    expect(result.githubLogin).toBe('octocat');
  });
});

describe('githubAppsRouter.devAddInstallation', () => {
  const originalNodeEnv = process.env.NODE_ENV;
  const installationDetails = {
    account: { id: 555, login: 'octocat' },
    permissions: { contents: 'read' },
    events: ['push'],
    repository_selection: 'all',
    created_at: '2026-09-12T00:00:00.000Z',
  };

  beforeEach(() => {
    jest.clearAllMocks();
    mockFetchGitHubInstallationDetails.mockResolvedValue(installationDetails);
    mockFindIntegrationByInstallationId.mockResolvedValue(null);
    mockUpsertPlatformIntegrationForOwner.mockResolvedValue({ ok: true });
  });

  afterEach(() => {
    Object.assign(process.env, { NODE_ENV: originalNodeEnv });
  });

  it('throws FORBIDDEN when NODE_ENV is not development', async () => {
    Object.assign(process.env, { NODE_ENV: 'production' });
    const caller = createCaller({ user: { id: 'user-1' } as User });

    await expect(
      caller.devAddInstallation({ installationId: '555', accountLogin: 'octocat' })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    expect(mockUpsertPlatformIntegrationForOwner).not.toHaveBeenCalled();
  });

  it('in development, seeds the installation without authorization provenance (no live OAuth identity exists on this dev-only shortcut)', async () => {
    Object.assign(process.env, { NODE_ENV: 'development' });
    const caller = createCaller({ user: { id: 'user-1' } as User });

    const result = await caller.devAddInstallation({
      installationId: '555',
      accountLogin: 'octocat',
    });

    expect(result).toEqual({ success: true });
    expect(mockUpsertPlatformIntegrationForOwner).toHaveBeenCalledWith(
      { type: 'user', id: 'user-1' },
      expect.objectContaining({ platform: 'github', platformInstallationId: '555' })
    );
    const [, details] = mockUpsertPlatformIntegrationForOwner.mock.calls[0] ?? [];
    expect(details).not.toHaveProperty('kiloUserId');
    expect(details).not.toHaveProperty('githubUserId');
  });

  it('answers a listing past the pagination budget as PAYLOAD_TOO_LARGE', async () => {
    Object.assign(process.env, { NODE_ENV: 'development' });
    mockFindIntegrationByInstallationId.mockResolvedValue({
      id: 'integration-1',
      platform_installation_id: '555',
      platform_account_login: 'octocat',
      github_app_type: 'standard',
      owned_by_user_id: 'user-1',
    });
    mockFetchGitHubRepositories.mockRejectedValue(
      new GitHubListingBudgetExceededError(
        'GitHub pagination limit exceeded: repository listing returned more than 100 pages'
      )
    );
    const caller = createCaller({ user: { id: 'user-1' } as User });

    await expect(
      caller.devAddInstallation({ installationId: '555', accountLogin: 'octocat' })
    ).rejects.toMatchObject({
      code: 'PAYLOAD_TOO_LARGE',
      message: GITHUB_LISTING_BUDGET_MESSAGE,
    });

    expect(mockUpdateRepositoriesForIntegration).not.toHaveBeenCalled();
  });
});

describe('githubAppsRouter pending installation cancel', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockEnsureOrganizationAccess.mockResolvedValue('member');
    mockGetIntegrationForOwner.mockResolvedValue({
      id: integrationId,
      platform_installation_id: '98765',
      platform_account_login: 'existing-org',
      github_app_type: 'standard',
    });
    mockCancelPendingInstallation.mockResolvedValue({ success: true });
    mockGetOrganizationGitHubInstallationSlots.mockResolvedValue([
      { installationId: '98765', appType: 'standard' },
    ]);
  });

  it('reports the pending row id it describes', async () => {
    mockCheckUserPendingInstallation.mockResolvedValue({
      id: integrationId,
      owned_by_organization_id: null,
      integration_status: 'pending',
      metadata: {
        pending_approval: {
          status: 'awaiting_installation',
          requester: {
            kilo_user_id: 'user-1',
            kilo_user_email: 'requester@example.com',
            kilo_user_name: 'Requester',
            requested_at: '2026-01-01T00:00:00.000Z',
          },
        },
      },
    });
    const caller = createCaller({ user: { id: 'user-1', is_admin: false } as User });

    await expect(caller.checkUserPendingInstallation()).resolves.toEqual({
      hasPending: true,
      pendingOrganizationId: null,
      pendingIntegrationId: integrationId,
      pendingRequestState: 'awaiting_approval',
    });
  });

  it('maps a personal pending request from its stored status without reading organization slots', async () => {
    mockCheckUserPendingInstallation.mockResolvedValue({
      id: integrationId,
      owned_by_organization_id: null,
      integration_status: 'pending',
      metadata: {
        pending_approval: {
          status: 'blocked_by_existing_installation',
          requester: {
            kilo_user_id: 'user-1',
            kilo_user_email: 'requester@example.com',
            kilo_user_name: 'Requester',
            requested_at: '2026-01-01T00:00:00.000Z',
          },
        },
      },
    });
    const caller = createCaller({ user: { id: 'user-1', is_admin: false } as User });

    await expect(caller.checkUserPendingInstallation()).resolves.toEqual({
      hasPending: true,
      pendingOrganizationId: null,
      pendingIntegrationId: integrationId,
      pendingRequestState: 'blocked_by_existing_installation',
    });
    expect(mockGetOrganizationGitHubInstallationSlots).not.toHaveBeenCalled();
  });

  it('reports an organization-owned blocked request as blocked while the organization holds an installation', async () => {
    mockCheckUserPendingInstallation.mockResolvedValue({
      id: integrationId,
      owned_by_organization_id: organizationId,
      integration_status: 'pending',
      metadata: {
        pending_approval: {
          status: 'blocked_by_existing_installation',
          requester: {
            kilo_user_id: 'user-1',
            kilo_user_email: 'requester@example.com',
            kilo_user_name: 'Requester',
            requested_at: '2026-01-01T00:00:00.000Z',
          },
        },
      },
    });
    const caller = createCaller({ user: { id: 'user-1', is_admin: false } as User });

    await expect(caller.checkUserPendingInstallation()).resolves.toEqual({
      hasPending: true,
      pendingOrganizationId: organizationId,
      pendingIntegrationId: integrationId,
      pendingRequestState: 'blocked_by_existing_installation',
    });
    expect(mockGetOrganizationGitHubInstallationSlots).toHaveBeenCalledWith(organizationId);
  });

  it('reports an organization-owned blocked request as start-again once the organization holds no installation', async () => {
    mockGetOrganizationGitHubInstallationSlots.mockResolvedValue([
      { installationId: null, appType: 'standard' },
    ]);
    mockCheckUserPendingInstallation.mockResolvedValue({
      id: integrationId,
      owned_by_organization_id: organizationId,
      integration_status: 'pending',
      metadata: {
        pending_approval: {
          status: 'blocked_by_existing_installation',
          requester: {
            kilo_user_id: 'user-1',
            kilo_user_email: 'requester@example.com',
            kilo_user_name: 'Requester',
            requested_at: '2026-01-01T00:00:00.000Z',
          },
        },
      },
    });
    const caller = createCaller({ user: { id: 'user-1', is_admin: false } as User });

    await expect(caller.checkUserPendingInstallation()).resolves.toEqual({
      hasPending: true,
      pendingOrganizationId: organizationId,
      pendingIntegrationId: integrationId,
      pendingRequestState: 'start_again',
    });
  });

  it('reports a multiple-installation organization blocked request as start-again while it holds an installation', async () => {
    const previousMultipleInstallationOrganizationIds =
      process.env.GITHUB_MULTIPLE_INSTALLATION_ORGANIZATION_IDS;
    process.env.GITHUB_MULTIPLE_INSTALLATION_ORGANIZATION_IDS = multiInstallationOrganizationId;
    try {
      mockGetOrganizationGitHubInstallationSlots.mockResolvedValue([
        { installationId: '98765', appType: 'standard' },
      ]);
      mockCheckUserPendingInstallation.mockResolvedValue({
        id: integrationId,
        owned_by_organization_id: multiInstallationOrganizationId,
        integration_status: 'pending',
        metadata: {
          pending_approval: {
            status: 'blocked_by_existing_installation',
            requester: {
              kilo_user_id: 'user-1',
              kilo_user_email: 'requester@example.com',
              kilo_user_name: 'Requester',
              requested_at: '2026-01-01T00:00:00.000Z',
            },
          },
        },
      });
      const caller = createCaller({ user: { id: 'user-1', is_admin: false } as User });

      await expect(caller.checkUserPendingInstallation()).resolves.toEqual({
        hasPending: true,
        pendingOrganizationId: multiInstallationOrganizationId,
        pendingIntegrationId: integrationId,
        pendingRequestState: 'start_again',
      });
    } finally {
      if (previousMultipleInstallationOrganizationIds === undefined) {
        delete process.env.GITHUB_MULTIPLE_INSTALLATION_ORGANIZATION_IDS;
      } else {
        process.env.GITHUB_MULTIPLE_INSTALLATION_ORGANIZATION_IDS =
          previousMultipleInstallationOrganizationIds;
      }
    }
  });

  it('reports no pending request state for a request whose metadata does not parse', async () => {
    mockCheckUserPendingInstallation.mockResolvedValue({
      id: integrationId,
      owned_by_organization_id: null,
      integration_status: 'pending',
      metadata: null,
    });
    const caller = createCaller({ user: { id: 'user-1', is_admin: false } as User });

    await expect(caller.checkUserPendingInstallation()).resolves.toEqual({
      hasPending: true,
      pendingOrganizationId: null,
      pendingIntegrationId: integrationId,
      pendingRequestState: null,
    });
  });

  it('reports no pending request state for a completed row that kept its pending metadata', async () => {
    mockCheckUserPendingInstallation.mockResolvedValue({
      id: integrationId,
      owned_by_organization_id: organizationId,
      integration_status: 'active',
      metadata: {
        pending_approval: {
          status: 'blocked_by_existing_installation',
          requester: {
            kilo_user_id: 'user-1',
            kilo_user_email: 'requester@example.com',
            kilo_user_name: 'Requester',
            requested_at: '2026-01-01T00:00:00.000Z',
          },
        },
      },
    });
    const caller = createCaller({ user: { id: 'user-1', is_admin: false } as User });

    await expect(caller.checkUserPendingInstallation()).resolves.toEqual({
      hasPending: true,
      pendingOrganizationId: organizationId,
      pendingIntegrationId: integrationId,
      pendingRequestState: null,
    });
    expect(mockGetOrganizationGitHubInstallationSlots).not.toHaveBeenCalled();
  });

  it('reports no pending request at all', async () => {
    mockCheckUserPendingInstallation.mockResolvedValue(null);
    const caller = createCaller({ user: { id: 'user-1', is_admin: false } as User });

    await expect(caller.checkUserPendingInstallation()).resolves.toEqual({
      hasPending: false,
      pendingOrganizationId: null,
      pendingIntegrationId: null,
      pendingRequestState: null,
    });
    expect(mockGetOrganizationGitHubInstallationSlots).not.toHaveBeenCalled();
  });

  it('rejects a cancel without an integration id instead of choosing a pending row', async () => {
    const caller = createCaller({ user: { id: 'user-1', is_admin: false } as User });

    await expect(
      caller.cancelPendingInstallation({} as { integrationId: string })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

    expect(mockCancelPendingInstallation).not.toHaveBeenCalled();
  });

  it('cancels the named request for the requesting user', async () => {
    const caller = createCaller({ user: { id: 'user-1', is_admin: false } as User });

    await expect(caller.cancelPendingInstallation({ integrationId })).resolves.toEqual({
      success: true,
    });

    expect(mockCancelPendingInstallation).toHaveBeenCalledWith(
      { type: 'user', id: 'user-1' },
      integrationId
    );
  });

  it('refuses an id that matches no integration for the owner', async () => {
    const otherPendingId = '00000000-0000-4000-8000-0000000000aa';
    // The owner does have an integration, but not the one in the request.
    mockGetGitHubIntegrationById.mockImplementationOnce(async (_owner, id) =>
      id === integrationId
        ? {
            id: integrationId,
            platform_installation_id: '98765',
            platform_account_login: 'existing-org',
            github_app_type: 'standard',
          }
        : null
    );
    const caller = createCaller({ user: { id: 'user-1', is_admin: false } as User });

    await expect(
      caller.cancelPendingInstallation({ integrationId: otherPendingId })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });

    expect(mockCancelPendingInstallation).not.toHaveBeenCalled();
  });
});

describe('githubAppsRouter organization pending installation cancel', () => {
  const otherRequester = {
    id: integrationId,
    platform_installation_id: '98765',
    platform_account_login: 'existing-org',
    github_app_type: 'standard',
    kilo_requester_user_id: 'someone-else',
  };

  beforeEach(() => {
    jest.clearAllMocks();
    delete process.env.SUPPORT_ACCESS_ENABLED;
    mockGetIntegrationForOwner.mockResolvedValue(otherRequester as TestIntegration);
    mockCancelPendingInstallation.mockResolvedValue({ success: true });
    // Isolated: records nothing and answers the row the writer would return.
    mockCreateAuditLog.mockImplementation(async entry => ({
      id: 'audit-log',
      created_at: new Date(0).toISOString(),
      action: entry.action,
      actor_email: entry.actor_email,
      actor_id: entry.actor_id,
      actor_name: entry.actor_name,
      message: entry.message,
      organization_id: entry.organization_id,
      details: entry.details ?? null,
    }));
  });

  afterEach(() => {
    mockCreateAuditLog.mockImplementation(mockRealCreateAuditLog);
  });

  it.each(['owner', 'admin'] as const)(
    'lets a staff %s cancel without a staff grant',
    async role => {
      mockEnsureOrganizationAccess.mockResolvedValue(role);
      const caller = createCaller({ user: { id: 'staff-1', is_admin: true } as User });

      await expect(
        caller.cancelPendingInstallation({ organizationId, integrationId })
      ).resolves.toEqual({ success: true });

      expect(mockRequireOrganizationStaffAuthority).not.toHaveBeenCalled();
    }
  );

  it('requires a verified staff grant for a staff member without a managing role', async () => {
    mockEnsureOrganizationAccess.mockResolvedValue('member');
    mockRequireOrganizationStaffAuthority.mockResolvedValue({});
    const caller = createCaller({ user: { id: 'staff-1', is_admin: true } as User });

    await expect(
      caller.cancelPendingInstallation({ organizationId, integrationId })
    ).resolves.toEqual({ success: true });

    expect(mockRequireOrganizationStaffAuthority).toHaveBeenCalledTimes(1);
    expect(mockRequireOrganizationStaffAuthority.mock.calls[0]?.[1]).toBe(organizationId);
  });

  it('cancels nothing when the staff grant is refused', async () => {
    mockEnsureOrganizationAccess.mockResolvedValue('member');
    mockRequireOrganizationStaffAuthority.mockRejectedValue(
      new TRPCError({ code: 'FORBIDDEN', message: 'Reauthentication required' })
    );
    const caller = createCaller({ user: { id: 'staff-1', is_admin: true } as User });

    await expect(
      caller.cancelPendingInstallation({ organizationId, integrationId })
    ).rejects.toMatchObject({ code: 'FORBIDDEN', message: 'Reauthentication required' });

    expect(mockCancelPendingInstallation).not.toHaveBeenCalled();
    expect(mockCreateAuditLog).not.toHaveBeenCalled();
  });

  it('refuses staff without a grant attempt when support access is enabled', async () => {
    process.env.SUPPORT_ACCESS_ENABLED = 'true';
    try {
      mockEnsureOrganizationAccess.mockResolvedValue('member');
      const caller = createCaller({ user: { id: 'staff-1', is_admin: true } as User });

      await expect(
        caller.cancelPendingInstallation({ organizationId, integrationId })
      ).rejects.toMatchObject({ code: 'FORBIDDEN', message: 'Cannot cancel this request' });

      expect(mockRequireOrganizationStaffAuthority).not.toHaveBeenCalled();
      expect(mockCancelPendingInstallation).not.toHaveBeenCalled();
    } finally {
      delete process.env.SUPPORT_ACCESS_ENABLED;
    }
  });

  it('refuses an ordinary member who did not request the install', async () => {
    mockEnsureOrganizationAccess.mockResolvedValue('member');
    const caller = createCaller({ user: { id: 'user-1', is_admin: false } as User });

    await expect(
      caller.cancelPendingInstallation({ organizationId, integrationId })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    expect(mockRequireOrganizationStaffAuthority).not.toHaveBeenCalled();
    expect(mockCancelPendingInstallation).not.toHaveBeenCalled();
  });
});
