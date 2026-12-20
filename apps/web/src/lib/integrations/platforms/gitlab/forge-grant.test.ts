import { createHash, randomUUID } from 'node:crypto';
import {
  agent_configs,
  kilocode_users,
  organizations,
  platform_access_token_credentials,
  platform_integrations,
  platform_oauth_credentials,
} from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { and, eq, isNull } from 'drizzle-orm';
import { readGitLabForgeGrantBinding } from '@kilocode/worker-utils/gitlab-credential';
import type { createGitForgeGrant, mintGitForgeToken } from '../git-forge-grants';
import { hasForgeGrantMetadataKey } from '../git-forge-grants';
import { upsertAgentConfigForOwner as upsertAgentConfig } from '@/lib/agent-config/db/agent-configs';
import { TRPCError } from '@trpc/server';
import {
  GitLabAuthenticationError,
  GitLabProjectAccessTokenPermissionError,
  GitLabProjectAccessTokenRequestError,
} from './adapter';
import type {
  enrollGitLabForgeGrant as EnrollGitLabForgeGrant,
  gitLabForgeBearer as GitLabForgeBearer,
  SkippedGitLabRepository,
} from './forge-grant';
import {
  classifyGitLabProjectEnrollmentError,
  GITLAB_FORGE_GRANT_ENROLLMENT_CONCURRENCY,
  GITLAB_FORGE_TOKEN_CACHE_MAX_ENTRIES,
  invalidateGitLabForgeTokenCache,
  retireGitLabForgeGrantMetadata,
} from './forge-grant';

let enrollGitLabForgeGrant: typeof EnrollGitLabForgeGrant;
let gitLabForgeBearer: typeof GitLabForgeBearer;
let mockCreateGitForgeGrant: jest.MockedFunction<typeof createGitForgeGrant>;
let mockMintGitForgeToken: jest.MockedFunction<typeof mintGitForgeToken>;
let fetchSpy: jest.SpyInstance;
jest.mock('../git-forge-grants', () => ({
  ...jest.requireActual('../git-forge-grants'),
  createGitForgeGrant: jest.fn(),
  mintGitForgeToken: jest.fn(),
}));
jest.mock('next/headers', () => ({ headers: () => Promise.resolve(new Headers()) }));
jest.mock('@/lib/internal-api-auth', () => ({ webStsDeployment: jest.fn() }));

beforeAll(async () => {
  fetchSpy = jest.spyOn(globalThis, 'fetch');
  const grants = await import('../git-forge-grants');
  mockCreateGitForgeGrant = jest.mocked(grants.createGitForgeGrant);
  mockMintGitForgeToken = jest.mocked(grants.mintGitForgeToken);
  ({ enrollGitLabForgeGrant, gitLabForgeBearer } = await import('./forge-grant'));
});

const grantId = randomUUID();
const syntheticToken = 'fixture-project-credential';
const providerBase = 'https://gitlab.example.test';

async function selectedProject() {
  const user = await insertTestUser();
  const owner = { type: 'user', id: user.id } as const;
  const [config] = await db
    .insert(agent_configs)
    .values({
      owned_by_user_id: user.id,
      agent_type: 'code_review',
      platform: 'gitlab',
      config: { repository_selection_mode: 'selected', selected_repository_ids: [42] },
      is_enabled: true,
      created_by: user.id,
    })
    .returning({ id: agent_configs.id });
  const [integration] = await db
    .insert(platform_integrations)
    .values({
      owned_by_user_id: user.id,
      platform: 'gitlab',
      integration_type: 'oauth',
      integration_status: 'active',
      platform_account_id: '98',
      metadata: { gitlab_instance_url: providerBase },
    })
    .returning({ id: platform_integrations.id });
  // The connection's active primary credential: the fence every repair and backfill reads.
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
  const [credential] = await db
    .insert(platform_access_token_credentials)
    .values({
      platform_integration_id: integration.id,
      provider_credential_type: 'project_access_token',
      provider_resource_id: '42',
      provider_base_url: providerBase,
      token_encrypted: 'synthetic-envelope-fixture',
      credential_version: 3,
      provider_metadata: {
        providerCredentialId: '4',
        authorizedAccountId: '98',
        expiresOn: '2031-01-01',
      },
    })
    .returning({ id: platform_access_token_credentials.id });
  return {
    owner,
    configId: config.id,
    integrationId: integration.id,
    credentialId: credential.id,
    primaryCredentialId: oauth.id,
  };
}

async function selectedOrganizationProject({ deleted = false } = {}) {
  const user = await insertTestUser();
  const organizationId = randomUUID();
  await db.insert(organizations).values({
    id: organizationId,
    name: `GitLab org ${organizationId}`,
    ...(deleted ? { deleted_at: new Date().toISOString() } : {}),
  });
  const [config] = await db
    .insert(agent_configs)
    .values({
      owned_by_organization_id: organizationId,
      agent_type: 'code_review',
      platform: 'gitlab',
      config: { repository_selection_mode: 'selected', selected_repository_ids: [42] },
      is_enabled: true,
      created_by: user.id,
    })
    .returning({ id: agent_configs.id });
  const [integration] = await db
    .insert(platform_integrations)
    .values({
      owned_by_organization_id: organizationId,
      platform: 'gitlab',
      integration_type: 'oauth',
      integration_status: 'active',
      platform_account_id: '98',
      metadata: { gitlab_instance_url: providerBase },
    })
    .returning({ id: platform_integrations.id });
  return { user, organizationId, configId: config.id, integrationId: integration.id };
}

/** The exact connection a repair reads before enrolling: its live primary credential. */
async function expectedRepair(integrationId: string) {
  const [row] = await db
    .select({
      id: platform_oauth_credentials.id,
      version: platform_oauth_credentials.credential_version,
    })
    .from(platform_oauth_credentials)
    .where(eq(platform_oauth_credentials.platform_integration_id, integrationId));
  return {
    integrationId,
    credentialTable: 'oauth' as const,
    credentialId: row.id,
    credentialVersion: row.version,
    allowTombstone: true,
  };
}

/** The exact connection a PAT repair reads: the integration-level personal access token row. */
async function expectedPatRepair(integrationId: string) {
  const [row] = await db
    .select({
      id: platform_access_token_credentials.id,
      version: platform_access_token_credentials.credential_version,
    })
    .from(platform_access_token_credentials)
    .where(
      and(
        eq(platform_access_token_credentials.platform_integration_id, integrationId),
        isNull(platform_access_token_credentials.provider_resource_id)
      )
    );
  return {
    integrationId,
    credentialTable: 'pat' as const,
    credentialId: row.id,
    credentialVersion: row.version,
    allowTombstone: true,
  };
}

function binding(ownerId: string, configId: string, credentialId: string, grant: string) {
  return {
    grant_id: grant,
    subject_user_id: ownerId,
    organization_id: null,
    provider_account_id: '98',
    config_id: configId,
    config_revision: 1,
    projects: {
      '42': {
        credential_id: credentialId,
        credential_version: 3,
        token_digest: createHash('sha256').update(syntheticToken).digest('hex'),
      },
    },
  };
}

function jwtWithExp(exp: number): string {
  return [
    Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url'),
    Buffer.from(JSON.stringify({ exp })).toString('base64url'),
    'synthetic-signature',
  ].join('.');
}

async function bindBearerProjects(projectIds: number[], grant: string = grantId) {
  const base = await selectedProject();
  if (projectIds.length !== 1 || projectIds[0] !== 42) {
    await db
      .update(agent_configs)
      .set({
        config: { repository_selection_mode: 'selected', selected_repository_ids: projectIds },
      })
      .where(eq(agent_configs.id, base.configId));
  }
  const [configRow] = await db
    .select({ configRevision: agent_configs.config_revision })
    .from(agent_configs)
    .where(eq(agent_configs.id, base.configId));
  const digest = createHash('sha256').update(syntheticToken).digest('hex');
  const projects: Record<
    string,
    { credential_id: string; credential_version: number; token_digest: string }
  > = {
    '42': { credential_id: base.credentialId, credential_version: 3, token_digest: digest },
  };
  for (const [index, projectId] of projectIds.filter(id => id !== 42).entries()) {
    const version = index + 4;
    const [row] = await db
      .insert(platform_access_token_credentials)
      .values({
        platform_integration_id: base.integrationId,
        provider_credential_type: 'project_access_token',
        provider_resource_id: String(projectId),
        provider_base_url: providerBase,
        token_encrypted: 'synthetic-envelope-fixture',
        credential_version: version,
        provider_metadata: {
          providerCredentialId: String(index + 5),
          authorizedAccountId: '98',
          expiresOn: '2031-01-01',
        },
      })
      .returning({ id: platform_access_token_credentials.id });
    projects[String(projectId)] = {
      credential_id: row.id,
      credential_version: version,
      token_digest: digest,
    };
  }
  const metadata = {
    gitlab_instance_url: providerBase,
    uts_forge_grant: {
      ...binding(base.owner.id, base.configId, base.credentialId, grant),
      config_revision: configRow.configRevision,
      projects,
    },
  };
  await db
    .update(platform_integrations)
    .set({ metadata })
    .where(eq(platform_integrations.id, base.integrationId));
  return { ...base, metadata };
}

