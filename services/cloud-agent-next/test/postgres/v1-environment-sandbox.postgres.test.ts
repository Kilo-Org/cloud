import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import {
  agent_environment_profile_repo_bindings,
  agent_environment_profiles,
  agent_environment_profile_vars,
  cli_sessions_v2,
  cloud_agent_environment_vars,
  cloud_agent_environments,
  cloud_agent_worktrees,
} from '@kilocode/db/schema';
import type * as Admission from '../../src/v1/admission.js';
import type { WorkspaceSpecRecord } from '../../src/control-plane/sandbox/workspace-spec.js';
import type { Env } from '../../src/types.js';
import type { V1WorkspaceControl } from '../../src/v1/workspace-peer.js';
import { resolvePlacement } from '../../src/v1/admission.js';
import type { V1Auth } from '../../src/v1/auth.js';
import { createChat, resolveChatLayers } from '../../src/v1/chats.js';
import { requireSandbox, publicSandboxId } from '../../src/v1/workspaces.js';
import { encryptWithPublicKey } from '../../src/utils/encryption.js';
import { registerCloudAgentWorkspace } from '../../../session-ingest/src/services/workspace-registration';
import {
  createV1BranchFetchMock,
  createV1DatabaseFixture,
  createV1Http,
  createV1WorkspaceStubs,
} from './v1-sandbox-harness.js';

vi.mock('../../src/v1/auth.js', () => ({
  authenticateV1: async () => auth,
}));
vi.mock('../../src/v1/admission.js', async importOriginal => {
  const original = await importOriginal<typeof Admission>();
  return { ...original, resolvePlacement: vi.fn(original.resolvePlacement) };
});

const database = createV1DatabaseFixture();
const { connectionString, client, userId, orgId } = database;
const auth = { principal: { userId, orgId: null }, token: 'token' } as V1Auth;
const managed = {
  provider: 'kilo-managed',
  binding: { kind: 'cloudflare-containers' },
  allocation: 'cloudflare-containers-standard-3',
} as const;
const managedLarge = { ...managed, allocation: 'cloudflare-containers-standard-4' } as const;

