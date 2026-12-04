/* eslint-disable drizzle/enforce-delete-with-where */
import { afterAll, afterEach, beforeAll, describe, expect, it, jest } from '@jest/globals';
import {
  agent_configs,
  cloud_agent_code_review_attempts,
  cloud_agent_code_reviews,
  kilocode_users,
  organization_memberships,
  organizations,
  platform_access_token_credentials,
  platform_integrations,
  platform_oauth_credentials,
  type Organization,
  type User,
} from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { eq, isNotNull } from 'drizzle-orm';
import type {
  BitbucketWorkspaceAccessTokenMutationResult,
  ConnectBitbucketWorkspaceAccessTokenInput,
  DisconnectBitbucketWorkspaceAccessTokenInput,
  RotateBitbucketWorkspaceAccessTokenInput,
} from '@/lib/integrations/platforms/bitbucket/workspace-access-token-credentials';
import type * as WorkspaceAccessTokenCredentialsModule from '@/lib/integrations/platforms/bitbucket/workspace-access-token-credentials';
import type {
  createCallerForUser as CreateCallerForUser,
  createSessionCallerForUser as CreateSessionCallerForUser,
} from '@/routers/test-utils';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import type {
  BitbucketRepositoryListOutcome,
  BitbucketRepositoryListResult,
} from '@/lib/integrations/platforms/bitbucket/token-service-client';
import type * as TokenServiceClientModule from '@/lib/integrations/platforms/bitbucket/token-service-client';
import type * as BitbucketRepositoryCacheModule from '@/lib/integrations/platforms/bitbucket/repository-cache';
import {
  createCodeReview,
  createCodeReviewAttempt,
  updateCodeReviewStatus,
} from '@/lib/code-reviews/db/code-reviews';
import { generateBotUserId } from '@/lib/bot-users/types';
import { BitbucketWorkspaceGrantRetirementError } from '@/lib/integrations/platforms/git-forge-grants';

const mockFetchBitbucketRepositoriesFromTokenService =
  jest.fn<
    (
      kiloUserId: string,
      organizationId: string
    ) => Promise<BitbucketRepositoryListResult | BitbucketRepositoryListOutcome>
  >();
const mockDeleteBitbucketWorkspaceWebhooksFromTokenService =
  jest.fn<(input: unknown) => Promise<unknown>>();
const mockScheduleBitbucketRepositoryCachePrime =
  jest.fn<
    (input: {
      owner: { type: 'user' | 'org'; id: string };
      kiloUserId: string;
      integrationId: string;
    }) => void
  >();

jest.mock('@/lib/integrations/platforms/bitbucket/token-service-client', () => ({
  BitbucketRepositorySchema: jest.requireActual<typeof TokenServiceClientModule>(
    '@/lib/integrations/platforms/bitbucket/token-service-client'
  ).BitbucketRepositorySchema,
  deleteBitbucketWorkspaceWebhooksFromTokenService:
    mockDeleteBitbucketWorkspaceWebhooksFromTokenService,
  fetchBitbucketWorkspaceAccessTokenRepositoriesOutcome:
    mockFetchBitbucketRepositoriesFromTokenService,
}));

jest.mock('@/lib/integrations/platforms/bitbucket/repository-cache', () => ({
  ...jest.requireActual<typeof BitbucketRepositoryCacheModule>(
    '@/lib/integrations/platforms/bitbucket/repository-cache'
  ),
  scheduleBitbucketRepositoryCachePrime: mockScheduleBitbucketRepositoryCachePrime,
}));

const mockConnect =
  jest.fn<
    (
      input: ConnectBitbucketWorkspaceAccessTokenInput
    ) => Promise<BitbucketWorkspaceAccessTokenMutationResult>
  >();
const mockDisconnect =
  jest.fn<
    (input: DisconnectBitbucketWorkspaceAccessTokenInput) => Promise<{ integrationId: string }>
  >();
const mockRotate =
  jest.fn<
    (
      input: RotateBitbucketWorkspaceAccessTokenInput
    ) => Promise<BitbucketWorkspaceAccessTokenMutationResult>
  >();