const oldUnenrolledFallback = process.env.UTS_FORGE_GRANT_UNENROLLED_FALLBACK;
afterEach(() => {
  if (oldUnenrolledFallback === undefined) delete process.env.UTS_FORGE_GRANT_UNENROLLED_FALLBACK;
  else process.env.UTS_FORGE_GRANT_UNENROLLED_FALLBACK = oldUnenrolledFallback;
  invalidateGitLabForgeTokenCache();
  mockCreateGitForgeGrant.mockReset();
  mockMintGitForgeToken.mockReset();
  fetchSpy.mockClear();
});

it('pins the enabled project’s provisioned source and binds the one live grant', async () => {
  const { owner, integrationId, configId, credentialId } = await selectedProject();
  mockCreateGitForgeGrant.mockResolvedValue({ kind: 'created', grantId });
  const result = await enrollGitLabForgeGrant(owner, owner.id, async (_integration, projectId) => {
    if (projectId !== '42') throw new Error('provisioned an unselected project');
    return { token: syntheticToken, credentialId, credentialVersion: 3 };
  });
  const [row] = await db
    .select({ metadata: platform_integrations.metadata })
    .from(platform_integrations)
    .where(eq(platform_integrations.id, integrationId));
  expect(result).toBe('enrolled');
  expect(fetchSpy).not.toHaveBeenCalled();
  expect(row.metadata).toHaveProperty(
    'uts_forge_grant',
    binding(owner.id, configId, credentialId, grantId)
  );
});

it('mints through an injected server-side grant instead of a browser session', async () => {
  const { owner, integrationId, configId, credentialId } = await selectedProject();
  const createGrant = jest.fn(async () => ({ kind: 'created' as const, grantId }));
  const result = await enrollGitLabForgeGrant(
    owner,
    owner.id,
    async (_integration, projectId) => {
      if (projectId !== '42') throw new Error('provisioned an unselected project');
      return { token: syntheticToken, credentialId, credentialVersion: 3 };
    },
    undefined,
    undefined,
    createGrant
  );
  const [row] = await db
    .select({ metadata: platform_integrations.metadata })
    .from(platform_integrations)
    .where(eq(platform_integrations.id, integrationId));
  expect(result).toBe('enrolled');
  expect(createGrant).toHaveBeenCalledTimes(1);
  expect(createGrant).toHaveBeenCalledWith({
    scopes: ['git-token-service:gitlab.credentials.read'],
  });
  // The flag-gated backfill has no browser session, so enrolment must never reach for one.
  expect(mockCreateGitForgeGrant).not.toHaveBeenCalled();
  expect(row.metadata).toHaveProperty(
    'uts_forge_grant',
    binding(owner.id, configId, credentialId, grantId)
  );
});

it('binds manually added repositories alongside the selected ones', async () => {
  const { owner, integrationId, configId, credentialId } = await selectedProject();
  const [credential43] = await db
    .insert(platform_access_token_credentials)
    .values({
      platform_integration_id: integrationId,
      provider_credential_type: 'project_access_token',
      provider_resource_id: '43',
      provider_base_url: providerBase,
      token_encrypted: 'synthetic-envelope-fixture',
      credential_version: 4,
      provider_metadata: {
        providerCredentialId: '5',
        authorizedAccountId: '98',
        expiresOn: '2031-01-01',
      },
    })
    .returning({ id: platform_access_token_credentials.id });
  await db
    .update(agent_configs)
    .set({
      config: {
        repository_selection_mode: 'selected',
        selected_repository_ids: [42],
        manually_added_repositories: [{ id: 43 }],
      },
    })
    .where(eq(agent_configs.id, configId));
  mockCreateGitForgeGrant.mockResolvedValue({ kind: 'created', grantId });
  const result = await enrollGitLabForgeGrant(owner, owner.id, async (_integration, projectId) => {
    if (projectId !== '42' && projectId !== '43')
      throw new Error('provisioned an unselected project');
    return {
      token: syntheticToken,
      credentialId: projectId === '43' ? credential43.id : credentialId,
      credentialVersion: projectId === '43' ? 4 : 3,
    };
  });
  const [row] = await db
    .select({ metadata: platform_integrations.metadata })
    .from(platform_integrations)
    .where(eq(platform_integrations.id, integrationId));
  expect(result).toBe('enrolled');
  expect(row.metadata).toHaveProperty('uts_forge_grant', {
    ...binding(owner.id, configId, credentialId, grantId),
    projects: {
      '42': {
        credential_id: credentialId,
        credential_version: 3,
        token_digest: createHash('sha256').update(syntheticToken).digest('hex'),
      },
      '43': {
        credential_id: credential43.id,
        credential_version: 4,
        token_digest: createHash('sha256').update(syntheticToken).digest('hex'),
      },
    },
  });
});

it('treats a connection write during preparation as its own and binds the grant', async () => {
  const { owner, integrationId, credentialId } = await selectedProject();
  mockCreateGitForgeGrant.mockResolvedValue({ kind: 'created', grantId });
  const result = await enrollGitLabForgeGrant(owner, owner.id, async integration => {
    await db
      .update(platform_integrations)
      .set({ metadata: integration.metadata, updated_at: integration.updated_at })
      .where(eq(platform_integrations.id, integrationId));
    return { token: syntheticToken, credentialId, credentialVersion: 3 };
  });
  const [row] = await db
    .select({ metadata: platform_integrations.metadata })
    .from(platform_integrations)
    .where(eq(platform_integrations.id, integrationId));
  // Enrollment's own credential sync advances the row, so the fence compares against the version
  // that sync produced instead of the stale pre-enrollment snapshot.
  expect(result).toBe('enrolled');
  expect(fetchSpy).not.toHaveBeenCalled();
  expect(row.metadata).toHaveProperty('uts_forge_grant');
});

it('rethrows the provisioning error without revoking the created grant', async () => {
  const { owner } = await selectedProject();
  mockCreateGitForgeGrant.mockResolvedValue({ kind: 'created', grantId });
  await expect(
    enrollGitLabForgeGrant(owner, owner.id, async () => {
      throw new Error('provider refused the project token');
    })
  ).rejects.toThrow('provider refused the project token');
  expect(fetchSpy).not.toHaveBeenCalled();
});

it('refuses a superseded config before minting a grant or preparing projects', async () => {
  const { owner, configId } = await selectedProject();
  mockCreateGitForgeGrant.mockResolvedValue({ kind: 'created', grantId });
  let prepared = false;
  const result = await enrollGitLabForgeGrant(
    owner,
    owner.id,
    async () => {
      prepared = true;
      return { token: syntheticToken, credentialId: randomUUID(), credentialVersion: 3 };
    },
    undefined,
    { id: configId, configRevision: 99, updatedAt: new Date().toISOString() }
  );
  expect(result).toBe('connection_changed');
  expect(prepared).toBe(false);
  expect(mockCreateGitForgeGrant).not.toHaveBeenCalled();
});

async function expectedFor(configId: string) {
  const [row] = await db
    .select({
      config_revision: agent_configs.config_revision,
      updated_at: agent_configs.updated_at,
    })
    .from(agent_configs)
    .where(eq(agent_configs.id, configId));
  return { id: configId, configRevision: row.config_revision, updatedAt: row.updated_at };
}

it('refuses a config superseded during the grant mint before preparing projects', async () => {
  const { owner, configId } = await selectedProject();
  mockCreateGitForgeGrant.mockImplementation(async () => {
    await db
      .update(agent_configs)
      .set({ config_revision: 99 })
      .where(eq(agent_configs.id, configId));
    return { kind: 'created', grantId };
  });
  let prepared = false;
  const result = await enrollGitLabForgeGrant(
    owner,
    owner.id,
    async () => {
      prepared = true;
      return { token: syntheticToken, credentialId: randomUUID(), credentialVersion: 3 };
    },
    undefined,
    await expectedFor(configId)
  );
  expect(result).toBe('connection_changed');
  expect(prepared).toBe(false);
});

