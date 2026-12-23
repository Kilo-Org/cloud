import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import {
  agent_configs,
  organizations,
  platform_access_token_credentials,
  platform_integrations,
  platform_oauth_credentials,
  type PlatformIntegration,
} from '@kilocode/db/schema';
import {
  GITLAB_CREDENTIALS_READ_SCOPE,
  UTS_WORKFLOW_GRANT_MIGRATE_GIT_FORGE_PATH,
  UTS_WORKFLOW_GRANT_MIGRATE_GIT_FORGE_REVOKE_PATH,
  UTS_WORKFLOW_GRANT_MIGRATE_GIT_FORGE_SCOPE,
  WorkflowGrantMigrateGitForgeRequestSchema,
  WorkflowGrantMigrateGitForgeRevokeRequestSchema,
} from '@kilocode/uts-contracts';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import {
  GITLAB_FORGE_GRANT_METADATA_KEY,
  readGitLabForgeGrantBinding,
} from '@kilocode/worker-utils/gitlab-credential';
import { stsServiceTokenFrom } from '@kilocode/web-shared/lib/sts-service-tokens';
import { gitForgeUtsConnection } from '../git-forge-grants';
import type * as ForgeGrantModule from './forge-grant';
import type {
  GitLabCredentialActor,
  GitLabForgeGrantCreate,
  GitLabForgeGrantEnrollmentOptions,
  SkippedGitLabRepository,
} from './forge-grant';
import type { DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import type { AgentConfigOwner } from '@/lib/agent-config/db/agent-configs';
import {
  backfillGitLabForgeGrants,
  gitlabForgeGrantMigrationIdempotencyKey,
  isGitLabForgeGrantBackfillEnabled,
} from './forge-grant-backfill';

type PreparedProject = { token: string; credentialId: string; credentialVersion: number };

const mockPrepareProject = jest.fn<
  Promise<PreparedProject>,
  [PlatformIntegration, string, GitLabCredentialActor, AbortSignal?]
>();

jest.mock('@kilocode/web-shared/lib/sts-service-tokens', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/sts-service-tokens'),
  stsServiceTokenFrom: jest.fn(),
}));

jest.mock('../git-forge-grants', () => ({
  ...jest.requireActual('../git-forge-grants'),
  gitForgeUtsConnection: jest.fn(),
}));

jest.mock('../../gitlab-service', () => {
  const actualForgeGrant = jest.requireActual<typeof ForgeGrantModule>('./forge-grant');
  return {
    enrollSelectedGitLabProjects: (
      owner: AgentConfigOwner,
      userId: string,
      onCommitInTx?: (
        tx: DrizzleTransaction,
        skippedProjects: readonly SkippedGitLabRepository[]
      ) => Promise<boolean>,
      expectedConfig?: { id: string; configRevision: number; updatedAt: string },
      createGrant?: GitLabForgeGrantCreate,
      options?: GitLabForgeGrantEnrollmentOptions
    ) =>
      actualForgeGrant.enrollGitLabForgeGrant(
        owner,
        userId,
        (integration, projectId, actor, signal) =>
          mockPrepareProject(integration, projectId, actor, signal),
        onCommitInTx,
        expectedConfig,
        createGrant,
        options
      ),
  };
});

const mockStsServiceTokenFrom = jest.mocked(stsServiceTokenFrom);
const mockGitForgeUtsConnection = jest.mocked(gitForgeUtsConnection);
let fetchSpy: jest.SpyInstance;

const utsIssuer = 'https://uts.example.test';
const stsIssuer = 'https://sts.example.test';
const syntheticStsToken = 'synthetic-sts-token';
const providerBase = 'https://gitlab.example.test';
const syntheticProjectToken = 'fixture-project-token';
const originalFlag = process.env.UTS_GITLAB_FORGE_GRANT_BACKFILL;

beforeAll(() => {
  fetchSpy = jest.spyOn(globalThis, 'fetch');
});

async function clearGitLabFixtures(): Promise<void> {
  await db.delete(platform_integrations).where(eq(platform_integrations.platform, 'gitlab'));
  await db.delete(agent_configs).where(eq(agent_configs.platform, 'gitlab'));
}

