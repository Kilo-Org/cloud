import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import {
  agent_configs,
  bitbucket_code_review_grants,
  organization_memberships,
  platform_access_token_credentials,
  platform_integrations,
  platform_oauth_credentials,
  user_github_app_tokens,
  user_github_forge_grants,
} from '@kilocode/db/schema';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import type { OrganizationRole } from '@kilocode/web-shared/lib/organizations/organization-types';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import type {
  migrateGitForgeGrant as MigrateGitForgeGrant,
  revokeMigratedGitForgeGrant as RevokeMigratedGitForgeGrant,
} from '@/lib/integrations/platforms/git-forge-grants';
import type { enrollSelectedGitLabProjects as EnrollSelectedGitLabProjects } from '@/lib/integrations/gitlab-service';
import {
  runGitForgeGrantsBackfill,
  type GitForgeAbandonedGrantEntry,
  type GitForgeAbandonedGrantStore,
  type GitForgeBackfillCursor,
  type GitForgeBackfillDependencies,
  type GitForgeBackfillPlatform,
} from './git-forge-grants';

const mockMigrateGitForgeGrant = jest.fn<
  ReturnType<typeof MigrateGitForgeGrant>,
  Parameters<typeof MigrateGitForgeGrant>
>();
const mockRevokeMigratedGitForgeGrant = jest.fn<
  ReturnType<typeof RevokeMigratedGitForgeGrant>,
  Parameters<typeof RevokeMigratedGitForgeGrant>
>();
const mockEnrollSelectedGitLabProjects = jest.fn<
  ReturnType<typeof EnrollSelectedGitLabProjects>,
  Parameters<typeof EnrollSelectedGitLabProjects>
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
  revokeMigratedGitForgeGrant: (...args: Parameters<typeof RevokeMigratedGitForgeGrant>) =>
    mockRevokeMigratedGitForgeGrant(...args),
  gitForgeUtsConnection: () => mockGitForgeUtsConnection(),
}));

jest.mock('@/lib/integrations/gitlab-service', () => ({
  enrollSelectedGitLabProjects: (...args: Parameters<typeof EnrollSelectedGitLabProjects>) =>
    mockEnrollSelectedGitLabProjects(...args),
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

/** A cursor store and a lock a test tick would have: each tick runs and the cursor persists. */
function testDependencies(): GitForgeBackfillDependencies {
  const cursors = new Map<GitForgeBackfillPlatform, GitForgeBackfillCursor | null>();
  return {
    cursorStore: {
      read: async platform => cursors.get(platform) ?? null,
      write: async (platform, cursor) => {
        cursors.set(platform, cursor);
      },
    },
    acquireLock: async () => ({ release: async () => {} }),
  };
}

/** An injectable orphan queue, so a test never reaches Redis. */
function testAbandonedGrantStore() {
  const entries = new Map<string, GitForgeAbandonedGrantEntry>();
  const store: GitForgeAbandonedGrantStore = {
    list: async () => [...entries.values()],
    record: async entry => {
      entries.set(entry.idempotencyKey, entry);
    },
    remove: async idempotencyKey => {
      entries.delete(idempotencyKey);
    },
  };
  return { store, entries };
}

async function insertGithubAuthorization(
  input: {
    connectionGeneration?: string | null;
    revokedAt?: string | null;
    createdAt?: string;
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
      ...(input.createdAt === undefined ? {} : { created_at: input.createdAt }),
    })
    .returning();
  return { user, row };
}

async function insertBitbucketWorkspace(input: {
  organizationId: string;
  createdByUserId: string;
  credentialAuthorizedByUserId?: string;
  metadata?: Record<string, unknown>;
  createdAt?: string;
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
      ...(input.createdAt === undefined ? {} : { created_at: input.createdAt }),
    })
    .returning({
      id: platform_integrations.id,
      createdAt: platform_integrations.created_at,
    });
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
  return {
    integrationId: integration.id,
    workspaceUuid,
    createdAt: integration.createdAt,
  };
}

async function addMember(organizationId: string, kiloUserId: string, role: OrganizationRole) {
  await db.insert(organization_memberships).values({
    organization_id: organizationId,
    kilo_user_id: kiloUserId,
    role,
  });
}

async function insertGitlabConfig(input: {
  owner: { type: 'user'; id: string } | { type: 'org'; id: string };
  createdByUserId: string;
  integrationType?: 'oauth' | 'pat';
  metadata?: Record<string, unknown>;
  createdAt?: string;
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
      ...(input.createdAt === undefined ? {} : { created_at: input.createdAt }),
    })
    .returning({ id: agent_configs.id });
  const [integration] = await db
    .insert(platform_integrations)
    .values({
      owned_by_user_id: input.owner.type === 'user' ? input.owner.id : null,
      owned_by_organization_id: input.owner.type === 'org' ? input.owner.id : null,
      created_by_user_id: input.createdByUserId,
      platform: 'gitlab',
      integration_type: input.integrationType ?? 'oauth',
      integration_status: 'active',
      platform_account_id: '98',
      metadata: input.metadata ?? { gitlab_instance_url: 'https://gitlab.example.test' },
      ...(input.createdAt === undefined ? {} : { created_at: input.createdAt }),
    })
    .returning({
      id: platform_integrations.id,
      createdAt: platform_integrations.created_at,
    });
  let oauthCredentialId: string | null = null;
  if ((input.integrationType ?? 'oauth') !== 'pat') {
    const [oauth] = await db
      .insert(platform_oauth_credentials)
      .values({
        platform_integration_id: integration.id,
        provider_subject_id: '98',
        provider_subject_login: 'octocat',
        access_token_encrypted: 'synthetic-oauth-envelope',
        credential_version: 1,
      })
      .returning({ id: platform_oauth_credentials.id });
    oauthCredentialId = oauth.id;
  }
  return {
    configId: config.id,
    integrationId: integration.id,
    integrationCreatedAt: integration.createdAt,
    oauthCredentialId,
  };
}