it('stops preparing remaining projects when a newer save lands mid-loop', async () => {
  const { owner, configId } = await selectedProject();
  const selectedIds = Array.from(
    { length: GITLAB_FORGE_GRANT_ENROLLMENT_CONCURRENCY + 2 },
    (_, index) => 42 + index
  );
  await db
    .update(agent_configs)
    .set({
      config: { repository_selection_mode: 'selected', selected_repository_ids: selectedIds },
    })
    .where(eq(agent_configs.id, configId));
  mockCreateGitForgeGrant.mockResolvedValue({ kind: 'created', grantId });
  const preparedProjects: string[] = [];
  let releaseGate: (() => void) | undefined;
  const gate = new Promise<void>(resolve => {
    releaseGate = resolve;
  });
  let fallbackTimer: ReturnType<typeof setTimeout> | undefined;
  let fallbackTripped = false;
  const fallback = new Promise<void>(resolve => {
    fallbackTimer = setTimeout(() => {
      fallbackTripped = true;
      resolve();
    }, 2_000);
  });
  let updated = false;
  try {
    const result = await enrollGitLabForgeGrant(
      owner,
      owner.id,
      async (_integration, projectId, _actor, signal) => {
        preparedProjects.push(projectId);
        if (!updated && preparedProjects.length < GITLAB_FORGE_GRANT_ENROLLMENT_CONCURRENCY) {
          await Promise.race([gate, fallback]);
        }
        if (
          !fallbackTripped &&
          !updated &&
          preparedProjects.length >= GITLAB_FORGE_GRANT_ENROLLMENT_CONCURRENCY
        ) {
          updated = true;
          await db
            .update(agent_configs)
            .set({ config_revision: 99 })
            .where(eq(agent_configs.id, configId));
          releaseGate?.();
        }
        expect(signal?.aborted).toBe(false);
        return { token: syntheticToken, credentialId: randomUUID(), credentialVersion: 3 };
      },
      undefined,
      await expectedFor(configId)
    );
    expect(result).toBe('connection_changed');
    expect([...preparedProjects].sort()).toEqual(
      selectedIds.slice(0, GITLAB_FORGE_GRANT_ENROLLMENT_CONCURRENCY).map(String).sort()
    );
  } finally {
    if (fallbackTimer !== undefined) clearTimeout(fallbackTimer);
  }
});

it('does not bind over a concurrent non-selection save during preparation', async () => {
  const { owner, integrationId, configId, credentialId } = await selectedProject();
  mockCreateGitForgeGrant.mockResolvedValue({ kind: 'created', grantId });
  const result = await enrollGitLabForgeGrant(
    owner,
    owner.id,
    async () => {
      // A settings-only save lands during preparation: same selection and revision,
      // newer `updated_at`.
      await db
        .update(agent_configs)
        .set({
          config: {
            repository_selection_mode: 'selected',
            selected_repository_ids: [42],
            focus_areas: ['security'],
          },
        })
        .where(eq(agent_configs.id, configId));
      return { token: syntheticToken, credentialId, credentialVersion: 3 };
    },
    undefined,
    await expectedFor(configId)
  );
  const [row] = await db
    .select({ metadata: platform_integrations.metadata })
    .from(platform_integrations)
    .where(eq(platform_integrations.id, integrationId));
  expect(result).toBe('connection_changed');
  expect(row.metadata).not.toHaveProperty('uts_forge_grant');
});

it('replaces the binding of a prior grant without revoking the displaced one', async () => {
  const { owner, integrationId, configId, credentialId } = await selectedProject();
  const prior = randomUUID();
  await db
    .update(platform_integrations)
    .set({
      metadata: {
        gitlab_instance_url: providerBase,
        uts_forge_grant: binding(owner.id, configId, credentialId, prior),
      },
    })
    .where(eq(platform_integrations.id, integrationId));
  let created = '';
  mockCreateGitForgeGrant.mockImplementation(async () => {
    created = randomUUID();
    return { kind: 'created', grantId: created };
  });
  const result = await enrollGitLabForgeGrant(owner, owner.id, async () => ({
    token: syntheticToken,
    credentialId,
    credentialVersion: 3,
  }));
  const [row] = await db
    .select({ metadata: platform_integrations.metadata })
    .from(platform_integrations)
    .where(eq(platform_integrations.id, integrationId));
  expect(result).toBe('enrolled');
  expect(created).not.toBe(prior);
  expect(row.metadata).toHaveProperty(
    'uts_forge_grant',
    binding(owner.id, configId, credentialId, created)
  );
  expect(fetchSpy).not.toHaveBeenCalled();
});

it('releases the newer selection’s credential when a settings-only write preserves it', async () => {
  const { owner, integrationId, credentialId } = await selectedProject();
  const [credential43] = await db
    .insert(platform_access_token_credentials)
    .values({
      platform_integration_id: integrationId,
      provider_credential_type: 'project_access_token',
      provider_resource_id: '43',
      provider_base_url: providerBase,
      token_encrypted: 'synthetic-envelope-fixture',
      credential_version: 4,
      provider_metadata: {
        providerCredentialId: '5',
        authorizedAccountId: '98',
        expiresOn: '2031-01-01',
      },
    })
    .returning({ id: platform_access_token_credentials.id });
  mockCreateGitForgeGrant.mockResolvedValue({ kind: 'created', grantId });
  mockMintGitForgeToken.mockResolvedValue({ kind: 'ok', token: 'uts-forge-token' });
  const save = (config: Record<string, unknown>, preserve = false) =>
    upsertAgentConfig({
      owner,
      agentType: 'code_review',
      platform: 'gitlab',
      config,
      preserveCodeReviewRepositorySelection: preserve,
      createdBy: owner.id,
    });

  // The selection patch writes [42, 43] and enrolls the binding at the revision it wrote.
  await save({ repository_selection_mode: 'selected', selected_repository_ids: [42, 43] });
  await expect(
    enrollGitLabForgeGrant(owner, owner.id, async (_integration, projectId) => ({
      token: syntheticToken,
      credentialId: projectId === '43' ? credential43.id : credentialId,
      credentialVersion: projectId === '43' ? 4 : 3,
    }))
  ).resolves.toBe('enrolled');
  const [enrolled] = await db
    .select({ revision: agent_configs.config_revision })
    .from(agent_configs)
    .where(eq(agent_configs.owned_by_user_id, owner.id));

  // The settings-only write read [42] before that commit; it preserves the stored [42, 43].
  await save(
    {
      repository_selection_mode: 'selected',
      selected_repository_ids: [42],
      focus_areas: ['security'],
    },
    true
  );
  const [stored] = await db
    .select({ config: agent_configs.config, revision: agent_configs.config_revision })
    .from(agent_configs)
    .where(eq(agent_configs.owned_by_user_id, owner.id));
  expect(stored.config).toEqual(
    expect.objectContaining({ selected_repository_ids: [42, 43], focus_areas: ['security'] })
  );
  expect(stored.revision).toBe(enrolled.revision);

  // The enrollment still matches the stored revision, so the new project releases a credential.
  await expect(gitLabForgeBearer({ userId: owner.id }, integrationId, '43')).resolves.toEqual({
    kind: 'token',
    token: 'uts-forge-token',
    actor: { userId: owner.id },
  });
});

it('falls back to the STS assertion for an unenrolled connection’s selected project', async () => {
  const { owner, integrationId } = await selectedProject();

  await expect(gitLabForgeBearer({ userId: owner.id }, integrationId, '42')).resolves.toEqual({
    kind: 'unenrolled',
  });
  expect(mockMintGitForgeToken).not.toHaveBeenCalled();
});

it('refuses an unenrolled connection’s unselected project', async () => {
  const { owner, integrationId } = await selectedProject();

  await expect(gitLabForgeBearer({ userId: owner.id }, integrationId, '43')).resolves.toEqual({
    kind: 'refused',
  });
});

it('refuses every unenrolled project when the fallback switch is off', async () => {
  const { owner, integrationId } = await selectedProject();
  process.env.UTS_FORGE_GRANT_UNENROLLED_FALLBACK = 'off';

  await expect(gitLabForgeBearer({ userId: owner.id }, integrationId, '42')).resolves.toEqual({
    kind: 'refused',
  });
});

it('refuses a suspended connection before minting or falling back', async () => {
  const { owner, integrationId } = await selectedProject();
  await db
    .update(platform_integrations)
    .set({ suspended_at: new Date().toISOString() })
    .where(eq(platform_integrations.id, integrationId));

  await expect(gitLabForgeBearer({ userId: owner.id }, integrationId, '42')).resolves.toEqual({
    kind: 'refused',
  });
  expect(mockMintGitForgeToken).not.toHaveBeenCalled();
});

it('refuses a connection whose personal owner is blocked by timestamp', async () => {
  const { owner, integrationId } = await selectedProject();
  await db
    .update(kilocode_users)
    .set({ blocked_at: new Date().toISOString() })
    .where(eq(kilocode_users.id, owner.id));

  await expect(gitLabForgeBearer({ userId: owner.id }, integrationId, '42')).resolves.toEqual({
    kind: 'refused',
  });
  expect(mockMintGitForgeToken).not.toHaveBeenCalled();
});

it('refuses a connection whose personal owner is blocked by reason', async () => {
  const { owner, integrationId } = await selectedProject();
  await db
    .update(kilocode_users)
    .set({ blocked_reason: 'terms violation' })
    .where(eq(kilocode_users.id, owner.id));

  await expect(gitLabForgeBearer({ userId: owner.id }, integrationId, '42')).resolves.toEqual({
    kind: 'refused',
  });
  expect(mockMintGitForgeToken).not.toHaveBeenCalled();
});

it('keeps an active organization connection eligible for the unenrolled fallback', async () => {
  const { user, organizationId, integrationId } = await selectedOrganizationProject();

  await expect(
    gitLabForgeBearer({ userId: user.id, organizationId }, integrationId, '42')
  ).resolves.toEqual({ kind: 'unenrolled' });
});

