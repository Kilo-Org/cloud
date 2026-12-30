import { beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createCallerFactory, createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import { fetchRequestHandler } from '@trpc/server/adapters/fetch';
import { TRPCError } from '@trpc/server';
import type { PlatformIntegration, User } from '@kilocode/db/schema';
import { admin_action_audit_logs, organizations } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { and, eq, inArray } from 'drizzle-orm';
import type { OrganizationAccess } from '@kilocode/web-shared/lib/admin/support-access';
import type { Owner } from '@/lib/integrations/core/types';
import type {
  getGitHubAppCredentials,
  GitHubAppType,
} from '@/lib/integrations/platforms/github/app-selector';
import type { UpsertPlatformIntegrationResult } from '@/lib/integrations/db/platform-integrations';
import type { OrganizationRole } from '@kilocode/web-shared/lib/organizations/organization-types';
import type * as OrganizationAuditLogsModule from '@kilocode/web-shared/lib/organizations/organization-audit-logs';
import type * as OrganizationsUtilsModule from '@kilocode/web-shared/routers/organizations/utils';
import type * as UtilsServerModule from '@kilocode/web-shared/lib/utils.server';
import type * as GithubAppsRouterModule from './github-apps-router';
import type * as SigningKeyModule from '@/lib/integrations/platforms/github/signing-key';
import {
  GITHUB_LISTING_BUDGET_MESSAGE,
  GitHubListingBudgetExceededError,
} from '@/lib/integrations/platforms/github/listing-budget';
import { GitHubSigningKeyError } from '@/lib/integrations/platforms/github/signing-key';

type TestIntegration = {
  id: string;
  platform_installation_id: string;
  platform_account_login: string;
  github_app_type: GitHubAppType | null;
  github_connection_role?: 'workflow' | 'agent_only' | null;
  github_disconnected_at?: string | null;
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
const mockGetInstallation = jest.fn<(owner: Owner) => Promise<PlatformIntegration | null>>();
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
const mockUpdateModel =
  jest.fn<
    (
      owner: Owner,
      modelSlug: string,
      integrationId?: string
    ) => Promise<{ success: boolean; error?: string }>
  >();
const mockUninstallApp = jest.fn<() => Promise<{ success: boolean; message: string }>>();
const mockCheckUserPendingInstallation =
  jest.fn<
    (userId: string) => Promise<{ id: string; owned_by_organization_id: string | null } | null>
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
const mockResolveOrganizationAccess = jest.fn<
  (
    ctx: { user: User },
    organizationId: string,
    roles?: readonly OrganizationRole[]
  ) => Promise<OrganizationAccess>
>(async (ctx, organizationId, roles) => ({
  kind: 'member',
  role: await mockEnsureOrganizationAccess(ctx, organizationId, roles),
}));
type CreateAuditLog = typeof OrganizationAuditLogsModule.createAuditLog;
const mockCreateAuditLog = jest.fn<CreateAuditLog>();
let mockRealCreateAuditLog: CreateAuditLog;
const mockGetGitHubAppTypeForOrganization =
  jest.fn<(organizationId: string | null) => Promise<GitHubAppType>>();
const mockListBranches =
  jest.fn<
    (
      owner: Owner,
      integrationId: string,
      repositoryFullName: string
    ) => Promise<{ branches: Array<{ name: string; isDefault: boolean }> }>
  >();
const mockLogExceptInTest = jest.fn();
const mockGetWorkflowGitHubIntegrationById = jest.fn<(integrationId: string) => Promise<unknown>>();
const mockGetGitHubReviewOrganizationFamily = jest.fn<
  (...args: unknown[]) => Promise<{
    holderOrganizationId?: string;
    rootOrganizationId?: string;
    organizationIds: string[];
  }>
>();
const mockListGitHubReviewRepositoryAssignments =
  jest.fn<
    (...args: unknown[]) => Promise<Array<{ repository_id: number; organization_id: string }>>
  >();
const mockListGitHubReviewRepositoryAssignmentsForInstallations = jest.fn<
  (...args: unknown[]) => Promise<
    Array<{
      github_installation_id: string;
      repository_id: number;
      organization_id: string;
    }>
  >
>();
const mockAssignGitHubReviewRepository = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockUnassignGitHubReviewRepository = jest.fn<(...args: unknown[]) => Promise<boolean>>();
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

jest.mock('@/lib/integrations/github/review-repository-assignments', () => ({
  getWorkflowGitHubIntegrationById: (integrationId: string) =>
    mockGetWorkflowGitHubIntegrationById(integrationId),
  getGitHubReviewOrganizationFamily: (...args: unknown[]) =>
    mockGetGitHubReviewOrganizationFamily(...args),
  listGitHubReviewRepositoryAssignments: (...args: unknown[]) =>
    mockListGitHubReviewRepositoryAssignments(...args),
  listGitHubReviewRepositoryAssignmentsForInstallations: (...args: unknown[]) =>
    mockListGitHubReviewRepositoryAssignmentsForInstallations(...args),
  assignGitHubReviewRepository: (...args: unknown[]) => mockAssignGitHubReviewRepository(...args),
  unassignGitHubReviewRepository: (...args: unknown[]) =>
    mockUnassignGitHubReviewRepository(...args),
  getHealthyOrganizationLinkForInstallation: jest.fn(),
}));

jest.mock('@/lib/integrations/github-apps-service', () => ({
  getInstallation: (owner: Owner) => mockGetInstallation(owner),
  listIntegrations: (owner: Owner) => mockListIntegrations(owner),
  listNativelyUninstallableIds: (integrations: readonly PlatformIntegration[]) =>
    mockListNativelyUninstallableIds(integrations),
  updateModel: (owner: Owner, modelSlug: string, integrationId?: string) =>
    mockUpdateModel(owner, modelSlug, integrationId),
  uninstallApp: () => mockUninstallApp(),
  checkUserPendingInstallation: (userId: string) => mockCheckUserPendingInstallation(userId),
  listBranches: (owner: Owner, integrationId: string, repositoryFullName: string) =>
    mockListBranches(owner, integrationId, repositoryFullName),
  cancelPendingInstallation: (owner: Owner, integrationId: string) =>
    mockCancelPendingInstallation(owner, integrationId),
}));

jest.mock('@kilocode/web-shared/routers/organizations/utils', () => {
  const actual = jest.requireActual<typeof OrganizationsUtilsModule>(
    '@kilocode/web-shared/routers/organizations/utils'
  );
  return {
    // Keep the credential guards real: the tenant-bound cases below must see
    // the boundary the router applies in production.
    assertSignedOrganizationTarget: actual.assertSignedOrganizationTarget,
    assertSignedOrganizationScope: actual.assertSignedOrganizationScope,
    assertOrganizationSso: actual.assertOrganizationSso,
    ensureOrganizationAccess: (
      ctx: { user: User },
      organizationId: string,
      roles?: readonly OrganizationRole[]
    ) => mockEnsureOrganizationAccess(ctx, organizationId, roles),
    resolveOrganizationAccess: (
      ctx: { user: User },
      organizationId: string,
      roles?: readonly OrganizationRole[]
    ) => mockResolveOrganizationAccess(ctx, organizationId, roles),
    requireOrganizationStaffAuthority: (ctx: { user: User }, organizationId: string) =>
      mockRequireOrganizationStaffAuthority(ctx, organizationId),
    ensureMemberOrganizationAccess: (
      user: User,
      organizationId: string,
      roles?: readonly OrganizationRole[]
    ) => mockEnsureOrganizationAccess({ user }, organizationId, roles),
  };
});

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

jest.mock('@kilocode/web-shared/lib/utils.server', () => {
  const actual = jest.requireActual<typeof UtilsServerModule>(
    '@kilocode/web-shared/lib/utils.server'
  );
  return {
    ...actual,
    logExceptInTest: (...args: unknown[]) => mockLogExceptInTest(...args),
  };
});

const mockGetGitHubAppCredentials = jest.fn<typeof getGitHubAppCredentials>();

jest.mock('@/lib/integrations/platforms/github/app-selector', () => ({
  getGitHubAppCredentials: (...args: Parameters<typeof getGitHubAppCredentials>) =>
    mockGetGitHubAppCredentials(...args),
  getGitHubAppTypeForOrganization: (organizationId: string | null) =>
    mockGetGitHubAppTypeForOrganization(organizationId),
}));

type AuthorizationStatus = {
  authorizationId: string | null;
  credentialVersion: number | null;
  githubLogin: string | null;
  revokedAt: string | null;
  credentialSource: 'github_app' | 'provided_token' | null;
  expiresAt: string | null;
  connected: boolean;
  revoked: boolean;
  grantBound: boolean;
  grantReconnectRequired: boolean;
  reconnectRequired: boolean;
  signingKeyVersion: number;
  signingKeyEnabled: boolean;
  signingKey: { publicKey: string; updatedAt: string | null } | null;
  commitEmail: string | null;
};

const mockGetGitHubUserAuthorizationStatus =
  jest.fn<(kiloUserId: string) => Promise<AuthorizationStatus>>();
const mockCreateGitHubUserAuthorizationState =
  jest.fn<
    (userId: string, expected: unknown) => Promise<{ state: string; codeChallenge: string }>
  >();

jest.mock('@/lib/integrations/platforms/github/user-authorization', () => ({
  getGitHubUserAuthorizationStatus: (kiloUserId: string) =>
    mockGetGitHubUserAuthorizationStatus(kiloUserId),
  disconnectGitHubUserAuthorization: jest.fn(),
}));

jest.mock('@/lib/integrations/platforms/github/user-authorization-state', () => ({
  createGitHubUserAuthorizationState: (userId: string, expected: unknown) =>
    mockCreateGitHubUserAuthorizationState(userId, expected),
}));

jest.mock('@/lib/integrations/github/install-state', () => ({
  createInstallState: (input: Parameters<typeof mockCreateInstallState>[0]) =>
    mockCreateInstallState(input),
}));

jest.mock('@/lib/integrations/db/platform-integrations', () => ({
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

const mockGenerateUserSigningKey =
  jest.fn<(kiloUserId: string, input: unknown) => Promise<unknown>>();
const mockRemoveUserSigningKey =
  jest.fn<(kiloUserId: string, input: unknown) => Promise<unknown>>();
jest.mock('@/lib/integrations/platforms/github/signing-key', () => {
  const actual = jest.requireActual(
    '@/lib/integrations/platforms/github/signing-key'
  ) as typeof SigningKeyModule;
  return {
    ...actual,
    generateGitHubUserSigningKey: (kiloUserId: string, input: unknown) =>
      mockGenerateUserSigningKey(kiloUserId, input),
    removeGitHubUserSigningKey: (kiloUserId: string, input: unknown) =>
      mockRemoveUserSigningKey(kiloUserId, input),
  };
});

let createCaller: (ctx: { user: User; signedOrganizationId?: string }) => {
  provideUserToken: (input: unknown) => Promise<unknown>;
  connectUserAuthorization: () => Promise<{ authorizationUrl: string }>;
  getUserAuthorization: () => Promise<unknown>;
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
    reviewAssignmentOrganizations: Array<{
      id: string;
      name: string;
      isInstallationOwner: boolean;
    }>;
    installations: Array<{
      id: string;
      canManageModel: boolean;
      reviewAssignments: Array<{ repositoryId: number; organizationId: string }>;
    }>;
  }>;
  mintInstallState: (input: {
    organizationId?: string;
    returnTo?: string;
  }) => Promise<{ token: string }>;
  refreshInstallation: (input?: {
    organizationId?: string;
    integrationId?: string;
  }) => Promise<{ success: boolean }>;
  getInstallation: (input?: {
    organizationId?: string;
    includeRepositoriesPreview?: boolean;
  }) => Promise<{
    installed: boolean;
    installation: {
      repositories: Array<{ id: number; full_name: string }> | null;
      repositoryCount: number;
    } | null;
  }>;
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
  updateModel: (input: {
    organizationId?: string;
    integrationId?: string;
    modelSlug: string;
  }) => Promise<{ success: boolean; error?: string }>;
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
  }>;
  cancelPendingInstallation: (input: {
    organizationId?: string;
    integrationId: string;
  }) => Promise<{ success: boolean }>;
  listBranches: (input: {
    organizationId?: string;
    integrationId: string;
    repositoryFullName: string;
  }) => Promise<{ branches: Array<{ name: string; isDefault: boolean }> }>;
  listReviewRepositoryAssignments: (input: {
    organizationId: string;
    integrationId: string;
  }) => Promise<unknown>;
  assignReviewRepository: (input: {
    organizationId: string;
    integrationId: string;
    repositoryId: number;
    targetOrganizationId: string;
  }) => Promise<{ success: boolean }>;
  unassignReviewRepository: (input: {
    organizationId: string;
    integrationId: string;
    repositoryId: number;
  }) => Promise<{ success: boolean }>;
  generateUserSigningKey: (input: {
    expected: { authorizationId: string; signingKeyVersion: number };
  }) => Promise<unknown>;
  removeUserSigningKey: (input: {
    expected: { authorizationId: string; signingKeyVersion: number };
  }) => Promise<unknown>;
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

describe('personal commit signing key mutations', () => {
  const expected = {
    authorizationId: '00000000-0000-4000-8000-000000000002',
    signingKeyVersion: 0,
  };

  beforeEach(() => {
    mockGenerateUserSigningKey.mockReset();
    mockRemoveUserSigningKey.mockReset();
  });

  it('passes the signed-in user and expected revision to the store', async () => {
    mockGenerateUserSigningKey.mockResolvedValue({
      publicKey: 'ssh-ed25519 AAAA',
      signingKeyVersion: 1,
    });
    const caller = createCaller({ user: { id: 'personal-user', is_admin: false } as User });
    await expect(caller.generateUserSigningKey({ expected })).resolves.toEqual({
      publicKey: 'ssh-ed25519 AAAA',
      signingKeyVersion: 1,
    });
    expect(mockGenerateUserSigningKey).toHaveBeenCalledWith('personal-user', { expected });
  });

  it('maps fixed signing-key reasons to fixed tRPC errors', async () => {
    const caller = createCaller({ user: { id: 'personal-user', is_admin: false } as User });
    mockRemoveUserSigningKey.mockRejectedValueOnce(
      new GitHubSigningKeyError('connection_conflict')
    );
    await expect(caller.removeUserSigningKey({ expected })).rejects.toMatchObject({
      code: 'CONFLICT',
      message: 'connection_conflict',
    });

    mockGenerateUserSigningKey.mockRejectedValueOnce(
      new GitHubSigningKeyError('generation_in_progress')
    );
    await expect(caller.generateUserSigningKey({ expected })).rejects.toMatchObject({
      code: 'CONFLICT',
      message: 'generation_in_progress',
    });

    mockGenerateUserSigningKey.mockRejectedValueOnce(new GitHubSigningKeyError('feature_disabled'));
    await expect(caller.generateUserSigningKey({ expected })).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'feature_disabled',
    });

    mockGenerateUserSigningKey.mockRejectedValueOnce(
      new GitHubSigningKeyError('key_service_unavailable')
    );
    await expect(caller.generateUserSigningKey({ expected })).rejects.toMatchObject({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'key_service_unavailable',
    });

    mockGenerateUserSigningKey.mockRejectedValueOnce(new GitHubSigningKeyError('rate_limited'));
    await expect(caller.generateUserSigningKey({ expected })).rejects.toMatchObject({
      code: 'TOO_MANY_REQUESTS',
      message: 'rate_limited',
    });
  });

  it('hides storage errors behind a fixed message for every signing mutation', async () => {
    const caller = createCaller({ user: { id: 'personal-user', is_admin: false } as User });
    const storageError = () =>
      new Error(
        'Failed query: select "user_github_app_tokens"."id" from "user_github_app_tokens" where "kilo_user_id" = $1 params: personal-user'
      );
    const expectFixed = async (call: () => Promise<unknown>) => {
      const error = await call().catch((failure: unknown) => failure);
      expect(error).toMatchObject({
        code: 'INTERNAL_SERVER_ERROR',
        message: 'signing_key_unavailable',
      });
      expect((error as Error).message).not.toContain('personal-user');
      expect((error as { cause?: unknown }).cause).toBeUndefined();
    };

    mockGenerateUserSigningKey.mockRejectedValueOnce(storageError());
    await expectFixed(() => caller.generateUserSigningKey({ expected }));

    mockRemoveUserSigningKey.mockRejectedValueOnce(storageError());
    await expectFixed(() => caller.removeUserSigningKey({ expected }));
  });

  it('no longer accepts private key uploads', () => {
    const caller = createCaller({ user: { id: 'personal-user', is_admin: false } as User });
    expect('setUserSigningKey' in caller).toBe(false);
  });
});

let githubAppsRouter: typeof GithubAppsRouterModule.githubAppsRouter;

beforeAll(async () => {
  const mod = await import('./github-apps-router');
  createCaller = createCallerFactory(mod.githubAppsRouter);
  githubAppsRouter = mod.githubAppsRouter;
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

describe('githubAppsRouter.getInstallation repository preview', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  const repositories = Array.from({ length: 55 }, (_, index) => ({
    id: index + 1,
    name: `repo-${index + 1}`,
    full_name: `acme/repo-${index + 1}`,
    private: false,
  }));

  it('bounds repositories to ten entries when a preview is requested', async () => {
    mockGetInstallation.mockResolvedValue({
      ...organizationIntegration(),
      repositories,
    });
    const caller = createCaller({ user: { id: 'user-1', is_admin: false } as User });

    const result = await caller.getInstallation({ includeRepositoriesPreview: true });

    expect(result.installed).toBe(true);
    expect(result.installation?.repositories).toHaveLength(10);
    expect(result.installation?.repositories?.[0]?.full_name).toBe('acme/repo-1');
    expect(result.installation?.repositoryCount).toBe(55);
  });

  it('returns the full repository list by default for existing callers', async () => {
    mockGetInstallation.mockResolvedValue({
      ...organizationIntegration(),
      repositories,
    });
    const caller = createCaller({ user: { id: 'user-1', is_admin: false } as User });

    const result = await caller.getInstallation();

    expect(result.installed).toBe(true);
    expect(result.installation?.repositories).toHaveLength(55);
    expect(result.installation?.repositories?.[54]?.full_name).toBe('acme/repo-55');
    expect(result.installation?.repositoryCount).toBe(55);
  });
});

describe('githubAppsRouter review repository assignments', () => {
  it('denies repository assignment to a caller who cannot manage the installation organization', async () => {
    mockEnsureOrganizationAccess.mockRejectedValueOnce(
      new TRPCError({
        code: 'UNAUTHORIZED',
        message: 'You do not have the required organizational role to access this feature',
      })
    );

    const caller = createCaller({ user: { id: 'member-user', is_admin: false } as User });

    await expect(
      caller.assignReviewRepository({
        organizationId,
        integrationId,
        repositoryId: 123,
        targetOrganizationId: organizationId,
      })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    expect(mockEnsureOrganizationAccess).toHaveBeenCalledWith(
      expect.anything(),
      organizationId,
      organizationManageRoles
    );
  });

  it('refuses with CONFLICT when the assignment moved tenants concurrently', async () => {
    mockGetWorkflowGitHubIntegrationById.mockResolvedValue({
      ...organizationIntegration(),
      github_installation_id: '98765',
      repositories: [{ id: 123, name: 'widgets', full_name: 'acme/widgets', private: false }],
    });
    mockEnsureOrganizationAccess.mockResolvedValue('owner');
    mockGetGitHubReviewOrganizationFamily.mockResolvedValue({
      organizationIds: [organizationId],
    });
    mockListGitHubReviewRepositoryAssignments.mockResolvedValue([
      { repository_id: 123, organization_id: organizationId },
    ]);
    mockAssignGitHubReviewRepository.mockResolvedValue(null);
    const caller = createCaller({
      user: { id: 'owner-user', is_admin: false } as User,
      signedOrganizationId: organizationId,
    });

    await expect(
      caller.assignReviewRepository({
        organizationId,
        integrationId,
        repositoryId: 123,
        targetOrganizationId: organizationId,
      })
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(mockAssignGitHubReviewRepository).toHaveBeenCalledWith(
      expect.objectContaining({ expectedOrganizationId: organizationId })
    );
  });

  it.each([false, true])(
    'handles an absent guarded delete (assignment existed: %s)',
    async exists => {
      mockGetWorkflowGitHubIntegrationById.mockResolvedValue({
        ...organizationIntegration(),
        github_installation_id: '98765',
      });
      mockEnsureOrganizationAccess.mockResolvedValue('owner');
      mockGetGitHubReviewOrganizationFamily.mockResolvedValue({
        organizationIds: [organizationId],
      });
      mockListGitHubReviewRepositoryAssignments.mockResolvedValue(
        exists ? [{ repository_id: 123, organization_id: organizationId }] : []
      );
      mockUnassignGitHubReviewRepository.mockClear().mockResolvedValue(false);
      const caller = createCaller({
        user: { id: 'owner-user', is_admin: false } as User,
        signedOrganizationId: organizationId,
      });
      const result = caller.unassignReviewRepository({
        organizationId,
        integrationId,
        repositoryId: 123,
      });
      if (exists) {
        await expect(result).rejects.toMatchObject({ code: 'CONFLICT' });
      } else {
        await expect(result).resolves.toEqual({ success: true });
        expect(mockUnassignGitHubReviewRepository).not.toHaveBeenCalled();
      }
    }
  );
});

describe('githubAppsRouter organization install capability', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    process.env.GITHUB_MULTIPLE_INSTALLATION_ORGANIZATION_IDS =
      '9d278969-5453-4ae3-a51f-a8d2274a7b56,30f1620a-4aad-4456-bf4d-550f335e6f55';
    process.env.GITHUB_SHARED_INSTALLATION_ORGANIZATION_IDS = '';
    mockEnsureOrganizationAccess.mockResolvedValue('member');
    mockGetGitHubAppTypeForOrganization.mockResolvedValue('standard');
    mockCreateInstallState.mockResolvedValue('install-token');
    mockListIntegrations.mockResolvedValue([]);
    mockGetPrimaryGitHubIntegrationForOrganization.mockResolvedValue(null);
    mockUninstallApp.mockResolvedValue({ success: true, message: 'GitHub App uninstalled' });
    mockUpdateModel.mockResolvedValue({ success: true });
    mockGetGitHubReviewOrganizationFamily.mockReset();
    mockListGitHubReviewRepositoryAssignmentsForInstallations.mockReset().mockResolvedValue([]);
  });

  it('batches review assignments for connected workflow installations in one family and assignment lookup', async () => {
    mockEnsureOrganizationAccess.mockResolvedValue('owner');
    mockGetGitHubReviewOrganizationFamily.mockResolvedValue({
      holderOrganizationId: organizationId,
      rootOrganizationId: organizationId,
      organizationIds: [organizationId],
    });
    mockListIntegrations.mockResolvedValue([
      {
        ...organizationIntegration(),
        id: '00000000-0000-4000-8000-000000000011',
        github_installation_id: 'installation-1',
        github_connection_role: 'workflow',
        repositories: [{ id: 1, name: 'one', full_name: 'acme/one', private: false }],
      },
      {
        ...organizationIntegration(),
        id: '00000000-0000-4000-8000-000000000012',
        github_installation_id: 'installation-2',
        github_connection_role: 'workflow',
        repositories: [{ id: 2, name: 'two', full_name: 'acme/two', private: false }],
      },
    ]);
    mockListGitHubReviewRepositoryAssignmentsForInstallations.mockResolvedValue([
      {
        github_installation_id: 'installation-1',
        repository_id: 1,
        organization_id: organizationId,
      },
      {
        github_installation_id: 'installation-2',
        repository_id: 2,
        organization_id: organizationId,
      },
    ]);
    const caller = createCaller({ user: { id: 'user-1', is_admin: false } as User });

    const listed = await caller.listOrganizationInstallations({ organizationId });

    expect(mockGetGitHubReviewOrganizationFamily).toHaveBeenCalledTimes(1);
    expect(mockListGitHubReviewRepositoryAssignmentsForInstallations).toHaveBeenCalledTimes(1);
    expect(mockListGitHubReviewRepositoryAssignmentsForInstallations).toHaveBeenCalledWith([
      'installation-1',
      'installation-2',
    ]);
    expect(listed.installations.map(installation => installation.reviewAssignments)).toEqual([
      [{ repositoryId: 1, organizationId }],
      [{ repositoryId: 2, organizationId }],
    ]);
  });

  it.each(['member', 'billing_manager'] satisfies OrganizationRole[])(
    'does not query review assignments for %s callers',
    async role => {
      mockEnsureOrganizationAccess.mockResolvedValue(role);
      mockListIntegrations.mockResolvedValue([
        {
          ...organizationIntegration(),
          github_installation_id: 'installation-1',
          github_connection_role: 'workflow',
          repositories: [{ id: 1, name: 'one', full_name: 'acme/one', private: false }],
        },
      ]);
      const caller = createCaller({ user: { id: 'user-1', is_admin: false } as User });

      const listed = await caller.listOrganizationInstallations({ organizationId });

      expect(mockGetGitHubReviewOrganizationFamily).not.toHaveBeenCalled();
      expect(mockListGitHubReviewRepositoryAssignmentsForInstallations).not.toHaveBeenCalled();
      expect(listed.reviewAssignmentOrganizations).toEqual([]);
      expect(listed.installations[0]?.reviewAssignments).toEqual([]);
    }
  );

  it('does not query review assignments when no connected workflow installation has repositories', async () => {
    mockEnsureOrganizationAccess.mockResolvedValue('owner');
    mockListIntegrations.mockResolvedValue([
      {
        ...organizationIntegration(),
        github_installation_id: 'installation-1',
        github_connection_role: 'workflow',
        repositories: [],
      },
    ]);
    const caller = createCaller({ user: { id: 'user-1', is_admin: false } as User });

    const listed = await caller.listOrganizationInstallations({ organizationId });

    expect(mockGetGitHubReviewOrganizationFamily).not.toHaveBeenCalled();
    expect(mockListGitHubReviewRepositoryAssignmentsForInstallations).not.toHaveBeenCalled();
    expect(listed.installations[0]?.reviewAssignments).toEqual([]);
  });

  it('scopes delegated review assignments to the credential organization', async () => {
    const rootId = '00000000-0000-4000-8000-000000000021';
    const childId = '00000000-0000-4000-8000-000000000022';
    await db.insert(organizations).values([
      { id: rootId, name: 'Delegation root' },
      { id: childId, name: 'Delegation child', parent_organization_id: rootId },
    ]);
    try {
      mockEnsureOrganizationAccess.mockResolvedValue('owner');
      mockGetGitHubReviewOrganizationFamily.mockResolvedValue({
        holderOrganizationId: rootId,
        rootOrganizationId: rootId,
        organizationIds: [rootId, childId],
      });
      mockListIntegrations.mockResolvedValue([
        {
          ...organizationIntegration(),
          owned_by_organization_id: rootId,
          github_installation_id: 'installation-1',
          github_connection_role: 'workflow',
          repositories: [{ id: 1, name: 'one', full_name: 'acme/one', private: false }],
        },
      ]);
      mockListGitHubReviewRepositoryAssignmentsForInstallations.mockResolvedValue([
        {
          github_installation_id: 'installation-1',
          repository_id: 1,
          organization_id: childId,
        },
        {
          github_installation_id: 'installation-1',
          repository_id: 1,
          organization_id: rootId,
        },
      ]);
      const caller = createCaller({
        user: { id: 'user-1', is_admin: false } as User,
        signedOrganizationId: childId,
      });

      const listed = await caller.listOrganizationInstallations({ organizationId: rootId });

      expect(listed.reviewAssignmentOrganizations).toEqual([
        { id: childId, name: 'Delegation child', isInstallationOwner: false },
      ]);
      expect(listed.installations[0]?.reviewAssignments).toEqual([
        { repositoryId: 1, organizationId: childId },
      ]);
    } finally {
      await db.delete(organizations).where(inArray(organizations.id, [rootId, childId]));
    }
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

  it.each(organizationRoles)(
    'reports model-editing capability for organization %s roles',
    async role => {
      mockEnsureOrganizationAccess.mockResolvedValue(role);
      mockListIntegrations.mockResolvedValue([
        { ...organizationIntegration(), github_connection_role: 'workflow' },
      ]);
      const caller = createCaller({ user: { id: 'user-1', is_admin: false } as User });

      const listed = await caller.listOrganizationInstallations({ organizationId });

      expect(listed.installations).toHaveLength(1);
      expect(listed.installations[0]?.canManageModel).toBe(role === 'owner' || role === 'admin');
    }
  );

  it.each(['billing_manager', 'member'] satisfies OrganizationRole[])(
    'refuses model updates from organization %s roles',
    async role => {
      mockEnsureOrganizationAccess.mockImplementation(async (_ctx, _organizationId, roles) => {
        if (roles && !roles.includes(role)) {
          throw new TRPCError({ code: 'UNAUTHORIZED', message: 'Organization role required' });
        }
        return role;
      });
      const caller = createCaller({ user: { id: 'user-1', is_admin: false } as User });

      await expect(
        caller.updateModel({ organizationId, integrationId, modelSlug: 'test/model' })
      ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
      expect(mockEnsureOrganizationAccess).toHaveBeenCalledWith(
        expect.objectContaining({ user: expect.objectContaining({ id: 'user-1' }) }),
        organizationId,
        organizationManageRoles
      );
      expect(mockUpdateModel).not.toHaveBeenCalled();
    }
  );

  it.each(organizationManageRoles)('updates the model for organization %s roles', async role => {
    mockEnsureOrganizationAccess.mockResolvedValue(role);
    const caller = createCaller({ user: { id: 'user-1', is_admin: false } as User });

    await expect(
      caller.updateModel({ organizationId, integrationId, modelSlug: 'test/model' })
    ).resolves.toEqual({ success: true });
    expect(mockUpdateModel).toHaveBeenCalledWith(
      { type: 'org', id: organizationId },
      'test/model',
      integrationId
    );
  });

  it('hides additional installation capability for organizations outside the allowlist', async () => {
    mockEnsureOrganizationAccess.mockResolvedValue('owner');
    mockListIntegrations.mockResolvedValue([organizationIntegration()]);
    const caller = createCaller({ user: { id: 'user-1', is_admin: false } as User });

    const listed = await caller.listOrganizationInstallations({ organizationId });

    expect(listed.canAdd).toBe(false);
    expect(listed.installations).toHaveLength(1);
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
    mockGetPrimaryGitHubIntegrationForOrganization.mockResolvedValue(organizationIntegration());
    const caller = createCaller({ user: { id: 'user-1', is_admin: false } as User });

    await expect(caller.mintInstallState({ organizationId })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(mockGetPrimaryGitHubIntegrationForOrganization).toHaveBeenCalledWith(organizationId);
    expect(mockCreateInstallState).not.toHaveBeenCalled();
  });

  it('mints an install state when the organization has no live workflow connection', async () => {
    // A locally disconnected association, a pending request awaiting a GitHub
    // organization admin's approval and a suspended association all leave the
    // slot free; the DB-level contract for those rows lives with the workflow
    // connection predicate (`github-installations.test.ts`).
    mockEnsureOrganizationAccess.mockResolvedValue('owner');
    mockGetPrimaryGitHubIntegrationForOrganization.mockResolvedValue(null);
    const caller = createCaller({ user: { id: 'user-1', is_admin: false } as User });

    await expect(caller.mintInstallState({ organizationId })).resolves.toEqual({
      token: 'install-token',
    });
    expect(mockGetPrimaryGitHubIntegrationForOrganization).toHaveBeenCalledWith(organizationId);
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

  it('reports membership denial ahead of malformed multiple-installation configuration', async () => {
    mockEnsureOrganizationAccess.mockRejectedValue(
      new TRPCError({ code: 'UNAUTHORIZED', message: 'Organization access required' })
    );
    process.env.GITHUB_MULTIPLE_INSTALLATION_ORGANIZATION_IDS = 'not-a-uuid';
    const caller = createCaller({ user: { id: 'user-1', is_admin: false } as User });

    await expect(caller.mintInstallState({ organizationId })).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
    });

    expect(mockGetGitHubAppTypeForOrganization).not.toHaveBeenCalled();
    expect(mockCreateInstallState).not.toHaveBeenCalled();
  });

  it('refuses a credential signed for another organization before minting install state', async () => {
    mockEnsureOrganizationAccess.mockResolvedValue('owner');
    const caller = createCaller({
      user: { id: 'user-1', is_admin: false } as User,
      signedOrganizationId: '00000000-0000-4000-8000-00000000000b',
    });

    await expect(caller.mintInstallState({ organizationId })).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'Organization does not match the credential',
    });

    // The tenant guard decides before membership and before any state exists.
    expect(mockEnsureOrganizationAccess).not.toHaveBeenCalled();
    expect(mockCreateInstallState).not.toHaveBeenCalled();
  });

  it('refuses a personal install state for a credential that signs an organization', async () => {
    mockEnsureOrganizationAccess.mockResolvedValue('owner');
    const caller = createCaller({
      user: { id: 'user-1', is_admin: false } as User,
      signedOrganizationId: organizationId,
    });

    await expect(caller.mintInstallState({})).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'Organization does not match the credential',
    });

    // The tenant guard decides before any install state, personal or not, exists.
    expect(mockEnsureOrganizationAccess).not.toHaveBeenCalled();
    expect(mockGetGitHubAppTypeForOrganization).not.toHaveBeenCalled();
    expect(mockCreateInstallState).not.toHaveBeenCalled();

    // A personal credential signs no organization and keeps minting its personal state.
    const personal = createCaller({ user: { id: 'user-1', is_admin: false } as User });
    await expect(personal.mintInstallState({})).resolves.toEqual({ token: 'install-token' });
    expect(mockCreateInstallState).toHaveBeenCalledWith(
      expect.objectContaining({ ownerType: 'user', ownerId: 'user-1' })
    );
  });

  it('mints install state for the organization its credential signs', async () => {
    mockEnsureOrganizationAccess.mockResolvedValue('owner');
    const caller = createCaller({
      user: { id: 'user-1', is_admin: false } as User,
      signedOrganizationId: organizationId,
    });

    await expect(caller.mintInstallState({ organizationId })).resolves.toEqual({
      token: 'install-token',
    });
    expect(mockCreateInstallState).toHaveBeenCalledWith(
      expect.objectContaining({ ownerId: organizationId })
    );
  });

  it('uninstalls the GitHub App upstream', async () => {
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
});

describe('githubAppsRouter.refreshInstallation', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetIntegrationForOwner.mockResolvedValue({
      id: 'integration-1',
      platform_installation_id: '98765',
      platform_account_login: 'old-owner',
      github_app_type: 'standard',
      github_connection_role: 'workflow',
      github_disconnected_at: null,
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
      github_connection_role: 'workflow',
      github_disconnected_at: null,
    });
    const caller = createCaller({ user: { id: 'user-1' } as User });
    await caller.refreshInstallation();
    expect(mockBindGitHubIntegrationToCanonicalInstallation).toHaveBeenCalledWith({
      integrationId: 'integration-1',
      installationId: '98765',
      appType: 'standard',
    });
  });

  it.each([
    [
      'locally disconnected',
      {
        github_connection_role: 'workflow' as const,
        github_disconnected_at: '2025-04-02T08:31:00.000Z',
      },
      'github_disconnected',
    ],
    [
      'without a connection role',
      { github_connection_role: null, github_disconnected_at: null },
      'github_connection_role_missing',
    ],
  ])(
    'answers an association %s with reconnect guidance instead of failing the bind',
    async (_case, state, expectedReason) => {
      const integrationId = '00000000-0000-4000-8000-000000000001';
      mockGetIntegrationForOwner.mockResolvedValue({
        id: integrationId,
        platform_installation_id: '98765',
        platform_account_login: 'old-owner',
        github_app_type: 'standard',
        ...state,
      });
      const caller = createCaller({ user: { id: 'user-1' } as User });

      await expect(caller.refreshInstallation({ integrationId })).rejects.toMatchObject({
        code: 'PRECONDITION_FAILED',
        message:
          'This GitHub connection is disconnected or incomplete. Reconnect it to restore access, then refresh.',
      });
      expect(mockGetGitHubIntegrationById).toHaveBeenCalledWith(
        { type: 'user', id: 'user-1' },
        integrationId
      );
      expect(mockLogExceptInTest.mock.calls).toEqual([
        [
          JSON.stringify({
            event: 'github.refresh_installation_inactive',
            reason: expectedReason,
          }),
        ],
      ]);

      // The state is recoverable only by reconnecting, so the request must not
      // read GitHub or write installation lifecycle state for it.
      expect(mockFetchGitHubInstallationDetails).not.toHaveBeenCalled();
      expect(mockObserveGitHubInstallationLifecycle).not.toHaveBeenCalled();
      expect(mockBindGitHubIntegrationToCanonicalInstallation).not.toHaveBeenCalled();
    }
  );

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

  it('answers a GitHub organization IP allow-list denial with a clear FORBIDDEN error', async () => {
    mockFetchGitHubInstallationDetails.mockRejectedValue(
      Object.assign(
        new Error('The organization has an IP allow list enabled, and 192.0.2.1 is not permitted.'),
        { status: 403 }
      )
    );
    const caller = createCaller({ user: { id: 'user-1' } as User });

    await expect(caller.refreshInstallation()).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message:
        'The GitHub organization IP allow list blocks Kilo from refreshing this integration. Ask a GitHub organization administrator to review the allow list.',
    });

    expect(mockLogExceptInTest.mock.calls).toEqual([
      [
        '{"event":"github.refresh_installation_ip_allow_list_denied","reason":"github_ip_allow_list"}',
      ],
    ]);
    expect(mockObserveGitHubInstallationLifecycle).not.toHaveBeenCalled();
  });

  it.each([
    [403, 'Resource not accessible by integration'],
    [500, 'The organization has an IP allow list enabled, and 192.0.2.1 is not permitted.'],
  ])('leaves an unrelated GitHub error (%s) unchanged', async (status, message) => {
    const failure = Object.assign(new Error(message), { status });
    mockFetchGitHubInstallationDetails.mockRejectedValue(failure);
    const caller = createCaller({ user: { id: 'user-1' } as User });

    await expect(caller.refreshInstallation()).rejects.toMatchObject({
      code: 'INTERNAL_SERVER_ERROR',
      message,
      cause: failure,
    });

    expect(mockLogExceptInTest).not.toHaveBeenCalled();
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
  });

  it('reports the pending row id it describes', async () => {
    mockCheckUserPendingInstallation.mockResolvedValue({
      id: integrationId,
      owned_by_organization_id: null,
    });
    const caller = createCaller({ user: { id: 'user-1', is_admin: false } as User });

    await expect(caller.checkUserPendingInstallation()).resolves.toEqual({
      hasPending: true,
      pendingOrganizationId: null,
      pendingIntegrationId: integrationId,
    });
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

describe('githubAppsRouter listBranches', () => {
  const githubIpAllowListMessage =
    'The organization has an IP allow list enabled, and 192.0.2.1 is not permitted.';

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('answers a GitHub organization IP allow-list denial with a clear FORBIDDEN error', async () => {
    mockListBranches.mockRejectedValue(
      Object.assign(new Error(githubIpAllowListMessage), { status: 403 })
    );
    const caller = createCaller({ user: { id: 'user-1', is_admin: false } as User });

    await expect(
      caller.listBranches({ integrationId, repositoryFullName: 'o/r' })
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message:
        "The GitHub organization IP allow list blocks Kilo from listing this repository's branches. Ask a GitHub organization administrator to review the allow list.",
    });

    expect(mockListBranches).toHaveBeenCalledWith(
      { type: 'user', id: 'user-1' },
      integrationId,
      'o/r'
    );
    expect(mockLogExceptInTest.mock.calls).toEqual([
      ['{"event":"github.list_branches_ip_allow_list_denied","reason":"github_ip_allow_list"}'],
    ]);
  });

  it('answers the HTTP endpoint with 403 and the actionable message', async () => {
    mockListBranches.mockRejectedValue(
      Object.assign(new Error(githubIpAllowListMessage), { status: 403 })
    );
    const router = createTRPCRouter({ githubApps: githubAppsRouter });
    const input = encodeURIComponent(JSON.stringify({ integrationId, repositoryFullName: 'o/r' }));

    const response = await fetchRequestHandler({
      endpoint: '/api/trpc',
      req: new Request(`http://example.com/api/trpc/githubApps.listBranches?input=${input}`),
      router,
      createContext: async () => ({ user: { id: 'user-1', is_admin: false } as User }),
    });

    expect(response.status).toBe(403);
    const body = await response.json();
    expect(body).toMatchObject({
      error: {
        message:
          "The GitHub organization IP allow list blocks Kilo from listing this repository's branches. Ask a GitHub organization administrator to review the allow list.",
        data: { code: 'FORBIDDEN' },
      },
    });
  });

  it.each([
    [403, 'Resource not accessible by integration'],
    [500, githubIpAllowListMessage],
  ])('leaves an unrelated GitHub error (%s) unchanged', async (status, message) => {
    const failure = Object.assign(new Error(message), { status });
    mockListBranches.mockRejectedValue(failure);
    const caller = createCaller({ user: { id: 'user-1', is_admin: false } as User });

    await expect(
      caller.listBranches({ integrationId, repositoryFullName: 'o/r' })
    ).rejects.toMatchObject({
      code: 'INTERNAL_SERVER_ERROR',
      message,
      cause: failure,
    });

    expect(mockLogExceptInTest).not.toHaveBeenCalled();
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
  const staffActorIds = ['staff-1', 'user-1'];

  function auditRows() {
    return db
      .select()
      .from(admin_action_audit_logs)
      .where(
        and(
          eq(admin_action_audit_logs.action, 'github_app.pending_installation.cancel'),
          inArray(admin_action_audit_logs.actor_id, staffActorIds)
        )
      );
  }

  beforeEach(() => {
    jest.clearAllMocks();
    mockGetIntegrationForOwner.mockResolvedValue(otherRequester as TestIntegration);

    mockCancelPendingInstallation.mockResolvedValue({ success: true });
    // A real membership unless a test names another access kind.
    mockResolveOrganizationAccess.mockImplementation(async (ctx, organizationId, roles) => ({
      kind: 'member',
      role: await mockEnsureOrganizationAccess(ctx, organizationId, roles),
    }));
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

  afterEach(async () => {
    mockCreateAuditLog.mockImplementation(mockRealCreateAuditLog);
    await db
      .delete(admin_action_audit_logs)
      .where(inArray(admin_action_audit_logs.actor_id, staffActorIds));
  });

  it.each(['owner', 'admin'] as const)(
    'lets a staff %s cancel without a staff grant or an admin audit row',
    async role => {
      mockEnsureOrganizationAccess.mockResolvedValue(role);
      const caller = createCaller({ user: { id: 'staff-1', is_admin: true } as User });

      await expect(
        caller.cancelPendingInstallation({ organizationId, integrationId })
      ).resolves.toEqual({ success: true });

      expect(mockRequireOrganizationStaffAuthority).not.toHaveBeenCalled();
      expect(await auditRows()).toHaveLength(0);
    }
  );

  it('refuses staff without a grant attempt', async () => {
    mockEnsureOrganizationAccess.mockResolvedValue('member');
    const caller = createCaller({ user: { id: 'staff-1', is_admin: true } as User });

    await expect(
      caller.cancelPendingInstallation({ organizationId, integrationId })
    ).rejects.toMatchObject({ code: 'FORBIDDEN', message: 'Cannot cancel this request' });

    expect(mockRequireOrganizationStaffAuthority).not.toHaveBeenCalled();
    expect(mockCancelPendingInstallation).not.toHaveBeenCalled();
    expect(await auditRows()).toHaveLength(0);
  });

  it('refuses an ordinary member who did not request the install', async () => {
    mockEnsureOrganizationAccess.mockResolvedValue('member');
    const caller = createCaller({ user: { id: 'user-1', is_admin: false } as User });

    await expect(
      caller.cancelPendingInstallation({ organizationId, integrationId })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    expect(mockRequireOrganizationStaffAuthority).not.toHaveBeenCalled();
    expect(mockCancelPendingInstallation).not.toHaveBeenCalled();
    expect(await auditRows()).toHaveLength(0);
  });
});

describe('githubAppsRouter user authorization', () => {
  const liveAuthorizationId = '00000000-0000-4000-8000-000000000010';

  function authorizationStatus(overrides: Partial<AuthorizationStatus> = {}): AuthorizationStatus {
    return {
      authorizationId: liveAuthorizationId,
      credentialVersion: 3,
      githubLogin: 'octocat',
      revokedAt: null,
      credentialSource: 'github_app',
      expiresAt: null,
      connected: true,
      revoked: false,
      grantBound: true,
      grantReconnectRequired: false,
      reconnectRequired: false,
      signingKeyVersion: 0,
      signingKeyEnabled: false,
      signingKey: null,
      commitEmail: null,
      ...overrides,
    };
  }

  beforeEach(() => {
    jest.clearAllMocks();
    mockGetGitHubAppCredentials.mockResolvedValue({
      appId: '1',
      privateKey: 'synthetic-private-key',
      clientId: 'github-client-id',
      clientSecret: 'synthetic-client-secret',
      appName: 'KiloConnect',
      webhookSecret: 'synthetic-webhook-secret',
    });
  });

  it('returns the status read verbatim, including the grant binding', async () => {
    const status = authorizationStatus({ grantBound: false });
    mockGetGitHubUserAuthorizationStatus.mockResolvedValue(status);
    const caller = createCaller({ user: { id: 'personal-user', is_admin: false } as User });

    await expect(caller.getUserAuthorization()).resolves.toEqual(status);
  });

  it('starts a reconnect for a live connection that never bound a grant', async () => {
    // The legacy fallback keeps serving this connection, so the gate never asks for the reconnect;
    // the user may still choose it, and the router must allow it.
    mockGetGitHubUserAuthorizationStatus.mockResolvedValue(
      authorizationStatus({ grantBound: false, grantReconnectRequired: false })
    );
    mockCreateGitHubUserAuthorizationState.mockResolvedValue({
      state: 'synthetic-state',
      codeChallenge: 'synthetic-challenge',
    });
    const caller = createCaller({ user: { id: 'personal-user', is_admin: false } as User });

    const result = await caller.connectUserAuthorization();

    expect(new URL(result.authorizationUrl).searchParams.get('state')).toBe('synthetic-state');
    expect(mockCreateGitHubUserAuthorizationState).toHaveBeenCalledWith('personal-user', {
      authorizationId: liveAuthorizationId,
      credentialVersion: 3,
    });
  });

  it('refuses a second account while the live connection keeps its grant', async () => {
    mockGetGitHubUserAuthorizationStatus.mockResolvedValue(authorizationStatus());
    const caller = createCaller({ user: { id: 'personal-user', is_admin: false } as User });

    await expect(caller.connectUserAuthorization()).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'Disconnect your current GitHub identity before connecting another account',
    });
    expect(mockCreateGitHubUserAuthorizationState).not.toHaveBeenCalled();
  });

  it('connects a first account that has no authorization yet', async () => {
    mockGetGitHubUserAuthorizationStatus.mockResolvedValue(
      authorizationStatus({
        authorizationId: null,
        credentialVersion: null,
        githubLogin: null,
        credentialSource: null,
        connected: false,
        grantBound: false,
      })
    );
    mockCreateGitHubUserAuthorizationState.mockResolvedValue({
      state: 'synthetic-state',
      codeChallenge: 'synthetic-challenge',
    });
    const caller = createCaller({ user: { id: 'personal-user', is_admin: false } as User });

    await caller.connectUserAuthorization();

    expect(mockCreateGitHubUserAuthorizationState).toHaveBeenCalledWith('personal-user', {
      authorizationId: null,
      credentialVersion: null,
    });
  });
});