jest.mock('@/lib/integrations/platforms/bitbucket/workspace-access-token-credentials', () => ({
  connectBitbucketWorkspaceAccessToken: mockConnect,
  disconnectBitbucketWorkspaceAccessToken: mockDisconnect,
  rotateBitbucketWorkspaceAccessToken: mockRotate,
  // The real class, so the router maps refusals from the real disconnect service.
  BitbucketWorkspaceAccessTokenCredentialError: jest.requireActual<
    typeof WorkspaceAccessTokenCredentialsModule
  >('@/lib/integrations/platforms/bitbucket/workspace-access-token-credentials')
    .BitbucketWorkspaceAccessTokenCredentialError,
}));

// The real credential service, whose locked authorization decides whether the
// router's pre-disconnect cleanup runs.
function realDisconnect(input: DisconnectBitbucketWorkspaceAccessTokenInput) {
  return jest
    .requireActual<typeof WorkspaceAccessTokenCredentialsModule>(
      '@/lib/integrations/platforms/bitbucket/workspace-access-token-credentials'
    )
    .disconnectBitbucketWorkspaceAccessToken(input);
}

const mockCancelReview = jest.fn<(reviewId: string, reason: string, attemptId?: string) => void>();

jest.mock('@/lib/code-reviews/client/code-review-worker-client', () => ({
  codeReviewWorkerClient: {
    cancelReview: mockCancelReview,
  },
}));

let createCallerForUser: typeof CreateCallerForUser;
let createSessionCallerForUser: typeof CreateSessionCallerForUser;

const WORKSPACE_UUID = '11111111-1111-4111-8111-111111111111';
const REPOSITORY_UUID = '22222222-2222-4222-8222-222222222222';
const VALIDATED_AT = '2026-06-24T08:00:00.000Z';

async function insertStaticIntegration(organizationId: string, actorUserId: string) {
  const [integration] = await db
    .insert(platform_integrations)
    .values({
      owned_by_organization_id: organizationId,
      owned_by_user_id: null,
      created_by_user_id: actorUserId,
      platform: 'bitbucket',
      integration_type: 'workspace_access_token',
      platform_account_id: WORKSPACE_UUID,
      platform_account_login: 'acme',
      platform_installation_id: null,
      repository_access: 'all',
      repositories: [
        {
          id: REPOSITORY_UUID,
          name: 'API',
          full_name: 'acme/api',
          private: true,
          default_branch: 'main',
        },
      ],
      repositories_synced_at: VALIDATED_AT,
      integration_status: 'active',
      metadata: { displayName: 'Acme Workspace' },
    })
    .returning();
  if (!integration) throw new Error('Expected static Bitbucket integration');

  await db.insert(platform_access_token_credentials).values({
    platform_integration_id: integration.id,
    token_encrypted: 'secret-ciphertext-must-not-be-returned',
    expires_at: null,
    provider_credential_type: 'workspace_access_token',
    provider_scopes: ['account', 'pullrequest', 'repository', 'repository:write', 'webhook'],
    provider_verified_at: VALIDATED_AT,
    credential_version: 1,
    last_validated_at: VALIDATED_AT,
  });

  return integration;
}

async function insertPendingOAuthIntegration(organizationId: string, actorUserId: string) {
  const [integration] = await db
    .insert(platform_integrations)
    .values({
      owned_by_organization_id: organizationId,
      owned_by_user_id: null,
      created_by_user_id: actorUserId,
      platform: 'bitbucket',
      integration_type: 'oauth',
      scopes: ['account', 'email', 'repository', 'repository:write', 'webhook'],
      repository_access: 'all',
      integration_status: 'pending',
      metadata: {
        state: 'workspace_selection_required',
        availableWorkspaces: [
          {
            uuid: WORKSPACE_UUID,
            slug: 'acme',
            name: 'Acme Workspace',
          },
          {
            uuid: '33333333-3333-4333-8333-333333333333',
            slug: 'example',
            name: 'Example Workspace',
          },
        ],
      },
    })
    .returning();
  if (!integration) throw new Error('Expected pending Bitbucket OAuth integration');

  await db.insert(platform_oauth_credentials).values({
    platform_integration_id: integration.id,
    authorized_by_user_id: actorUserId,
    provider_subject_id: '44444444-4444-4444-8444-444444444444',
    provider_subject_login: 'bucket-admin',
    access_token_encrypted: 'access-envelope',
    access_token_expires_at: '2030-01-01T00:00:00.000Z',
    refresh_token_encrypted: 'refresh-envelope',
  });

  return integration;
}