const { publicKey, privateKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

const { summaries, readSummary, adopt, prepare } = createV1WorkspaceStubs({
  adopted: { desiredState: 'ready', status: 'active' },
  prepareMarksReady: false,
});
const establishFromWorkspace = vi.fn(async () => 'ready');
const register = vi.fn((input: Parameters<typeof registerCloudAgentWorkspace>[1]) =>
  registerCloudAgentWorkspace(env as never, input)
);
const recordSecretRead = vi.fn(async () => undefined);
const getGitLabToken = vi.fn(async ({ repositoryUrl }: { repositoryUrl: string }) => ({
  success: true as const,
  token: 'fixture-git-value',
  instanceUrl: new URL(repositoryUrl).origin,
  glabIsOAuth2: false,
}));
const createSessionForCloudAgent = vi.fn(async () => ({
  status: 'ready' as const,
  cloudAgentSessionId: `workspace_${randomUUID()}`,
}));

const env = {
  HYPERDRIVE: { connectionString },
  SANDBOX_V1_ENABLED_IDS: userId,
  SANDBOX_V1_MANAGED_COMPUTE_IDS: userId,
  SESSION_INGEST: {
    registerCloudAgentWorkspace: register,
    createSessionForCloudAgent,
  },
  GIT_TOKEN_SERVICE: {
    getCloudAgentAuthForRepo: async () => ({
      success: true,
      githubToken: 'fixture-git-value',
      installationId: '1',
      accountLogin: 'acme',
      appType: 'standard',
      source: 'installation',
      ownedByOrganizationId: null,
      gitAuthor: { name: 'Fixture', email: 'fixture@example.test' },
    }),
    getGitLabToken,
  },
  CLOUD_AGENT_WORKSPACE: {
    idFromName: (name: string) => name,
    get: () => ({ establishFromWorkspace }),
  },
  SANDBOX_CONTROL: {
    getByName: (sandboxId: string) => ({
      getV1WorkspaceSummary: () => readSummary(sandboxId),
      adoptWorkspace: (input: Pick<WorkspaceSpecRecord, 'workspaceId' | 'spec'>) =>
        adopt(sandboxId, input),
      prepareV1WorkspaceSandbox: (
        input: Parameters<V1WorkspaceControl['prepareV1WorkspaceSandbox']>[0]
      ) => prepare(sandboxId, input),
    }),
  },
  ENVIRONMENT_BUILD: {
    getByName: () => ({ recordSecretRead }),
  },
  AGENT_ENV_VARS_PRIVATE_KEY: privateKey,
} as unknown as Env;

const http = createV1Http(env);

const branchFetch = createV1BranchFetchMock({
  allowedHosts: ['api.github.com', 'gitlab.com', 'gitlab.example.com', 'example.com'],
  defaultBranch: 'trunk',
});

async function insertEnvironment(input: {
  repositories?: Array<
    | { platform: 'github'; repoFullName: string }
    | { platform: 'gitlab'; repoFullName: string; gitlabCloneUrl: string }
  >;
  repoFullName?: string;
  commands?: string[];
  startCommands?: string[];
  allocation?: string | null;
  egressMode?: 'allowlist' | null;
  egressAllowlist?: string[] | null;
  egressRequiredHosts?: string[] | null;
  owner?: { type: 'user' | 'organization'; id: string };
  draft?: boolean;
}) {
  const owner = input.owner ?? { type: 'user' as const, id: userId };
  const [environment] = await client.db
    .insert(cloud_agent_environments)
    .values({
      ...(owner.type === 'user'
        ? { owned_by_user_id: owner.id }
        : { owned_by_organization_id: owner.id }),
      name: `Environment ${randomUUID()}`,
      ...(input.repositories === undefined
        ? { platform: 'github' as const, repo_full_name: input.repoFullName ?? 'acme/widgets' }
        : { repositories: input.repositories }),
      commands: input.commands ?? [],
      start_commands: input.startCommands ?? [],
      sandbox_allocation: input.allocation ?? null,
      egress_mode: input.egressMode ?? null,
      egress_allowlist: input.egressAllowlist ?? null,
      egress_required_hosts: input.egressRequiredHosts ?? null,
      is_draft: input.draft ?? false,
    })
    .returning({ id: cloud_agent_environments.id });
  if (environment === undefined) throw new Error('Environment insert failed');
  return environment.id;
}

async function insertVariable(input: {
  environmentId: string;
  key: string;
  value: string;
  delivery?: 'env' | 'network';
  isSecret?: boolean;
  allowedHosts?: string[];
}) {
  await client.db.insert(cloud_agent_environment_vars).values({
    environment_id: input.environmentId,
    key: input.key,
    value: input.value,
    delivery: input.delivery ?? 'env',
    is_secret: input.isSecret ?? false,
    allowed_hosts: input.allowedHosts ?? null,
    injection_locations: input.delivery === 'network' ? ['header'] : null,
  });
}

async function insertProfile(input: {
  name: string;
  isDefault?: boolean;
  vars?: Record<string, string>;
}): Promise<string> {
  const [profile] = await client.db
    .insert(agent_environment_profiles)
    .values({
      owned_by_user_id: userId,
      name: input.name,
      is_default: input.isDefault ?? false,
    })
    .returning({ id: agent_environment_profiles.id });
  if (profile === undefined) throw new Error('Profile insert failed');
  const vars = Object.entries(input.vars ?? {});
  if (vars.length > 0) {
    await client.db.insert(agent_environment_profile_vars).values(
      vars.map(([key, value]) => ({
        profile_id: profile.id,
        key,
        value,
        is_secret: false,
        delivery: 'env' as const,
      }))
    );
  }
  return profile.id;
}

async function bindProfileToRepository(profileId: string, repoFullName: string) {
  await client.db.insert(agent_environment_profile_repo_bindings).values({
    repo_full_name: repoFullName.toLowerCase(),
    platform: 'github',
    profile_id: profileId,
    owned_by_user_id: userId,
  });
}

async function clearRows() {
  await client.db
    .delete(cloud_agent_worktrees)
    .where(eq(cloud_agent_worktrees.kilo_user_id, userId));
  await client.db
    .delete(cloud_agent_environments)
    .where(eq(cloud_agent_environments.owned_by_user_id, userId));
  await client.db
    .delete(agent_environment_profile_repo_bindings)
    .where(eq(agent_environment_profile_repo_bindings.owned_by_user_id, userId));
  await client.db
    .delete(agent_environment_profiles)
    .where(eq(agent_environment_profiles.owned_by_user_id, userId));
}

beforeAll(async () => {
  branchFetch.install();
  await database.seed();
});

beforeEach(async () => {
  await clearRows();
  summaries.clear();
  vi.clearAllMocks();
  readSummary.mockReset();
  vi.mocked(resolvePlacement).mockResolvedValue(managed);
  branchFetch.reset();
});

afterAll(async () => {
  branchFetch.restore();
  await database.teardown({ clearRows });
});

/** The spec of the most recently adopted workspace. */
function adoptedSpec(): WorkspaceSpecRecord['spec'] {
  const summary = [...summaries.values()].at(-1);
  if (summary?.workspace === undefined) throw new Error('No adopted workspace');
  return summary.workspace.spec;
}

function preparedSpec(): Parameters<V1WorkspaceControl['prepareV1WorkspaceSandbox']>[0] {
  const call = prepare.mock.calls.at(-1);
  if (call?.[1] === undefined) throw new Error('No preparation');
  return call[1];
}

it('creates a one-repository environment sandbox with its values and egress', async () => {
  const environmentId = await insertEnvironment({
    repoFullName: 'acme/widgets',
    commands: ['pnpm install'],
    startCommands: ['pnpm dev'],
    allocation: 'cloudflare-containers-standard-4',
    egressMode: 'allowlist',
    egressAllowlist: ['registry.example.com'],
    egressRequiredHosts: ['api.example.com'],
  });
  await insertVariable({ environmentId, key: 'API_URL', value: 'https://api.example.com' });
  await insertVariable({
    environmentId,
    key: 'SERVICE_TOKEN',
    value: JSON.stringify(encryptWithPublicKey('secret-value', publicKey)),
    isSecret: true,
  });
  vi.mocked(resolvePlacement).mockResolvedValue(managedLarge);

  const response = await http('POST', '/v1/sandboxes', { environmentId });
  expect(response.status).toBe(201);

  const spec = adoptedSpec();
  expect(spec).toMatchObject({
    mode: 'environment',
    directory: '/workspace/app',
    provider: 'kilo-managed',
    allocation: 'cloudflare-containers-standard-4',
    environmentId: null,
    environmentSetupCommandCount: 1,
    repositories: [{ fullName: 'acme/widgets', branch: 'trunk' }],
    placement: {
      provider: 'kilo-managed',
      egressMode: 'allowlist',
      egressAllowlist: ['registry.example.com', 'api.example.com'],
    },
  });
  expect(spec.environment).toMatchObject({
    environmentId,
    configurationRevision: 1,
    repository: { platform: 'github', repoFullName: 'acme/widgets' },
  });

  const prepared = preparedSpec();
  expect(prepared.spec).toMatchObject({
    mode: 'environment',
    directory: '/workspace/app',
    git: { url: 'https://github.com/acme/widgets', platform: 'github' },
    branch: 'trunk',
    environmentSetupCommandCount: 1,
    env: { API_URL: 'https://api.example.com', SERVICE_TOKEN: 'secret-value' },
    setupCommands: ['pnpm install'],
    startCommands: ['pnpm dev'],
  });
  // The token read the repository metadata only: the Sandbox DO issues the clone's placeholder.
  expect(JSON.stringify(prepared.credentials)).not.toContain('fixture-git-value');
});

it('creates a multi-repository environment sandbox with one root per repository', async () => {
  const environmentId = await insertEnvironment({
    repositories: [
      { platform: 'github', repoFullName: 'acme/web' },
      { platform: 'github', repoFullName: 'acme/api' },
    ],
  });

  const response = await http('POST', '/v1/sandboxes', { environmentId });
  expect(response.status).toBe(201);

  const spec = adoptedSpec();
  expect(spec).toMatchObject({
    mode: 'environment',
    directory: '/workspace',
    repositories: [
      { fullName: 'acme/web', branch: 'trunk' },
      { fullName: 'acme/api', branch: 'trunk' },
    ],
  });
  const prepared = preparedSpec();
  expect(prepared.spec.roots).toEqual([
    {
      directory: '/workspace/web',
      repoFullName: 'acme/web',
      git: { url: 'https://github.com/acme/web', platform: 'github' },
      branch: 'trunk',
    },
    {
      directory: '/workspace/api',
      repoFullName: 'acme/api',
      git: { url: 'https://github.com/acme/api', platform: 'github' },
      branch: 'trunk',
    },
  ]);
  // The Sandbox DO issues a placeholder for every root; the Worker sends no token.
  expect(JSON.stringify(prepared.credentials)).not.toContain('fixture-git-value');
});

it('labels each member platform and includes a self-hosted root host in egress', async () => {
  const gitlabCloneUrl = 'https://gitlab.example.com/group/subgroup/api';
  const environmentId = await insertEnvironment({
    repositories: [
      { platform: 'github', repoFullName: 'acme/web' },
      { platform: 'gitlab', repoFullName: 'group/subgroup/api', gitlabCloneUrl },
    ],
    egressMode: 'allowlist',
    egressAllowlist: ['registry.example.com'],
  });

  // A nested GitLab project path is a valid branch override.
  const response = await http('POST', '/v1/sandboxes', {
    environmentId,
    repositories: [{ platform: 'gitlab', fullName: 'group/subgroup/api', branch: 'release' }],
  });
  expect(response.status).toBe(201);
  expect(await response.json()).toMatchObject({
    repositories: [
      { platform: 'github', fullName: 'acme/web', branch: 'trunk' },
      { platform: 'gitlab', fullName: 'group/subgroup/api', branch: 'release' },
    ],
  });

  const spec = adoptedSpec();
  expect(spec.placement.egressAllowlist).toEqual(
    expect.arrayContaining(['registry.example.com', 'gitlab.example.com'])
  );
  // The Sandbox DO issues a placeholder for every root; the Worker sends no token.
  const prepared = preparedSpec();
  expect(JSON.stringify(prepared.credentials)).not.toContain('fixture-git-value');
  expect(prepared.spec.roots).toEqual([
    {
      directory: '/workspace/web',
      repoFullName: 'acme/web',
      git: { url: 'https://github.com/acme/web', platform: 'github' },
      branch: 'trunk',
    },
    {
      directory: '/workspace/api',
      repoFullName: 'group/subgroup/api',
      git: { url: gitlabCloneUrl, platform: 'gitlab' },
      branch: 'release',
    },
  ]);
});

it('resumes a mixed-platform environment create from the adopted placement', async () => {
  const gitlabCloneUrl = 'https://gitlab.example.com/group/api';
  const environmentId = await insertEnvironment({
    repositories: [
      { platform: 'github', repoFullName: 'acme/web' },
      { platform: 'gitlab', repoFullName: 'group/api', gitlabCloneUrl },
    ],
  });
  establishFromWorkspace.mockRejectedValueOnce(
    new Error('Workspace authority temporarily unavailable')
  );
  const request = () => http('POST', '/v1/sandboxes', { environmentId }, 'mixed-adopt');
  expect((await request()).status).toBeGreaterThanOrEqual(500);

  const retried = await request();
  expect(retried.status, await retried.clone().text()).toBe(201);
  expect(await retried.json()).toMatchObject({
    repositories: [
      { platform: 'github', fullName: 'acme/web' },
      { platform: 'gitlab', fullName: 'group/api' },
    ],
  });
});

it('reads the default branch from a prefixed GitLab instance', async () => {
  const gitlabCloneUrl = 'https://example.com/gitlab/acme/widgets';
  const environmentId = await insertEnvironment({
    repositories: [{ platform: 'gitlab', repoFullName: 'acme/widgets', gitlabCloneUrl }],
  });
  getGitLabToken.mockResolvedValueOnce({
    success: true,
    token: 'fixture-git-value',
    instanceUrl: 'https://example.com/gitlab',
    glabIsOAuth2: false,
  });

  const response = await http('POST', '/v1/sandboxes', { environmentId });
  expect(response.status, await response.clone().text()).toBe(201);
  expect(branchFetch.urls).toContain('https://example.com/gitlab/api/v4/projects/acme%2Fwidgets');
});

it('refuses a GitLab token minted for another instance than the clone URL', async () => {
  const environmentId = await insertEnvironment({
    repositories: [
      {
        platform: 'gitlab',
        repoFullName: 'group/api',
        gitlabCloneUrl: 'https://gitlab.com/group/api',
      },
    ],
  });
  getGitLabToken.mockResolvedValueOnce({
    success: true,
    token: 'fixture-git-value',
    instanceUrl: 'https://gitlab.example.com',
    glabIsOAuth2: false,
  });

  const response = await http('POST', '/v1/sandboxes', { environmentId });
  expect(response.status).toBe(403);
  expect(await response.json()).toMatchObject({
    error: { code: 'repository_not_authorized' },
  });
  expect(register).not.toHaveBeenCalled();
  expect(createSessionForCloudAgent).not.toHaveBeenCalled();
});

it('refuses an oversized chat profile bundle before any chat side effect', async () => {
  const profileId = await insertProfile({
    name: 'Oversized profile',
    vars: { LONG_VALUE: 'x'.repeat(300) },
  });
  const created = await http('POST', '/v1/sandboxes', { profileId });
  expect(created.status).toBe(201);
  const [row] = await client.db
    .select()
    .from(cloud_agent_worktrees)
    .where(eq(cloud_agent_worktrees.kilo_user_id, userId));
  if (row === undefined) throw new Error('Sandbox row missing');
  const handle = await requireSandbox(env, auth, publicSandboxId(row.worktree_id));

  await expect(
    createChat(env, auth, handle, { prompt: 'hello', model: 'test-model' })
  ).rejects.toMatchObject({
    status: 400,
    code: 'chat_not_created',
    options: { details: { reason: 'invalid_profile' } },
  });
  expect(createSessionForCloudAgent).not.toHaveBeenCalled();
  expect(
    await client.db.select().from(cli_sessions_v2).where(eq(cli_sessions_v2.kilo_user_id, userId))
  ).toEqual([]);
});

it('merges the environment below the profile and records its setup command count', async () => {
  const environmentId = await insertEnvironment({
    repoFullName: 'acme/widgets',
    commands: ['environment-setup'],
    startCommands: ['environment-start'],
  });
  await insertVariable({ environmentId, key: 'SHARED', value: 'from-environment' });
  const [profile] = await client.db
    .insert(agent_environment_profiles)
    .values({ owned_by_user_id: userId, name: 'Profile' })
    .returning({ id: agent_environment_profiles.id });
  if (profile === undefined) throw new Error('Profile insert failed');
  await client.db.insert(agent_environment_profile_vars).values([
    {
      profile_id: profile.id,
      key: 'SHARED',
      value: 'from-profile',
      is_secret: false,
      delivery: 'env',
    },
  ]);

  const response = await http('POST', '/v1/sandboxes', {
    environmentId,
    profileId: profile.id,
  });
  expect(response.status).toBe(201);

  const spec = adoptedSpec();
  expect(spec).toMatchObject({
    environmentId: null,
    profileId: profile.id,
    environmentSetupCommandCount: 1,
  });
  expect(spec.environment).toMatchObject({ environmentId });
  const prepared = preparedSpec();
  expect(prepared.spec.env).toMatchObject({ SHARED: 'from-profile' });
  expect(prepared.spec.setupCommands).toEqual(['environment-setup']);
  expect(prepared.spec.startCommands).toEqual(['environment-start']);
});

it('creates a blank sandbox from a profile alone', async () => {
  const [profile] = await client.db
    .insert(agent_environment_profiles)
    .values({ owned_by_user_id: userId, name: 'Profile' })
    .returning({ id: agent_environment_profiles.id });
  if (profile === undefined) throw new Error('Profile insert failed');
  await client.db.insert(agent_environment_profile_vars).values({
    profile_id: profile.id,
    key: 'PROFILE_ONLY',
    value: 'profile-value',
    is_secret: false,
    delivery: 'env',
  });

  const response = await http('POST', '/v1/sandboxes', { profileId: profile.id });
  expect(response.status).toBe(201);
  expect(adoptedSpec()).toMatchObject({
    mode: 'blank',
    environmentId: null,
    profileId: profile.id,
    repositories: [],
  });
  // Adoption requires the identity-derived worktree path for a non-environment
  // sandbox; the environment layout would be refused by the Durable Object.
  expect(adoptedSpec().directory).toMatch(/^\/workspace\/.+\/worktrees\/worktree_[0-9a-f-]{36}$/);
  const prepared = preparedSpec();
  expect(prepared.spec).toMatchObject({ mode: 'blank', env: { PROFILE_ONLY: 'profile-value' } });
  expect(prepared.spec.git).toBeUndefined();
  expect(prepared.spec.roots).toBeUndefined();
});

it('applies a branch override only to a repository the environment contains', async () => {
  const environmentId = await insertEnvironment({ repoFullName: 'acme/widgets' });

  const overridden = await http('POST', '/v1/sandboxes', {
    environmentId,
    repositories: [{ platform: 'github', fullName: 'acme/widgets', branch: 'release' }],
  });
  expect(overridden.status).toBe(201);
  expect(preparedSpec().spec).toMatchObject({ branch: 'release' });

  const otherEnvironmentId = await insertEnvironment({ repoFullName: 'acme/third' });
  const unknown = await http('POST', '/v1/sandboxes', {
    environmentId: otherEnvironmentId,
    repositories: [{ platform: 'github', fullName: 'acme/other' }],
  });
  expect(unknown.status).toBe(400);
  expect(await unknown.json()).toMatchObject({
    error: { code: 'repositories_not_in_environment' },
  });
});

it('refuses a missing, foreign or draft environment before claiming', async () => {
  const foreign = await insertEnvironment({
    repoFullName: 'acme/widgets',
    owner: { type: 'organization', id: orgId },
  });
  const draft = await insertEnvironment({ repoFullName: 'acme/widgets', draft: true });

  for (const environmentId of [randomUUID(), foreign]) {
    const response = await http('POST', '/v1/sandboxes', { environmentId });
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: { code: 'environment_access_denied' } });
  }
  // A draft stays invisible to the sandbox API, exactly like a foreign environment.
  const draftResponse = await http('POST', '/v1/sandboxes', { environmentId: draft });
  expect(draftResponse.status).toBe(403);
  expect(await draftResponse.json()).toMatchObject({
    error: { code: 'environment_access_denied' },
  });
  expect(register).not.toHaveBeenCalled();
});

