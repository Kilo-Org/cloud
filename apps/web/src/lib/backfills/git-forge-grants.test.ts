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
import { deriveMigratedGitForgeGrantId } from '@kilocode/uts-contracts';
import type { OrganizationRole } from '@kilocode/web-shared/lib/organizations/organization-types';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { readGitLabForgeGrantBinding } from '@kilocode/worker-utils/gitlab-credential';
import { enrollGitLabForgeGrant } from '@/lib/integrations/platforms/gitlab/forge-grant';
import type {
  migrateGitForgeGrant as MigrateGitForgeGrant,
  revokeMigratedGitForgeGrant as RevokeMigratedGitForgeGrant,
} from '@/lib/integrations/platforms/git-forge-grants';
import type { enrollSelectedGitLabProjects as EnrollSelectedGitLabProjects } from '@/lib/integrations/gitlab-service';
import {
  GIT_FORGE_SUBJECT_NOT_FOUND_COOLDOWN_TTL_SECONDS,
  runGitForgeGrantsBackfill,
  type GitForgeBackfillCooldownStore,
  type GitForgeBackfillCursor,
  type GitForgeBackfillDependencies,
  type GitForgeBackfillPlatform,
  type GitForgeMigrationIntent,
  type GitForgeMigrationIntentStore,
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

// The GitLab enrolment runs in this suite through its real module: it only reads `headers()`
// when the caller supplies no mint, which the backfill never does.
jest.mock('next/headers', () => ({ headers: () => Promise.resolve(new Headers()) }));
jest.mock('@/lib/internal-api-auth', () => ({ webStsDeployment: jest.fn() }));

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

/** An injectable `subject_not_found` cooldown, expiring against the real clock like Redis. */
function testCooldownStore(events?: string[]) {
  const entries = new Map<string, number>();
  const records: { key: string; ttlSeconds: number }[] = [];
  const store: GitForgeBackfillCooldownStore = {
    isCoolingDown: async key => {
      const expiresAt = entries.get(key);
      if (expiresAt === undefined) return false;
      if (expiresAt <= Date.now()) {
        entries.delete(key);
        return false;
      }
      return true;
    },
    record: async (key, ttlSeconds) => {
      events?.push('cooldown');
      records.push({ key, ttlSeconds });
      entries.set(key, Date.now() + ttlSeconds * 1000);
    },
  };
  return { store, entries, records };
}

/** A cursor store, a reconciliation cursor, an intent queue and a lock a test tick would have. */
function testDependencies(
  cooldownStore: GitForgeBackfillCooldownStore = testCooldownStore().store
): GitForgeBackfillDependencies {
  const cursors = new Map<GitForgeBackfillPlatform, GitForgeBackfillCursor | null>();
  let reconcileCursor: string | null = null;
  return {
    cursorStore: {
      read: async platform => cursors.get(platform) ?? null,
      write: async (platform, cursor) => {
        cursors.set(platform, cursor);
      },
    },
    reconcileCursorStore: {
      read: async () => reconcileCursor,
      write: async cursor => {
        reconcileCursor = cursor;
      },
    },
    intentStore: testIntentStore().store,
    cooldownStore,
    acquireLock: async () => ({ release: async () => {} }),
  };
}

/** An injectable pending-mint queue, so a test never reaches Redis. */
function testIntentStore() {
  const entries = new Map<string, GitForgeMigrationIntent>();
  const events: string[] = [];
  const scans: { cursor: string; count: number }[] = [];
  const store: GitForgeMigrationIntentStore = {
    // Deterministic sorted keyset pagination so mid-pass deletions never skip entries.
    scanPage: async (cursor, count) => {
      scans.push({ cursor, count });
      const sorted = [...entries.values()].sort((left, right) =>
        left.connectionKey < right.connectionKey
          ? -1
          : left.connectionKey > right.connectionKey
            ? 1
            : 0
      );
      const after = cursor === '0' ? sorted : sorted.filter(entry => entry.connectionKey > cursor);
      const intents = after.slice(0, Math.max(1, count));
      const last = intents[intents.length - 1];
      const nextCursor =
        last !== undefined && intents.length < after.length ? last.connectionKey : '0';
      return { nextCursor, intents };
    },
    read: async connectionKey => {
      const intent = entries.get(connectionKey);
      return intent === undefined ? { kind: 'missing' } : { kind: 'found', intent };
    },
    claim: async intent => {
      events.push('intent');
      const existing = entries.get(intent.connectionKey);
      if (existing !== undefined) return { kind: 'existing', intent: existing };
      entries.set(intent.connectionKey, intent);
      return { kind: 'claimed', intent };
    },
    markRetiring: async (connectionKey, idempotencyKey) => {
      const existing = entries.get(connectionKey);
      if (existing === undefined) return 'missing';
      if (existing.idempotencyKey !== idempotencyKey) return 'mismatch';
      entries.set(connectionKey, { ...existing, state: 'retire' });
      return 'retiring';
    },
    remove: async (connectionKey, idempotencyKey) => {
      const existing = entries.get(connectionKey);
      if (existing === undefined || existing.idempotencyKey !== idempotencyKey) return false;
      entries.delete(connectionKey);
      return true;
    },
  };
  return { store, entries, events, scans };
}

/** The exact grant id UTS derives for one migration request, as the mocked mint answers it. */
async function derivedGrantId(
  input: Parameters<typeof MigrateGitForgeGrant>[0]
): Promise<{ kind: 'created'; grantId: string }> {
  return {
    kind: 'created',
    grantId: await deriveMigratedGitForgeGrantId({
      environment: 'production',
      accountId: input.userId,
      org: input.org ?? null,
      scopes: input.scopes,
      idempotencyKey: input.idempotencyKey,
    }),
  };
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
  authorizedByUserId?: string;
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
        authorized_by_user_id: input.authorizedByUserId ?? null,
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
    mockMigrateGitForgeGrant.mockImplementation(derivedGrantId);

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
      idempotencyKey: expect.stringMatching(
        new RegExp(`^github:${row.id}:v${row.credential_version}:`)
      ),
    });
    const [authorization] = await db
      .select()
      .from(user_github_app_tokens)
      .where(eq(user_github_app_tokens.id, row.id));
    expect(authorization.connection_generation).not.toBeNull();
    const grantId = (await derivedGrantId(mockMigrateGitForgeGrant.mock.calls[0][0])).grantId;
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
    let mintedGrantId: string | null = null;
    mockMigrateGitForgeGrant.mockImplementation(async input => {
      // A concurrent revoke removes the connection after the mint and before the commit.
      await db.delete(user_github_app_tokens).where(eq(user_github_app_tokens.id, row.id));
      const created = await derivedGrantId(input);
      mintedGrantId = created.grantId;
      return created;
    });

    const summary = await runGitForgeGrantsBackfill({
      deadlineAt: Number.POSITIVE_INFINITY,
      batchSizes: only.github,
      dependencies: testDependencies(),
    });

    expect(summary.github.deferred).toBe(1);
    expect(mockRevokeMigratedGitForgeGrant).toHaveBeenCalledWith({
      grantId: mintedGrantId,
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

describe('runGitForgeGrantsBackfill — subject_not_found cooldown', () => {
  it('retires the refused intent before recording the bounded cooldown', async () => {
    const { user, row } = await insertGithubAuthorization();
    const events: string[] = [];
    const cooldown = testCooldownStore(events);
    mockRevokeMigratedGitForgeGrant.mockImplementation(async () => {
      events.push('revoke');
      return { kind: 'revoked' };
    });
    mockMigrateGitForgeGrant.mockResolvedValue({ kind: 'denied', reason: 'subject_not_found' });

    const summary = await runGitForgeGrantsBackfill({
      deadlineAt: Number.POSITIVE_INFINITY,
      batchSizes: only.github,
      dependencies: testDependencies(cooldown.store),
    });

    expect(summary.github).toEqual({ enrolled: 0, deferred: 0, failed: 1, remaining: 1 });
    // The fenced retirement (the UTS revoke) always completes before the marker is written.
    expect(events).toEqual(['revoke', 'cooldown']);
    expect(cooldown.records).toHaveLength(1);
    expect(cooldown.records[0]?.ttlSeconds).toBe(GIT_FORGE_SUBJECT_NOT_FOUND_COOLDOWN_TTL_SECONDS);
    expect(GIT_FORGE_SUBJECT_NOT_FOUND_COOLDOWN_TTL_SECONDS).toBe(6 * 60 * 60);
    expect(cooldown.records[0]?.key).toContain('production');
    expect(cooldown.records[0]?.key).toContain(`github:${row.id}:v${row.credential_version}`);
    expect(cooldown.records[0]?.key).toContain(user.id);
    expect(cooldown.records[0]?.key).toContain(GITHUB_USER_TOKEN_SCOPE);
  });

  it('skips a cooled-down candidate with no mint and no revoke on later passes', async () => {
    await insertGithubAuthorization();
    const cooldown = testCooldownStore();
    const dependencies = testDependencies(cooldown.store);
    mockMigrateGitForgeGrant.mockResolvedValue({ kind: 'denied', reason: 'subject_not_found' });

    await runGitForgeGrantsBackfill({
      deadlineAt: Number.POSITIVE_INFINITY,
      batchSizes: only.github,
      dependencies,
    });
    mockMigrateGitForgeGrant.mockClear();
    mockRevokeMigratedGitForgeGrant.mockClear();

    const second = await runGitForgeGrantsBackfill({
      deadlineAt: Number.POSITIVE_INFINITY,
      batchSizes: only.github,
      dependencies,
    });

    expect(second.github).toEqual({ enrolled: 0, deferred: 1, failed: 0, remaining: 1 });
    expect(mockMigrateGitForgeGrant).not.toHaveBeenCalled();
    expect(mockRevokeMigratedGitForgeGrant).not.toHaveBeenCalled();
    expect(cooldown.records).toHaveLength(1);
  });

  it('migrates normally once the cooldown has expired', async () => {
    await insertGithubAuthorization();
    const cooldown = testCooldownStore();
    const dependencies = testDependencies(cooldown.store);
    mockMigrateGitForgeGrant.mockResolvedValue({ kind: 'denied', reason: 'subject_not_found' });

    await runGitForgeGrantsBackfill({
      deadlineAt: Number.POSITIVE_INFINITY,
      batchSizes: only.github,
      dependencies,
    });
    for (const key of cooldown.entries.keys()) cooldown.entries.set(key, Date.now() - 1);
    mockMigrateGitForgeGrant.mockImplementation(derivedGrantId);

    const second = await runGitForgeGrantsBackfill({
      deadlineAt: Number.POSITIVE_INFINITY,
      batchSizes: only.github,
      dependencies,
    });

    expect(second.github.enrolled).toBe(1);
    expect(mockMigrateGitForgeGrant).toHaveBeenCalledTimes(2);
  });

  it('migrates normally when the consent subject changes', async () => {
    const { row } = await insertGithubAuthorization();
    const other = await insertTestUser();
    const cooldown = testCooldownStore();
    const dependencies = testDependencies(cooldown.store);
    mockMigrateGitForgeGrant.mockResolvedValue({ kind: 'denied', reason: 'subject_not_found' });

    await runGitForgeGrantsBackfill({
      deadlineAt: Number.POSITIVE_INFINITY,
      batchSizes: only.github,
      dependencies,
    });
    await db
      .update(user_github_app_tokens)
      .set({ kilo_user_id: other.id })
      .where(eq(user_github_app_tokens.id, row.id));
    mockMigrateGitForgeGrant.mockImplementation(derivedGrantId);

    const second = await runGitForgeGrantsBackfill({
      deadlineAt: Number.POSITIVE_INFINITY,
      batchSizes: only.github,
      dependencies,
    });

    expect(second.github.enrolled).toBe(1);
    expect(mockMigrateGitForgeGrant).toHaveBeenLastCalledWith(
      expect.objectContaining({ userId: other.id })
    );
  });

  it('sets no cooldown on a retryable refusal', async () => {
    await insertGithubAuthorization();
    const cooldown = testCooldownStore();
    const dependencies = testDependencies(cooldown.store);
    mockMigrateGitForgeGrant.mockResolvedValue({ kind: 'unavailable' });

    const first = await runGitForgeGrantsBackfill({
      deadlineAt: Number.POSITIVE_INFINITY,
      batchSizes: only.github,
      dependencies,
    });

    expect(first.github).toEqual({ enrolled: 0, deferred: 0, failed: 1, remaining: 1 });
    expect(cooldown.records).toHaveLength(0);
    expect(cooldown.entries.size).toBe(0);

    mockMigrateGitForgeGrant.mockImplementation(derivedGrantId);
    const second = await runGitForgeGrantsBackfill({
      deadlineAt: Number.POSITIVE_INFINITY,
      batchSizes: only.github,
      dependencies,
    });

    expect(second.github.enrolled).toBe(1);
  });

  it.each([
    ['a plain denial', { kind: 'denied' }],
    ['a revoked subject', { kind: 'subject_revoked' }],
  ] as const)('sets no cooldown on %s', async (_label, refusal) => {
    await insertGithubAuthorization();
    const cooldown = testCooldownStore();
    const dependencies = testDependencies(cooldown.store);
    mockMigrateGitForgeGrant.mockResolvedValue(refusal);

    await runGitForgeGrantsBackfill({
      deadlineAt: Number.POSITIVE_INFINITY,
      batchSizes: only.github,
      dependencies,
    });

    expect(cooldown.records).toHaveLength(0);
    expect(cooldown.entries.size).toBe(0);

    mockMigrateGitForgeGrant.mockImplementation(derivedGrantId);
    const second = await runGitForgeGrantsBackfill({
      deadlineAt: Number.POSITIVE_INFINITY,
      batchSizes: only.github,
      dependencies,
    });

    expect(second.github.enrolled).toBe(1);
  });

  it('sets no cooldown when a newer attempt supersedes the refused intent', async () => {
    await insertGithubAuthorization();
    const cooldown = testCooldownStore();
    const { store, entries } = testIntentStore();
    const dependencies = { ...testDependencies(cooldown.store), intentStore: store };
    mockMigrateGitForgeGrant.mockImplementation(async () => {
      // A newer tick claims K2 for this connection while this attempt's mint is refused.
      const existing = [...entries.values()][0];
      if (existing !== undefined) {
        const idempotencyKey = `${existing.connectionKey}:k2`;
        entries.set(existing.connectionKey, {
          ...existing,
          idempotencyKey,
          grantId: await deriveMigratedGitForgeGrantId({
            environment: 'production',
            accountId: existing.userId,
            org: existing.org ?? null,
            scopes: existing.scopes,
            idempotencyKey,
          }),
        });
      }
      return { kind: 'denied', reason: 'subject_not_found' };
    });

    const first = await runGitForgeGrantsBackfill({
      deadlineAt: Number.POSITIVE_INFINITY,
      batchSizes: only.github,
      dependencies,
    });

    // `markRetiring` answers `mismatch` for K1: superseded, so no cooldown may defer K2.
    expect(first.github.failed).toBe(1);
    expect(cooldown.records).toHaveLength(0);
    expect(cooldown.entries.size).toBe(0);
    expect(mockRevokeMigratedGitForgeGrant).not.toHaveBeenCalled();
    expect([...entries.values()][0]?.idempotencyKey).toContain(':k2');

    mockMigrateGitForgeGrant.mockImplementation(derivedGrantId);
    const second = await runGitForgeGrantsBackfill({
      deadlineAt: Number.POSITIVE_INFINITY,
      batchSizes: only.github,
      dependencies,
    });

    expect(second.github.enrolled).toBe(1);
    expect(mockMigrateGitForgeGrant).toHaveBeenLastCalledWith(
      expect.objectContaining({ idempotencyKey: expect.stringContaining(':k2') })
    );
  });

  it('sets no cooldown when the refused grant is already bound', async () => {
    const { row } = await insertGithubAuthorization();
    const generation = randomUUID();
    const cooldown = testCooldownStore();
    const dependencies = testDependencies(cooldown.store);
    mockMigrateGitForgeGrant.mockImplementation(async input => {
      const created = await derivedGrantId(input);
      // An overlapping tick binds this exact grant before the refusal retires.
      await db
        .update(user_github_app_tokens)
        .set({ connection_generation: generation })
        .where(eq(user_github_app_tokens.id, row.id));
      await db.insert(user_github_forge_grants).values({
        grant_id: created.grantId,
        authorization_id: row.id,
        connection_generation: generation,
        environment: 'production',
      });
      return { kind: 'denied', reason: 'subject_not_found' };
    });

    const summary = await runGitForgeGrantsBackfill({
      deadlineAt: Number.POSITIVE_INFINITY,
      batchSizes: only.github,
      dependencies,
    });

    // The retirement finds the grant bound: it is never revoked and never cools down.
    expect(summary.github.failed).toBe(1);
    expect(cooldown.records).toHaveLength(0);
    expect(cooldown.entries.size).toBe(0);
    expect(mockRevokeMigratedGitForgeGrant).not.toHaveBeenCalled();
  });

  it('sets no cooldown when conditional removal observes a superseding intent', async () => {
    await insertGithubAuthorization();
    const cooldown = testCooldownStore();
    const { store } = testIntentStore();
    const racingStore: GitForgeMigrationIntentStore = {
      ...store,
      remove: async () => false,
    };
    const dependencies = { ...testDependencies(cooldown.store), intentStore: racingStore };
    mockMigrateGitForgeGrant.mockResolvedValue({ kind: 'denied', reason: 'subject_not_found' });

    const summary = await runGitForgeGrantsBackfill({
      deadlineAt: Number.POSITIVE_INFINITY,
      batchSizes: only.github,
      dependencies,
    });

    expect(summary.github.failed).toBe(1);
    expect(mockRevokeMigratedGitForgeGrant).toHaveBeenCalledTimes(1);
    expect(cooldown.records).toHaveLength(0);
    expect(cooldown.entries.size).toBe(0);
  });

  it('prioritizes an existing pending intent over a stale cooldown marker', async () => {
    await insertGithubAuthorization();
    const cooldown = testCooldownStore();
    const { store, entries } = testIntentStore();
    const dependencies = { ...testDependencies(cooldown.store), intentStore: store };
    // Tick 1 claims an in_flight intent (K2) and leaves it pending on a retryable outage.
    mockMigrateGitForgeGrant.mockResolvedValueOnce({ kind: 'unavailable' });
    const first = await runGitForgeGrantsBackfill({
      deadlineAt: Number.POSITIVE_INFINITY,
      batchSizes: only.github,
      dependencies,
    });
    expect(first.github.failed).toBe(1);
    const pending = [...entries.values()][0];
    if (pending === undefined) throw new Error('expected pending intent');
    // A stale cooldown marker lands for the same identity while K2 is still pending.
    const staleKey = JSON.stringify([
      'production',
      pending.connectionKey,
      pending.userId,
      pending.org ?? null,
      [...pending.scopes].sort(),
    ]);
    await cooldown.store.record(staleKey, 6 * 60 * 60);

    mockMigrateGitForgeGrant.mockImplementation(derivedGrantId);
    const second = await runGitForgeGrantsBackfill({
      deadlineAt: Number.POSITIVE_INFINITY,
      batchSizes: only.github,
      dependencies,
    });

    expect(second.github.enrolled).toBe(1);
    expect(mockMigrateGitForgeGrant).toHaveBeenLastCalledWith(
      expect.objectContaining({ idempotencyKey: pending.idempotencyKey })
    );
  });

  it('keeps cooldown active when the stored intent belongs to a different identity', async () => {
    const { row } = await insertGithubAuthorization();
    const cooldown = testCooldownStore();
    const { store, entries } = testIntentStore();
    const dependencies = { ...testDependencies(cooldown.store), intentStore: store };
    // Tick 1 hits subject_not_found and records the cooldown for this identity.
    mockMigrateGitForgeGrant.mockResolvedValueOnce({ kind: 'denied', reason: 'subject_not_found' });
    await runGitForgeGrantsBackfill({
      deadlineAt: Number.POSITIVE_INFINITY,
      batchSizes: only.github,
      dependencies,
    });
    expect(cooldown.records).toHaveLength(1);
    const connectionKey = `github:${row.id}:v1`;
    // Another actor's pending intent occupies the same connection slot.
    entries.set(connectionKey, {
      connectionKey,
      idempotencyKey: `${connectionKey}:other-actor`,
      grantId: '00000000-0000-0000-0000-000000000001',
      platform: 'github',
      resourceId: row.id,
      userId: 'other-user',
      org: null,
      scopes: ['git-token-service:github-user-authorizations.read'],
      state: 'in_flight',
      createdAt: Date.now(),
    });
    mockMigrateGitForgeGrant.mockClear();
    mockRevokeMigratedGitForgeGrant.mockClear();

    const second = await runGitForgeGrantsBackfill({
      deadlineAt: Number.POSITIVE_INFINITY,
      batchSizes: only.github,
      dependencies,
    });

    // Mismatched intent must NOT bypass cooldown, must NOT mint, and must NOT be revoked here.
    expect(second.github.deferred).toBe(1);
    expect(mockMigrateGitForgeGrant).not.toHaveBeenCalled();
    expect(mockRevokeMigratedGitForgeGrant).not.toHaveBeenCalled();
    expect(entries.get(connectionKey)?.userId).toBe('other-user');
  });

  it('fails open when the cooldown store is unavailable', async () => {
    await insertGithubAuthorization();
    // The Redis store's unavailable contract: answer not cooling down and drop the marker.
    const unavailable: GitForgeBackfillCooldownStore = {
      isCoolingDown: async () => false,
      record: async () => {},
    };
    const dependencies = testDependencies(unavailable);
    mockMigrateGitForgeGrant.mockResolvedValue({ kind: 'denied', reason: 'subject_not_found' });

    const first = await runGitForgeGrantsBackfill({
      deadlineAt: Number.POSITIVE_INFINITY,
      batchSizes: only.github,
      dependencies,
    });

    // The refusal still retires its intent; only the marker is lost.
    expect(first.github.failed).toBe(1);
    expect(mockRevokeMigratedGitForgeGrant).toHaveBeenCalled();

    mockMigrateGitForgeGrant.mockImplementation(derivedGrantId);
    const second = await runGitForgeGrantsBackfill({
      deadlineAt: Number.POSITIVE_INFINITY,
      batchSizes: only.github,
      dependencies,
    });

    expect(second.github.enrolled).toBe(1);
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
      idempotencyKey: expect.stringMatching(
        new RegExp(`^bitbucket-workspace:${integrationId}:integration:`)
      ),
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
      idempotencyKey: expect.stringMatching(
        new RegExp(`^bitbucket-code-review:${configId}:${integrationId}:`)
      ),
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
    let mintedGrantId: string | null = null;
    mockMigrateGitForgeGrant.mockImplementation(async input => {
      await db
        .update(agent_configs)
        .set({ is_enabled: false })
        .where(eq(agent_configs.id, configId));
      const created = await derivedGrantId(input);
      mintedGrantId = created.grantId;
      return created;
    });

    const summary = await runGitForgeGrantsBackfill({
      deadlineAt: Number.POSITIVE_INFINITY,
      batchSizes: only.bitbucketCodeReview,
      dependencies: testDependencies(),
    });

    expect(summary.bitbucketCodeReview.deferred).toBe(1);
    expect(mockRevokeMigratedGitForgeGrant).toHaveBeenCalledWith({
      grantId: mintedGrantId,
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

  it('enrols a GitLab OAuth connection whose token refreshes during preparation', async () => {
    const user = await insertTestUser();
    const connection = await insertGitlabConfig({
      owner: { type: 'user', id: user.id },
      createdByUserId: user.id,
    });
    const oauthCredentialId = connection.oauthCredentialId;
    if (oauthCredentialId === null)
      throw new Error('fixture GitLab connection holds no OAuth credential');
    const grantId = randomUUID();
    mockMigrateGitForgeGrant.mockResolvedValue({ kind: 'created', grantId });
    // The real enrolment runs behind the backfill's mint: it is the fence under test.
    mockEnrollSelectedGitLabProjects.mockImplementation(
      (owner, userId, onCommitInTx, expectedConfig, createGrant, options) =>
        enrollGitLabForgeGrant(
          owner,
          userId,
          async (_integration, projectId) => {
            // The connection's own token read rewrites the OAuth row in place and stamps the
            // parent integration, exactly as the refresh service does before the fenced commit.
            await db
              .update(platform_oauth_credentials)
              .set({ credential_version: 2 })
              .where(eq(platform_oauth_credentials.id, oauthCredentialId));
            await db
              .update(platform_integrations)
              .set({ scopes: ['read_api'], updated_at: new Date().toISOString() })
              .where(eq(platform_integrations.id, connection.integrationId));
            const [credential] = await db
              .insert(platform_access_token_credentials)
              .values({
                platform_integration_id: connection.integrationId,
                provider_credential_type: 'project_access_token',
                provider_resource_id: projectId,
                provider_base_url: 'https://gitlab.example.test',
                token_encrypted: 'synthetic-project-token-envelope',
                credential_version: 1,
                provider_metadata: {
                  providerCredentialId: '4',
                  authorizedAccountId: '98',
                  expiresOn: '2031-01-01',
                },
              })
              .returning({ id: platform_access_token_credentials.id });
            return {
              token: 'synthetic-project-token',
              credentialId: credential.id,
              credentialVersion: 1,
            };
          },
          onCommitInTx,
          expectedConfig,
          createGrant,
          options
        )
    );
    const { store, entries } = testIntentStore();

    const summary = await runGitForgeGrantsBackfill({
      deadlineAt: Number.POSITIVE_INFINITY,
      batchSizes: only.gitlab,
      dependencies: { ...testDependencies(), intentStore: store },
    });

    expect(summary.gitlab).toEqual({ enrolled: 1, deferred: 0, failed: 0, remaining: 0 });
    // The connection keeps its credential-generation key, and its attempt is spent, not orphaned.
    expect(mockMigrateGitForgeGrant).toHaveBeenCalledWith(
      expect.objectContaining({
        idempotencyKey: expect.stringMatching(
          new RegExp(
            `^gitlab:${connection.integrationId}:oauth:${oauthCredentialId}:v1:[0-9a-f-]{36}$`
          )
        ),
      })
    );
    expect(entries.size).toBe(0);
    expect(mockRevokeMigratedGitForgeGrant).not.toHaveBeenCalled();
    const [row] = await db
      .select({ metadata: platform_integrations.metadata })
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connection.integrationId));
    expect(readGitLabForgeGrantBinding(row.metadata)).toMatchObject({ grant_id: grantId });
    const [oauth] = await db
      .select({ version: platform_oauth_credentials.credential_version })
      .from(platform_oauth_credentials)
      .where(eq(platform_oauth_credentials.id, oauthCredentialId));
    expect(oauth.version).toBe(2);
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
      idempotencyKey: expect.stringMatching(/^github:/),
    });
    const firstKey = mockMigrateGitForgeGrant.mock.calls[0][0].idempotencyKey;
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
    // The exact same immutable time; a definitive refusal minted no grant, so the next attempt
    // mints under a fresh key and the audit still names the connection's own authorization.
    expect(mockMigrateGitForgeGrant).toHaveBeenNthCalledWith(2, {
      userId: user.id,
      scopes: [GITHUB_USER_TOKEN_SCOPE],
      authorizedAt: new Date(createdAt).toISOString(),
      idempotencyKey: expect.stringMatching(/^github:/),
    });
    expect(mockMigrateGitForgeGrant.mock.calls[1][0].idempotencyKey).not.toBe(firstKey);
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

  it('queues a failed grant retirement and drains it on the next tick', async () => {
    const { user, row } = await insertGithubAuthorization();
    const { store, entries } = testIntentStore();
    const dependencies = { ...testDependencies(), intentStore: store };
    let grantId: string | null = null;
    mockMigrateGitForgeGrant.mockImplementation(async input => {
      // A concurrent revoke removes the connection between the mint and the binding write.
      await db.delete(user_github_app_tokens).where(eq(user_github_app_tokens.id, row.id));
      const created = await derivedGrantId(input);
      grantId = created.grantId;
      return created;
    });
    mockRevokeMigratedGitForgeGrant.mockResolvedValue({ kind: 'unavailable' });

    await runGitForgeGrantsBackfill({
      deadlineAt: Number.POSITIVE_INFINITY,
      batchSizes: only.github,
      dependencies,
    });

    expect([...entries.values()]).toEqual([
      expect.objectContaining({
        grantId,
        userId: user.id,
        platform: 'github',
        state: 'retire',
      }),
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
    const { store } = testIntentStore();
    mockMigrateGitForgeGrant.mockImplementation(async () => {
      await db.delete(user_github_app_tokens).where(eq(user_github_app_tokens.id, row.id));
      return { kind: 'created', grantId: randomUUID() };
    });
    mockRevokeMigratedGitForgeGrant.mockResolvedValue({ kind: 'unavailable' });

    const summary = await runGitForgeGrantsBackfill({
      deadlineAt: Number.POSITIVE_INFINITY,
      batchSizes: only.github,
      dependencies: { ...testDependencies(), intentStore: store },
    });

    expect(summary.github.deferred).toBe(1);
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining('"event":"forge_grant_backfill.orphan_revoke_failed"')
    );
  });
});

describe('runGitForgeGrantsBackfill — pending migration intents', () => {
  it('records the intent before asking UTS to mint', async () => {
    const { row } = await insertGithubAuthorization();
    const { store, entries, events } = testIntentStore();
    mockMigrateGitForgeGrant.mockImplementation(async () => {
      expect(entries.get(`github:${row.id}:v1`)).toMatchObject({ state: 'in_flight' });
      events.push('migrate');
      return { kind: 'created', grantId: randomUUID() };
    });

    const summary = await runGitForgeGrantsBackfill({
      deadlineAt: Number.POSITIVE_INFINITY,
      batchSizes: only.github,
      dependencies: { ...testDependencies(), intentStore: store },
    });

    expect(summary.github.enrolled).toBe(1);
    expect(events.indexOf('intent')).toBeLessThan(events.indexOf('migrate'));
    expect(entries.size).toBe(0);
  });

  it('revokes a crashed in-flight mint by its key once the connection is disconnected', async () => {
    const { user, row } = await insertGithubAuthorization();
    const { store, entries } = testIntentStore();
    const dependencies = { ...testDependencies(), intentStore: store };
    mockMigrateGitForgeGrant.mockResolvedValueOnce({ kind: 'unavailable' });

    // The tick's mint is ambiguous: its intent stays in flight under the exact key it sent.
    await runGitForgeGrantsBackfill({
      deadlineAt: Number.POSITIVE_INFINITY,
      batchSizes: only.github,
      dependencies,
    });
    const [pending] = [...entries.values()];
    expect(pending).toMatchObject({ state: 'in_flight' });
    expect(pending.idempotencyKey).toBe(mockMigrateGitForgeGrant.mock.calls[0][0].idempotencyKey);

    // The user disconnects before the next tick, so no pass will ever replay the key.
    await db
      .update(user_github_app_tokens)
      .set({ revoked_at: new Date().toISOString() })
      .where(eq(user_github_app_tokens.id, row.id));
    mockMigrateGitForgeGrant.mockClear();

    const summary = await runGitForgeGrantsBackfill({
      deadlineAt: Number.POSITIVE_INFINITY,
      batchSizes: only.github,
      dependencies,
    });

    expect(summary.github).toEqual({ enrolled: 0, deferred: 0, failed: 0, remaining: 0 });
    expect(mockMigrateGitForgeGrant).not.toHaveBeenCalled();
    expect(mockRevokeMigratedGitForgeGrant).toHaveBeenCalledWith({
      grantId: pending.grantId,
      userId: user.id,
    });
    expect(entries.size).toBe(0);
  });

  it('keeps an ambiguous mint in flight and replays its exact key on the next tick', async () => {
    const { user, row } = await insertGithubAuthorization();
    const { store, entries } = testIntentStore();
    const dependencies = { ...testDependencies(), intentStore: store };
    mockMigrateGitForgeGrant.mockResolvedValueOnce({ kind: 'unavailable' });

    const firstTick = await runGitForgeGrantsBackfill({
      deadlineAt: Number.POSITIVE_INFINITY,
      batchSizes: only.github,
      dependencies,
    });

    expect(firstTick.github.failed).toBe(1);
    const firstKey = mockMigrateGitForgeGrant.mock.calls[0][0].idempotencyKey;
    expect([...entries.values()]).toEqual([
      expect.objectContaining({
        connectionKey: `github:${row.id}:v1`,
        idempotencyKey: firstKey,
        userId: user.id,
        state: 'in_flight',
      }),
    ]);
    expect(mockRevokeMigratedGitForgeGrant).not.toHaveBeenCalled();

    mockMigrateGitForgeGrant.mockResolvedValueOnce({ kind: 'created', grantId: randomUUID() });
    const secondTick = await runGitForgeGrantsBackfill({
      deadlineAt: Number.POSITIVE_INFINITY,
      batchSizes: only.github,
      dependencies,
    });

    // The retry reuses the same key, so UTS addresses the grant the lost response minted.
    expect(mockMigrateGitForgeGrant.mock.calls[1][0].idempotencyKey).toBe(firstKey);
    expect(secondTick.github.enrolled).toBe(1);
    expect(mockRevokeMigratedGitForgeGrant).not.toHaveBeenCalled();
    expect(entries.size).toBe(0);
  });

  it('treats an overlapping tick’s binding of the same GitHub grant as enrolled', async () => {
    const { row } = await insertGithubAuthorization();
    const grantId = randomUUID();
    const generation = randomUUID();
    mockMigrateGitForgeGrant.mockImplementation(async () => {
      // The overlapping tick fenced the generation and bound this exact mint first.
      await db
        .update(user_github_app_tokens)
        .set({ connection_generation: generation })
        .where(eq(user_github_app_tokens.id, row.id));
      await db.insert(user_github_forge_grants).values({
        grant_id: grantId,
        authorization_id: row.id,
        connection_generation: generation,
        environment: 'production',
      });
      return { kind: 'created', grantId };
    });

    const summary = await runGitForgeGrantsBackfill({
      deadlineAt: Number.POSITIVE_INFINITY,
      batchSizes: only.github,
      dependencies: { ...testDependencies(), intentStore: testIntentStore().store },
    });

    expect(summary.github).toEqual({ enrolled: 1, deferred: 0, failed: 0, remaining: 0 });
    expect(mockRevokeMigratedGitForgeGrant).not.toHaveBeenCalled();
    await expect(db.select().from(user_github_forge_grants)).resolves.toHaveLength(1);
  });

  it('treats an overlapping tick’s workspace binding of the same grant as enrolled', async () => {
    const user = await insertTestUser();
    const organization = await createTestOrganization('Intent Workspace', user.id, 0);
    const { integrationId } = await insertBitbucketWorkspace({
      organizationId: organization.id,
      createdByUserId: user.id,
    });
    const grantId = randomUUID();
    mockMigrateGitForgeGrant.mockImplementation(async () => {
      await db
        .update(platform_integrations)
        .set({
          metadata: {
            displayName: 'Acme',
            workflowGrantId: grantId,
            workflowGrantSubjectId: user.id,
          },
        })
        .where(eq(platform_integrations.id, integrationId));
      return { kind: 'created', grantId };
    });

    const summary = await runGitForgeGrantsBackfill({
      deadlineAt: Number.POSITIVE_INFINITY,
      batchSizes: only.bitbucketWorkspace,
      dependencies: { ...testDependencies(), intentStore: testIntentStore().store },
    });

    expect(summary.bitbucketWorkspace).toEqual({
      enrolled: 1,
      deferred: 0,
      failed: 0,
      remaining: 0,
    });
    expect(mockRevokeMigratedGitForgeGrant).not.toHaveBeenCalled();
  });

  it('treats an overlapping tick’s Code Reviewer binding of the same grant as enrolled', async () => {
    const owner = await insertTestUser();
    const organization = await createTestOrganization('Intent Reviewer', owner.id, 0);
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
    const grantId = randomUUID();
    mockMigrateGitForgeGrant.mockImplementation(async () => {
      await db.insert(bitbucket_code_review_grants).values({
        grant_id: grantId,
        organization_id: organization.id,
        platform_integration_id: integrationId,
        workspace_uuid: workspaceUuid,
        kilo_user_id: owner.id,
      });
      return { kind: 'created', grantId };
    });

    const summary = await runGitForgeGrantsBackfill({
      deadlineAt: Number.POSITIVE_INFINITY,
      batchSizes: only.bitbucketCodeReview,
      dependencies: { ...testDependencies(), intentStore: testIntentStore().store },
    });

    expect(config.id).toBeDefined();
    expect(summary.bitbucketCodeReview).toEqual({
      enrolled: 1,
      deferred: 0,
      failed: 0,
      remaining: 0,
    });
    expect(mockRevokeMigratedGitForgeGrant).not.toHaveBeenCalled();
  });

  it('retires an abandoned GitLab mint and mints the next attempt under a fresh key', async () => {
    const user = await insertTestUser();
    await insertGitlabConfig({ owner: { type: 'user', id: user.id }, createdByUserId: user.id });
    const { store, entries } = testIntentStore();
    const grantId = randomUUID();
    mockMigrateGitForgeGrant.mockResolvedValue({ kind: 'created', grantId });
    let attempt = 0;
    mockEnrollSelectedGitLabProjects.mockImplementation(
      async (_owner, _userId, _onCommit, _expected, createGrant, options) => {
        attempt += 1;
        const created = await createGrant?.({ scopes: [GITLAB_CREDENTIALS_READ_SCOPE] });
        if (attempt > 1) return 'enrolled';
        // The local bind failed after the mint: the caller retires exactly that grant.
        if (created?.kind === 'created') await options?.onAbandonedGrant?.(created.grantId);
        return 'connection_changed';
      }
    );
    const dependencies = { ...testDependencies(), intentStore: store };

    const firstTick = await runGitForgeGrantsBackfill({
      deadlineAt: Number.POSITIVE_INFINITY,
      batchSizes: only.gitlab,
      dependencies,
    });

    expect(firstTick.gitlab.deferred).toBe(1);
    expect(mockRevokeMigratedGitForgeGrant).toHaveBeenCalledWith({
      grantId,
      userId: user.id,
    });
    expect(entries.size).toBe(0);
    const firstKey = mockMigrateGitForgeGrant.mock.calls[0][0].idempotencyKey;

    const secondTick = await runGitForgeGrantsBackfill({
      deadlineAt: Number.POSITIVE_INFINITY,
      batchSizes: only.gitlab,
      dependencies,
    });

    expect(secondTick.gitlab.enrolled).toBe(1);
    // The next attempt never replays a key whose grant this backfill already ended.
    expect(mockMigrateGitForgeGrant.mock.calls[1][0].idempotencyKey).not.toBe(firstKey);
  });

  it('caps the reconciliation drain so every platform still runs in the same tick', async () => {
    const { store, entries } = testIntentStore();
    for (let index = 0; index < 15; index += 1) {
      const resourceId = randomUUID();
      entries.set(`bitbucket-workspace:${resourceId}:integration`, {
        connectionKey: `bitbucket-workspace:${resourceId}:integration`,
        idempotencyKey: `bitbucket-workspace:${resourceId}:integration:${randomUUID()}`,
        platform: 'bitbucket_workspace',
        resourceId,
        userId: randomUUID(),
        scopes: [WORKSPACE_SCOPE],
        org: randomUUID(),
        grantId: randomUUID(),
        state: 'retire',
        createdAt: Date.now(),
      });
    }
    await insertGithubAuthorization();
    const workspaceOwner = await insertTestUser();
    const organization = await createTestOrganization('Bounded Drain', workspaceOwner.id, 0);
    await insertBitbucketWorkspace({
      organizationId: organization.id,
      createdByUserId: workspaceOwner.id,
    });
    const gitlabUser = await insertTestUser();
    await insertGitlabConfig({
      owner: { type: 'user', id: gitlabUser.id },
      createdByUserId: gitlabUser.id,
    });
    mockMigrateGitForgeGrant.mockImplementation(async () => ({
      kind: 'created',
      grantId: randomUUID(),
    }));
    mockEnrollSelectedGitLabProjects.mockImplementation(
      async (_owner, _userId, _onCommit, _expected, createGrant) => {
        await createGrant?.({ scopes: [GITLAB_CREDENTIALS_READ_SCOPE] });
        return 'enrolled';
      }
    );

    const summary = await runGitForgeGrantsBackfill({
      deadlineAt: Number.POSITIVE_INFINITY,
      batchSizes: { github: 1, bitbucketWorkspace: 1, bitbucketCodeReview: 0, gitlab: 1 },
      reconcileBatchSize: 2,
      dependencies: { ...testDependencies(), intentStore: store },
    });

    expect(mockRevokeMigratedGitForgeGrant).toHaveBeenCalledTimes(2);
    expect(entries.size).toBe(13);
    expect(summary.github.enrolled).toBe(1);
    expect(summary.bitbucketWorkspace.enrolled).toBe(1);
    expect(summary.gitlab.enrolled).toBe(1);
  });

  it('resets the cursor on an empty tail page so a deferred row retries immediately', async () => {
    const outsider = await insertTestUser();
    const firstOwner = await insertTestUser();
    const secondOwner = await insertTestUser();
    const firstOrganization = await createTestOrganization('Tail First', firstOwner.id, 0);
    const secondOrganization = await createTestOrganization('Tail Second', secondOwner.id, 0);
    const first = await insertBitbucketWorkspace({
      organizationId: firstOrganization.id,
      createdByUserId: outsider.id,
      createdAt: '2026-01-01T00:00:00.000Z',
    });
    await insertBitbucketWorkspace({
      organizationId: secondOrganization.id,
      createdByUserId: secondOwner.id,
      createdAt: '2026-01-02T00:00:00.000Z',
    });
    mockMigrateGitForgeGrant.mockImplementation(async () => ({
      kind: 'created',
      grantId: randomUUID(),
    }));
    const dependencies = testDependencies();
    const batchSizes = { github: 0, bitbucketWorkspace: 1, bitbucketCodeReview: 0, gitlab: 0 };
    const runTick = () =>
      runGitForgeGrantsBackfill({
        deadlineAt: Number.POSITIVE_INFINITY,
        batchSizes,
        dependencies,
      });

    const firstTick = await runTick();
    expect(firstTick.bitbucketWorkspace).toEqual({
      enrolled: 0,
      deferred: 1,
      failed: 0,
      remaining: 2,
    });
    const secondTick = await runTick();
    expect(secondTick.bitbucketWorkspace).toEqual({
      enrolled: 1,
      deferred: 0,
      failed: 0,
      remaining: 1,
    });
    // The cursor now points past the last row: the next page is empty and must clear it, so the
    // deferred first row is retried on the following tick instead of after the cursor's TTL.
    const thirdTick = await runTick();
    expect(thirdTick.bitbucketWorkspace).toEqual({
      enrolled: 0,
      deferred: 0,
      failed: 0,
      remaining: 1,
    });

    await addMember(firstOrganization.id, outsider.id, 'member');
    const fourthTick = await runTick();
    expect(fourthTick.bitbucketWorkspace).toEqual({
      enrolled: 1,
      deferred: 0,
      failed: 0,
      remaining: 0,
    });
    const [bound] = await db
      .select({ metadata: platform_integrations.metadata })
      .from(platform_integrations)
      .where(eq(platform_integrations.id, first.integrationId));
    expect(bound.metadata).toHaveProperty('workflowGrantId');
  });

  it('preserves the cursor when the slice ended before the first row was attempted', async () => {
    const firstOwner = await insertTestUser();
    const secondOwner = await insertTestUser();
    const firstOrganization = await createTestOrganization('Slice Keep First', firstOwner.id, 0);
    const secondOrganization = await createTestOrganization('Slice Keep Second', secondOwner.id, 0);
    await insertBitbucketWorkspace({
      organizationId: firstOrganization.id,
      createdByUserId: firstOwner.id,
      createdAt: '2026-01-01T00:00:00.000Z',
    });
    await insertBitbucketWorkspace({
      organizationId: secondOrganization.id,
      createdByUserId: secondOwner.id,
      createdAt: '2026-01-02T00:00:00.000Z',
    });
    mockMigrateGitForgeGrant.mockImplementation(async () => ({
      kind: 'created',
      grantId: randomUUID(),
    }));
    const dependencies = testDependencies();
    const batchSizes = { github: 0, bitbucketWorkspace: 1, bitbucketCodeReview: 0, gitlab: 0 };

    await runGitForgeGrantsBackfill({
      deadlineAt: Number.POSITIVE_INFINITY,
      batchSizes,
      dependencies,
    });
    // The next tick starts with its slice already spent: it attempts no row and keeps the cursor.
    await runGitForgeGrantsBackfill({ deadlineAt: 0, batchSizes, dependencies });
    const resumed = await runGitForgeGrantsBackfill({
      deadlineAt: Number.POSITIVE_INFINITY,
      batchSizes,
      dependencies,
    });

    expect(resumed.bitbucketWorkspace.enrolled).toBe(1);
    expect(mockMigrateGitForgeGrant).toHaveBeenLastCalledWith(
      expect.objectContaining({ userId: secondOwner.id, org: secondOrganization.id })
    );
  });
});

describe('runGitForgeGrantsBackfill — round-4 regressions', () => {
  it('retires the ambiguous grant A after the user binds a different browser grant B', async () => {
    const { user, row } = await insertGithubAuthorization();
    const { store, entries } = testIntentStore();
    const dependencies = { ...testDependencies(), intentStore: store };
    mockMigrateGitForgeGrant.mockResolvedValueOnce({ kind: 'unavailable' });

    await runGitForgeGrantsBackfill({
      deadlineAt: Number.POSITIVE_INFINITY,
      batchSizes: only.github,
      dependencies,
    });

    const [ambiguous] = [...entries.values()];
    expect(ambiguous.state).toBe('in_flight');
    const grantA = ambiguous.grantId;

    // The user reconnects: the browser consent binds a different grant B to the connection.
    const generation = randomUUID();
    await db
      .update(user_github_app_tokens)
      .set({ connection_generation: generation })
      .where(eq(user_github_app_tokens.id, row.id));
    const grantB = randomUUID();
    await db.insert(user_github_forge_grants).values({
      grant_id: grantB,
      authorization_id: row.id,
      connection_generation: generation,
      environment: 'production',
    });
    mockMigrateGitForgeGrant.mockClear();

    await runGitForgeGrantsBackfill({
      deadlineAt: Number.POSITIVE_INFINITY,
      batchSizes: only.github,
      dependencies,
    });

    // The intent's own grant A is retired — never the live browser grant B.
    expect(mockMigrateGitForgeGrant).not.toHaveBeenCalled();
    expect(mockRevokeMigratedGitForgeGrant).toHaveBeenCalledWith({
      grantId: grantA,
      userId: user.id,
    });
    expect(entries.size).toBe(0);
    const grants = await db.select().from(user_github_forge_grants);
    expect(grants.map(grant => grant.grant_id)).toEqual([grantB]);
  });

  it('refuses a bind after the intent is durably retiring, and the retire revokes that grant', async () => {
    const { user, row } = await insertGithubAuthorization();
    const { store, entries } = testIntentStore();
    const dependencies = { ...testDependencies(), intentStore: store };
    let mintedGrantId: string | null = null;
    mockMigrateGitForgeGrant.mockImplementation(async input => {
      const created = await derivedGrantId(input);
      mintedGrantId = created.grantId;
      // Another tick transitions the intent to `retire` before this tick's binding transaction.
      await store.markRetiring(`github:${row.id}:v${row.credential_version}`, input.idempotencyKey);
      return created;
    });

    const summary = await runGitForgeGrantsBackfill({
      deadlineAt: Number.POSITIVE_INFINITY,
      batchSizes: only.github,
      dependencies,
    });

    expect(summary.github.deferred).toBe(1);
    await expect(db.select().from(user_github_forge_grants)).resolves.toHaveLength(0);
    expect(mockRevokeMigratedGitForgeGrant).toHaveBeenCalledWith({
      grantId: mintedGrantId,
      userId: user.id,
    });
    expect(entries.size).toBe(0);
  });

  it('never revokes a grant a binder already committed', async () => {
    const { user, row } = await insertGithubAuthorization();
    const generation = randomUUID();
    await db
      .update(user_github_app_tokens)
      .set({ connection_generation: generation })
      .where(eq(user_github_app_tokens.id, row.id));
    const grantId = randomUUID();
    await db.insert(user_github_forge_grants).values({
      grant_id: grantId,
      authorization_id: row.id,
      connection_generation: generation,
      environment: 'production',
    });
    const { store, entries } = testIntentStore();
    const connectionKey = `github:${row.id}:v${row.credential_version}`;
    entries.set(connectionKey, {
      connectionKey,
      idempotencyKey: `${connectionKey}:${randomUUID()}`,
      platform: 'github',
      resourceId: row.id,
      userId: user.id,
      scopes: [GITHUB_USER_TOKEN_SCOPE],
      org: null,
      grantId,
      state: 'retire',
      createdAt: Date.now(),
    });

    await runGitForgeGrantsBackfill({
      deadlineAt: Number.POSITIVE_INFINITY,
      batchSizes: only.github,
      dependencies: { ...testDependencies(), intentStore: store },
    });

    // The binder won the per-grant lock: the retirement drops the intent without revoking.
    expect(mockRevokeMigratedGitForgeGrant).not.toHaveBeenCalled();
    expect(entries.size).toBe(0);
    await expect(db.select().from(user_github_forge_grants)).resolves.toHaveLength(1);
  });

  it('defers a row whose intent claim is unavailable and still enrols the next row', async () => {
    const first = await insertGithubAuthorization({ createdAt: '2026-01-01T00:00:00.000Z' });
    const second = await insertGithubAuthorization({ createdAt: '2026-01-02T00:00:00.000Z' });
    const base = testIntentStore();
    let claims = 0;
    const intentStore: GitForgeMigrationIntentStore = {
      ...base.store,
      claim: async intent => {
        claims += 1;
        return claims === 1 ? { kind: 'unavailable' } : base.store.claim(intent);
      },
    };
    mockMigrateGitForgeGrant.mockImplementation(derivedGrantId);

    const summary = await runGitForgeGrantsBackfill({
      deadlineAt: Number.POSITIVE_INFINITY,
      batchSizes: { github: 2, bitbucketWorkspace: 0, bitbucketCodeReview: 0, gitlab: 0 },
      dependencies: { ...testDependencies(), intentStore },
    });

    // The unclaimable row never reaches UTS; the cursor still advances to the rest of the batch.
    expect(mockMigrateGitForgeGrant).toHaveBeenCalledTimes(1);
    expect(mockMigrateGitForgeGrant).toHaveBeenCalledWith(
      expect.objectContaining({ userId: second.user.id })
    );
    expect(summary.github).toEqual({ enrolled: 1, deferred: 1, failed: 0, remaining: 1 });
    const grants = await db.select().from(user_github_forge_grants);
    expect(grants.map(grant => grant.authorization_id)).toEqual([second.row.id]);
    expect(base.entries.has(`github:${first.row.id}:v${first.row.credential_version}`)).toBe(false);
  });

  it('resumes the reconciliation cursor past a block of still-pending intents', async () => {
    const first = await insertGithubAuthorization();
    const second = await insertGithubAuthorization();
    const { store, entries } = testIntentStore();
    const firstKey = `github:${first.row.id}:v${first.row.credential_version}`;
    const secondKey = `github:${second.row.id}:v${second.row.credential_version}`;
    entries.set(firstKey, {
      connectionKey: firstKey,
      idempotencyKey: `${firstKey}:${randomUUID()}`,
      platform: 'github',
      resourceId: first.row.id,
      userId: first.user.id,
      scopes: [GITHUB_USER_TOKEN_SCOPE],
      org: null,
      grantId: randomUUID(),
      state: 'in_flight',
      createdAt: Date.now(),
    });
    entries.set(secondKey, {
      connectionKey: secondKey,
      idempotencyKey: `${secondKey}:${randomUUID()}`,
      platform: 'github',
      resourceId: second.row.id,
      userId: second.user.id,
      scopes: [GITHUB_USER_TOKEN_SCOPE],
      org: null,
      grantId: randomUUID(),
      state: 'in_flight',
      createdAt: Date.now(),
    });
    const orphanUserId = randomUUID();
    const orphanGrantId = randomUUID();
    entries.set('gitlab:orphan-connection', {
      connectionKey: 'gitlab:orphan-connection',
      idempotencyKey: `gitlab:orphan-connection:${randomUUID()}`,
      platform: 'gitlab',
      resourceId: randomUUID(),
      integrationId: randomUUID(),
      userId: orphanUserId,
      scopes: [GITLAB_CREDENTIALS_READ_SCOPE],
      org: null,
      grantId: orphanGrantId,
      state: 'in_flight',
      createdAt: Date.now(),
    });
    let cursor: string | null = null;
    const dependencies: GitForgeBackfillDependencies = {
      ...testDependencies(),
      intentStore: store,
      reconcileCursorStore: {
        read: async () => cursor,
        write: async next => {
          cursor = next;
        },
      },
    };
    const batchSizes = { github: 0, bitbucketWorkspace: 0, bitbucketCodeReview: 0, gitlab: 0 };

    await runGitForgeGrantsBackfill({
      deadlineAt: Number.POSITIVE_INFINITY,
      batchSizes,
      reconcileBatchSize: 2,
      dependencies,
    });

    // Tick 1 spends its batch on the two still-eligible intents and checkpoints the page position.
    expect(mockRevokeMigratedGitForgeGrant).not.toHaveBeenCalled();
    expect(entries.size).toBe(3);
    expect(cursor).not.toBeNull();

    // Tick 2 resumes past that key, reaches the disconnected orphan, and wraps the pass.
    await runGitForgeGrantsBackfill({
      deadlineAt: Number.POSITIVE_INFINITY,
      batchSizes,
      reconcileBatchSize: 2,
      dependencies,
    });

    expect(mockRevokeMigratedGitForgeGrant).toHaveBeenCalledWith({
      grantId: orphanGrantId,
      userId: orphanUserId,
    });
    expect(entries.size).toBe(2);
    expect(cursor).toBeNull();
  });
});

describe('runGitForgeGrantsBackfill — round-5 regressions', () => {
  it('revokes a minted grant whose queued intent another tick already deleted', async () => {
    const { user, row } = await insertGithubAuthorization();
    const { store, entries } = testIntentStore();
    const connectionKey = `github:${row.id}:v${row.credential_version}`;
    let grantId: string | null = null;
    mockMigrateGitForgeGrant.mockImplementation(async input => {
      // Another tick's retirement frees the queue entry while this mint is still in flight.
      await store.remove(connectionKey, input.idempotencyKey);
      const created = await derivedGrantId(input);
      grantId = created.grantId;
      return created;
    });

    const summary = await runGitForgeGrantsBackfill({
      deadlineAt: Number.POSITIVE_INFINITY,
      batchSizes: only.github,
      dependencies: { ...testDependencies(), intentStore: store },
    });

    // The bind finds no intent and refuses; the grant this call minted is still ended.
    expect(summary.github.deferred).toBe(1);
    await expect(db.select().from(user_github_forge_grants)).resolves.toHaveLength(0);
    expect(mockRevokeMigratedGitForgeGrant).toHaveBeenCalledWith({
      grantId,
      userId: user.id,
    });
    expect(entries.size).toBe(0);
  });

  it('queues an unconfirmed late-mint revocation under the orphan key and drains it next tick', async () => {
    const { user, row } = await insertGithubAuthorization();
    const { store, entries } = testIntentStore();
    const connectionKey = `github:${row.id}:v${row.credential_version}`;
    let grantId: string | null = null;
    mockMigrateGitForgeGrant.mockImplementation(async input => {
      await store.remove(connectionKey, input.idempotencyKey);
      const created = await derivedGrantId(input);
      grantId = created.grantId;
      return created;
    });
    mockRevokeMigratedGitForgeGrant.mockResolvedValue({ kind: 'unavailable' });
    const dependencies = { ...testDependencies(), intentStore: store };

    await runGitForgeGrantsBackfill({
      deadlineAt: Number.POSITIVE_INFINITY,
      batchSizes: only.github,
      dependencies,
    });

    // The intent that would have carried the retry is gone, so the exact grant is queued itself.
    expect(entries.get(`orphan:${grantId}`)).toMatchObject({
      connectionKey: `orphan:${grantId}`,
      grantId,
      userId: user.id,
      state: 'retire',
    });

    mockRevokeMigratedGitForgeGrant.mockClear();
    mockRevokeMigratedGitForgeGrant.mockResolvedValue({ kind: 'revoked' });
    await runGitForgeGrantsBackfill({
      deadlineAt: Number.POSITIVE_INFINITY,
      batchSizes: { github: 0, bitbucketWorkspace: 0, bitbucketCodeReview: 0, gitlab: 0 },
      dependencies,
    });

    expect(mockRevokeMigratedGitForgeGrant).toHaveBeenCalledWith({
      grantId,
      userId: user.id,
    });
    expect(entries.size).toBe(0);
  });

  it('retires the grant of a replayed intent that UTS now refuses', async () => {
    const owner = await insertTestUser();
    const organization = await createTestOrganization('Round Five Replay', owner.id, 0);
    const { integrationId } = await insertBitbucketWorkspace({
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
    const connectionKey = `bitbucket-code-review:${config.id}:${integrationId}`;
    const seeded: GitForgeMigrationIntent = {
      connectionKey,
      idempotencyKey: `${connectionKey}:${randomUUID()}`,
      platform: 'bitbucket_code_review',
      resourceId: config.id,
      integrationId,
      userId: owner.id,
      scopes: CODE_REVIEW_SCOPES,
      org: organization.id,
      grantId: randomUUID(),
      state: 'in_flight',
      createdAt: Date.now(),
    };
    const { store, entries } = testIntentStore();
    entries.set(connectionKey, seeded);
    // The manager lost the role after the earlier tick's mint went unconfirmed.
    mockMigrateGitForgeGrant.mockResolvedValue({ kind: 'denied' });

    const summary = await runGitForgeGrantsBackfill({
      deadlineAt: Number.POSITIVE_INFINITY,
      batchSizes: only.bitbucketCodeReview,
      dependencies: { ...testDependencies(), intentStore: store },
    });

    expect(mockMigrateGitForgeGrant).toHaveBeenCalledWith(
      expect.objectContaining({ idempotencyKey: seeded.idempotencyKey, userId: owner.id })
    );
    // The replay may have committed before the refusal: its exact grant is ended, not dropped.
    expect(mockRevokeMigratedGitForgeGrant).toHaveBeenCalledWith({
      grantId: seeded.grantId,
      userId: owner.id,
    });
    expect(entries.size).toBe(0);
    expect(summary.bitbucketCodeReview.failed).toBe(1);
  });

  it('reads one bounded intent page per tick and resumes at its cursor', async () => {
    const { store, entries, scans } = testIntentStore();
    for (let index = 0; index < 3; index += 1) {
      const resourceId = randomUUID();
      const connectionKey = `bitbucket-workspace:${resourceId}:integration`;
      entries.set(connectionKey, {
        connectionKey,
        idempotencyKey: `${connectionKey}:${randomUUID()}`,
        platform: 'bitbucket_workspace',
        resourceId,
        userId: randomUUID(),
        scopes: [WORKSPACE_SCOPE],
        org: randomUUID(),
        grantId: randomUUID(),
        state: 'retire',
        createdAt: Date.now(),
      });
    }
    let cursor: string | null = null;
    const dependencies: GitForgeBackfillDependencies = {
      ...testDependencies(),
      intentStore: store,
      reconcileCursorStore: {
        read: async () => cursor,
        write: async next => {
          cursor = next;
        },
      },
    };
    const batchSizes = { github: 0, bitbucketWorkspace: 0, bitbucketCodeReview: 0, gitlab: 0 };
    const runTick = () =>
      runGitForgeGrantsBackfill({
        deadlineAt: Number.POSITIVE_INFINITY,
        batchSizes,
        reconcileBatchSize: 2,
        dependencies,
      });

    await runTick();

    // One page of at most the batch size, never the whole hash.
    expect(scans).toEqual([{ cursor: '0', count: 2 }]);
    expect(mockRevokeMigratedGitForgeGrant).toHaveBeenCalledTimes(2);
    expect(entries.size).toBe(1);
    const savedCursor = cursor;
    expect(savedCursor).not.toBeNull();

    mockRevokeMigratedGitForgeGrant.mockClear();
    await runTick();

    // The next tick resumes at the saved page position and restarts the pass after the last page.
    expect(scans[1]).toEqual({ cursor: savedCursor, count: 2 });
    expect(mockRevokeMigratedGitForgeGrant).toHaveBeenCalledTimes(1);
    expect(entries.size).toBe(0);
    expect(cursor).toBeNull();
  });

  it('writes no intent for a GitLab config whose enrolment never mints', async () => {
    const user = await insertTestUser();
    const { configId } = await insertGitlabConfig({
      owner: { type: 'user', id: user.id },
      createdByUserId: user.id,
    });
    // No usable project: the real enrolment returns not_eligible before it ever calls createGrant.
    await db
      .update(agent_configs)
      .set({ config: { repository_selection_mode: 'selected', selected_repository_ids: [] } })
      .where(eq(agent_configs.id, configId));
    const { store, entries, events } = testIntentStore();
    mockEnrollSelectedGitLabProjects.mockResolvedValue('not_eligible');

    const summary = await runGitForgeGrantsBackfill({
      deadlineAt: Number.POSITIVE_INFINITY,
      batchSizes: only.gitlab,
      dependencies: { ...testDependencies(), intentStore: store },
    });

    expect(mockMigrateGitForgeGrant).not.toHaveBeenCalled();
    expect(events).not.toContain('intent');
    expect(entries.size).toBe(0);
    expect(summary.gitlab.deferred).toBe(1);
  });
});

describe('runGitForgeGrantsBackfill — round-6 regressions', () => {
  it('retires a mismatched-subject GitLab intent instead of replaying another user’s grant', async () => {
    const creator = await insertTestUser();
    const author = await insertTestUser();
    const organization = await createTestOrganization('Backfill Subject Swap', creator.id, 0);
    await db.insert(organization_memberships).values({
      organization_id: organization.id,
      kilo_user_id: author.id,
      role: 'member',
    });
    const { configId, integrationId, oauthCredentialId } = await insertGitlabConfig({
      owner: { type: 'org', id: organization.id },
      createdByUserId: creator.id,
      authorizedByUserId: author.id,
    });
    const connectionKey = `gitlab:${integrationId}:oauth:${oauthCredentialId}:v1`;
    const oldGrantId = randomUUID();
    const { store, entries } = testIntentStore();
    // Tick 1 had selected the creator while the author was absent and left an ambiguous intent.
    entries.set(connectionKey, {
      connectionKey,
      idempotencyKey: `${connectionKey}:${randomUUID()}`,
      platform: 'gitlab',
      resourceId: configId,
      integrationId,
      userId: creator.id,
      scopes: [GITLAB_CREDENTIALS_READ_SCOPE],
      org: organization.id,
      grantId: oldGrantId,
      state: 'in_flight',
      createdAt: Date.now(),
    });
    let enrolledUserId: string | null = null;
    mockEnrollSelectedGitLabProjects.mockImplementation(
      async (_owner, userId, _onCommit, _expected, createGrant) => {
        enrolledUserId = userId;
        await createGrant?.({ scopes: [GITLAB_CREDENTIALS_READ_SCOPE], org: organization.id });
        return 'enrolled';
      }
    );

    const summary = await runGitForgeGrantsBackfill({
      deadlineAt: Number.POSITIVE_INFINITY,
      batchSizes: only.gitlab,
      dependencies: { ...testDependencies(), intentStore: store },
    });

    expect(enrolledUserId).toBe(author.id);
    expect(mockRevokeMigratedGitForgeGrant).toHaveBeenCalledWith({
      grantId: oldGrantId,
      userId: creator.id,
    });
    expect(mockMigrateGitForgeGrant).toHaveBeenCalledWith(
      expect.objectContaining({ userId: author.id, org: organization.id })
    );
    expect(summary.gitlab.enrolled).toBe(1);
  });

  it('persists the unexamined suffix of a scan page when the reconciliation budget cuts it short', async () => {
    const { store, entries, scans } = testIntentStore();
    const keys: string[] = [];
    const grantIds: string[] = [];
    for (let index = 0; index < 3; index += 1) {
      const resourceId = `00000000-0000-4000-8000-00000000000${index + 1}`;
      const connectionKey = `bitbucket-workspace:${resourceId}:integration`;
      const grantId = randomUUID();
      keys.push(connectionKey);
      grantIds.push(grantId);
      entries.set(connectionKey, {
        connectionKey,
        idempotencyKey: `${connectionKey}:${randomUUID()}`,
        platform: 'bitbucket_workspace',
        resourceId,
        userId: randomUUID(),
        scopes: [WORKSPACE_SCOPE],
        org: randomUUID(),
        grantId,
        state: 'retire',
        createdAt: Date.now(),
      });
    }
    let cursor: string | null = null;
    const dependencies: GitForgeBackfillDependencies = {
      ...testDependencies(),
      intentStore: store,
      reconcileCursorStore: {
        read: async () => cursor,
        write: async next => {
          cursor = next;
        },
      },
    };
    const batchSizes = { github: 0, bitbucketWorkspace: 0, bitbucketCodeReview: 0, gitlab: 0 };
    // Tick 1: entry 0 times out and stays queued, consuming the reconciliation budget before entries 1 and 2.
    let now = 1_000;
    const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => now);
    mockRevokeMigratedGitForgeGrant.mockImplementationOnce(async () => {
      now = 25_000;
      return { kind: 'unavailable' };
    });
    try {
      await runGitForgeGrantsBackfill({
        deadlineAt: 100_000,
        batchSizes,
        reconcileBatchSize: 3,
        dependencies,
      });

      expect(scans).toHaveLength(1);
      expect(cursor).not.toBeNull();
      expect(entries.has(keys[0])).toBe(true);
      expect(entries.has(keys[1])).toBe(true);
      expect(entries.has(keys[2])).toBe(true);

      // Tick 2 resumes directly on entries 1 and 2 without re-running entry 0 or re-scanning the hash.
      now = 1_000;
      mockRevokeMigratedGitForgeGrant.mockClear();
      mockRevokeMigratedGitForgeGrant.mockResolvedValue({ kind: 'revoked' });
      await runGitForgeGrantsBackfill({
        deadlineAt: 100_000,
        batchSizes,
        reconcileBatchSize: 3,
        dependencies,
      });

      expect(scans).toHaveLength(1);
      expect(mockRevokeMigratedGitForgeGrant).toHaveBeenCalledTimes(2);
      expect(mockRevokeMigratedGitForgeGrant).toHaveBeenCalledWith(
        expect.objectContaining({ grantId: grantIds[1] })
      );
      expect(mockRevokeMigratedGitForgeGrant).toHaveBeenCalledWith(
        expect.objectContaining({ grantId: grantIds[2] })
      );
      expect(entries.has(keys[0])).toBe(true);
      expect(entries.has(keys[1])).toBe(false);
      expect(entries.has(keys[2])).toBe(false);
      expect(cursor).toBeNull();
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('retires even a first-claim refusal through the fenced path', async () => {
    const { user, row } = await insertGithubAuthorization();
    const { store, entries } = testIntentStore();
    mockMigrateGitForgeGrant.mockResolvedValue({ kind: 'denied' });

    const summary = await runGitForgeGrantsBackfill({
      deadlineAt: Number.POSITIVE_INFINITY,
      batchSizes: only.github,
      dependencies: { ...testDependencies(), intentStore: store },
    });

    expect(summary.github.failed).toBe(1);
    expect(mockRevokeMigratedGitForgeGrant).toHaveBeenCalledTimes(1);
    expect(mockRevokeMigratedGitForgeGrant).toHaveBeenCalledWith(
      expect.objectContaining({ userId: user.id })
    );
    expect(entries.has(`github:${row.id}:v1`)).toBe(false);
  });
});