async function insertActiveOAuthIntegration(organizationId: string, actorUserId: string) {
  const [integration] = await db
    .insert(platform_integrations)
    .values({
      owned_by_organization_id: organizationId,
      owned_by_user_id: null,
      created_by_user_id: actorUserId,
      platform: 'bitbucket',
      integration_type: 'oauth',
      platform_installation_id: WORKSPACE_UUID,
      platform_account_id: WORKSPACE_UUID,
      platform_account_login: 'acme',
      scopes: ['account', 'email', 'repository', 'repository:write', 'webhook'],
      repository_access: 'all',
      repositories: [
        {
          id: REPOSITORY_UUID,
          name: 'API',
          full_name: 'acme/api',
          private: true,
          default_branch: 'main',
        },
      ],
      repositories_synced_at: VALIDATED_AT,
      integration_status: 'active',
      metadata: {
        state: 'active',
        workspace: { uuid: WORKSPACE_UUID, slug: 'acme', name: 'Acme Workspace' },
      },
    })
    .returning();
  if (!integration) throw new Error('Expected active Bitbucket OAuth integration');

  await db.insert(platform_oauth_credentials).values({
    platform_integration_id: integration.id,
    authorized_by_user_id: actorUserId,
    provider_subject_id: '44444444-4444-4444-8444-444444444444',
    provider_subject_login: 'bucket-admin',
    access_token_encrypted: 'access-envelope',
    access_token_expires_at: '2030-01-01T00:00:00.000Z',
    refresh_token_encrypted: 'refresh-envelope',
  });

  return integration;
}

async function insertRunningCodeReview(
  organizationId: string,
  ownerUserId: string,
  integrationId: string
) {
  await db.insert(agent_configs).values({
    owned_by_organization_id: organizationId,
    agent_type: 'code_review',
    platform: 'bitbucket',
    config: {
      review_style: 'balanced',
      focus_areas: [],
      model_slug: 'test-model',
      repository_selection_mode: 'selected',
      selected_repository_ids: [REPOSITORY_UUID],
    },
    is_enabled: true,
    created_by: ownerUserId,
  });
  const reviewId = await createCodeReview({
    owner: { type: 'org', id: organizationId, userId: ownerUserId },
    platform: 'bitbucket',
    platformIntegrationId: integrationId,
    repoFullName: 'acme/api',
    prNumber: 42,
    prUrl: 'https://bitbucket.org/acme/api/pull-requests/42',
    prTitle: 'Disconnect cleanup',
    prAuthor: 'Ada Reviewer',
    baseRef: 'main',
    headRef: 'feature/disconnect-cleanup',
    headSha: 'a'.repeat(40),
  });
  await updateCodeReviewStatus(reviewId, 'running', {
    sessionId: 'agent-bitbucket-disconnect',
    cliSessionId: 'ses_bitbucket_disconnect',
  });
  const attempt = await createCodeReviewAttempt({
    codeReviewId: reviewId,
    status: 'running',
    sessionId: 'agent-bitbucket-disconnect',
    cliSessionId: 'ses_bitbucket_disconnect',
  });
  return { reviewId, attemptId: attempt.id };
}

async function codeReviewerState(organizationId: string, reviewId: string) {
  const [config] = await db
    .select({ isEnabled: agent_configs.is_enabled })
    .from(agent_configs)
    .where(eq(agent_configs.owned_by_organization_id, organizationId));
  const [review] = await db
    .select({ status: cloud_agent_code_reviews.status })
    .from(cloud_agent_code_reviews)
    .where(eq(cloud_agent_code_reviews.id, reviewId));
  return { isEnabled: config?.isEnabled, status: review?.status };
}