it('records the AWS secret-read marker for an environment with an AWS network secret', async () => {
  const environmentId = await insertEnvironment({ repoFullName: 'acme/widgets' });
  await insertVariable({
    environmentId,
    key: 'NPM_TOKEN',
    delivery: 'network',
    allowedHosts: ['registry.npmjs.org'],
    value: JSON.stringify({
      aws: {
        installation: '33333333-3333-4333-8333-333333333333',
        parameter:
          '/kilo/33333333-3333-4333-8333-333333333333/secrets/44444444-4444-4444-8444-444444444444',
        version: 1,
      },
    }),
  });
  vi.mocked(resolvePlacement).mockResolvedValue({
    provider: 'aws-ec2',
    allocation: 'aws-ec2-8g',
    binding: {
      kind: 'aws-ec2',
      source: { kind: 'byoc', userId, credentialId: 'credential-1' },
    } as never,
  });

  const response = await http('POST', '/v1/sandboxes', { environmentId, size: 'medium' });
  expect(response.status).toBe(201);
  expect(recordSecretRead).toHaveBeenCalledWith({ ownerType: 'user', ownerId: userId });
  expect(preparedSpec().credentials?.networkSecrets).toMatchObject({
    NPM_TOKEN: { aws: { parameter: expect.stringContaining('/secrets/') } },
  });
});