it('refuses an organization connection whose organization is soft-deleted', async () => {
  const { user, organizationId, integrationId } = await selectedOrganizationProject({
    deleted: true,
  });

  await expect(
    gitLabForgeBearer({ userId: user.id, organizationId }, integrationId, '42')
  ).resolves.toEqual({ kind: 'refused' });
  expect(mockMintGitForgeToken).not.toHaveBeenCalled();
});

it('refuses an unlisted project even in the legacy all-repositories mode', async () => {
  const { owner, configId, integrationId } = await selectedProject();
  await db
    .update(agent_configs)
    .set({ config: { repository_selection_mode: 'all' } })
    .where(eq(agent_configs.id, configId));

  await expect(gitLabForgeBearer({ userId: owner.id }, integrationId, '99')).resolves.toEqual({
    kind: 'refused',
  });
});

it('authorizes an allowlisted project when the selection mode is omitted', async () => {
  const { owner, configId, integrationId } = await selectedProject();
  await db
    .update(agent_configs)
    .set({ config: { selected_repository_ids: [42] } })
    .where(eq(agent_configs.id, configId));

  await expect(gitLabForgeBearer({ userId: owner.id }, integrationId, '42')).resolves.toEqual({
    kind: 'unenrolled',
  });
});

it('keeps a valid numeric id beside an invalid sibling entry', async () => {
  const { owner, configId, integrationId } = await selectedProject();
  await db
    .update(agent_configs)
    .set({
      config: { repository_selection_mode: 'selected', selected_repository_ids: [42, ''] },
    })
    .where(eq(agent_configs.id, configId));

  await expect(gitLabForgeBearer({ userId: owner.id }, integrationId, '42')).resolves.toEqual({
    kind: 'unenrolled',
  });
});

it('authorizes a stored decimal-string project id for an unenrolled connection', async () => {
  const { owner, configId, integrationId } = await selectedProject();
  await db
    .update(agent_configs)
    .set({
      config: {
        repository_selection_mode: 'selected',
        selected_repository_ids: ['42'],
        manually_added_repositories: [{ id: '43' }],
      },
    })
    .where(eq(agent_configs.id, configId));

  await expect(gitLabForgeBearer({ userId: owner.id }, integrationId, '42')).resolves.toEqual({
    kind: 'unenrolled',
  });
  await expect(gitLabForgeBearer({ userId: owner.id }, integrationId, '43')).resolves.toEqual({
    kind: 'unenrolled',
  });
});

it('refuses a bound connection whose grant mint is refused', async () => {
  const { owner, configId, integrationId, credentialId } = await selectedProject();
  await db
    .update(platform_integrations)
    .set({
      metadata: {
        gitlab_instance_url: providerBase,
        uts_forge_grant: binding(owner.id, configId, credentialId, grantId),
      },
    })
    .where(eq(platform_integrations.id, integrationId));
  mockMintGitForgeToken.mockResolvedValue({ kind: 'refused' });

  await expect(gitLabForgeBearer({ userId: owner.id }, integrationId, '42')).resolves.toEqual({
    kind: 'refused',
  });
});

it('refuses a malformed binding instead of treating the connection as unenrolled', async () => {
  const { owner, integrationId } = await selectedProject();
  await db
    .update(platform_integrations)
    .set({
      metadata: {
        gitlab_instance_url: providerBase,
        uts_forge_grant: { grant_id: 'not-a-grant' },
      },
    })
    .where(eq(platform_integrations.id, integrationId));

  await expect(gitLabForgeBearer({ userId: owner.id }, integrationId, '42')).resolves.toEqual({
    kind: 'refused',
  });
  expect(mockMintGitForgeToken).not.toHaveBeenCalled();
});

it('tombstones a binding that a credential replacement or suspension retires', () => {
  const enrolled = { gitlab_instance_url: providerBase, uts_forge_grant: { grant_id: grantId } };

  expect(retireGitLabForgeGrantMetadata(enrolled)).toEqual({
    set: { uts_forge_grant: null },
    delete: [],
  });
  expect(retireGitLabForgeGrantMetadata({ gitlab_instance_url: providerBase })).toEqual({
    delete: ['uts_forge_grant'],
  });
  expect(hasForgeGrantMetadataKey({ uts_forge_grant: null }, 'uts_forge_grant')).toBe(true);
  expect(readGitLabForgeGrantBinding({ uts_forge_grant: null })).toBeNull();
});

it('refuses the fallback for an enrolled integration after its binding is tombstoned', async () => {
  const { owner, configId, integrationId, credentialId } = await selectedProject();
  await db
    .update(platform_integrations)
    .set({
      metadata: {
        gitlab_instance_url: providerBase,
        uts_forge_grant: binding(owner.id, configId, credentialId, grantId),
      },
    })
    .where(eq(platform_integrations.id, integrationId));
  await db
    .update(platform_integrations)
    .set({ metadata: { gitlab_instance_url: providerBase, uts_forge_grant: null } })
    .where(eq(platform_integrations.id, integrationId));

  await expect(gitLabForgeBearer({ userId: owner.id }, integrationId, '42')).resolves.toEqual({
    kind: 'refused',
  });
  expect(mockMintGitForgeToken).not.toHaveBeenCalled();
});

it('refuses a repair over an existing binding before minting', async () => {
  const { owner, integrationId } = await selectedProject();
  await db
    .update(platform_integrations)
    .set({
      metadata: {
        gitlab_instance_url: providerBase,
        uts_forge_grant: { grant_id: randomUUID() },
      },
    })
    .where(eq(platform_integrations.id, integrationId));
  const createGrant = jest.fn(async () => ({ kind: 'created' as const, grantId }));
  const prepare = jest.fn(async () => ({
    token: syntheticToken,
    credentialId: randomUUID(),
    credentialVersion: 3,
  }));

  const result = await enrollGitLabForgeGrant(
    owner,
    owner.id,
    prepare,
    undefined,
    undefined,
    createGrant,
    { expectedConnection: await expectedRepair(integrationId) }
  );

  expect(result).toBe('already_enrolled');
  expect(createGrant).not.toHaveBeenCalled();
  expect(prepare).not.toHaveBeenCalled();
});

it('abandons the minted grant when a concurrent save binds the connection first', async () => {
  const { owner, integrationId, credentialId } = await selectedProject();
  const mintedGrantId = randomUUID();
  const concurrentGrantId = randomUUID();
  const createGrant = jest.fn(async () => {
    // A settings save binds the connection between the snapshot and the final commit.
    await db
      .update(platform_integrations)
      .set({
        metadata: {
          gitlab_instance_url: providerBase,
          uts_forge_grant: { grant_id: concurrentGrantId },
        },
      })
      .where(eq(platform_integrations.id, integrationId));
    return { kind: 'created' as const, grantId: mintedGrantId };
  });
  const onAbandonedGrant = jest.fn(async (_grantId: string) => {});

  const result = await enrollGitLabForgeGrant(
    owner,
    owner.id,
    async () => ({ token: syntheticToken, credentialId, credentialVersion: 3 }),
    undefined,
    undefined,
    createGrant,
    {
      expectedConnection: await expectedRepair(integrationId),
      onAbandonedGrant,
    }
  );

  expect(result).toBe('connection_changed');
  expect(onAbandonedGrant).toHaveBeenCalledTimes(1);
  expect(onAbandonedGrant).toHaveBeenCalledWith(mintedGrantId);
  const [row] = await db
    .select({ metadata: platform_integrations.metadata })
    .from(platform_integrations)
    .where(eq(platform_integrations.id, integrationId));
  // The winning concurrent binding stays; a repair never overwrites it.
  expect(row.metadata).toHaveProperty('uts_forge_grant', { grant_id: concurrentGrantId });
});

it('stops a backfill that ran out of time before minting or binding', async () => {
  const { owner, integrationId } = await selectedProject();
  const controller = new AbortController();
  controller.abort();
  const createGrant = jest.fn(async () => ({ kind: 'created' as const, grantId }));
  const prepare = jest.fn(async () => ({
    token: syntheticToken,
    credentialId: randomUUID(),
    credentialVersion: 3,
  }));

  const result = await enrollGitLabForgeGrant(
    owner,
    owner.id,
    prepare,
    undefined,
    undefined,
    createGrant,
    {
      expectedConnection: await expectedRepair(integrationId),
      signal: controller.signal,
    }
  );

  expect(result).toBe('aborted');
  expect(createGrant).not.toHaveBeenCalled();
  expect(prepare).not.toHaveBeenCalled();
  const [row] = await db
    .select({ metadata: platform_integrations.metadata })
    .from(platform_integrations)
    .where(eq(platform_integrations.id, integrationId));
  expect(hasForgeGrantMetadataKey(row.metadata, 'uts_forge_grant')).toBe(false);
});

