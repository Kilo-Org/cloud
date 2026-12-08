import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import {
  agent_configs,
  bitbucket_code_review_grants,
  organization_memberships,
  platform_access_token_credentials,
  platform_integrations,
  user_github_app_tokens,
  user_github_forge_grants,
} from '@kilocode/db/schema';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import type { migrateGitForgeGrant as MigrateGitForgeGrant } from '@/lib/integrations/platforms/git-forge-grants';
import type { enrollSelectedGitLabProjects as EnrollSelectedGitLabProjects } from '@/lib/integrations/gitlab-service';
import type { reconcileWebOrganizationMemberships as ReconcileWebOrganizationMemberships } from '@kilocode/web-shared/lib/uts-bff/web-membership-reconciliation';
import { runGitForgeGrantsBackfill } from './git-forge-grants';

const mockMigrateGitForgeGrant = jest.fn<
  ReturnType<typeof MigrateGitForgeGrant>,
  Parameters<typeof MigrateGitForgeGrant>
>();
const mockEnrollSelectedGitLabProjects = jest.fn<
  ReturnType<typeof EnrollSelectedGitLabProjects>,
  Parameters<typeof EnrollSelectedGitLabProjects>
>();
const mockReconcileWebOrganizationMemberships = jest.fn<
  ReturnType<typeof ReconcileWebOrganizationMemberships>,
  Parameters<typeof ReconcileWebOrganizationMemberships>
>();
const mockGitForgeUtsConnection = jest.fn(async () => ({
  environment: 'production' as const,
  issuer: 'https://uts.example.test',
  sts: 'https://sts.example.test',
}));

jest.mock('@/lib/integrations/platforms/git-forge-grants', () => ({
  ...jest.requireActual<Record<string, unknown>>('@/lib/integrations/platforms/git-forge-grants'),
  migrateGitForgeGrant: (...args: Parameters<typeof MigrateGitForgeGrant>) =>
    mockMigrateGitForgeGrant(...args),
  gitForgeUtsConnection: () => mockGitForgeUtsConnection(),
}));

jest.mock('@/lib/integrations/gitlab-service', () => ({
  enrollSelectedGitLabProjects: (...args: Parameters<typeof EnrollSelectedGitLabProjects>) =>
    mockEnrollSelectedGitLabProjects(...args),
}));

jest.mock('@kilocode/web-shared/lib/uts-bff/web-membership-reconciliation', () => ({
  reconcileWebOrganizationMemberships: (
    ...args: Parameters<typeof ReconcileWebOrganizationMemberships>
  ) => mockReconcileWebOrganizationMemberships(...args),
}));

const GITHUB_USER_TOKEN_SCOPE = 'git-token-service:github-user-authorizations.read';
const GITLAB_CREDENTIALS_READ_SCOPE = 'git-token-service:gitlab.credentials.read';
const WORKSPACE_SCOPE = 'git-token-service:bitbucket.workspace-access-token';
const CODE_REVIEW_SCOPES = [
  'git-token-service:bitbucket.code-review.pull-request',
  'git-token-service:bitbucket.code-review.webhooks.ensure',
  'git-token-service:bitbucket.code-review.webhooks.delete',
];

/** Only the forge under test runs, so each assertion reads one counter set. */
const only = {
  github: { github: 100, bitbucketWorkspace: 0, bitbucketCodeReview: 0, gitlab: 0 },
  bitbucketWorkspace: { github: 0, bitbucketWorkspace: 20, bitbucketCodeReview: 0, gitlab: 0 },
  bitbucketCodeReview: { github: 0, bitbucketWorkspace: 0, bitbucketCodeReview: 20, gitlab: 0 },
  gitlab: { github: 0, bitbucketWorkspace: 0, bitbucketCodeReview: 0, gitlab: 10 },
};

async function insertGithubAuthorization(
  input: {
    connectionGeneration?: string | null;
    revokedAt?: string | null;
  } = {}
) {
  const user = await insertTestUser();
  const [row] = await db
    .insert(user_github_app_tokens)
    .values({
      kilo_user_id: user.id,
      github_app_type: 'standard',
      credential_source: 'github_app',
      github_user_id: randomUUID(),
      github_login: 'octocat',
      access_token_encrypted: 'synthetic-access-envelope',
      access_token_expires_at: '2031-01-01T00:00:00.000Z',
      refresh_token_encrypted: 'synthetic-refresh-envelope',
      refresh_token_expires_at: '2031-01-01T00:00:00.000Z',
      connection_generation: input.connectionGeneration ?? null,
      revoked_at: input.revokedAt ?? null,
    })
    .returning();
  return { user, row };
}