async function insertGitlabPatCredential(
  integrationId: string,
  authorizedByUserId: string
): Promise<void> {
  await db.insert(platform_access_token_credentials).values({
    platform_integration_id: integrationId,
    token_encrypted: 'synthetic-pat-envelope',
    provider_credential_type: 'personal_access_token',
    provider_resource_id: null,
    authorized_by_user_id: authorizedByUserId,
  });
}

beforeEach(async () => {
  jest.clearAllMocks();
  await cleanupDbForTest();
  mockGitForgeUtsConnection.mockResolvedValue({
    environment: 'production',
    issuer: 'https://uts.example.test',
    sts: 'https://sts.example.test',
  });
  mockRevokeMigratedGitForgeGrant.mockResolvedValue({ kind: 'revoked' });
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
      dependencies: testDependencies(),
    });

    expect(summary.github).toEqual({ enrolled: 1, deferred: 0, failed: 0, remaining: 0 });
    expect(mockMigrateGitForgeGrant).toHaveBeenCalledWith({
      userId: user.id,
      scopes: [GITHUB_USER_TOKEN_SCOPE],
      authorizedAt: new Date(row.created_at).toISOString(),
      idempotencyKey: `github:${row.id}:v${row.credential_version}`,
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
      dependencies: testDependencies(),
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
      dependencies: testDependencies(),
    });

    expect(summary.github).toEqual({ enrolled: 0, deferred: 0, failed: 1, remaining: 1 });
    await expect(db.select().from(user_github_forge_grants)).resolves.toHaveLength(0);
  });

  it('defers a revoked subject and advances past it', async () => {
    await insertGithubAuthorization();
    mockMigrateGitForgeGrant.mockResolvedValue({ kind: 'subject_revoked' });

    const summary = await runGitForgeGrantsBackfill({
      deadlineAt: Number.POSITIVE_INFINITY,
      batchSizes: only.github,
      dependencies: testDependencies(),
    });

    expect(summary.github).toEqual({ enrolled: 0, deferred: 1, failed: 0, remaining: 1 });
  });

  it('revokes the minted grant when the connection loses the binding race', async () => {
    const { user, row } = await insertGithubAuthorization();
    const grantId = randomUUID();
    mockMigrateGitForgeGrant.mockImplementation(async () => {
      // A concurrent revoke removes the connection after the mint and before the commit.
      await db.delete(user_github_app_tokens).where(eq(user_github_app_tokens.id, row.id));
      return { kind: 'created', grantId };
    });

    const summary = await runGitForgeGrantsBackfill({
      deadlineAt: Number.POSITIVE_INFINITY,
      batchSizes: only.github,
      dependencies: testDependencies(),
    });

    expect(summary.github.deferred).toBe(1);
    expect(mockRevokeMigratedGitForgeGrant).toHaveBeenCalledWith({
      grantId,
      userId: user.id,
    });
    await expect(db.select().from(user_github_forge_grants)).resolves.toHaveLength(0);
  });

  it('skips a revoked authorization', async () => {
    await insertGithubAuthorization({ revokedAt: '2026-01-01T00:00:00.000Z' });

    const summary = await runGitForgeGrantsBackfill({
      deadlineAt: Number.POSITIVE_INFINITY,
      batchSizes: only.github,
      dependencies: testDependencies(),
    });

    expect(summary.github).toEqual({ enrolled: 0, deferred: 0, failed: 0, remaining: 0 });
    expect(mockMigrateGitForgeGrant).not.toHaveBeenCalled();
  });
});