it('abandons a minted grant when the budget ends before the first project', async () => {
  const { owner, integrationId } = await selectedProject();
  const controller = new AbortController();
  const mintedGrantId = randomUUID();
  const createGrant = jest.fn(async () => {
    controller.abort();
    return { kind: 'created' as const, grantId: mintedGrantId };
  });
  const onAbandonedGrant = jest.fn(async (_grantId: string) => {});
  const prepare = jest.fn(async () => ({
    token: syntheticToken,
    credentialId: randomUUID(),
    credentialVersion: 3,
  }));

  const result = await enrollGitLabForgeGrant(
    owner,
    owner.id,
    prepare,
    undefined,
    undefined,
    createGrant,
    {
      expectedConnection: await expectedRepair(integrationId),
      signal: controller.signal,
      onAbandonedGrant,
    }
  );

  expect(result).toBe('aborted');
  expect(prepare).not.toHaveBeenCalled();
  expect(onAbandonedGrant).toHaveBeenCalledTimes(1);
  expect(onAbandonedGrant).toHaveBeenCalledWith(mintedGrantId);
  const [row] = await db
    .select({ metadata: platform_integrations.metadata })
    .from(platform_integrations)
    .where(eq(platform_integrations.id, integrationId));
  expect(hasForgeGrantMetadataKey(row.metadata, 'uts_forge_grant')).toBe(false);
});

it('enrols when an OAuth refresh advances the primary credential version in place', async () => {
  const { owner, integrationId, configId, credentialId } = await selectedProject();
  const expectedConnection = await expectedRepair(integrationId);
  const createGrant = jest.fn(async () => ({ kind: 'created' as const, grantId }));

  const result = await enrollGitLabForgeGrant(
    owner,
    owner.id,
    async () => {
      // A GitLab OAuth access token expires after two hours: the refresh service rewrites the
      // same `platform_oauth_credentials` row, keeping its `id` and advancing its version, and
      // stamps the parent integration row it belongs to.
      await db
        .update(platform_oauth_credentials)
        .set({ credential_version: expectedConnection.credentialVersion + 1 })
        .where(eq(platform_oauth_credentials.id, expectedConnection.credentialId));
      await db
        .update(platform_integrations)
        .set({ scopes: ['read_api'], updated_at: new Date().toISOString() })
        .where(eq(platform_integrations.id, integrationId));
      return { token: syntheticToken, credentialId, credentialVersion: 3 };
    },
    undefined,
    undefined,
    createGrant,
    { expectedConnection }
  );

  expect(result).toBe('enrolled');
  expect(createGrant).toHaveBeenCalledTimes(1);
  const [row] = await db
    .select({ metadata: platform_integrations.metadata })
    .from(platform_integrations)
    .where(eq(platform_integrations.id, integrationId));
  expect(readGitLabForgeGrantBinding(row.metadata)).toEqual(
    binding(owner.id, configId, credentialId, grantId)
  );
});

it('refuses enrolment when a reconnect replaces the primary OAuth credential', async () => {
  const { owner, integrationId, credentialId } = await selectedProject();
  const expectedConnection = await expectedRepair(integrationId);
  const mintedGrantId = randomUUID();
  const createGrant = jest.fn(async () => ({ kind: 'created' as const, grantId: mintedGrantId }));
  const onAbandonedGrant = jest.fn(async (_grantId: string) => {});

  const result = await enrollGitLabForgeGrant(
    owner,
    owner.id,
    async () => {
      // A same-account reconnect lands during project preparation: a reconnect deletes the
      // credential row and inserts a new UUID under the new consent, so the older connector's
      // grant must never bind over it.
      await db
        .delete(platform_oauth_credentials)
        .where(eq(platform_oauth_credentials.platform_integration_id, integrationId));
      await db.insert(platform_oauth_credentials).values({
        platform_integration_id: integrationId,
        provider_subject_id: '98',
        provider_subject_login: 'octocat',
        access_token_encrypted: 'synthetic-reconnected-oauth-envelope',
        credential_version: 1,
      });
      return { token: syntheticToken, credentialId, credentialVersion: 3 };
    },
    undefined,
    undefined,
    createGrant,
    { expectedConnection, onAbandonedGrant }
  );

  expect(result).toBe('connection_changed');
  expect(onAbandonedGrant).toHaveBeenCalledWith(mintedGrantId);
  const [row] = await db
    .select({ metadata: platform_integrations.metadata })
    .from(platform_integrations)
    .where(eq(platform_integrations.id, integrationId));
  expect(hasForgeGrantMetadataKey(row.metadata, 'uts_forge_grant')).toBe(false);
});

it('refuses enrolment when the primary OAuth credential is revoked during preparation', async () => {
  const { owner, integrationId, credentialId } = await selectedProject();
  const expectedConnection = await expectedRepair(integrationId);
  const mintedGrantId = randomUUID();
  const createGrant = jest.fn(async () => ({ kind: 'created' as const, grantId: mintedGrantId }));
  const onAbandonedGrant = jest.fn(async (_grantId: string) => {});

  const result = await enrollGitLabForgeGrant(
    owner,
    owner.id,
    async () => {
      // A refresh token the provider rejected revokes the row: the connection has no live
      // credential left to bind a grant under.
      await db
        .update(platform_oauth_credentials)
        .set({ revoked_at: new Date().toISOString() })
        .where(eq(platform_oauth_credentials.id, expectedConnection.credentialId));
      return { token: syntheticToken, credentialId, credentialVersion: 3 };
    },
    undefined,
    undefined,
    createGrant,
    { expectedConnection, onAbandonedGrant }
  );

  expect(result).toBe('connection_changed');
  expect(onAbandonedGrant).toHaveBeenCalledWith(mintedGrantId);
  const [row] = await db
    .select({ metadata: platform_integrations.metadata })
    .from(platform_integrations)
    .where(eq(platform_integrations.id, integrationId));
  expect(hasForgeGrantMetadataKey(row.metadata, 'uts_forge_grant')).toBe(false);
});

it('refuses enrolment when a same-instance PAT reconnect advances the credential version', async () => {
  const { owner, integrationId, credentialId } = await selectedProject();
  // A PAT connection authenticates with its integration-level personal access token row; a
  // same-instance reconnect updates that row in place, so its version is the connection fence.
  await db.insert(platform_access_token_credentials).values({
    platform_integration_id: integrationId,
    provider_credential_type: 'personal_access_token',
    provider_resource_id: null,
    token_encrypted: 'synthetic-pat-envelope-fixture',
    credential_version: 1,
  });
  const expectedConnection = await expectedPatRepair(integrationId);
  const mintedGrantId = randomUUID();
  const createGrant = jest.fn(async () => ({ kind: 'created' as const, grantId: mintedGrantId }));
  const onAbandonedGrant = jest.fn(async (_grantId: string) => {});

  const result = await enrollGitLabForgeGrant(
    owner,
    owner.id,
    async () => {
      await db
        .update(platform_access_token_credentials)
        .set({ credential_version: 2 })
        .where(eq(platform_access_token_credentials.id, expectedConnection.credentialId));
      return { token: syntheticToken, credentialId, credentialVersion: 3 };
    },
    undefined,
    undefined,
    createGrant,
    { expectedConnection, onAbandonedGrant }
  );

  expect(result).toBe('connection_changed');
  expect(onAbandonedGrant).toHaveBeenCalledWith(mintedGrantId);
  const [row] = await db
    .select({ metadata: platform_integrations.metadata })
    .from(platform_integrations)
    .where(eq(platform_integrations.id, integrationId));
  expect(hasForgeGrantMetadataKey(row.metadata, 'uts_forge_grant')).toBe(false);
});

it('never overwrites a null tombstone without the interactive allowance', async () => {
  const { owner, integrationId } = await selectedProject();
  await db
    .update(platform_integrations)
    .set({ metadata: { gitlab_instance_url: providerBase, uts_forge_grant: null } })
    .where(eq(platform_integrations.id, integrationId));
  const createGrant = jest.fn(async () => ({ kind: 'created' as const, grantId }));
  const prepare = jest.fn(async () => ({
    token: syntheticToken,
    credentialId: randomUUID(),
    credentialVersion: 3,
  }));

  const result = await enrollGitLabForgeGrant(
    owner,
    owner.id,
    prepare,
    undefined,
    undefined,
    createGrant,
    {
      expectedConnection: {
        ...(await expectedRepair(integrationId)),
        allowTombstone: false,
      },
    }
  );

  expect(result).toBe('connection_changed');
  expect(createGrant).not.toHaveBeenCalled();
  expect(prepare).not.toHaveBeenCalled();
  const [row] = await db
    .select({ metadata: platform_integrations.metadata })
    .from(platform_integrations)
    .where(eq(platform_integrations.id, integrationId));
  expect(row.metadata).toHaveProperty('uts_forge_grant', null);
});