it('never inherits a Web default or a repository-binding profile', async () => {
  const environmentId = await insertEnvironment({ repoFullName: 'acme/widgets' });
  await insertVariable({ environmentId, key: 'ENVIRONMENT_VAR', value: 'environment' });
  const defaultProfileId = await insertProfile({
    name: 'Web default',
    isDefault: true,
    vars: { WEB_DEFAULT_VAR: 'web-default', SHARED_VAR: 'from-web-default' },
  });
  const bindingProfileId = await insertProfile({
    name: 'Repository binding',
    vars: { REPO_BINDING_VAR: 'repo-binding', SHARED_VAR: 'from-binding' },
  });
  await bindProfileToRepository(bindingProfileId, 'acme/widgets');

  const environmentOnly = await http('POST', '/v1/sandboxes', { environmentId });
  expect(environmentOnly.status).toBe(201);
  const spec = adoptedSpec();
  expect(spec.profileId).toBeNull();
  const prepared = preparedSpec().spec;
  expect(prepared.env).toEqual({ ENVIRONMENT_VAR: 'environment' });
  expect(prepared.setupCommands).toBeUndefined();
  expect(prepared.env).not.toHaveProperty('WEB_DEFAULT_VAR');
  expect(prepared.env).not.toHaveProperty('REPO_BINDING_VAR');
  expect(prepared.env).not.toHaveProperty('SHARED_VAR');

  const explicitProfileId = await insertProfile({
    name: 'Explicit',
    vars: { EXPLICIT_VAR: 'explicit' },
  });
  const explicitCreate = await http('POST', '/v1/sandboxes', {
    environmentId,
    profileId: explicitProfileId,
  });
  expect(explicitCreate.status).toBe(201);
  const explicitSpec = adoptedSpec();
  expect(explicitSpec.profileId).toBe(explicitProfileId);
  const explicitPrepared = preparedSpec().spec;
  expect(explicitPrepared.env).toEqual({
    ENVIRONMENT_VAR: 'environment',
    EXPLICIT_VAR: 'explicit',
  });
  expect(explicitPrepared.env).not.toHaveProperty('WEB_DEFAULT_VAR');
  expect(explicitPrepared.env).not.toHaveProperty('REPO_BINDING_VAR');
  expect(explicitPrepared.env).not.toHaveProperty('SHARED_VAR');
  expect(defaultProfileId).not.toBe(explicitProfileId);
});