describe('runGitForgeGrantsBackfill — Bitbucket Workspace', () => {
  it('binds the migration grant in the integration metadata', async () => {
    const user = await insertTestUser();
    const organization = await createTestOrganization('Backfill Workspace', user.id, 0);
    const { integrationId, createdAt } = await insertBitbucketWorkspace({
      organizationId: organization.id,
      createdByUserId: user.id,
    });
    const grantId = randomUUID();
    mockMigrateGitForgeGrant.mockResolvedValue({ kind: 'created', grantId });

    const summary = await runGitForgeGrantsBackfill({
      deadlineAt: Number.POSITIVE_INFINITY,
      batchSizes: only.bitbucketWorkspace,
      dependencies: testDependencies(),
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
      authorizedAt: new Date(createdAt).toISOString(),
      idempotencyKey: `bitbucket-workspace:${integrationId}:integration`,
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
    await addMember(organization.id, consenter.id, 'member');
    const { integrationId } = await insertBitbucketWorkspace({
      organizationId: organization.id,
      createdByUserId: creator.id,
      credentialAuthorizedByUserId: consenter.id,
    });
    mockMigrateGitForgeGrant.mockResolvedValue({ kind: 'created', grantId: randomUUID() });

    await runGitForgeGrantsBackfill({
      deadlineAt: Number.POSITIVE_INFINITY,
      batchSizes: only.bitbucketWorkspace,
      dependencies: testDependencies(),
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
      dependencies: testDependencies(),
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
      dependencies: testDependencies(),
    });

    expect(summary.bitbucketWorkspace).toEqual({
      enrolled: 0,
      deferred: 0,
      failed: 0,
      remaining: 0,
    });
    expect(mockMigrateGitForgeGrant).not.toHaveBeenCalled();
  });

  it('advances the cursor past an un-enrollable row so the next tick enrols the next one', async () => {
    const outsider = await insertTestUser();
    const firstOwner = await insertTestUser();
    const secondOwner = await insertTestUser();
    const firstOrganization = await createTestOrganization('Backfill First', firstOwner.id, 0);
    const secondOrganization = await createTestOrganization('Backfill Second', secondOwner.id, 0);
    await insertBitbucketWorkspace({
      organizationId: firstOrganization.id,
      createdByUserId: outsider.id,
      createdAt: '2026-01-01T00:00:00.000Z',
    });
    const second = await insertBitbucketWorkspace({
      organizationId: secondOrganization.id,
      createdByUserId: secondOwner.id,
      createdAt: '2026-01-02T00:00:00.000Z',
    });
    const grantId = randomUUID();
    mockMigrateGitForgeGrant.mockResolvedValue({ kind: 'created', grantId });
    const dependencies = testDependencies();
    const batchSizes = { github: 0, bitbucketWorkspace: 1, bitbucketCodeReview: 0, gitlab: 0 };

    const firstTick = await runGitForgeGrantsBackfill({
      deadlineAt: Number.POSITIVE_INFINITY,
      batchSizes,
      dependencies,
    });
    expect(firstTick.bitbucketWorkspace).toEqual({
      enrolled: 0,
      deferred: 1,
      failed: 0,
      remaining: 2,
    });
    expect(mockMigrateGitForgeGrant).not.toHaveBeenCalled();

    const secondTick = await runGitForgeGrantsBackfill({
      deadlineAt: Number.POSITIVE_INFINITY,
      batchSizes,
      dependencies,
    });
    expect(secondTick.bitbucketWorkspace).toEqual({
      enrolled: 1,
      deferred: 0,
      failed: 0,
      remaining: 1,
    });
    expect(mockMigrateGitForgeGrant).toHaveBeenCalledWith(
      expect.objectContaining({ userId: secondOwner.id, org: secondOrganization.id })
    );
    const [integration] = await db
      .select({ metadata: platform_integrations.metadata })
      .from(platform_integrations)
      .where(eq(platform_integrations.id, second.integrationId));
    expect(integration.metadata).toMatchObject({ workflowGrantId: grantId });
  });
});

describe('runGitForgeGrantsBackfill — Bitbucket Code Reviewer', () => {
  async function codeReviewerFixture() {
    const owner = await insertTestUser();
    const organization = await createTestOrganization('Backfill Reviewer', owner.id, 0);
    const { integrationId, workspaceUuid } = await insertBitbucketWorkspace({
      organizationId: organization.id,
      createdByUserId: owner.id,
    });
    const [config] = await db
      .insert(agent_configs)
      .values({
        owned_by_organization_id: organization.id,
        agent_type: 'code_review',
        platform: 'bitbucket',
        config: {},
        is_enabled: true,
        created_by: owner.id,
      })
      .returning({ id: agent_configs.id });
    return {
      user: owner,
      organization,
      integrationId,
      workspaceUuid,
      configId: config.id,
    };
  }

  it('inserts the organization grant for the live workspace integration', async () => {
    const { user, organization, integrationId, workspaceUuid, configId } =
      await codeReviewerFixture();
    const grantId = randomUUID();
    mockMigrateGitForgeGrant.mockResolvedValue({ kind: 'created', grantId });

    const summary = await runGitForgeGrantsBackfill({
      deadlineAt: Number.POSITIVE_INFINITY,
      batchSizes: only.bitbucketCodeReview,
      dependencies: testDependencies(),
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
      authorizedAt: expect.any(String),
      idempotencyKey: `bitbucket-code-review:${configId}:${integrationId}`,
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
      dependencies: testDependencies(),
    });

    expect(summary.bitbucketCodeReview).toEqual({
      enrolled: 0,
      deferred: 0,
      failed: 0,
      remaining: 0,
    });
    expect(mockMigrateGitForgeGrant).not.toHaveBeenCalled();
  });

  it('selects the config author when the workspace connector is only a member', async () => {
    const owner = await insertTestUser();
    const member = await insertTestUser();
    const organization = await createTestOrganization('Backfill Roles', owner.id, 0);
    await addMember(organization.id, member.id, 'member');
    const { integrationId } = await insertBitbucketWorkspace({
      organizationId: organization.id,
      createdByUserId: member.id,
    });
    await db.insert(agent_configs).values({
      owned_by_organization_id: organization.id,
      agent_type: 'code_review',
      platform: 'bitbucket',
      config: {},
      is_enabled: true,
      created_by: owner.id,
    });
    mockMigrateGitForgeGrant.mockResolvedValue({ kind: 'created', grantId: randomUUID() });

    const summary = await runGitForgeGrantsBackfill({
      deadlineAt: Number.POSITIVE_INFINITY,
      batchSizes: only.bitbucketCodeReview,
      dependencies: testDependencies(),
    });

    expect(mockMigrateGitForgeGrant).toHaveBeenCalledWith(
      expect.objectContaining({ userId: owner.id, org: organization.id })
    );
    expect(summary.bitbucketCodeReview.enrolled).toBe(1);
    const [grant] = await db.select().from(bitbucket_code_review_grants);
    expect(grant).toMatchObject({ kilo_user_id: owner.id, platform_integration_id: integrationId });
  });

  it('defers an organization whose identities are only plain members', async () => {
    const owner = await insertTestUser();
    const member = await insertTestUser();
    const otherMember = await insertTestUser();
    const organization = await createTestOrganization('Backfill Members', owner.id, 0);
    await addMember(organization.id, member.id, 'member');
    await addMember(organization.id, otherMember.id, 'member');
    await insertBitbucketWorkspace({
      organizationId: organization.id,
      createdByUserId: member.id,
    });
    await db.insert(agent_configs).values({
      owned_by_organization_id: organization.id,
      agent_type: 'code_review',
      platform: 'bitbucket',
      config: {},
      is_enabled: true,
      created_by: otherMember.id,
    });

    const summary = await runGitForgeGrantsBackfill({
      deadlineAt: Number.POSITIVE_INFINITY,
      batchSizes: only.bitbucketCodeReview,
      dependencies: testDependencies(),
    });

    expect(mockMigrateGitForgeGrant).not.toHaveBeenCalled();
    expect(summary.bitbucketCodeReview).toEqual({
      enrolled: 0,
      deferred: 1,
      failed: 0,
      remaining: 1,
    });
  });

  it('aborts the insert and revokes the minted grant when the config is disabled mid-mint', async () => {
    const { user, configId } = await codeReviewerFixture();
    const grantId = randomUUID();
    mockMigrateGitForgeGrant.mockImplementation(async () => {
      await db
        .update(agent_configs)
        .set({ is_enabled: false })
        .where(eq(agent_configs.id, configId));
      return { kind: 'created', grantId };
    });

    const summary = await runGitForgeGrantsBackfill({
      deadlineAt: Number.POSITIVE_INFINITY,
      batchSizes: only.bitbucketCodeReview,
      dependencies: testDependencies(),
    });

    expect(summary.bitbucketCodeReview.deferred).toBe(1);
    expect(mockRevokeMigratedGitForgeGrant).toHaveBeenCalledWith({
      grantId,
      userId: user.id,
    });
    await expect(db.select().from(bitbucket_code_review_grants)).resolves.toHaveLength(0);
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
        return 'enrolled';
      }
    );

    const summary = await runGitForgeGrantsBackfill({
      deadlineAt: Number.POSITIVE_INFINITY,
      batchSizes: only.gitlab,
      dependencies: testDependencies(),
    });

    expect(summary.gitlab).toEqual({ enrolled: 1, deferred: 0, failed: 0, remaining: 0 });
    expect(mockEnrollSelectedGitLabProjects).toHaveBeenCalledWith(
      { type: 'user', id: user.id },
      user.id,
      undefined,
      undefined,
      expect.any(Function),
      expect.objectContaining({
        expectedConnection: expect.objectContaining({
          integrationId,
          credentialTable: 'oauth',
          allowTombstone: false,
        }),
        throwOnEnrollmentFailure: false,
        onAbandonedGrant: expect.any(Function),
      })
    );
    expect(mockMigrateGitForgeGrant).toHaveBeenCalledWith({
      userId: user.id,
      scopes: [GITLAB_CREDENTIALS_READ_SCOPE],
      authorizedAt: expect.any(String),
      idempotencyKey: expect.stringMatching(/^gitlab:/),
    });
  });

  it('enrols an organization subject through the migration mint', async () => {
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
        return 'enrolled';
      }
    );

    const summary = await runGitForgeGrantsBackfill({
      deadlineAt: Number.POSITIVE_INFINITY,
      batchSizes: only.gitlab,
      dependencies: testDependencies(),
    });

    expect(mockMigrateGitForgeGrant).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: owner.id,
        scopes: [GITLAB_CREDENTIALS_READ_SCOPE],
        org: organization.id,
      })
    );
    expect(summary.gitlab.enrolled).toBe(1);
  });

  it('prefers the active PAT author over the original OAuth connector', async () => {
    const creator = await insertTestUser();
    const activeMember = await insertTestUser();
    const organization = await createTestOrganization('Backfill PAT', creator.id, 0);
    await addMember(organization.id, activeMember.id, 'member');
    // The original connector left the organization after the active member reconnected it.
    await db
      .delete(organization_memberships)
      .where(eq(organization_memberships.kilo_user_id, creator.id));
    const { integrationId } = await insertGitlabConfig({
      owner: { type: 'org', id: organization.id },
      createdByUserId: creator.id,
      integrationType: 'pat',
    });
    await insertGitlabPatCredential(integrationId, activeMember.id);
    mockMigrateGitForgeGrant.mockResolvedValue({ kind: 'created', grantId: randomUUID() });
    mockEnrollSelectedGitLabProjects.mockImplementation(
      async (_owner, _userId, _onCommit, _expected, createGrant) => {
        await createGrant?.({ scopes: [GITLAB_CREDENTIALS_READ_SCOPE], org: organization.id });
        return 'enrolled';
      }
    );

    const summary = await runGitForgeGrantsBackfill({
      deadlineAt: Number.POSITIVE_INFINITY,
      batchSizes: only.gitlab,
      dependencies: testDependencies(),
    });

    // The creator left the organization; the member who reconnected the PAT holds the consent.
    expect(mockMigrateGitForgeGrant).toHaveBeenCalledWith(
      expect.objectContaining({ userId: activeMember.id, org: organization.id })
    );
    expect(summary.gitlab.enrolled).toBe(1);
  });

  it('passes the run deadline and repair fences into enrolment', async () => {
    const user = await insertTestUser();
    await insertGitlabConfig({
      owner: { type: 'user', id: user.id },
      createdByUserId: user.id,
    });
    mockEnrollSelectedGitLabProjects.mockResolvedValue('not_eligible');

    await runGitForgeGrantsBackfill({
      deadlineAt: Date.now() + 60_000,
      batchSizes: only.gitlab,
      dependencies: testDependencies(),
    });

    expect(mockEnrollSelectedGitLabProjects).toHaveBeenCalledWith(
      { type: 'user', id: user.id },
      user.id,
      undefined,
      undefined,
      expect.any(Function),
      expect.objectContaining({
        expectedConnection: expect.objectContaining({ allowTombstone: false }),
        signal: expect.any(AbortSignal),
        throwOnEnrollmentFailure: false,
        onAbandonedGrant: expect.any(Function),
      })
    );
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
      return 'not_eligible';
    });

    const summary = await runGitForgeGrantsBackfill({
      deadlineAt: Number.POSITIVE_INFINITY,
      batchSizes: only.gitlab,
      dependencies: testDependencies(),
    });

    expect(summary.gitlab.failed).toBe(1);
    expect(summary.gitlab.enrolled + summary.gitlab.deferred).toBe(1);
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining('"event":"git_forge_backfill.error"')
    );
  });
});