it('abandons the minted grant when the run aborts after preparing projects', async () => {
  const { owner, integrationId, credentialId } = await selectedProject();
  const controller = new AbortController();
  const mintedGrantId = randomUUID();
  const createGrant = jest.fn(async () => ({ kind: 'created' as const, grantId: mintedGrantId }));
  const onAbandonedGrant = jest.fn(async (_grantId: string) => {});

  const result = await enrollGitLabForgeGrant(
    owner,
    owner.id,
    async () => {
      controller.abort();
      return { token: syntheticToken, credentialId, credentialVersion: 3 };
    },
    undefined,
    undefined,
    createGrant,
    {
      expectedConnection: await expectedRepair(integrationId),
      signal: controller.signal,
      onAbandonedGrant,
    }
  );

  expect(result).toBe('aborted');
  expect(onAbandonedGrant).toHaveBeenCalledWith(mintedGrantId);
  const [row] = await db
    .select({ metadata: platform_integrations.metadata })
    .from(platform_integrations)
    .where(eq(platform_integrations.id, integrationId));
  expect(hasForgeGrantMetadataKey(row.metadata, 'uts_forge_grant')).toBe(false);
});

it('propagates the preparation error and abandons the minted grant when the run aborts mid-prepare', async () => {
  const { owner, integrationId, configId } = await selectedProject();
  const controller = new AbortController();
  const mintedGrantId = randomUUID();
  const createGrant = jest.fn(async () => ({ kind: 'created' as const, grantId: mintedGrantId }));
  const onAbandonedGrant = jest.fn(async (_grantId: string) => {});

  await expect(
    enrollGitLabForgeGrant(
      owner,
      owner.id,
      async () => {
        controller.abort();
        throw new Error('GitLab project probe aborted');
      },
      undefined,
      await expectedFor(configId),
      createGrant,
      {
        expectedConnection: await expectedRepair(integrationId),
        signal: controller.signal,
        onAbandonedGrant,
      }
    )
  ).rejects.toThrow(/aborted/i);

  expect(onAbandonedGrant).toHaveBeenCalledTimes(1);
  expect(onAbandonedGrant).toHaveBeenCalledWith(mintedGrantId);
  const [row] = await db
    .select({ metadata: platform_integrations.metadata })
    .from(platform_integrations)
    .where(eq(platform_integrations.id, integrationId));
  expect(hasForgeGrantMetadataKey(row.metadata, 'uts_forge_grant')).toBe(false);
});

it('replaces a retired binding tombstone for a repair', async () => {
  const { owner, integrationId, configId, credentialId } = await selectedProject();
  // A reconnect retires the old binding to a null tombstone; its repair is the new consent.
  await db
    .update(platform_integrations)
    .set({
      metadata: {
        gitlab_instance_url: providerBase,
        uts_forge_grant: null,
      },
    })
    .where(eq(platform_integrations.id, integrationId));
  const grantId = randomUUID();
  const createGrant = jest.fn(async () => ({ kind: 'created' as const, grantId }));

  const result = await enrollGitLabForgeGrant(
    owner,
    owner.id,
    async () => ({ token: syntheticToken, credentialId, credentialVersion: 3 }),
    undefined,
    undefined,
    createGrant,
    { expectedConnection: await expectedRepair(integrationId) }
  );

  expect(result).toBe('enrolled');
  const [row] = await db
    .select({ metadata: platform_integrations.metadata })
    .from(platform_integrations)
    .where(eq(platform_integrations.id, integrationId));
  expect(readGitLabForgeGrantBinding(row.metadata)).toEqual(
    binding(owner.id, configId, credentialId, grantId)
  );
});

it('treats a binding of the exact minted grant as enrolled without revoking it', async () => {
  const { owner, integrationId, configId, credentialId } = await selectedProject();
  const createGrant = jest.fn(async () => {
    // An overlapping tick bound this exact mint before this enrolment's transaction.
    await db
      .update(platform_integrations)
      .set({
        metadata: {
          gitlab_instance_url: providerBase,
          uts_forge_grant: binding(owner.id, configId, credentialId, grantId),
        },
      })
      .where(eq(platform_integrations.id, integrationId));
    return { kind: 'created' as const, grantId };
  });
  const onAbandonedGrant = jest.fn(async (_grantId: string) => {});

  const result = await enrollGitLabForgeGrant(
    owner,
    owner.id,
    async () => ({ token: syntheticToken, credentialId, credentialVersion: 3 }),
    undefined,
    undefined,
    createGrant,
    {
      // The backfill's strict fence refuses every existing binding; the exact grant is the
      // exception, because it is this connection's own live grant.
      expectedConnection: { ...(await expectedRepair(integrationId)), allowTombstone: false },
      onAbandonedGrant,
    }
  );

  expect(result).toBe('enrolled');
  expect(onAbandonedGrant).not.toHaveBeenCalled();
  const [row] = await db
    .select({ metadata: platform_integrations.metadata })
    .from(platform_integrations)
    .where(eq(platform_integrations.id, integrationId));
  expect(row.metadata).toHaveProperty(
    'uts_forge_grant',
    binding(owner.id, configId, credentialId, grantId)
  );
});

it('binds legacy decimal-string project ids entry by entry', async () => {
  const { owner, integrationId, configId, credentialId } = await selectedProject();
  const [credential99] = await db
    .insert(platform_access_token_credentials)
    .values({
      platform_integration_id: integrationId,
      provider_credential_type: 'project_access_token',
      provider_resource_id: '99',
      provider_base_url: providerBase,
      token_encrypted: 'synthetic-envelope-fixture',
      credential_version: 5,
      provider_metadata: {
        providerCredentialId: '6',
        authorizedAccountId: '98',
        expiresOn: '2031-01-01',
      },
    })
    .returning({ id: platform_access_token_credentials.id });
  const [credential100] = await db
    .insert(platform_access_token_credentials)
    .values({
      platform_integration_id: integrationId,
      provider_credential_type: 'project_access_token',
      provider_resource_id: '100',
      provider_base_url: providerBase,
      token_encrypted: 'synthetic-envelope-fixture',
      credential_version: 6,
      provider_metadata: {
        providerCredentialId: '7',
        authorizedAccountId: '98',
        expiresOn: '2031-01-01',
      },
    })
    .returning({ id: platform_access_token_credentials.id });
  await db
    .update(agent_configs)
    .set({
      config: {
        repository_selection_mode: 'selected',
        selected_repository_ids: ['42'],
        manually_added_repositories: [{ id: '99' }, { id: 100 }],
      },
    })
    .where(eq(agent_configs.id, configId));
  mockCreateGitForgeGrant.mockResolvedValue({ kind: 'created', grantId });
  const prepared: string[] = [];

  const result = await enrollGitLabForgeGrant(owner, owner.id, async (_integration, projectId) => {
    prepared.push(projectId);
    if (projectId === '42') return { token: syntheticToken, credentialId, credentialVersion: 3 };
    if (projectId === '99')
      return { token: syntheticToken, credentialId: credential99.id, credentialVersion: 5 };
    if (projectId === '100')
      return { token: syntheticToken, credentialId: credential100.id, credentialVersion: 6 };
    throw new Error('provisioned an unselected project');
  });

  expect(result).toBe('enrolled');
  expect(prepared.sort()).toEqual(['100', '42', '99']);
  const [row] = await db
    .select({ metadata: platform_integrations.metadata })
    .from(platform_integrations)
    .where(eq(platform_integrations.id, integrationId));
  expect(readGitLabForgeGrantBinding(row.metadata)?.projects).toEqual({
    '42': {
      credential_id: credentialId,
      credential_version: 3,
      token_digest: createHash('sha256').update(syntheticToken).digest('hex'),
    },
    '99': {
      credential_id: credential99.id,
      credential_version: 5,
      token_digest: createHash('sha256').update(syntheticToken).digest('hex'),
    },
    '100': {
      credential_id: credential100.id,
      credential_version: 6,
      token_digest: createHash('sha256').update(syntheticToken).digest('hex'),
    },
  });
});