async function insertBitbucketWorkspace(input: {
  organizationId: string;
  createdByUserId: string;
  credentialAuthorizedByUserId?: string;
  metadata?: Record<string, unknown>;
}) {
  const workspaceUuid = randomUUID();
  const [integration] = await db
    .insert(platform_integrations)
    .values({
      owned_by_organization_id: input.organizationId,
      created_by_user_id: input.createdByUserId,
      platform: 'bitbucket',
      integration_type: 'workspace_access_token',
      platform_account_id: workspaceUuid,
      platform_account_login: 'acme',
      repository_access: 'all',
      integration_status: 'active',
      metadata: input.metadata ?? { displayName: 'Acme' },
    })
    .returning({ id: platform_integrations.id });
  if (input.credentialAuthorizedByUserId !== undefined) {
    await db.insert(platform_access_token_credentials).values({
      platform_integration_id: integration.id,
      owned_by_organization_id: input.organizationId,
      platform: 'bitbucket',
      integration_type: 'workspace_access_token',
      token_encrypted: 'synthetic-token-envelope',
      provider_credential_type: 'workspace_access_token',
      authorized_by_user_id: input.credentialAuthorizedByUserId,
    });
  }
  return { integrationId: integration.id, workspaceUuid };
}

async function insertGitlabConfig(input: {
  owner: { type: 'user'; id: string } | { type: 'org'; id: string };
  createdByUserId: string;
  metadata?: Record<string, unknown>;
}) {
  const [config] = await db
    .insert(agent_configs)
    .values({
      owned_by_user_id: input.owner.type === 'user' ? input.owner.id : null,
      owned_by_organization_id: input.owner.type === 'org' ? input.owner.id : null,
      agent_type: 'code_review',
      platform: 'gitlab',
      config: { repository_selection_mode: 'selected', selected_repository_ids: [42] },
      is_enabled: true,
      created_by: input.createdByUserId,
    })
    .returning({ id: agent_configs.id });
  const [integration] = await db
    .insert(platform_integrations)
    .values({
      owned_by_user_id: input.owner.type === 'user' ? input.owner.id : null,
      owned_by_organization_id: input.owner.type === 'org' ? input.owner.id : null,
      created_by_user_id: input.createdByUserId,
      platform: 'gitlab',
      integration_type: 'oauth',
      integration_status: 'active',
      platform_account_id: '98',
      metadata: input.metadata ?? { gitlab_instance_url: 'https://gitlab.example.test' },
    })
    .returning({ id: platform_integrations.id });
  return { configId: config.id, integrationId: integration.id };
}