it('resolves a chat profile explicitly, without implicit profiles', async () => {
  const environmentId = await insertEnvironment({ repoFullName: 'acme/widgets' });
  await insertVariable({ environmentId, key: 'ENVIRONMENT_VAR', value: 'environment' });
  const explicitProfileId = await insertProfile({
    name: 'Explicit',
    vars: { EXPLICIT_VAR: 'explicit' },
  });
  await insertProfile({
    name: 'Web default',
    isDefault: true,
    vars: { WEB_DEFAULT_VAR: 'web-default' },
  });
  const bindingProfileId = await insertProfile({
    name: 'Repository binding',
    vars: { REPO_BINDING_VAR: 'repo-binding' },
  });
  await bindProfileToRepository(bindingProfileId, 'acme/widgets');

  const created = await http('POST', '/v1/sandboxes', { environmentId });
  expect(created.status).toBe(201);
  const environmentOnly = adoptedSpec();
  const environmentOnlyLayers = await resolveChatLayers(env, auth, environmentOnly);
  expect(environmentOnlyLayers.profile?.resolvedProfileId).toBeUndefined();
  expect(environmentOnlyLayers.profile?.envVars).toEqual({ ENVIRONMENT_VAR: 'environment' });

  const explicitLayers = await resolveChatLayers(env, auth, {
    ...environmentOnly,
    profileId: explicitProfileId,
  });
  expect(explicitLayers.profile?.resolvedProfileId).toBe(explicitProfileId);
  expect(explicitLayers.profile?.envVars).toEqual({
    ENVIRONMENT_VAR: 'environment',
    EXPLICIT_VAR: 'explicit',
  });
  expect(explicitLayers.profile?.envVars).not.toHaveProperty('WEB_DEFAULT_VAR');
  expect(explicitLayers.profile?.envVars).not.toHaveProperty('REPO_BINDING_VAR');

  const blankLayers = await resolveChatLayers(env, auth, {
    ...environmentOnly,
    mode: 'blank',
    environment: null,
    environmentId: null,
    environmentSetupCommandCount: 0,
    repositories: [],
  });
  expect(blankLayers).toEqual({});
});