describe('classifyGitLabProjectEnrollmentError', () => {
  it('marks per-project permission and 404/400 failures as project_permanent', () => {
    expect(
      classifyGitLabProjectEnrollmentError(
        new GitLabProjectAccessTokenPermissionError(42, 403, 'forbidden')
      )
    ).toEqual({
      kind: 'project_permanent',
      reason: 'Missing Maintainer role or higher on this GitLab project.',
    });
    expect(
      classifyGitLabProjectEnrollmentError(
        new GitLabProjectAccessTokenPermissionError(42, 400, 'disabled by group')
      )
    ).toEqual({
      kind: 'project_permanent',
      reason: 'Project Access Tokens are not allowed by this project or group settings.',
    });
    expect(
      classifyGitLabProjectEnrollmentError(new GitLabAuthenticationError(42, 403, 'forbidden'))
    ).toEqual({
      kind: 'project_permanent',
      reason: 'Missing Maintainer role or higher on this GitLab project.',
    });
    expect(
      classifyGitLabProjectEnrollmentError(
        new GitLabProjectAccessTokenRequestError(42, 404, 'not found')
      )
    ).toEqual({
      kind: 'project_permanent',
      reason: 'Project was not found or Project Access Tokens are disabled for this project.',
    });
    expect(
      classifyGitLabProjectEnrollmentError(
        new TRPCError({
          code: 'FORBIDDEN',
          message: 'Cannot use a bot token for project 42. You need Maintainer role or higher.',
        })
      )
    ).toEqual({
      kind: 'project_permanent',
      reason: 'Missing Maintainer role or higher on this GitLab project.',
    });
  });

  it('marks GitLab 5xx as project_server_error and connection-wide failures as abort', () => {
    expect(
      classifyGitLabProjectEnrollmentError(
        new GitLabProjectAccessTokenRequestError(
          42,
          500,
          'GitLab create Project Access Token failed: 500'
        )
      )
    ).toEqual({
      kind: 'project_server_error',
      reason: 'GitLab returned a server error (HTTP 500) while setting up this project.',
    });
    expect(
      classifyGitLabProjectEnrollmentError(new GitLabAuthenticationError(42, 401, 'unauthorized'))
    ).toEqual({ kind: 'abort' });
    expect(
      classifyGitLabProjectEnrollmentError(
        new GitLabProjectAccessTokenRequestError(42, 429, 'rate limited')
      )
    ).toEqual({ kind: 'abort' });
    expect(
      classifyGitLabProjectEnrollmentError(
        new TRPCError({ code: 'UNAUTHORIZED', message: 'Reconnect GitLab' })
      )
    ).toEqual({ kind: 'abort' });
    expect(
      classifyGitLabProjectEnrollmentError(
        new TRPCError({ code: 'SERVICE_UNAVAILABLE', message: 'Broker unavailable' })
      )
    ).toEqual({ kind: 'abort' });
    expect(
      classifyGitLabProjectEnrollmentError(
        new TRPCError({
          code: 'PRECONDITION_FAILED',
          message: 'GitLab did not confirm revocation of the previous Project Access Token.',
        })
      )
    ).toEqual({ kind: 'abort' });
    expect(classifyGitLabProjectEnrollmentError(new Error('fetch failed'))).toEqual({
      kind: 'abort',
    });
  });
});

describe('partial GitLab forge-grant enrollment', () => {
  it('skips a single 5xx project, binds surviving projects, and reports the skipped repo', async () => {
    const { owner, integrationId, configId, credentialId } = await selectedProject();
    await db
      .update(platform_integrations)
      .set({
        repositories: [
          { id: 42, name: 'ok-repo', full_name: 'group/ok-repo', private: true },
          { id: 99, name: 'broken-repo', full_name: 'group/broken-repo', private: true },
        ],
      })
      .where(eq(platform_integrations.id, integrationId));
    await db
      .update(agent_configs)
      .set({
        config: { repository_selection_mode: 'selected', selected_repository_ids: [42, 99] },
      })
      .where(eq(agent_configs.id, configId));
    mockCreateGitForgeGrant.mockResolvedValue({ kind: 'created', grantId });

    const seenInTx: SkippedGitLabRepository[] = [];
    const seenAfterCommit: SkippedGitLabRepository[] = [];
    const result = await enrollGitLabForgeGrant(
      owner,
      owner.id,
      async (_integration, projectId) => {
        if (projectId === '99') {
          throw new GitLabProjectAccessTokenRequestError(
            99,
            500,
            'GitLab create Project Access Token failed: 500'
          );
        }
        return { token: syntheticToken, credentialId, credentialVersion: 3 };
      },
      async (_tx, skipped) => {
        seenInTx.push(...skipped);
        return true;
      },
      undefined,
      undefined,
      {
        partialEnrollment: {
          onSkippedProjects: skipped => seenAfterCommit.push(...skipped),
        },
      }
    );

    expect(result).toBe('enrolled');
    expect(seenInTx).toEqual([
      {
        projectId: 99,
        repoFullName: 'group/broken-repo',
        reason: 'GitLab returned a server error (HTTP 500) while setting up this project.',
      },
    ]);
    expect(seenAfterCommit).toEqual(seenInTx);
    const [row] = await db
      .select({ metadata: platform_integrations.metadata })
      .from(platform_integrations)
      .where(eq(platform_integrations.id, integrationId));
    expect(Object.keys(readGitLabForgeGrantBinding(row.metadata)?.projects ?? {})).toEqual(['42']);
  });

  it('aborts without partial commit when 5xx failures exceed the server-error cap', async () => {
    const { owner, integrationId, configId } = await selectedProject();
    await db
      .update(agent_configs)
      .set({
        config: {
          repository_selection_mode: 'selected',
          selected_repository_ids: [42, 43, 44, 45],
        },
      })
      .where(eq(agent_configs.id, configId));
    mockCreateGitForgeGrant.mockResolvedValue({ kind: 'created', grantId });
    const abandoned: string[] = [];
    const onCommit = jest.fn(async () => true);
    const onSkipped = jest.fn();

    await expect(
      enrollGitLabForgeGrant(
        owner,
        owner.id,
        async (_integration, projectId) => {
          throw new GitLabProjectAccessTokenRequestError(
            projectId,
            500,
            'GitLab create Project Access Token failed: 500'
          );
        },
        onCommit,
        undefined,
        undefined,
        {
          onAbandonedGrant: async id => {
            abandoned.push(id);
          },
          partialEnrollment: { onSkippedProjects: onSkipped },
        }
      )
    ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });

    expect(abandoned).toEqual([grantId]);
    expect(onCommit).not.toHaveBeenCalled();
    expect(onSkipped).not.toHaveBeenCalled();
    const [row] = await db
      .select({ metadata: platform_integrations.metadata })
      .from(platform_integrations)
      .where(eq(platform_integrations.id, integrationId));
    expect(readGitLabForgeGrantBinding(row.metadata)).toBeNull();
  });

  it('aborts immediately on connection-wide 401 without skipping projects', async () => {
    const { owner, configId } = await selectedProject();
    const selectedIds = Array.from(
      { length: GITLAB_FORGE_GRANT_ENROLLMENT_CONCURRENCY + 2 },
      (_, index) => 42 + index
    );
    await db
      .update(agent_configs)
      .set({
        config: { repository_selection_mode: 'selected', selected_repository_ids: selectedIds },
      })
      .where(eq(agent_configs.id, configId));
    mockCreateGitForgeGrant.mockResolvedValue({ kind: 'created', grantId });
    const prepared: string[] = [];
    const onSkipped = jest.fn();

    await expect(
      enrollGitLabForgeGrant(
        owner,
        owner.id,
        async (_integration, projectId) => {
          prepared.push(projectId);
          throw new TRPCError({ code: 'UNAUTHORIZED', message: 'Reconnect GitLab' });
        },
        undefined,
        undefined,
        undefined,
        { partialEnrollment: { onSkippedProjects: onSkipped } }
      )
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

    expect([...prepared].sort()).toEqual(
      selectedIds.slice(0, GITLAB_FORGE_GRANT_ENROLLMENT_CONCURRENCY).map(String).sort()
    );
    expect(onSkipped).not.toHaveBeenCalled();
  });

  it('surfaces classified PRECONDITION_FAILED guidance when a single selected project fails with a raw GitLab error', async () => {
    const { owner, integrationId, configId } = await selectedProject();
    await db
      .update(platform_integrations)
      .set({
        repositories: [
          { id: 42, name: 'locked-repo', full_name: 'group/locked-repo', private: true },
        ],
      })
      .where(eq(platform_integrations.id, integrationId));
    await db
      .update(agent_configs)
      .set({
        config: { repository_selection_mode: 'selected', selected_repository_ids: [42] },
      })
      .where(eq(agent_configs.id, configId));
    mockCreateGitForgeGrant.mockResolvedValue({ kind: 'created', grantId });
    const abandoned: string[] = [];

    await expect(
      enrollGitLabForgeGrant(
        owner,
        owner.id,
        async () => {
          throw new GitLabProjectAccessTokenRequestError(
            42,
            404,
            'GitLab create Project Access Token failed: 404'
          );
        },
        undefined,
        undefined,
        undefined,
        {
          onAbandonedGrant: async id => {
            abandoned.push(id);
          },
          partialEnrollment: {},
        }
      )
    ).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
      message: expect.stringContaining('group/locked-repo'),
    });

    expect(abandoned).toEqual([grantId]);
  });

  it('aborts when every selected project fails permanently instead of binding an empty grant', async () => {
    const { owner, configId } = await selectedProject();
    await db
      .update(agent_configs)
      .set({
        config: { repository_selection_mode: 'selected', selected_repository_ids: [42, 99] },
      })
      .where(eq(agent_configs.id, configId));
    mockCreateGitForgeGrant.mockResolvedValue({ kind: 'created', grantId });
    const abandoned: string[] = [];

    await expect(
      enrollGitLabForgeGrant(
        owner,
        owner.id,
        async (_integration, projectId) => {
          throw new GitLabProjectAccessTokenPermissionError(projectId, 403, 'forbidden');
        },
        undefined,
        undefined,
        undefined,
        {
          onAbandonedGrant: async id => {
            abandoned.push(id);
          },
          partialEnrollment: {},
        }
      )
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });

    expect(abandoned).toEqual([grantId]);
  });

  it('rolls back onCommitInTx writes when a later check inside the binding transaction refuses', async () => {
    const { owner, configId, credentialId } = await selectedProject();
    mockCreateGitForgeGrant.mockResolvedValue({ kind: 'created', grantId });

    const outcome = await enrollGitLabForgeGrant(
      owner,
      owner.id,
      async () => ({ token: syntheticToken, credentialId, credentialVersion: 3 }),
      async tx => {
        await tx
          .update(agent_configs)
          .set({ config: { repository_selection_mode: 'selected', selected_repository_ids: [] } })
          .where(eq(agent_configs.id, configId));
        return true;
      },
      undefined,
      undefined,
      {
        beforeCommitInTx: async () => false,
      }
    );

    expect(outcome).toBe('connection_changed');
    const [configRow] = await db
      .select({ config: agent_configs.config })
      .from(agent_configs)
      .where(eq(agent_configs.id, configId));
    expect(configRow.config).toEqual({
      repository_selection_mode: 'selected',
      selected_repository_ids: [42],
    });
  });
});

