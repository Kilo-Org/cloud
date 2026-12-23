import { randomUUID } from 'node:crypto';
import { TRPCError } from '@trpc/server';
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
import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import type { RedisClient } from '@kilocode/web-shared/lib/redis';
import { stsServiceTokenFrom } from '@kilocode/web-shared/lib/sts-service-tokens';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import {
  GITLAB_FORGE_GRANT_METADATA_KEY,
  readGitLabForgeGrantBinding,
} from '@kilocode/worker-utils/gitlab-credential';
import type { AgentConfigOwner } from '@/lib/agent-config/db/agent-configs';
import { gitForgeUtsConnection } from '../git-forge-grants';
import {
  GitLabAuthenticationError,
  GitLabProjectAccessTokenPermissionError,
  GitLabProjectAccessTokenRequestError,
} from './adapter';
import type * as ForgeGrantModule from './forge-grant';
import type {
  GitLabCredentialActor,
  GitLabForgeGrantCreate,
  GitLabForgeGrantEnrollmentOptions,
  SkippedGitLabRepository,
} from './forge-grant';
import {
  GITLAB_FORGE_GRANT_BACKFILL_COOLDOWN_KEY_PREFIX,
  GITLAB_FORGE_GRANT_BACKFILL_CURSOR_KEY,
  GITLAB_FORGE_GRANT_BACKFILL_LOCK_KEY,
  GITLAB_FORGE_GRANT_BACKFILL_PENDING_REVOKES_KEY,
  backfillGitLabForgeGrants,
  isGitLabForgeGrantBackfillEnabled,
} from './forge-grant-backfill';

type PreparedProject = { token: string; credentialId: string; credentialVersion: number };

const mockPrepareProject = jest.fn<
  Promise<PreparedProject>,
  [PlatformIntegration, string, GitLabCredentialActor, AbortSignal?]
>();

const mockGetDeferredRedisClient = jest.fn<Promise<RedisClient>, []>();

const redisStrings = new Map<string, { value: string; ex?: number }>();
const redisHashes = new Map<string, Map<string, string>>();
const redisHashTtls = new Map<string, number>();

const mockRedisClient = {
  set: jest.fn(async (key: string, value: string, opts?: { nx?: boolean; ex?: number }) => {
    if (opts?.nx && redisStrings.has(key)) return null;
    redisStrings.set(key, { value, ex: opts?.ex });
    return 'OK' as const;
  }),
  get: jest.fn(async (key: string) => redisStrings.get(key)?.value ?? null),
  del: jest.fn(async (key: string) => Number(redisStrings.delete(key))),
  mget: jest.fn(async (...keys: string[]) => keys.map(key => redisStrings.get(key)?.value ?? null)),
  eval: jest.fn(async (_script: string, keys: string[], args: string[]) => {
    const key = keys[0];
    const token = args[0];
    if (key !== undefined && redisStrings.get(key)?.value === token) {
      redisStrings.delete(key);
      return 1;
    }
    return 0;
  }),
  hlen: jest.fn(async (key: string) => redisHashes.get(key)?.size ?? 0),
  hexists: jest.fn(async (key: string, field: string) =>
    redisHashes.get(key)?.has(field) ? 1 : 0
  ),
  hset: jest.fn(async (key: string, record: Record<string, string>) => {
    let hash = redisHashes.get(key);
    if (!hash) {
      hash = new Map();
      redisHashes.set(key, hash);
    }
    let added = 0;
    for (const [field, value] of Object.entries(record)) {
      if (!hash.has(field)) added += 1;
      hash.set(field, value);
    }
    return added;
  }),
  hdel: jest.fn(async (key: string, field: string) => {
    const hash = redisHashes.get(key);
    if (!hash) return 0;
    const deleted = Number(hash.delete(field));
    if (hash.size === 0) redisHashes.delete(key);
    return deleted;
  }),
  hscan: jest.fn(async (key: string, _cursor: string) => {
    const hash = redisHashes.get(key);
    const flat: string[] = [];
    if (hash) {
      for (const [field, value] of hash.entries()) {
        flat.push(field, value);
      }
    }
    return ['0', flat] as [string, string[]];
  }),
  expire: jest.fn(async (key: string, seconds: number) => {
    if (redisHashes.has(key)) {
      redisHashTtls.set(key, seconds);
      return 1;
    }
    const existing = redisStrings.get(key);
    if (existing) {
      redisStrings.set(key, { value: existing.value, ex: seconds });
      return 1;
    }
    return 0;
  }),
} as unknown as RedisClient;