describe('organization Bitbucket router', () => {
  let owner: User;
  let billingManager: User;
  let member: User;
  let organization: Organization;

  beforeAll(async () => {
    ({ createCallerForUser, createSessionCallerForUser } = await import('@/routers/test-utils'));
    owner = await insertTestUser();
    billingManager = await insertTestUser();
    member = await insertTestUser();
    organization = await createTestOrganization('Organization Bitbucket Router', owner.id, 0);
    await db.insert(organization_memberships).values([
      {
        organization_id: organization.id,
        kilo_user_id: billingManager.id,
        role: 'billing_manager',
      },
      { organization_id: organization.id, kilo_user_id: member.id, role: 'member' },
    ]);
    // The first dynamic import of the app router compiles its whole module graph, which
    // exceeds the default hook budget beside other suites in a full run.
  }, 20_000);

  afterEach(async () => {
    jest.clearAllMocks();
    await db.delete(cloud_agent_code_review_attempts);
    await db.delete(cloud_agent_code_reviews);
    await db.delete(agent_configs);
    await db.delete(platform_oauth_credentials);
    await db.delete(platform_access_token_credentials);
    await db.delete(platform_integrations);
  });

  afterAll(async () => {
    await db
      .update(organizations)
      .set({ parent_organization_id: null })
      .where(isNotNull(organizations.parent_organization_id));
    await db.delete(organizations);
    await db.delete(kilocode_users);
  });

  it('returns a sanitized initialized status to an ordinary member', async () => {
    const integration = await insertStaticIntegration(organization.id, owner.id);
    const caller = await createCallerForUser(member.id);

    const result = await caller.organizations.bitbucket.getStatus({
      organizationId: organization.id,
    });

    expect(result).toEqual({
      status: 'connected',
      recoveryAction: null,
      method: 'workspace_access_token',
      integrationId: integration.id,
      integrationStatus: 'active',
      workspace: {
        uuid: WORKSPACE_UUID,
        slug: 'acme',
        displayName: 'Acme Workspace',
      },
      invalidatedAt: null,
      invalidationReason: null,
      lastValidatedAt: VALIDATED_AT,
      unexpectedScopes: [],
      repositoryCache: {
        status: 'available',
        repositories: [
          {
            id: REPOSITORY_UUID,
            workspaceUuid: WORKSPACE_UUID,
            name: 'API',
            fullName: 'acme/api',
            private: true,
            defaultBranch: 'main',
          },
        ],
        syncedAt: VALIDATED_AT,
      },
      canManage: false,
    });
    expect(JSON.stringify(result)).not.toContain('ciphertext');
    expect(result).not.toHaveProperty('token');
    expect(result).not.toHaveProperty('authorization');
  });

  it('preserves the last successful cache in an invalidated status projection', async () => {
    const integration = await insertStaticIntegration(organization.id, owner.id);
    await db
      .update(platform_integrations)
      .set({
        auth_invalid_at: '2026-06-24T09:00:00.000Z',
        auth_invalid_reason: 'provider_rejected',
      })
      .where(eq(platform_integrations.id, integration.id));
    const caller = await createCallerForUser(member.id);

    const result = await caller.organizations.bitbucket.getStatus({
      organizationId: organization.id,
    });

    expect(result).toMatchObject({
      status: 'reconnect_required',
      recoveryAction: 'replace_token',
      invalidatedAt: '2026-06-24T09:00:00.000Z',
      invalidationReason: 'provider_rejected',
      repositoryCache: {
        status: 'available',
        repositories: [expect.objectContaining({ id: REPOSITORY_UUID })],
        syncedAt: VALIDATED_AT,
      },
      canManage: false,
    });
  });

  it('returns no recovery action when the organization is not connected', async () => {
    const caller = await createCallerForUser(member.id);

    await expect(
      caller.organizations.bitbucket.getStatus({ organizationId: organization.id })
    ).resolves.toMatchObject({
      status: 'not_connected',
      recoveryAction: null,
      canManage: false,
    });
  });

  it('returns OAuth workspace selection details only to organization managers', async () => {
    const integration = await insertPendingOAuthIntegration(organization.id, owner.id);
    const ownerCaller = await createCallerForUser(owner.id);
    const memberCaller = await createCallerForUser(member.id);

    await expect(
      ownerCaller.organizations.bitbucket.getStatus({ organizationId: organization.id })
    ).resolves.toMatchObject({
      status: 'workspace_selection_required',
      recoveryAction: null,
      method: 'oauth',
      integrationId: integration.id,
      authorizingNickname: 'bucket-admin',
      availableWorkspaces: expect.arrayContaining([expect.objectContaining({ slug: 'acme' })]),
      canManage: true,
    });
    await expect(
      memberCaller.organizations.bitbucket.getStatus({ organizationId: organization.id })
    ).resolves.toMatchObject({
      status: 'workspace_selection_required',
      method: 'oauth',
      authorizingNickname: null,
      availableWorkspaces: [],
      canManage: false,
    });
  });

  it('lets a billing manager select the OAuth workspace and primes the repository cache', async () => {
    const integration = await insertPendingOAuthIntegration(organization.id, owner.id);
    const caller = await createCallerForUser(billingManager.id);

    await expect(
      caller.organizations.bitbucket.selectWorkspace({
        organizationId: organization.id,
        workspaceUuid: WORKSPACE_UUID,
        workspaceSlug: 'acme',
      })
    ).resolves.toMatchObject({ success: true, workspace: { slug: 'acme' } });
    await expect(
      caller.organizations.bitbucket.getStatus({ organizationId: organization.id })
    ).resolves.toMatchObject({
      status: 'connected',
      method: 'oauth',
      workspace: { slug: 'acme', displayName: 'Acme Workspace' },
      canManage: true,
    });
    expect(mockScheduleBitbucketRepositoryCachePrime).toHaveBeenCalledWith({
      owner: { type: 'org', id: organization.id },
      kiloUserId: billingManager.id,
      integrationId: integration.id,
    });
  });

  it('returns OAuth repository cache and disconnects OAuth integrations by id', async () => {
    const integration = await insertActiveOAuthIntegration(organization.id, owner.id);
    const caller = await createCallerForUser(owner.id);

    await expect(
      caller.organizations.bitbucket.getStatus({ organizationId: organization.id })
    ).resolves.toMatchObject({
      status: 'connected',
      method: 'oauth',
      repositoryCache: {
        status: 'available',
        repositories: [expect.objectContaining({ fullName: 'acme/api' })],
        syncedAt: VALIDATED_AT,
      },
      canManage: true,
    });
    await expect(
      caller.organizations.bitbucket.disconnect({
        organizationId: organization.id,
        integrationId: integration.id,
      })
    ).resolves.toEqual({ integrationId: integration.id });
  });

  it('requires disconnect and reconnect when the credential is missing', async () => {
    await insertStaticIntegration(organization.id, owner.id);
    await db.delete(platform_access_token_credentials);
    const caller = await createCallerForUser(member.id);

    await expect(
      caller.organizations.bitbucket.getStatus({ organizationId: organization.id })
    ).resolves.toMatchObject({
      status: 'reconnect_required',
      recoveryAction: 'disconnect_and_connect',
      canManage: false,
    });
  });

  it('disables Bitbucket Code Reviewer before disconnecting a Workspace Access Token', async () => {
    const integration = await insertStaticIntegration(organization.id, owner.id);
    const { reviewId, attemptId } = await insertRunningCodeReview(
      organization.id,
      owner.id,
      integration.id
    );
    mockDisconnect.mockImplementationOnce(async input => {
      // The credential service runs cleanup only once it confirms authority.
      await expect(codeReviewerState(organization.id, reviewId)).resolves.toEqual({
        isEnabled: true,
        status: 'running',
      });
      await input.beforeDisconnect?.();
      await expect(codeReviewerState(organization.id, reviewId)).resolves.toEqual({
        isEnabled: false,
        status: 'cancelled',
      });
      return { integrationId: integration.id };
    });
    const caller = await createCallerForUser(owner.id);

    await expect(
      caller.organizations.bitbucket.disconnect({
        organizationId: organization.id,
        integrationId: integration.id,
      })
    ).resolves.toEqual({ integrationId: integration.id });

    expect(mockCancelReview).toHaveBeenCalledWith(
      reviewId,
      'Bitbucket Code Reviewer disabled',
      attemptId
    );
    expect(mockDeleteBitbucketWorkspaceWebhooksFromTokenService).toHaveBeenCalledWith(
      expect.objectContaining({
        managerUserId: generateBotUserId(organization.id, 'code-review'),
        organizationId: organization.id,
        workspace: {
          integrationId: integration.id,
          workspaceUuid: WORKSPACE_UUID,
          workspaceSlug: 'acme',
        },
      })
    );
    expect(mockDisconnect).toHaveBeenCalledWith({
      organizationId: organization.id,
      actorUserId: owner.id,
      integrationId: integration.id,
      authority: 'member',
      beforeDisconnect: expect.any(Function),
    });
  });

  it('refuses an inherited billing role before any Code Reviewer cleanup', async () => {
    const parentOwner = await insertTestUser();
    const inheritedManager = await insertTestUser();
    const inheritedStaff = await insertTestUser({ is_admin: true });
    const parent = await createTestOrganization('Bitbucket Parent Organization', parentOwner.id, 0);
    await db.insert(organization_memberships).values([
      { organization_id: parent.id, kilo_user_id: inheritedManager.id, role: 'billing_manager' },
      { organization_id: parent.id, kilo_user_id: inheritedStaff.id, role: 'billing_manager' },
    ]);
    const child = await createTestOrganization('Bitbucket Child Organization', owner.id, 0);
    await db
      .update(organizations)
      .set({ parent_organization_id: parent.id })
      .where(eq(organizations.id, child.id));
    const integration = await insertStaticIntegration(child.id, owner.id);
    const { reviewId } = await insertRunningCodeReview(child.id, owner.id, integration.id);
    mockDisconnect.mockImplementationOnce(realDisconnect).mockImplementationOnce(realDisconnect);

    // Both pass the procedure boundary as members through the parent role; the
    // staff caller holds a role, so no staff admission stands in for it.
    for (const caller of [
      await createCallerForUser(inheritedManager.id),
      await createSessionCallerForUser(inheritedStaff.id),
    ]) {
      await expect(
        caller.organizations.bitbucket.disconnect({
          organizationId: child.id,
          integrationId: integration.id,
        })
      ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    }

    expect(mockDisconnect.mock.calls.map(([input]) => input.authority)).toEqual([
      'member',
      'member',
    ]);
    await expect(codeReviewerState(child.id, reviewId)).resolves.toEqual({
      isEnabled: true,
      status: 'running',
    });
    expect(mockCancelReview).not.toHaveBeenCalled();
    expect(mockDeleteBitbucketWorkspaceWebhooksFromTokenService).not.toHaveBeenCalled();
    await expect(
      db
        .select({ id: platform_integrations.id })
        .from(platform_integrations)
        .where(eq(platform_integrations.id, integration.id))
    ).resolves.toEqual([{ id: integration.id }]);
  });

  it('lets a guarded staff caller disconnect after Code Reviewer cleanup', async () => {
    const staff = await insertTestUser({ is_admin: true });
    const integration = await insertStaticIntegration(organization.id, owner.id);
    const { reviewId, attemptId } = await insertRunningCodeReview(
      organization.id,
      owner.id,
      integration.id
    );
    mockDisconnect.mockImplementationOnce(realDisconnect);
    const previousSupport = process.env.SUPPORT_ACCESS_ENABLED;
    delete process.env.SUPPORT_ACCESS_ENABLED;
    try {
      const caller = await createSessionCallerForUser(staff.id);
      await expect(
        caller.organizations.bitbucket.disconnect({
          organizationId: organization.id,
          integrationId: integration.id,
        })
      ).resolves.toEqual({ integrationId: integration.id });
    } finally {
      if (previousSupport === undefined) delete process.env.SUPPORT_ACCESS_ENABLED;
      else process.env.SUPPORT_ACCESS_ENABLED = previousSupport;
    }

    expect(mockDisconnect).toHaveBeenCalledWith(
      expect.objectContaining({ actorUserId: staff.id, authority: 'staff' })
    );
    await expect(codeReviewerState(organization.id, reviewId)).resolves.toEqual({
      isEnabled: false,
      status: 'cancelled',
    });
    expect(mockCancelReview).toHaveBeenCalledWith(
      reviewId,
      'Bitbucket Code Reviewer disabled',
      attemptId
    );
    expect(mockDeleteBitbucketWorkspaceWebhooksFromTokenService).toHaveBeenCalledTimes(1);
    await expect(
      db
        .select({ id: platform_integrations.id })
        .from(platform_integrations)
        .where(eq(platform_integrations.id, integration.id))
    ).resolves.toEqual([]);
  });

  it('answers a retryable failure when the forge grant cannot be retired', async () => {
    const integration = await insertStaticIntegration(organization.id, owner.id);
    mockDisconnect.mockRejectedValueOnce(new BitbucketWorkspaceGrantRetirementError());
    const caller = await createCallerForUser(owner.id);

    await expect(
      caller.organizations.bitbucket.disconnect({
        organizationId: organization.id,
        integrationId: integration.id,
      })
    ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });

    await expect(
      db
        .select({ id: platform_integrations.id })
        .from(platform_integrations)
        .where(eq(platform_integrations.id, integration.id))
    ).resolves.toEqual([{ id: integration.id }]);
  });

  it('rejects every integration mutation for an ordinary member', async () => {
    const integration = await insertStaticIntegration(organization.id, owner.id);
    const caller = await createCallerForUser(member.id);

    await expect(
      caller.organizations.bitbucket.connect({
        organizationId: organization.id,
        accessToken: 'ATCT-member-secret',
      })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    await expect(
      caller.organizations.bitbucket.replaceToken({
        organizationId: organization.id,
        integrationId: integration.id,
        accessToken: 'ATCT-member-secret',
      })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    await expect(
      caller.organizations.bitbucket.refreshRepositories({
        organizationId: organization.id,
        integrationId: integration.id,
      })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    await expect(
      caller.organizations.bitbucket.disconnect({
        organizationId: organization.id,
        integrationId: integration.id,
      })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    await expect(
      caller.organizations.bitbucket.selectWorkspace({
        organizationId: organization.id,
        workspaceUuid: WORKSPACE_UUID,
        workspaceSlug: 'acme',
      })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

    expect(mockConnect).not.toHaveBeenCalled();
    expect(mockRotate).not.toHaveBeenCalled();
    expect(mockDisconnect).not.toHaveBeenCalled();
  });

  it('rejects every integration mutation for an admin and reports canManage false', async () => {
    const integration = await insertStaticIntegration(organization.id, owner.id);
    const admin = await insertTestUser();
    await db.insert(organization_memberships).values({
      organization_id: organization.id,
      kilo_user_id: admin.id,
      role: 'admin',
    });
    const caller = await createCallerForUser(admin.id);
    const refusal = {
      code: 'UNAUTHORIZED',
      message: 'You do not have the required organizational role to access this feature',
    };

    await expect(
      caller.organizations.bitbucket.connect({
        organizationId: organization.id,
        accessToken: 'ATCT-admin-secret',
      })
    ).rejects.toMatchObject(refusal);
    await expect(
      caller.organizations.bitbucket.replaceToken({
        organizationId: organization.id,
        integrationId: integration.id,
        accessToken: 'ATCT-admin-secret',
      })
    ).rejects.toMatchObject(refusal);
    await expect(
      caller.organizations.bitbucket.refreshRepositories({
        organizationId: organization.id,
        integrationId: integration.id,
      })
    ).rejects.toMatchObject(refusal);
    await expect(
      caller.organizations.bitbucket.disconnect({
        organizationId: organization.id,
        integrationId: integration.id,
      })
    ).rejects.toMatchObject(refusal);
    await expect(
      caller.organizations.bitbucket.selectWorkspace({
        organizationId: organization.id,
        workspaceUuid: WORKSPACE_UUID,
        workspaceSlug: 'acme',
      })
    ).rejects.toMatchObject(refusal);
    await expect(
      caller.organizations.bitbucket.getStatus({ organizationId: organization.id })
    ).resolves.toMatchObject({ canManage: false });

    expect(mockConnect).not.toHaveBeenCalled();
    expect(mockRotate).not.toHaveBeenCalled();
    expect(mockDisconnect).not.toHaveBeenCalled();
  });

  const ROLE_REFUSAL = {
    code: 'UNAUTHORIZED',
    message: 'You do not have the required organizational role to access this feature',
  };

  it.each([
    ['owner', true],
    ['admin', false],
    ['billing_manager', true],
    ['member', false],
  ] as const)('lets a %s manage the integration: %s', async (role, allowed) => {
    const user = await insertTestUser();
    await db.insert(organization_memberships).values({
      organization_id: organization.id,
      kilo_user_id: user.id,
      role,
    });
    const caller = await createCallerForUser(user.id);

    await expect(
      caller.organizations.bitbucket.getStatus({ organizationId: organization.id })
    ).resolves.toMatchObject({ canManage: allowed });
    // An unknown integration id separates the role gate from the work behind it.
    await expect(
      caller.organizations.bitbucket.disconnect({
        organizationId: organization.id,
        integrationId: crypto.randomUUID(),
      })
    ).rejects.toMatchObject(allowed ? { code: 'NOT_FOUND' } : ROLE_REFUSAL);
    await expect(
      caller.organizations.bitbucket.refreshRepositories({
        organizationId: organization.id,
        integrationId: crypto.randomUUID(),
      })
    ).rejects.toMatchObject(allowed ? { code: 'NOT_FOUND' } : ROLE_REFUSAL);
  });

  it.each([
    ['owner', true],
    ['admin', false],
    ['billing_manager', true],
  ] as const)(
    'applies a parent organization %s role at the gate of a child organization',
    async (role, allowed) => {
      const parentOwner = await insertTestUser();
      const parent = await createTestOrganization('Bitbucket Role Parent', parentOwner.id, 0);
      const child = await createTestOrganization('Bitbucket Role Child', owner.id, 0);
      await db
        .update(organizations)
        .set({ parent_organization_id: parent.id })
        .where(eq(organizations.id, child.id));
      const user = await insertTestUser();
      await db.insert(organization_memberships).values({
        organization_id: parent.id,
        kilo_user_id: user.id,
        role,
      });
      const caller = await createCallerForUser(user.id);

      await expect(
        caller.organizations.bitbucket.getStatus({ organizationId: child.id })
      ).resolves.toMatchObject({ canManage: allowed });
      await expect(
        caller.organizations.bitbucket.disconnect({
          organizationId: child.id,
          integrationId: crypto.randomUUID(),
        })
      ).rejects.toMatchObject(allowed ? { code: 'NOT_FOUND' } : ROLE_REFUSAL);
    }
  );

  it('refuses Workspace Access Token issue to a platform admin without a membership', async () => {
    const integration = await insertStaticIntegration(organization.id, owner.id);
    const admin = await insertTestUser({ is_admin: true });
    const caller = await createCallerForUser(admin.id);

    await expect(
      caller.organizations.bitbucket.connect({
        organizationId: organization.id,
        accessToken: 'ATCT-admin-secret',
      })
    ).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
      message: 'You do not have access to this organization',
    });
    await expect(
      caller.organizations.bitbucket.replaceToken({
        organizationId: organization.id,
        integrationId: integration.id,
        accessToken: 'ATCT-admin-secret',
      })
    ).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
      message: 'You do not have access to this organization',
    });

    expect(mockConnect).not.toHaveBeenCalled();
    expect(mockRotate).not.toHaveBeenCalled();
  });

  it('returns sanitized authorization loss when a manager is demoted during refresh', async () => {
    const refreshManager = await insertTestUser();
    await db.insert(organization_memberships).values({
      organization_id: organization.id,
      kilo_user_id: refreshManager.id,
      role: 'billing_manager',
    });
    const integration = await insertStaticIntegration(organization.id, owner.id);
    mockFetchBitbucketRepositoriesFromTokenService.mockImplementation(async () => {
      await db
        .delete(organization_memberships)
        .where(eq(organization_memberships.kilo_user_id, refreshManager.id));
      return {
        result: {
          status: 'available',
          repositories: [
            {
              id: '33333333-3333-4333-8333-333333333333',
              workspaceUuid: WORKSPACE_UUID,
              name: 'Web',
              fullName: 'acme/web',
              private: false,
            },
          ],
        },
        refusal: false,
      };
    });
    const caller = await createCallerForUser(refreshManager.id);

    await expect(
      caller.organizations.bitbucket.refreshRepositories({
        organizationId: organization.id,
        integrationId: integration.id,
      })
    ).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
      message: 'The current user cannot refresh this organization integration',
    });

    const [unchanged] = await db
      .select({
        repositories: platform_integrations.repositories,
        syncedAt: platform_integrations.repositories_synced_at,
      })
      .from(platform_integrations)
      .where(eq(platform_integrations.id, integration.id));
    expect(unchanged?.repositories).toEqual([
      {
        id: REPOSITORY_UUID,
        name: 'API',
        full_name: 'acme/api',
        private: true,
        default_branch: 'main',
      },
    ]);
    expect(new Date(unchanged?.syncedAt ?? '').toISOString()).toBe(VALIDATED_AT);
  });

  it('normalizes a billing manager Workspace Access Token before connecting', async () => {
    mockConnect.mockResolvedValue({
      integrationId: '33333333-3333-4333-8333-333333333333',
      workspace: {
        uuid: WORKSPACE_UUID,
        slug: 'acme',
        displayName: 'Acme Workspace',
      },
      credentialVersion: 1,
      repositoryCount: 1,
      validatedAt: VALIDATED_AT,
      unexpectedScopes: [],
    });
    const caller = await createCallerForUser(billingManager.id);

    await caller.organizations.bitbucket.connect({
      organizationId: organization.id,
      accessToken: '  ATCT-manager-secret\n',
    });

    expect(mockConnect).toHaveBeenCalledWith({
      organizationId: organization.id,
      actorUserId: billingManager.id,
      accessToken: 'ATCT-manager-secret',
    });
  });
});