describe('GitLab forge-grant enrollment concurrency and token cache', () => {
  it('prepares selected projects with bounded concurrency and binds in selection order', async () => {
    const { owner, integrationId, configId, credentialId } = await selectedProject();
    const projectIds = [42, 43, 44, 45, 46, 47];
    await db
      .update(agent_configs)
      .set({
        config: { repository_selection_mode: 'selected', selected_repository_ids: projectIds },
      })
      .where(eq(agent_configs.id, configId));
    const credentials = new Map<string, { credentialId: string; credentialVersion: number }>([
      ['42', { credentialId, credentialVersion: 3 }],
    ]);
    for (const [index, projectId] of projectIds.slice(1).entries()) {
      const credentialVersion = index + 4;
      const [row] = await db
        .insert(platform_access_token_credentials)
        .values({
          platform_integration_id: integrationId,
          provider_credential_type: 'project_access_token',
          provider_resource_id: String(projectId),
          provider_base_url: providerBase,
          token_encrypted: 'synthetic-envelope-fixture',
          credential_version: credentialVersion,
          provider_metadata: {
            providerCredentialId: String(index + 5),
            authorizedAccountId: '98',
            expiresOn: '2031-01-01',
          },
        })
        .returning({ id: platform_access_token_credentials.id });
      credentials.set(String(projectId), { credentialId: row.id, credentialVersion });
    }
    mockCreateGitForgeGrant.mockResolvedValue({ kind: 'created', grantId });
    const order = projectIds.map(String);
    let inFlight = 0;
    let maxInFlight = 0;

    const result = await enrollGitLabForgeGrant(
      owner,
      owner.id,
      async (_integration, projectId) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        // Complete in reverse selection order so the binding order cannot rely on completion order.
        for (let tick = order.length - order.indexOf(projectId); tick > 0; tick -= 1) {
          await Promise.resolve();
        }
        inFlight -= 1;
        const credential = credentials.get(projectId);
        if (credential === undefined) {
          throw new Error(`missing credential fixture for ${projectId}`);
        }
        return { token: syntheticToken, ...credential };
      }
    );

    expect(result).toBe('enrolled');
    expect(GITLAB_FORGE_GRANT_ENROLLMENT_CONCURRENCY).toBe(5);
    expect(maxInFlight).toBe(GITLAB_FORGE_GRANT_ENROLLMENT_CONCURRENCY);
    const [row] = await db
      .select({ metadata: platform_integrations.metadata })
      .from(platform_integrations)
      .where(eq(platform_integrations.id, integrationId));
    expect(Object.keys(readGitLabForgeGrantBinding(row.metadata)?.projects ?? {})).toEqual(order);
  });

  it('reuses a minted token across projects and never caches refused answers', async () => {
    const { owner, integrationId } = await bindBearerProjects([42, 43]);
    const token = jwtWithExp(Math.floor(Date.now() / 1000) + 300);
    mockMintGitForgeToken.mockResolvedValue({ kind: 'ok', token });
    const actor = { userId: owner.id };

    await expect(gitLabForgeBearer(actor, integrationId, '42')).resolves.toEqual({
      kind: 'token',
      token,
      actor,
    });
    await expect(gitLabForgeBearer(actor, integrationId, '43')).resolves.toEqual({
      kind: 'token',
      token,
      actor,
    });
    expect(mockMintGitForgeToken).toHaveBeenCalledTimes(1);

    invalidateGitLabForgeTokenCache(grantId);
    mockMintGitForgeToken.mockReset();
    mockMintGitForgeToken.mockResolvedValue({ kind: 'refused' });
    await expect(gitLabForgeBearer(actor, integrationId, '42')).resolves.toEqual({
      kind: 'refused',
    });
    await expect(gitLabForgeBearer(actor, integrationId, '42')).resolves.toEqual({
      kind: 'refused',
    });
    expect(mockMintGitForgeToken).toHaveBeenCalledTimes(2);
  });

  it('invalidates cached tokens when a binding is retired', async () => {
    const { owner, integrationId, metadata } = await bindBearerProjects([42]);
    const actor = { userId: owner.id };
    const first = jwtWithExp(Math.floor(Date.now() / 1000) + 300);
    const second = jwtWithExp(Math.floor(Date.now() / 1000) + 299);
    mockMintGitForgeToken
      .mockResolvedValueOnce({ kind: 'ok', token: first })
      .mockResolvedValueOnce({ kind: 'ok', token: second });

    await expect(gitLabForgeBearer(actor, integrationId, '42')).resolves.toEqual({
      kind: 'token',
      token: first,
      actor,
    });
    retireGitLabForgeGrantMetadata(metadata);
    await expect(gitLabForgeBearer(actor, integrationId, '42')).resolves.toEqual({
      kind: 'token',
      token: second,
      actor,
    });
    expect(mockMintGitForgeToken).toHaveBeenCalledTimes(2);
  });

  it('expires cached tokens before the JWT exp claim with safety skew', async () => {
    const { owner, integrationId } = await bindBearerProjects([42]);
    const actor = { userId: owner.id };
    const base = 2_000_000_000_000;
    const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(base);
    try {
      const token = jwtWithExp(Math.floor(base / 1000) + 45);
      mockMintGitForgeToken.mockResolvedValue({ kind: 'ok', token });
      await expect(gitLabForgeBearer(actor, integrationId, '42')).resolves.toEqual({
        kind: 'token',
        token,
        actor,
      });
      nowSpy.mockReturnValue(base + 10_000);
      await expect(gitLabForgeBearer(actor, integrationId, '42')).resolves.toEqual({
        kind: 'token',
        token,
        actor,
      });
      expect(mockMintGitForgeToken).toHaveBeenCalledTimes(1);
      nowSpy.mockReturnValue(base + 16_000);
      await expect(gitLabForgeBearer(actor, integrationId, '42')).resolves.toEqual({
        kind: 'token',
        token,
        actor,
      });
      expect(mockMintGitForgeToken).toHaveBeenCalledTimes(2);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('bounds the minted token cache and evicts the least recently used entry', async () => {
    const { owner, integrationId, configId, credentialId } = await selectedProject();
    const [configRow] = await db
      .select({ configRevision: agent_configs.config_revision })
      .from(agent_configs)
      .where(eq(agent_configs.id, configId));
    const metadataFor = (grant: string) => ({
      gitlab_instance_url: providerBase,
      uts_forge_grant: {
        ...binding(owner.id, configId, credentialId, grant),
        config_revision: configRow.configRevision,
      },
    });
    const grants = Array.from({ length: GITLAB_FORGE_TOKEN_CACHE_MAX_ENTRIES + 1 }, () =>
      randomUUID()
    );
    const token = jwtWithExp(Math.floor(Date.now() / 1000) + 300);
    mockMintGitForgeToken.mockResolvedValue({ kind: 'ok', token });
    const bind = async (grant: string) => {
      await db
        .update(platform_integrations)
        .set({ metadata: metadataFor(grant) })
        .where(eq(platform_integrations.id, integrationId));
    };

    for (const grant of grants.slice(0, GITLAB_FORGE_TOKEN_CACHE_MAX_ENTRIES)) {
      await bind(grant);
      await gitLabForgeBearer({ userId: owner.id }, integrationId, '42');
    }
    // Touch the oldest entry so LRU keeps it and evicts the second-oldest on the next insert.
    await bind(grants[0]);
    await gitLabForgeBearer({ userId: owner.id }, integrationId, '42');
    await bind(grants[GITLAB_FORGE_TOKEN_CACHE_MAX_ENTRIES]);
    await gitLabForgeBearer({ userId: owner.id }, integrationId, '42');

    mockMintGitForgeToken.mockClear();
    await bind(grants[0]);
    await expect(
      gitLabForgeBearer({ userId: owner.id }, integrationId, '42')
    ).resolves.toMatchObject({ kind: 'token' });
    expect(mockMintGitForgeToken).not.toHaveBeenCalled();

    await bind(grants[1]);
    await expect(
      gitLabForgeBearer({ userId: owner.id }, integrationId, '42')
    ).resolves.toMatchObject({ kind: 'token' });
    expect(mockMintGitForgeToken).toHaveBeenCalledTimes(1);
  });
});