beforeEach(async () => {
  jest.clearAllMocks();
  await clearGitLabFixtures();
  process.env.UTS_GITLAB_FORGE_GRANT_BACKFILL = 'on';
  mockGitForgeUtsConnection.mockResolvedValue({
    environment: 'production',
    issuer: utsIssuer,
    sts: stsIssuer,
  });
  mockStsServiceTokenFrom.mockResolvedValue(syntheticStsToken);
});

afterAll(async () => {
  fetchSpy.mockRestore();
  if (originalFlag === undefined) delete process.env.UTS_GITLAB_FORGE_GRANT_BACKFILL;
  else process.env.UTS_GITLAB_FORGE_GRANT_BACKFILL = originalFlag;
  await clearGitLabFixtures();
});

async function seedGitLabConnection(options?: {
  ownerType?: 'user' | 'org';
  integrationType?: 'oauth' | 'pat';
  metadata?: Record<string, unknown> | null;
  authorizedAt?: string;
  projectId?: number;
}) {
  const user = await insertTestUser();
  const ownerType = options?.ownerType ?? 'user';
  const integrationType = options?.integrationType ?? 'oauth';
  const projectId = options?.projectId ?? 42;
  const authorizedAt = options?.authorizedAt ?? '2026-06-01T12:00:00.000Z';

  let organizationId: string | null = null;
  if (ownerType === 'org') {
    organizationId = randomUUID();
    await db.insert(organizations).values({
      id: organizationId,
      name: `GitLab org ${organizationId.slice(0, 8)}`,
    });
  }

  const [config] = await db
    .insert(agent_configs)
    .values({
      owned_by_user_id: ownerType === 'user' ? user.id : null,
      owned_by_organization_id: organizationId,
      agent_type: 'code_review',
      platform: 'gitlab',
      config: { repository_selection_mode: 'selected', selected_repository_ids: [projectId] },
      is_enabled: true,
      created_by: user.id,
    })
    .returning({ id: agent_configs.id, configRevision: agent_configs.config_revision });

  const [integration] = await db
    .insert(platform_integrations)
    .values({
      owned_by_user_id: ownerType === 'user' ? user.id : null,
      owned_by_organization_id: organizationId,
      created_by_user_id: user.id,
      platform: 'gitlab',
      integration_type: integrationType,
      integration_status: 'active',
      platform_account_id: '98',
      metadata:
        options && 'metadata' in options ? options.metadata : { gitlab_instance_url: providerBase },
    })
    .returning({ id: platform_integrations.id });

  if (integrationType === 'oauth') {
    await db.insert(platform_oauth_credentials).values({
      platform_integration_id: integration.id,
      authorized_by_user_id: user.id,
      provider_subject_id: '98',
      provider_subject_login: 'gitlab-user',
      access_token_encrypted: 'synthetic-oauth-envelope',
      credential_version: 1,
      created_at: authorizedAt,
    });
  } else {
    await db.insert(platform_access_token_credentials).values({
      platform_integration_id: integration.id,
      provider_credential_type: 'personal_access_token',
      provider_resource_id: null,
      provider_base_url: providerBase,
      authorized_by_user_id: user.id,
      token_encrypted: 'synthetic-pat-envelope',
      credential_version: 1,
      provider_verified_at: authorizedAt,
      created_at: authorizedAt,
    });
  }

  const [projectCredential] = await db
    .insert(platform_access_token_credentials)
    .values({
      platform_integration_id: integration.id,
      provider_credential_type: 'project_access_token',
      provider_resource_id: String(projectId),
      provider_base_url: providerBase,
      token_encrypted: 'synthetic-project-envelope',
      credential_version: 3,
      provider_metadata: {
        providerCredentialId: '4',
        authorizedAccountId: '98',
        expiresOn: '2031-01-01',
      },
    })
    .returning({ id: platform_access_token_credentials.id });

  return {
    userId: user.id,
    organizationId,
    configId: config.id,
    configRevision: config.configRevision,
    integrationId: integration.id,
    projectCredentialId: projectCredential.id,
    projectId,
    authorizedAt,
  };
}