describe('runGitForgeGrantsBackfill — hardening', () => {
  it('replays the same immutable authorization time for a pre-reset row that deferred', async () => {
    const createdAt = '2026-02-03T04:05:06.000Z';
    const { user, row } = await insertGithubAuthorization({ createdAt });
    const dependencies = testDependencies();
    mockMigrateGitForgeGrant.mockResolvedValue({ kind: 'subject_revoked' });

    const firstTick = await runGitForgeGrantsBackfill({
      deadlineAt: Number.POSITIVE_INFINITY,
      batchSizes: only.github,
      dependencies,
    });

    expect(firstTick.github.deferred).toBe(1);
    expect(mockMigrateGitForgeGrant).toHaveBeenNthCalledWith(1, {
      userId: user.id,
      scopes: [GITHUB_USER_TOKEN_SCOPE],
      authorizedAt: new Date(createdAt).toISOString(),
      idempotencyKey: `github:${row.id}:v1`,
    });
    const [afterFirst] = await db
      .select()
      .from(user_github_app_tokens)
      .where(eq(user_github_app_tokens.id, row.id));
    // A refused migration must not touch the row: the generation and timestamps are its own.
    expect(afterFirst.connection_generation).toBeNull();
    expect(afterFirst.created_at).toBe(row.created_at);
    expect(afterFirst.updated_at).toBe(row.updated_at);

    mockMigrateGitForgeGrant.mockResolvedValue({ kind: 'created', grantId: randomUUID() });
    const secondTick = await runGitForgeGrantsBackfill({
      deadlineAt: Number.POSITIVE_INFINITY,
      batchSizes: only.github,
      dependencies,
    });

    expect(secondTick.github.enrolled).toBe(1);
    // The exact same immutable time and key, or the audit would name a different consent.
    expect(mockMigrateGitForgeGrant).toHaveBeenNthCalledWith(2, {
      userId: user.id,
      scopes: [GITHUB_USER_TOKEN_SCOPE],
      authorizedAt: new Date(createdAt).toISOString(),
      idempotencyKey: `github:${row.id}:v1`,
    });
  });

  it('checkpoints only the attempted row when a platform runs out of its slice', async () => {
    const firstOwner = await insertTestUser();
    const secondOwner = await insertTestUser();
    const firstOrganization = await createTestOrganization('Slice First', firstOwner.id, 0);
    const secondOrganization = await createTestOrganization('Slice Second', secondOwner.id, 0);
    const first = await insertBitbucketWorkspace({
      organizationId: firstOrganization.id,
      createdByUserId: firstOwner.id,
      createdAt: '2026-01-01T00:00:00.000Z',
    });
    const second = await insertBitbucketWorkspace({
      organizationId: secondOrganization.id,
      createdByUserId: secondOwner.id,
      createdAt: '2026-01-02T00:00:00.000Z',
    });
    const dependencies = testDependencies();
    const batchSizes = { github: 0, bitbucketWorkspace: 2, bitbucketCodeReview: 0, gitlab: 0 };

    const base = Date.now();
    let now = base;
    const clock = jest.spyOn(Date, 'now').mockImplementation(() => now);
    mockMigrateGitForgeGrant.mockImplementation(async () => {
      // The first row's mint spends the whole slice; the second is never reached.
      now = base + 10_000;
      return { kind: 'created', grantId: randomUUID() };
    });

    const firstTick = await runGitForgeGrantsBackfill({
      deadlineAt: base + 5_000,
      batchSizes,
      dependencies,
    });

    expect(firstTick.bitbucketWorkspace.enrolled).toBe(1);
    expect(firstTick.bitbucketWorkspace.deferred).toBe(1);
    const [firstBound] = await db
      .select({ metadata: platform_integrations.metadata })
      .from(platform_integrations)
      .where(eq(platform_integrations.id, first.integrationId));
    const [secondBound] = await db
      .select({ metadata: platform_integrations.metadata })
      .from(platform_integrations)
      .where(eq(platform_integrations.id, second.integrationId));
    expect(firstBound.metadata).toHaveProperty('workflowGrantId');
    expect(secondBound.metadata).not.toHaveProperty('workflowGrantId');

    clock.mockRestore();
    mockMigrateGitForgeGrant.mockResolvedValue({ kind: 'created', grantId: randomUUID() });
    const secondTick = await runGitForgeGrantsBackfill({
      deadlineAt: Number.POSITIVE_INFINITY,
      batchSizes,
      dependencies,
    });

    // The cursor kept the unattempted row for this tick, which enrols exactly it.
    expect(secondTick.bitbucketWorkspace.enrolled).toBe(1);
    expect(mockMigrateGitForgeGrant).toHaveBeenLastCalledWith(
      expect.objectContaining({ userId: secondOwner.id, org: secondOrganization.id })
    );
    const [secondAfter] = await db
      .select({ metadata: platform_integrations.metadata })
      .from(platform_integrations)
      .where(eq(platform_integrations.id, second.integrationId));
    expect(secondAfter.metadata).toHaveProperty('workflowGrantId');
  });

  it('leaves the other platforms a fair slice when GitHub spends its own', async () => {
    for (let index = 0; index < 5; index += 1) await insertGithubAuthorization();
    const owner = await insertTestUser();
    const organization = await createTestOrganization('Fair Slice', owner.id, 0);
    await insertBitbucketWorkspace({
      organizationId: organization.id,
      createdByUserId: owner.id,
    });

    const base = Date.now();
    let now = base;
    const clock = jest.spyOn(Date, 'now').mockImplementation(() => now);
    mockMigrateGitForgeGrant.mockImplementation(async () => {
      now += 1_000;
      return { kind: 'created', grantId: randomUUID() };
    });

    const summary = await runGitForgeGrantsBackfill({
      deadlineAt: base + 4_000,
      batchSizes: { github: 100, bitbucketWorkspace: 20, bitbucketCodeReview: 0, gitlab: 0 },
      dependencies: testDependencies(),
    });

    clock.mockRestore();
    // GitHub stopped at its quarter; Bitbucket still had budget to enrol.
    expect(summary.github.enrolled).toBe(1);
    expect(summary.bitbucketWorkspace.enrolled).toBe(1);
  });

  it('queues a failed orphan retirement and drains it on the next tick', async () => {
    const { user, row } = await insertGithubAuthorization();
    const { store, entries } = testAbandonedGrantStore();
    const dependencies = { ...testDependencies(), abandonedGrantStore: store };
    const grantId = randomUUID();
    mockMigrateGitForgeGrant.mockImplementation(async () => {
      // A concurrent revoke removes the connection between the mint and the binding write.
      await db.delete(user_github_app_tokens).where(eq(user_github_app_tokens.id, row.id));
      return { kind: 'created', grantId };
    });
    mockRevokeMigratedGitForgeGrant.mockResolvedValue({ kind: 'unavailable' });

    await runGitForgeGrantsBackfill({
      deadlineAt: Number.POSITIVE_INFINITY,
      batchSizes: only.github,
      dependencies,
    });

    expect([...entries.values()]).toEqual([
      expect.objectContaining({ grantId, userId: user.id, platform: 'github' }),
    ]);

    mockRevokeMigratedGitForgeGrant.mockClear();
    mockRevokeMigratedGitForgeGrant.mockResolvedValue({ kind: 'revoked' });
    await runGitForgeGrantsBackfill({
      deadlineAt: Number.POSITIVE_INFINITY,
      batchSizes: only.github,
      dependencies,
    });

    expect(mockRevokeMigratedGitForgeGrant).toHaveBeenCalledWith({ grantId, userId: user.id });
    expect(entries.size).toBe(0);
  });
});