jest.mock('@kilocode/web-shared/lib/redis', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/redis'),
  getDeferredRedisClient: () => mockGetDeferredRedisClient(),
}));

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
  redisStrings.clear();
  redisHashes.clear();
  redisHashTtls.clear();
  await clearGitLabFixtures();
  process.env.UTS_GITLAB_FORGE_GRANT_BACKFILL = 'on';
  mockGetDeferredRedisClient.mockResolvedValue(mockRedisClient);
  mockGitForgeUtsConnection.mockResolvedValue({
    environment: 'production',
    issuer: utsIssuer,
    sts: stsIssuer,
  });
  mockStsServiceTokenFrom.mockResolvedValue(syntheticStsToken);
});

afterAll(() => {
  fetchSpy.mockRestore();
  if (originalFlag === undefined) delete process.env.UTS_GITLAB_FORGE_GRANT_BACKFILL;
  else process.env.UTS_GITLAB_FORGE_GRANT_BACKFILL = originalFlag;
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

async function seedBulkOrgGitLabConnections(count: number) {
  const user = await insertTestUser();
  const authorizedAt = '2026-06-01T12:00:00.000Z';
  const orgIds = Array.from({ length: count }, () => randomUUID());

  await db.insert(organizations).values(
    orgIds.map(id => ({
      id,
      name: `GitLab bulk org ${id.slice(0, 8)}`,
    }))
  );

  await db.insert(agent_configs).values(
    orgIds.map(organizationId => ({
      owned_by_user_id: null,
      owned_by_organization_id: organizationId,
      agent_type: 'code_review' as const,
      platform: 'gitlab' as const,
      config: { repository_selection_mode: 'selected', selected_repository_ids: [42] },
      is_enabled: true,
      created_by: user.id,
    }))
  );

  const insertedIntegrations = await db
    .insert(platform_integrations)
    .values(
      orgIds.map(organizationId => ({
        owned_by_user_id: null,
        owned_by_organization_id: organizationId,
        created_by_user_id: user.id,
        platform: 'gitlab' as const,
        integration_type: 'pat' as const,
        integration_status: 'active' as const,
        platform_account_id: '98',
        metadata: { gitlab_instance_url: providerBase },
      }))
    )
    .returning({
      id: platform_integrations.id,
      organizationId: platform_integrations.owned_by_organization_id,
    });

  await db.insert(platform_access_token_credentials).values(
    insertedIntegrations.map(row => ({
      platform_integration_id: row.id,
      provider_credential_type: 'personal_access_token' as const,
      provider_resource_id: null,
      provider_base_url: providerBase,
      authorized_by_user_id: user.id,
      token_encrypted: 'synthetic-pat-envelope',
      credential_version: 1,
      provider_verified_at: authorizedAt,
      created_at: authorizedAt,
    }))
  );

  const projectCreds = await db
    .insert(platform_access_token_credentials)
    .values(
      insertedIntegrations.map(row => ({
        platform_integration_id: row.id,
        provider_credential_type: 'project_access_token' as const,
        provider_resource_id: '42',
        provider_base_url: providerBase,
        token_encrypted: 'synthetic-project-envelope',
        credential_version: 3,
        provider_metadata: {
          providerCredentialId: '4',
          authorizedAccountId: '98',
          expiresOn: '2031-01-01',
        },
      }))
    )
    .returning({
      id: platform_access_token_credentials.id,
      integrationId: platform_access_token_credentials.platform_integration_id,
    });

  const projectCredByIntegration = new Map(projectCreds.map(row => [row.integrationId, row.id]));
  const items = insertedIntegrations
    .map(row => ({
      userId: user.id,
      organizationId: row.organizationId!,
      integrationId: row.id,
      projectCredentialId: projectCredByIntegration.get(row.id)!,
    }))
    .sort((a, b) =>
      a.integrationId < b.integrationId ? -1 : a.integrationId > b.integrationId ? 1 : 0
    );

  return items;
}

function jsonResponse(
  body: unknown,
  status: number,
  extraHeaders?: Record<string, string>
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...extraHeaders },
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

it('skips cleanly without scanning or touching UTS when another tick holds the single-flight lock', async () => {
  await seedGitLabConnection();
  redisStrings.set(GITLAB_FORGE_GRANT_BACKFILL_LOCK_KEY, {
    value: 'other-tick-token',
    ex: 120,
  });

  const selectSpy = jest.spyOn(db, 'select');
  try {
    const summary = await backfillGitLabForgeGrants(Date.now() + 30_000);
    expect(summary).toEqual({
      enabled: true,
      scanned: 0,
      enrolled: 0,
      skipped: 0,
      unavailable: 0,
    });
    expect(selectSpy).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(redisStrings.get(GITLAB_FORGE_GRANT_BACKFILL_LOCK_KEY)?.value).toBe('other-tick-token');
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

  const seenRequests: Array<{
    url: string;
    method: string | undefined;
    headers: HeadersInit | undefined;
    rawBody: Record<string, unknown>;
  }> = [];
  fetchSpy.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const rawBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    seenRequests.push({ url, method: init?.method, headers: init?.headers, rawBody });
    const grantId = typeof rawBody.org === 'string' ? orgGrantId : personalGrantId;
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
  expect(redisStrings.has(GITLAB_FORGE_GRANT_BACKFILL_LOCK_KEY)).toBe(false);

  expect(mockStsServiceTokenFrom).toHaveBeenCalledWith(stsIssuer, {
    audience: 'uts',
    scope: UTS_WORKFLOW_GRANT_MIGRATE_GIT_FORGE_SCOPE,
  });
  expect(seenRequests).toHaveLength(2);
  for (const request of seenRequests) {
    expect(request.url).toBe(`${utsIssuer}${UTS_WORKFLOW_GRANT_MIGRATE_GIT_FORGE_PATH}`);
    expect(request.method).toBe('POST');
    expect(request.headers).toMatchObject({
      Authorization: `Bearer ${syntheticStsToken}`,
      'Content-Type': 'application/json',
    });
  }
  const parsedMintBodies = seenRequests.map(request =>
    WorkflowGrantMigrateGitForgeRequestSchema.parse(request.rawBody)
  );
  expect(parsedMintBodies).toEqual(
    expect.arrayContaining([
      {
        user_id: personal.userId,
        scopes: [GITLAB_CREDENTIALS_READ_SCOPE],
        authorized_at: personal.authorizedAt,
        idempotency_key: expect.stringMatching(
          new RegExp(`^gitlab-backfill:${personal.integrationId}:[0-9a-f-]{36}$`)
        ),
      },
      {
        user_id: orgConn.userId,
        scopes: [GITLAB_CREDENTIALS_READ_SCOPE],
        org: orgConn.organizationId,
        authorized_at: orgConn.authorizedAt,
        idempotency_key: expect.stringMatching(
          new RegExp(`^gitlab-backfill:${orgConn.integrationId}:[0-9a-f-]{36}$`)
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

it('revokes an abandoned migration grant via /migrate-git-forge/revoke when project prep fails and uses a distinct idempotency_key on retry', async () => {
  const conn = await seedGitLabConnection();
  const firstGrantId = randomUUID();
  const secondGrantId = randomUUID();
  const mintBodies: Array<Record<string, unknown>> = [];
  const revokeBodies: unknown[] = [];
  let mintCount = 0;

  fetchSpy.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    if (url.endsWith(UTS_WORKFLOW_GRANT_MIGRATE_GIT_FORGE_PATH)) {
      mintBodies.push(body);
      mintCount += 1;
      return jsonResponse({ grant_id: mintCount === 1 ? firstGrantId : secondGrantId }, 201);
    }
    if (url.endsWith(UTS_WORKFLOW_GRANT_MIGRATE_GIT_FORGE_REVOKE_PATH)) {
      revokeBodies.push(body);
      return jsonResponse({ revoked: true }, 200);
    }
    throw new Error(`Unexpected fetch URL: ${url}`);
  });

  mockPrepareProject.mockRejectedValueOnce(new Error('GitLab upstream 500'));

  const firstRun = await backfillGitLabForgeGrants(Date.now() + 30_000);
  expect(firstRun).toEqual({
    enabled: true,
    scanned: 1,
    enrolled: 0,
    skipped: 0,
    unavailable: 1,
  });
  expect(
    revokeBodies.map(body => WorkflowGrantMigrateGitForgeRevokeRequestSchema.parse(body))
  ).toEqual([{ grant_id: firstGrantId, user_id: conn.userId }]);
  expect(
    redisStrings.get(`${GITLAB_FORGE_GRANT_BACKFILL_COOLDOWN_KEY_PREFIX}${conn.integrationId}`)
  ).toEqual({ value: 'provider_error', ex: 900 });

  const [afterFirstRow] = await db
    .select({ metadata: platform_integrations.metadata })
    .from(platform_integrations)
    .where(eq(platform_integrations.id, conn.integrationId));
  expect(readGitLabForgeGrantBinding(afterFirstRow?.metadata)).toBeNull();

  // Simulate cooldown expiry and retry: mint must generate a fresh idempotency_key.
  redisStrings.delete(`${GITLAB_FORGE_GRANT_BACKFILL_COOLDOWN_KEY_PREFIX}${conn.integrationId}`);
  mockPrepareProject.mockResolvedValueOnce({
    token: syntheticProjectToken,
    credentialId: conn.projectCredentialId,
    credentialVersion: 3,
  });

  const secondRun = await backfillGitLabForgeGrants(Date.now() + 30_000);
  expect(secondRun).toEqual({
    enabled: true,
    scanned: 1,
    enrolled: 1,
    skipped: 0,
    unavailable: 0,
  });
  expect(mintBodies).toHaveLength(2);
  const firstParsed = WorkflowGrantMigrateGitForgeRequestSchema.parse(mintBodies[0]);
  const secondParsed = WorkflowGrantMigrateGitForgeRequestSchema.parse(mintBodies[1]);
  expect(firstParsed.idempotency_key).not.toBe(secondParsed.idempotency_key);
  expect(firstParsed.idempotency_key).toMatch(
    new RegExp(`^gitlab-backfill:${conn.integrationId}:[0-9a-f-]{36}$`)
  );
  expect(secondParsed.idempotency_key).toMatch(
    new RegExp(`^gitlab-backfill:${conn.integrationId}:[0-9a-f-]{36}$`)
  );

  const [afterSecondRow] = await db
    .select({ metadata: platform_integrations.metadata })
    .from(platform_integrations)
    .where(eq(platform_integrations.id, conn.integrationId));
  expect(readGitLabForgeGrantBinding(afterSecondRow?.metadata)?.grant_id).toBe(secondGrantId);
});

it('triggers derived-arm revoke on ambiguous mint timeout, queues retry on revoke failure, and drains on a later tick once UTS confirms', async () => {
  const conn = await seedGitLabConnection({
    ownerType: 'org',
    integrationType: 'pat',
  });
  const mintBodies: Array<Record<string, unknown>> = [];
  const revokeBodies: unknown[] = [];
  let revokeAttempt = 0;

  fetchSpy.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    if (url.endsWith(UTS_WORKFLOW_GRANT_MIGRATE_GIT_FORGE_PATH)) {
      mintBodies.push(body);
      throw new DOMException('The operation timed out', 'TimeoutError');
    }
    if (url.endsWith(UTS_WORKFLOW_GRANT_MIGRATE_GIT_FORGE_REVOKE_PATH)) {
      revokeBodies.push(body);
      revokeAttempt += 1;
      if (revokeAttempt === 1) return jsonResponse({ error: 'temporarily_unavailable' }, 503);
      if (revokeAttempt === 2) return jsonResponse({ error: 'internal_error' }, 500);
      return jsonResponse({ revoked: true }, 200);
    }
    throw new Error(`Unexpected fetch URL: ${url}`);
  });

  // Tick 1: mint times out ambiguously -> immediate derived-arm revoke gets 503 -> queued in Redis.
  const tick1 = await backfillGitLabForgeGrants(Date.now() + 30_000);
  expect(tick1).toEqual({
    enabled: true,
    scanned: 1,
    enrolled: 0,
    skipped: 0,
    unavailable: 1,
  });
  expect(mintBodies).toHaveLength(1);
  const mintedKey = WorkflowGrantMigrateGitForgeRequestSchema.parse(mintBodies[0]).idempotency_key;
  expect(
    revokeBodies.map(body => WorkflowGrantMigrateGitForgeRevokeRequestSchema.parse(body))
  ).toEqual([
    {
      idempotency_key: mintedKey,
      user_id: conn.userId,
      scopes: [GITLAB_CREDENTIALS_READ_SCOPE],
      org: conn.organizationId,
    },
  ]);
  expect(redisHashes.get(GITLAB_FORGE_GRANT_BACKFILL_PENDING_REVOKES_KEY)?.size).toBe(1);
  expect(redisHashTtls.get(GITLAB_FORGE_GRANT_BACKFILL_PENDING_REVOKES_KEY)).toBe(7 * 24 * 60 * 60);

  // Tick 2: connection is cooled down so no new mint runs, drain retries derived-arm revoke ->
  // gets 500 so entry MUST remain in Redis.
  const tick2 = await backfillGitLabForgeGrants(Date.now() + 30_000);
  expect(tick2).toEqual({
    enabled: true,
    scanned: 0,
    enrolled: 0,
    skipped: 0,
    unavailable: 0,
  });
  expect(mintBodies).toHaveLength(1);
  expect(revokeBodies).toHaveLength(2);
  expect(redisHashes.get(GITLAB_FORGE_GRANT_BACKFILL_PENDING_REVOKES_KEY)?.size).toBe(1);

  // Tick 3: drain retries derived-arm revoke -> UTS answers 200 -> entry is removed from Redis.
  const tick3 = await backfillGitLabForgeGrants(Date.now() + 30_000);
  expect(tick3).toEqual({
    enabled: true,
    scanned: 0,
    enrolled: 0,
    skipped: 0,
    unavailable: 0,
  });
  expect(revokeBodies).toHaveLength(3);
  expect(
    revokeBodies.map(body => WorkflowGrantMigrateGitForgeRevokeRequestSchema.parse(body))
  ).toEqual([
    {
      idempotency_key: mintedKey,
      user_id: conn.userId,
      scopes: [GITLAB_CREDENTIALS_READ_SCOPE],
      org: conn.organizationId,
    },
    {
      idempotency_key: mintedKey,
      user_id: conn.userId,
      scopes: [GITLAB_CREDENTIALS_READ_SCOPE],
      org: conn.organizationId,
    },
    {
      idempotency_key: mintedKey,
      user_id: conn.userId,
      scopes: [GITLAB_CREDENTIALS_READ_SCOPE],
      org: conn.organizationId,
    },
  ]);
  expect(redisHashes.has(GITLAB_FORGE_GRANT_BACKFILL_PENDING_REVOKES_KEY)).toBe(false);
});

it('refuses to revoke a grant in onAbandonedGrant when it is already bound in platform_integrations.metadata', async () => {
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
      revokeBodies.push(body);
      return jsonResponse({ revoked: true }, 200);
    }
    throw new Error(`Unexpected fetch URL: ${url}`);
  });

  mockPrepareProject.mockImplementation(async () => {
    await db
      .update(platform_integrations)
      .set({
        metadata: {
          gitlab_instance_url: providerBase,
          [GITLAB_FORGE_GRANT_METADATA_KEY]: {
            grant_id: mintedGrantId,
            subject_user_id: conn.userId,
            organization_id: null,
            provider_account_id: '98',
            config_id: conn.configId,
            config_revision: conn.configRevision,
            projects: {
              [String(conn.projectId)]: {
                credential_id: conn.projectCredentialId,
                credential_version: 3,
                token_digest: 'a'.repeat(64),
              },
            },
          },
        },
      })
      .where(eq(platform_integrations.id, conn.integrationId));
    throw new Error('late failure after concurrent bind');
  });

  const summary = await backfillGitLabForgeGrants(Date.now() + 30_000);
  expect(summary).toEqual({
    enabled: true,
    scanned: 1,
    enrolled: 0,
    skipped: 0,
    unavailable: 1,
  });
  expect(revokeBodies).toEqual([]);
  expect(redisHashes.has(GITLAB_FORGE_GRANT_BACKFILL_PENDING_REVOKES_KEY)).toBe(false);

  const [row] = await db
    .select({ metadata: platform_integrations.metadata })
    .from(platform_integrations)
    .where(eq(platform_integrations.id, conn.integrationId));
  expect(readGitLabForgeGrantBinding(row?.metadata)?.grant_id).toBe(mintedGrantId);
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
      revokeBodies.push(body);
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
  expect(
    revokeBodies.map(body => WorkflowGrantMigrateGitForgeRevokeRequestSchema.parse(body))
  ).toEqual([{ grant_id: mintedGrantId, user_id: conn.userId }]);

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
  { status: 403, error: 'sso_required', headers: undefined, expectedCooldownSeconds: 6 * 60 * 60 },
  {
    status: 403,
    error: 'subject_revoked',
    headers: undefined,
    expectedCooldownSeconds: 6 * 60 * 60,
  },
  { status: 403, error: 'org_denied', headers: undefined, expectedCooldownSeconds: 6 * 60 * 60 },
  {
    status: 404,
    error: 'subject_not_found',
    headers: { 'X-Kilo-Subject-Absent': '1' },
    expectedCooldownSeconds: 60 * 60,
  },
])(
  'counts $status $error as skipped with bounded cooldown without revoking or writing metadata',
  async ({ status, error, headers, expectedCooldownSeconds }) => {
    const conn = await seedGitLabConnection();
    fetchSpy.mockResolvedValue(jsonResponse({ error }, status, headers));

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
    expect(
      redisStrings.get(`${GITLAB_FORGE_GRANT_BACKFILL_COOLDOWN_KEY_PREFIX}${conn.integrationId}`)
        ?.ex
    ).toBe(expectedCooldownSeconds);

    const [row] = await db
      .select({ metadata: platform_integrations.metadata })
      .from(platform_integrations)
      .where(eq(platform_integrations.id, conn.integrationId));
    expect(row?.metadata).toEqual({ gitlab_instance_url: providerBase });
  }
);

it('treats 404 subject_not_found without X-Kilo-Subject-Absent as unavailable with short retryable cooldown', async () => {
  const conn = await seedGitLabConnection();
  fetchSpy.mockResolvedValue(jsonResponse({ error: 'subject_not_found' }, 404));

  const summary = await backfillGitLabForgeGrants(Date.now() + 30_000);
  expect(summary).toEqual({
    enabled: true,
    scanned: 1,
    enrolled: 0,
    skipped: 0,
    unavailable: 1,
  });
  expect(
    redisStrings.get(`${GITLAB_FORGE_GRANT_BACKFILL_COOLDOWN_KEY_PREFIX}${conn.integrationId}`)?.ex
  ).toBe(15 * 60);
});

it('keeps pending-revoke queued when /migrate-git-forge/revoke answers 404', async () => {
  await seedGitLabConnection();
  const mintedGrantId = '01950000-0000-7000-8000-000000000404';
  mockPrepareProject.mockRejectedValueOnce(new Error('GitLab 503 temporary error'));

  fetchSpy.mockImplementation(async input => {
    const url = String(input);
    if (url.endsWith(UTS_WORKFLOW_GRANT_MIGRATE_GIT_FORGE_PATH)) {
      return jsonResponse({ grant_id: mintedGrantId }, 201);
    }
    if (url.endsWith(UTS_WORKFLOW_GRANT_MIGRATE_GIT_FORGE_REVOKE_PATH)) {
      return jsonResponse({ error: 'not_found' }, 404);
    }
    throw new Error(`Unexpected URL: ${url}`);
  });

  const summary = await backfillGitLabForgeGrants(Date.now() + 30_000);
  expect(summary.unavailable).toBe(1);
  expect(redisHashes.get(GITLAB_FORGE_GRANT_BACKFILL_PENDING_REVOKES_KEY)?.size).toBe(1);
});

it.each([
  {
    label: 'wrapped TRPCError UNAUTHORIZED (GitLab 401)',
    error: () =>
      new TRPCError({
        code: 'UNAUTHORIZED',
        message: 'GitLab rejected the connected credential.',
        cause: new GitLabAuthenticationError(42, 401, 'Unauthorized'),
      }),
    expectedSkipped: 1,
    expectedUnavailable: 0,
    expectedCooldownSeconds: 6 * 60 * 60,
  },
  {
    label: 'wrapped TRPCError FORBIDDEN (GitLab permission error)',
    error: () =>
      new TRPCError({
        code: 'FORBIDDEN',
        message: 'Cannot use a bot token for project 42.',
        cause: new GitLabProjectAccessTokenPermissionError(42, 403, 'Forbidden'),
      }),
    expectedSkipped: 1,
    expectedUnavailable: 0,
    expectedCooldownSeconds: 6 * 60 * 60,
  },
  {
    label: 'unwrapped GitLabProjectAccessTokenRequestError 404',
    error: () => new GitLabProjectAccessTokenRequestError(42, 404, 'Not Found'),
    expectedSkipped: 1,
    expectedUnavailable: 0,
    expectedCooldownSeconds: 6 * 60 * 60,
  },
  {
    label: 'unwrapped GitLabProjectAccessTokenRequestError 400',
    error: () => new GitLabProjectAccessTokenRequestError(42, 400, 'Bad Request'),
    expectedSkipped: 1,
    expectedUnavailable: 0,
    expectedCooldownSeconds: 6 * 60 * 60,
  },
  {
    label: 'unwrapped GitLabProjectAccessTokenRequestError 502',
    error: () => new GitLabProjectAccessTokenRequestError(42, 502, 'Bad Gateway'),
    expectedSkipped: 0,
    expectedUnavailable: 1,
    expectedCooldownSeconds: 15 * 60,
  },
])(
  'classifies $label with the right outcome and cooldown after revoking the abandoned grant',
  async ({ error, expectedSkipped, expectedUnavailable, expectedCooldownSeconds }) => {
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
        revokeBodies.push(body);
        return jsonResponse({ revoked: true }, 200);
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    });
    mockPrepareProject.mockRejectedValueOnce(error());

    const summary = await backfillGitLabForgeGrants(Date.now() + 30_000);
    expect(summary).toEqual({
      enabled: true,
      scanned: 1,
      enrolled: 0,
      skipped: expectedSkipped,
      unavailable: expectedUnavailable,
    });
    expect(
      revokeBodies.map(body => WorkflowGrantMigrateGitForgeRevokeRequestSchema.parse(body))
    ).toEqual([{ grant_id: mintedGrantId, user_id: conn.userId }]);
    expect(
      redisStrings.get(`${GITLAB_FORGE_GRANT_BACKFILL_COOLDOWN_KEY_PREFIX}${conn.integrationId}`)
        ?.ex
    ).toBe(expectedCooldownSeconds);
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
  const revokeBodies: unknown[] = [];

  mockPrepareProject.mockImplementation(async integration => ({
    token: syntheticProjectToken,
    credentialId: credByIntegration.get(integration.id)!,
    credentialVersion: 3,
  }));

  let mintCount = 0;
  fetchSpy.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const body = JSON.parse(String(init?.body ?? '{}'));
    if (url.endsWith(UTS_WORKFLOW_GRANT_MIGRATE_GIT_FORGE_REVOKE_PATH)) {
      revokeBodies.push(body);
      return jsonResponse({ revoked: false }, 200);
    }
    mintCount += 1;
    if (mintCount === 1) return jsonResponse({ error: 'temporarily_unavailable' }, 503);
    if (mintCount === 2) throw new TypeError('fetch failed');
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
  expect(revokeBodies).toHaveLength(1);
  expect(WorkflowGrantMigrateGitForgeRevokeRequestSchema.parse(revokeBodies[0])).toMatchObject({
    scopes: [GITLAB_CREDENTIALS_READ_SCOPE],
  });

  const [thirdRow] = await db
    .select({ metadata: platform_integrations.metadata })
    .from(platform_integrations)
    .where(eq(platform_integrations.id, orderedIds[2]));
  expect(readGitLabForgeGrantBinding(thirdRow?.metadata)?.grant_id).toBe(thirdGrantId);
});

it('advances the scan cursor across ticks, wraps to null at end of table, and cools down skipped rows so 50 skipped rows never starve row #51', async () => {
  const rows = await seedBulkOrgGitLabConnections(51);
  const row51 = rows[50];
  const row51GrantId = randomUUID();
  const credByIntegration = new Map(rows.map(row => [row.integrationId, row.projectCredentialId]));

  mockPrepareProject.mockImplementation(async integration => ({
    token: syntheticProjectToken,
    credentialId: credByIntegration.get(integration.id)!,
    credentialVersion: 3,
  }));

  const mintedOrgs: string[] = [];
  fetchSpy.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const body = JSON.parse(String(init?.body ?? '{}')) as { org?: string };
    if (url.endsWith(UTS_WORKFLOW_GRANT_MIGRATE_GIT_FORGE_PATH)) {
      if (typeof body.org === 'string') mintedOrgs.push(body.org);
      if (body.org === row51.organizationId) {
        return jsonResponse({ grant_id: row51GrantId }, 201);
      }
      return jsonResponse({ error: 'sso_required' }, 403);
    }
    throw new Error(`Unexpected fetch URL: ${url}`);
  });

  // Tick 1 hits the 50-row scan cap on the first 50 skipped rows and persists the cursor at row 50.
  const tick1 = await backfillGitLabForgeGrants(Date.now() + 30_000);
  expect(tick1).toEqual({
    enabled: true,
    scanned: 50,
    enrolled: 0,
    skipped: 50,
    unavailable: 0,
  });
  expect(redisStrings.get(GITLAB_FORGE_GRANT_BACKFILL_CURSOR_KEY)).toEqual({
    value: rows[49].integrationId,
    ex: 24 * 60 * 60,
  });

  // Tick 2 resumes after row 50, enrolls row 51, and wraps the cursor cleanly back to null.
  const tick2 = await backfillGitLabForgeGrants(Date.now() + 30_000);
  expect(tick2).toEqual({
    enabled: true,
    scanned: 1,
    enrolled: 1,
    skipped: 0,
    unavailable: 0,
  });
  expect(redisStrings.has(GITLAB_FORGE_GRANT_BACKFILL_CURSOR_KEY)).toBe(false);

  const [row51Db] = await db
    .select({ metadata: platform_integrations.metadata })
    .from(platform_integrations)
    .where(eq(platform_integrations.id, row51.integrationId));
  expect(readGitLabForgeGrantBinding(row51Db?.metadata)?.grant_id).toBe(row51GrantId);

  // Tick 3 starts from null with a newly added eligible connection: all 50 cooled-down rows are
  // skipped without calling UTS, and the new row enrolls in the same tick.
  mintedOrgs.length = 0;
  const fresh = await seedGitLabConnection({ ownerType: 'org', integrationType: 'pat' });
  const freshGrantId = randomUUID();
  credByIntegration.set(fresh.integrationId, fresh.projectCredentialId);

  fetchSpy.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const body = JSON.parse(String(init?.body ?? '{}')) as { org?: string };
    if (url.endsWith(UTS_WORKFLOW_GRANT_MIGRATE_GIT_FORGE_PATH)) {
      if (typeof body.org === 'string') mintedOrgs.push(body.org);
      return jsonResponse({ grant_id: freshGrantId }, 201);
    }
    throw new Error(`Unexpected fetch URL: ${url}`);
  });

  const tick3 = await backfillGitLabForgeGrants(Date.now() + 30_000);
  expect(tick3).toEqual({
    enabled: true,
    scanned: 1,
    enrolled: 1,
    skipped: 0,
    unavailable: 0,
  });
  expect(mintedOrgs).toEqual([fresh.organizationId]);
});

it('degrades gracefully without crashing when Redis is unavailable', async () => {
  mockGetDeferredRedisClient.mockRejectedValue(
    new Error('UPSTASH_REDIS_REST_URL is not configured')
  );
  const conn = await seedGitLabConnection();
  const grantId = randomUUID();

  mockPrepareProject.mockResolvedValue({
    token: syntheticProjectToken,
    credentialId: conn.projectCredentialId,
    credentialVersion: 3,
  });
  fetchSpy.mockResolvedValue(jsonResponse({ grant_id: grantId }, 201));

  const summary = await backfillGitLabForgeGrants(Date.now() + 30_000);
  expect(summary).toEqual({
    enabled: true,
    scanned: 1,
    enrolled: 1,
    skipped: 0,
    unavailable: 0,
  });

  const [row] = await db
    .select({ metadata: platform_integrations.metadata })
    .from(platform_integrations)
    .where(eq(platform_integrations.id, conn.integrationId));
  expect(readGitLabForgeGrantBinding(row?.metadata)?.grant_id).toBe(grantId);
});