function jsonResponse(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

it('is a complete no-op with zero DB or UTS calls when the flag is off', async () => {
  await seedGitLabConnection();
  delete process.env.UTS_GITLAB_FORGE_GRANT_BACKFILL;
  expect(isGitLabForgeGrantBackfillEnabled()).toBe(false);

  const selectSpy = jest.spyOn(db, 'select');
  try {
    const summary = await backfillGitLabForgeGrants(Date.now() + 30_000);
    expect(summary).toEqual({
      enabled: false,
      scanned: 0,
      enrolled: 0,
      skipped: 0,
      unavailable: 0,
    });
    expect(selectSpy).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(mockStsServiceTokenFrom).not.toHaveBeenCalled();
  } finally {
    selectSpy.mockRestore();
  }
});

it('mints a migration grant on 201 and enrolls both personal OAuth and org PAT connections', async () => {
  const personal = await seedGitLabConnection({
    ownerType: 'user',
    integrationType: 'oauth',
    authorizedAt: '2026-05-01T10:30:00.000Z',
  });
  const orgConn = await seedGitLabConnection({
    ownerType: 'org',
    integrationType: 'pat',
    authorizedAt: '2026-05-02T11:45:00.000Z',
    projectId: 77,
  });

  const personalGrantId = randomUUID();
  const orgGrantId = randomUUID();
  const projectCredByIntegration = new Map([
    [personal.integrationId, personal.projectCredentialId],
    [orgConn.integrationId, orgConn.projectCredentialId],
  ]);

  mockPrepareProject.mockImplementation(async integration => ({
    token: syntheticProjectToken,
    credentialId: projectCredByIntegration.get(integration.id)!,
    credentialVersion: 3,
  }));

  const seenMintBodies: Array<Record<string, unknown>> = [];
  fetchSpy.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    expect(url).toBe(`${utsIssuer}${UTS_WORKFLOW_GRANT_MIGRATE_GIT_FORGE_PATH}`);
    expect(init?.method).toBe('POST');
    expect(init?.headers).toMatchObject({
      Authorization: `Bearer ${syntheticStsToken}`,
      'Content-Type': 'application/json',
    });
    const parsed = WorkflowGrantMigrateGitForgeRequestSchema.parse(
      JSON.parse(String(init?.body ?? '{}'))
    );
    seenMintBodies.push(parsed);
    const grantId = parsed.org ? orgGrantId : personalGrantId;
    return jsonResponse({ grant_id: grantId }, 201);
  });

  const summary = await backfillGitLabForgeGrants(Date.now() + 30_000);
  expect(summary).toEqual({
    enabled: true,
    scanned: 2,
    enrolled: 2,
    skipped: 0,
    unavailable: 0,
  });

  expect(mockStsServiceTokenFrom).toHaveBeenCalledWith(stsIssuer, {
    audience: 'uts',
    scope: UTS_WORKFLOW_GRANT_MIGRATE_GIT_FORGE_SCOPE,
  });
  expect(seenMintBodies).toEqual(
    expect.arrayContaining([
      {
        user_id: personal.userId,
        scopes: [GITLAB_CREDENTIALS_READ_SCOPE],
        authorized_at: personal.authorizedAt,
        idempotency_key: gitlabForgeGrantMigrationIdempotencyKey(
          personal.integrationId,
          personal.authorizedAt
        ),
      },
      {
        user_id: orgConn.userId,
        scopes: [GITLAB_CREDENTIALS_READ_SCOPE],
        org: orgConn.organizationId,
        authorized_at: orgConn.authorizedAt,
        idempotency_key: gitlabForgeGrantMigrationIdempotencyKey(
          orgConn.integrationId,
          orgConn.authorizedAt
        ),
      },
    ])
  );

  const [personalRow] = await db
    .select({ metadata: platform_integrations.metadata })
    .from(platform_integrations)
    .where(eq(platform_integrations.id, personal.integrationId));
  expect(readGitLabForgeGrantBinding(personalRow?.metadata)).toMatchObject({
    grant_id: personalGrantId,
    subject_user_id: personal.userId,
    organization_id: null,
    provider_account_id: '98',
    config_id: personal.configId,
  });

  const [orgRow] = await db
    .select({ metadata: platform_integrations.metadata })
    .from(platform_integrations)
    .where(eq(platform_integrations.id, orgConn.integrationId));
  expect(readGitLabForgeGrantBinding(orgRow?.metadata)).toMatchObject({
    grant_id: orgGrantId,
    subject_user_id: orgConn.userId,
    organization_id: orgConn.organizationId,
    provider_account_id: '98',
    config_id: orgConn.configId,
  });

  // Already-enrolled connections are not scanned on subsequent ticks.
  fetchSpy.mockClear();
  const secondRun = await backfillGitLabForgeGrants(Date.now() + 30_000);
  expect(secondRun).toEqual({
    enabled: true,
    scanned: 0,
    enrolled: 0,
    skipped: 0,
    unavailable: 0,
  });
  expect(fetchSpy).not.toHaveBeenCalled();
});