describe('runGitForgeGrantsBackfill — run control', () => {
  it('starts no item once the deadline has passed', async () => {
    await insertGithubAuthorization();

    const summary = await runGitForgeGrantsBackfill({
      deadlineAt: 0,
      batchSizes: only.github,
      dependencies: testDependencies(),
    });

    expect(summary.github).toEqual({ enrolled: 0, deferred: 1, failed: 0, remaining: 1 });
    expect(mockMigrateGitForgeGrant).not.toHaveBeenCalled();
  });

  it('does no work while another tick holds the run lock', async () => {
    await insertGithubAuthorization();

    const summary = await runGitForgeGrantsBackfill({
      deadlineAt: Number.POSITIVE_INFINITY,
      batchSizes: only.github,
      dependencies: {
        ...testDependencies(),
        acquireLock: async () => null,
      },
    });

    expect(summary).toMatchObject({
      locked: true,
      github: expect.objectContaining({ enrolled: 0 }),
    });
    expect(mockMigrateGitForgeGrant).not.toHaveBeenCalled();
  });

  it('reports an orphan retirement that UTS does not confirm without failing the batch', async () => {
    const { row } = await insertGithubAuthorization();
    const { store } = testAbandonedGrantStore();
    mockMigrateGitForgeGrant.mockImplementation(async () => {
      await db.delete(user_github_app_tokens).where(eq(user_github_app_tokens.id, row.id));
      return { kind: 'created', grantId: randomUUID() };
    });
    mockRevokeMigratedGitForgeGrant.mockResolvedValue({ kind: 'unavailable' });

    const summary = await runGitForgeGrantsBackfill({
      deadlineAt: Number.POSITIVE_INFINITY,
      batchSizes: only.github,
      dependencies: { ...testDependencies(), abandonedGrantStore: store },
    });

    expect(summary.github.deferred).toBe(1);
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining('"event":"forge_grant_backfill.orphan_revoke_failed"')
    );
  });
});