beforeEach(async () => {
  jest.clearAllMocks();
  await cleanupDbForTest();
  mockGitForgeUtsConnection.mockResolvedValue({
    environment: 'production',
    issuer: 'https://uts.example.test',
    sts: 'https://sts.example.test',
  });
  mockReconcileWebOrganizationMemberships.mockResolvedValue({ pendingOrganizationIds: [] });
  jest.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('runGitForgeGrantsBackfill — GitHub PR Review', () => {
  it('binds a fresh connection generation to the migration grant', async () => {
    const { user, row } = await insertGithubAuthorization();
    const grantId = randomUUID();
    mockMigrateGitForgeGrant.mockResolvedValue({ kind: 'created', grantId });

    const summary = await runGitForgeGrantsBackfill({
      deadlineAt: Number.POSITIVE_INFINITY,
      batchSizes: only.github,
    });

    expect(summary.github).toEqual({ enrolled: 1, deferred: 0, failed: 0, remaining: 0 });
    expect(mockMigrateGitForgeGrant).toHaveBeenCalledWith({
      userId: user.id,
      scopes: [GITHUB_USER_TOKEN_SCOPE],
    });
    const [authorization] = await db
      .select()
      .from(user_github_app_tokens)
      .where(eq(user_github_app_tokens.id, row.id));
    expect(authorization.connection_generation).not.toBeNull();
    const [grant] = await db
      .select()
      .from(user_github_forge_grants)
      .where(eq(user_github_forge_grants.authorization_id, row.id));
    expect(grant).toMatchObject({
      grant_id: grantId,
      connection_generation: authorization.connection_generation,
      environment: 'production',
    });
  });

  it('keeps the generation a connection already carries', async () => {
    const generation = randomUUID();
    const { row } = await insertGithubAuthorization({ connectionGeneration: generation });
    mockMigrateGitForgeGrant.mockResolvedValue({ kind: 'created', grantId: randomUUID() });

    const summary = await runGitForgeGrantsBackfill({
      deadlineAt: Number.POSITIVE_INFINITY,
      batchSizes: only.github,
    });

    expect(summary.github.enrolled).toBe(1);
    const [grant] = await db
      .select()
      .from(user_github_forge_grants)
      .where(eq(user_github_forge_grants.authorization_id, row.id));
    expect(grant.connection_generation).toBe(generation);
  });

  it('counts a refused migration as failed and leaves the row for the next tick', async () => {
    await insertGithubAuthorization();
    mockMigrateGitForgeGrant.mockResolvedValue({ kind: 'denied' });

    const summary = await runGitForgeGrantsBackfill({
      deadlineAt: Number.POSITIVE_INFINITY,
      batchSizes: only.github,
    });

    expect(summary.github).toEqual({ enrolled: 0, deferred: 0, failed: 1, remaining: 1 });
    await expect(db.select().from(user_github_forge_grants)).resolves.toHaveLength(0);
  });

  it('skips a revoked authorization', async () => {
    await insertGithubAuthorization({ revokedAt: '2026-01-01T00:00:00.000Z' });

    const summary = await runGitForgeGrantsBackfill({
      deadlineAt: Number.POSITIVE_INFINITY,
      batchSizes: only.github,
    });

    expect(summary.github).toEqual({ enrolled: 0, deferred: 0, failed: 0, remaining: 0 });
    expect(mockMigrateGitForgeGrant).not.toHaveBeenCalled();
  });
});

describe('runGitForgeGrantsBackfill — Bitbucket Workspace', () => {
  it('binds the migration grant in the integration metadata', async () => {
    const user = await insertTestUser();
    const organization = await createTestOrganization('Backfill Workspace', user.id, 0);
    const { integrationId } = await insertBitbucketWorkspace({
      organizationId: organization.id,
      createdByUserId: user.id,
    });
    const grantId = randomUUID();
    mockMigrateGitForgeGrant.mockResolvedValue({ kind: 'created', grantId });

    const summary = await runGitForgeGrantsBackfill({
      deadlineAt: Number.POSITIVE_INFINITY,
      batchSizes: only.bitbucketWorkspace,
    });

    expect(summary.bitbucketWorkspace).toEqual({
      enrolled: 1,
      deferred: 0,
      failed: 0,
      remaining: 0,
    });
    expect(mockMigrateGitForgeGrant).toHaveBeenCalledWith({
      userId: user.id,
      scopes: [WORKSPACE_SCOPE],
      org: organization.id,
    });
    const [integration] = await db
      .select({ metadata: platform_integrations.metadata })
      .from(platform_integrations)
      .where(eq(platform_integrations.id, integrationId));
    expect(integration.metadata).toMatchObject({
      displayName: 'Acme',
      workflowGrantId: grantId,
      workflowGrantSubjectId: user.id,
    });
  });

  it('prefers the credential consent subject over the integration creator', async () => {
    const creator = await insertTestUser();
    const consenter = await insertTestUser();
    const organization = await createTestOrganization('Backfill Consent', creator.id, 0);
    await db.insert(organization_memberships).values({
      organization_id: organization.id,
      kilo_user_id: consenter.id,
      role: 'member',
    });
    const { integrationId } = await insertBitbucketWorkspace({
      organizationId: organization.id,
      createdByUserId: creator.id,
      credentialAuthorizedByUserId: consenter.id,
    });
    mockMigrateGitForgeGrant.mockResolvedValue({ kind: 'created', grantId: randomUUID() });

    await runGitForgeGrantsBackfill({
      deadlineAt: Number.POSITIVE_INFINITY,
      batchSizes: only.bitbucketWorkspace,
    });

    expect(mockMigrateGitForgeGrant).toHaveBeenCalledWith(
      expect.objectContaining({ userId: consenter.id, org: organization.id })
    );
    const [integration] = await db
      .select({ metadata: platform_integrations.metadata })
      .from(platform_integrations)
      .where(eq(platform_integrations.id, integrationId));
    expect(integration.metadata).toMatchObject({ workflowGrantSubjectId: consenter.id });
  });

  it('defers the row while the subject’s membership is pending', async () => {
    const user = await insertTestUser();
    const organization = await createTestOrganization('Backfill Pending', user.id, 0);
    await insertBitbucketWorkspace({
      organizationId: organization.id,
      createdByUserId: user.id,
    });
    mockReconcileWebOrganizationMemberships.mockResolvedValue({
      pendingOrganizationIds: [organization.id],
    });

    const summary = await runGitForgeGrantsBackfill({
      deadlineAt: Number.POSITIVE_INFINITY,
      batchSizes: only.bitbucketWorkspace,
    });

    expect(summary.bitbucketWorkspace).toEqual({
      enrolled: 0,
      deferred: 1,
      failed: 0,
      remaining: 1,
    });
    expect(mockMigrateGitForgeGrant).not.toHaveBeenCalled();
  });

  it('defers a connection whose recorded identities are not active members', async () => {
    const owner = await insertTestUser();
    const outsider = await insertTestUser();
    const organization = await createTestOrganization('Backfill Outsider', owner.id, 0);
    await insertBitbucketWorkspace({
      organizationId: organization.id,
      createdByUserId: outsider.id,
    });

    const summary = await runGitForgeGrantsBackfill({
      deadlineAt: Number.POSITIVE_INFINITY,
      batchSizes: only.bitbucketWorkspace,
    });

    expect(summary.bitbucketWorkspace).toEqual({
      enrolled: 0,
      deferred: 1,
      failed: 0,
      remaining: 1,
    });
  });

  it('leaves an already-bound connection alone', async () => {
    const user = await insertTestUser();
    const organization = await createTestOrganization('Backfill Bound', user.id, 0);
    await insertBitbucketWorkspace({
      organizationId: organization.id,
      createdByUserId: user.id,
      metadata: {
        displayName: 'Acme',
        workflowGrantId: randomUUID(),
        workflowGrantSubjectId: user.id,
      },
    });

    const summary = await runGitForgeGrantsBackfill({
      deadlineAt: Number.POSITIVE_INFINITY,
      batchSizes: only.bitbucketWorkspace,
    });

    expect(summary.bitbucketWorkspace).toEqual({
      enrolled: 0,
      deferred: 0,
      failed: 0,
      remaining: 0,
    });
    expect(mockMigrateGitForgeGrant).not.toHaveBeenCalled();
  });
});

describe('runGitForgeGrantsBackfill — Bitbucket Code Reviewer', () => {
  async function codeReviewerFixture() {
    const user = await insertTestUser();
    const organization = await createTestOrganization('Backfill Reviewer', user.id, 0);
    const { integrationId, workspaceUuid } = await insertBitbucketWorkspace({
      organizationId: organization.id,
      createdByUserId: user.id,
    });
    const [config] = await db
      .insert(agent_configs)
      .values({
        owned_by_organization_id: organization.id,
        agent_type: 'code_review',
        platform: 'bitbucket',
        config: {},
        is_enabled: true,
        created_by: user.id,
      })
      .returning({ id: agent_configs.id });
    return { user, organization, integrationId, workspaceUuid, configId: config.id };
  }

  it('inserts the organization grant for the live workspace integration', async () => {
    const { user, organization, integrationId, workspaceUuid } = await codeReviewerFixture();
    const grantId = randomUUID();
    mockMigrateGitForgeGrant.mockResolvedValue({ kind: 'created', grantId });

    const summary = await runGitForgeGrantsBackfill({
      deadlineAt: Number.POSITIVE_INFINITY,
      batchSizes: only.bitbucketCodeReview,
    });

    expect(summary.bitbucketCodeReview).toEqual({
      enrolled: 1,
      deferred: 0,
      failed: 0,
      remaining: 0,
    });
    expect(mockMigrateGitForgeGrant).toHaveBeenCalledWith({
      userId: user.id,
      scopes: CODE_REVIEW_SCOPES,
      org: organization.id,
    });
    const [grant] = await db.select().from(bitbucket_code_review_grants);
    expect(grant).toMatchObject({
      grant_id: grantId,
      organization_id: organization.id,
      platform_integration_id: integrationId,
      workspace_uuid: workspaceUuid,
      kilo_user_id: user.id,
    });
  });

  it('leaves a workspace that already holds a grant row alone', async () => {
    const { user, organization, integrationId, workspaceUuid } = await codeReviewerFixture();
    await db.insert(bitbucket_code_review_grants).values({
      grant_id: randomUUID(),
      organization_id: organization.id,
      platform_integration_id: integrationId,
      workspace_uuid: workspaceUuid,
      kilo_user_id: user.id,
    });

    const summary = await runGitForgeGrantsBackfill({
      deadlineAt: Number.POSITIVE_INFINITY,
      batchSizes: only.bitbucketCodeReview,
    });

    expect(summary.bitbucketCodeReview).toEqual({
      enrolled: 0,
      deferred: 0,
      failed: 0,
      remaining: 0,
    });
    expect(mockMigrateGitForgeGrant).not.toHaveBeenCalled();
  });
});

describe('runGitForgeGrantsBackfill — GitLab Code Reviewer', () => {
  it('enrols a personal config through the migration mint', async () => {
    const user = await insertTestUser();
    const { integrationId } = await insertGitlabConfig({
      owner: { type: 'user', id: user.id },
      createdByUserId: user.id,
    });
    const grantId = randomUUID();
    mockMigrateGitForgeGrant.mockResolvedValue({ kind: 'created', grantId });
    mockEnrollSelectedGitLabProjects.mockImplementation(
      async (_owner, _userId, _onCommit, _expected, createGrant) => {
        await createGrant?.({ scopes: [GITLAB_CREDENTIALS_READ_SCOPE] });
        // A real enrolment writes the readable binding on the integration it enrolled.
        await db
          .update(platform_integrations)
          .set({ metadata: { uts_forge_grant: { grant_id: grantId } } })
          .where(eq(platform_integrations.id, integrationId));
      }
    );

    const summary = await runGitForgeGrantsBackfill({
      deadlineAt: Number.POSITIVE_INFINITY,
      batchSizes: only.gitlab,
    });

    expect(summary.gitlab).toEqual({ enrolled: 1, deferred: 0, failed: 0, remaining: 0 });
    expect(mockEnrollSelectedGitLabProjects).toHaveBeenCalledWith(
      { type: 'user', id: user.id },
      user.id,
      undefined,
      undefined,
      expect.any(Function)
    );
    expect(mockMigrateGitForgeGrant).toHaveBeenCalledWith({
      userId: user.id,
      scopes: [GITLAB_CREDENTIALS_READ_SCOPE],
    });
  });

  it('reconciles an organization subject before enrolling', async () => {
    const owner = await insertTestUser();
    const organization = await createTestOrganization('Backfill GitLab', owner.id, 0);
    await insertGitlabConfig({
      owner: { type: 'org', id: organization.id },
      createdByUserId: owner.id,
    });
    mockMigrateGitForgeGrant.mockResolvedValue({ kind: 'created', grantId: randomUUID() });
    mockEnrollSelectedGitLabProjects.mockImplementation(
      async (_owner, _userId, _onCommit, _expected, createGrant) => {
        await createGrant?.({ scopes: [GITLAB_CREDENTIALS_READ_SCOPE], org: organization.id });
      }
    );

    const summary = await runGitForgeGrantsBackfill({
      deadlineAt: Number.POSITIVE_INFINITY,
      batchSizes: only.gitlab,
    });

    expect(mockReconcileWebOrganizationMemberships).toHaveBeenCalledWith(owner.id, [
      organization.id,
    ]);
    expect(mockMigrateGitForgeGrant).toHaveBeenCalledWith({
      userId: owner.id,
      scopes: [GITLAB_CREDENTIALS_READ_SCOPE],
      org: organization.id,
    });
    expect(summary.gitlab.enrolled).toBe(1);
  });

  it('keeps enrolling other customers when one enrolment throws', async () => {
    const first = await insertTestUser();
    const second = await insertTestUser();
    await insertGitlabConfig({ owner: { type: 'user', id: first.id }, createdByUserId: first.id });
    await insertGitlabConfig({
      owner: { type: 'user', id: second.id },
      createdByUserId: second.id,
    });
    mockMigrateGitForgeGrant.mockResolvedValue({ kind: 'created', grantId: randomUUID() });
    mockEnrollSelectedGitLabProjects.mockImplementation(async owner => {
      if (owner.type === 'user' && owner.id === first.id) {
        throw new Error('synthetic enrolment failure');
      }
      return undefined;
    });

    const summary = await runGitForgeGrantsBackfill({
      deadlineAt: Number.POSITIVE_INFINITY,
      batchSizes: only.gitlab,
    });

    expect(summary.gitlab.failed).toBe(1);
    expect(summary.gitlab.enrolled + summary.gitlab.deferred).toBe(1);
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining('"event":"git_forge_backfill.error"')
    );
  });
});

describe('runGitForgeGrantsBackfill — deadline', () => {
  it('starts no item once the deadline has passed', async () => {
    await insertGithubAuthorization();

    const summary = await runGitForgeGrantsBackfill({
      deadlineAt: 0,
      batchSizes: only.github,
    });

    expect(summary.github).toEqual({ enrolled: 0, deferred: 1, failed: 0, remaining: 1 });
    expect(mockMigrateGitForgeGrant).not.toHaveBeenCalled();
  });
});