it('revokes an abandoned migration grant via /migrate-git-forge/revoke when project prep fails', async () => {
  const conn = await seedGitLabConnection();
  const mintedGrantId = randomUUID();
  const calls: Array<{ url: string; body: unknown }> = [];

  fetchSpy.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const body = JSON.parse(String(init?.body ?? '{}'));
    calls.push({ url, body });
    if (url.endsWith(UTS_WORKFLOW_GRANT_MIGRATE_GIT_FORGE_PATH)) {
      return jsonResponse({ grant_id: mintedGrantId }, 201);
    }
    if (url.endsWith(UTS_WORKFLOW_GRANT_MIGRATE_GIT_FORGE_REVOKE_PATH)) {
      const parsed = WorkflowGrantMigrateGitForgeRevokeRequestSchema.parse(body);
      expect(parsed).toEqual({ grant_id: mintedGrantId, user_id: conn.userId });
      return jsonResponse({ revoked: true }, 200);
    }
    throw new Error(`Unexpected fetch URL: ${url}`);
  });

  mockPrepareProject.mockRejectedValue(new Error('GitLab upstream 500'));

  const summary = await backfillGitLabForgeGrants(Date.now() + 30_000);
  expect(summary).toEqual({
    enabled: true,
    scanned: 1,
    enrolled: 0,
    skipped: 0,
    unavailable: 1,
  });
  expect(calls.map(c => c.url)).toEqual([
    `${utsIssuer}${UTS_WORKFLOW_GRANT_MIGRATE_GIT_FORGE_PATH}`,
    `${utsIssuer}${UTS_WORKFLOW_GRANT_MIGRATE_GIT_FORGE_REVOKE_PATH}`,
  ]);

  const [row] = await db
    .select({ metadata: platform_integrations.metadata })
    .from(platform_integrations)
    .where(eq(platform_integrations.id, conn.integrationId));
  expect(readGitLabForgeGrantBinding(row?.metadata)).toBeNull();
});

it('revokes an abandoned grant and preserves tombstone if connection is tombstoned mid-flight', async () => {
  const conn = await seedGitLabConnection();
  const mintedGrantId = randomUUID();
  const revokeBodies: unknown[] = [];

  fetchSpy.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const body = JSON.parse(String(init?.body ?? '{}'));
    if (url.endsWith(UTS_WORKFLOW_GRANT_MIGRATE_GIT_FORGE_PATH)) {
      return jsonResponse({ grant_id: mintedGrantId }, 201);
    }
    if (url.endsWith(UTS_WORKFLOW_GRANT_MIGRATE_GIT_FORGE_REVOKE_PATH)) {
      revokeBodies.push(WorkflowGrantMigrateGitForgeRevokeRequestSchema.parse(body));
      return jsonResponse({ revoked: true }, 200);
    }
    throw new Error(`Unexpected fetch URL: ${url}`);
  });

  mockPrepareProject.mockImplementation(async () => {
    // Concurrent disconnect writes a null tombstone while provider work is running.
    await db
      .update(platform_integrations)
      .set({
        metadata: {
          gitlab_instance_url: providerBase,
          [GITLAB_FORGE_GRANT_METADATA_KEY]: null,
        },
      })
      .where(eq(platform_integrations.id, conn.integrationId));
    return {
      token: syntheticProjectToken,
      credentialId: conn.projectCredentialId,
      credentialVersion: 3,
    };
  });

  const summary = await backfillGitLabForgeGrants(Date.now() + 30_000);
  expect(summary).toEqual({
    enabled: true,
    scanned: 1,
    enrolled: 0,
    skipped: 1,
    unavailable: 0,
  });
  expect(revokeBodies).toEqual([{ grant_id: mintedGrantId, user_id: conn.userId }]);

  const [row] = await db
    .select({ metadata: platform_integrations.metadata })
    .from(platform_integrations)
    .where(eq(platform_integrations.id, conn.integrationId));
  expect(row?.metadata).toMatchObject({ [GITLAB_FORGE_GRANT_METADATA_KEY]: null });
});

it('never selects or modifies connections carrying a uts_forge_grant: null tombstone', async () => {
  const tombstoned = await seedGitLabConnection({
    metadata: {
      gitlab_instance_url: providerBase,
      [GITLAB_FORGE_GRANT_METADATA_KEY]: null,
    },
  });

  const summary = await backfillGitLabForgeGrants(Date.now() + 30_000);
  expect(summary).toEqual({
    enabled: true,
    scanned: 0,
    enrolled: 0,
    skipped: 0,
    unavailable: 0,
  });
  expect(fetchSpy).not.toHaveBeenCalled();
  expect(mockPrepareProject).not.toHaveBeenCalled();

  const [row] = await db
    .select({ metadata: platform_integrations.metadata })
    .from(platform_integrations)
    .where(eq(platform_integrations.id, tombstoned.integrationId));
  expect(row?.metadata).toEqual({
    gitlab_instance_url: providerBase,
    [GITLAB_FORGE_GRANT_METADATA_KEY]: null,
  });
});

it.each([
  { status: 403, error: 'sso_required' },
  { status: 403, error: 'subject_revoked' },
  { status: 403, error: 'org_denied' },
  { status: 404, error: 'subject_not_found' },
])(
  'counts $status $error as non-retryable skipped without revoking or writing metadata',
  async ({ status, error }) => {
    const conn = await seedGitLabConnection();
    fetchSpy.mockResolvedValue(jsonResponse({ error }, status));

    const summary = await backfillGitLabForgeGrants(Date.now() + 30_000);
    expect(summary).toEqual({
      enabled: true,
      scanned: 1,
      enrolled: 0,
      skipped: 1,
      unavailable: 0,
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(mockPrepareProject).not.toHaveBeenCalled();

    const [row] = await db
      .select({ metadata: platform_integrations.metadata })
      .from(platform_integrations)
      .where(eq(platform_integrations.id, conn.integrationId));
    expect(row?.metadata).toEqual({ gitlab_instance_url: providerBase });
  }
);

it('counts 503 and network failures as unavailable without failing the rest of the batch', async () => {
  const first = await seedGitLabConnection();
  const second = await seedGitLabConnection();
  const third = await seedGitLabConnection();

  const orderedIds = [first.integrationId, second.integrationId, third.integrationId].sort();
  const credByIntegration = new Map([
    [first.integrationId, first.projectCredentialId],
    [second.integrationId, second.projectCredentialId],
    [third.integrationId, third.projectCredentialId],
  ]);
  const thirdGrantId = randomUUID();

  mockPrepareProject.mockImplementation(async integration => ({
    token: syntheticProjectToken,
    credentialId: credByIntegration.get(integration.id)!,
    credentialVersion: 3,
  }));

  let callCount = 0;
  fetchSpy.mockImplementation(async () => {
    callCount += 1;
    if (callCount === 1) return jsonResponse({ error: 'temporarily_unavailable' }, 503);
    if (callCount === 2) throw new TypeError('fetch failed');
    return jsonResponse({ grant_id: thirdGrantId }, 201);
  });

  const summary = await backfillGitLabForgeGrants(Date.now() + 30_000);
  expect(summary).toEqual({
    enabled: true,
    scanned: 3,
    enrolled: 1,
    skipped: 0,
    unavailable: 2,
  });

  const [thirdRow] = await db
    .select({ metadata: platform_integrations.metadata })
    .from(platform_integrations)
    .where(eq(platform_integrations.id, orderedIds[2]));
  expect(readGitLabForgeGrantBinding(thirdRow?.metadata)?.grant_id).toBe(thirdGrantId);
});
