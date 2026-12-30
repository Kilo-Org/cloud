import { afterEach, beforeAll, describe, expect, jest, test } from '@jest/globals';
import type { CallerForRouterOptions, RouterCaller } from '@/routers/router-test-caller';
import type { cloudAgentSettingsRouter as CloudAgentSettingsRouterType } from './cloud-agent-settings-router';
import type { cloudEnvironmentsRouter as CloudEnvironmentsRouterType } from './cloud-environments-router';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import {
  addUserToOrganization,
  markOrganizationAsDeleted,
} from '@kilocode/web-shared/lib/organizations/organizations';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import {
  cloud_agent_environment_vars,
  cloud_agent_environments,
  platform_integrations,
} from '@kilocode/db/schema';
import { and, eq } from 'drizzle-orm';
import { MASKED_SECRET_VALUE, loadEnvironmentForSession } from '@kilocode/cloud-agent-profile';
import { canonicalGitLabCloneUrl } from '@kilocode/worker-utils/git-url';
import {
  getSandboxAllocationRequest,
  SELECTABLE_SANDBOX_ALLOCATIONS,
  type SandboxSelectionCapabilities,
} from '@kilocode/worker-utils/sandbox-allocation';
import type { GetSandboxSelectionOptionsInput } from '@/lib/cloud-agent-next/cloud-agent-client';
import type * as GitLabHelpers from '@/lib/cloud-agent/gitlab-integration-helpers';

type TestCaller = {
  cloudAgentSettings: RouterCaller<typeof CloudAgentSettingsRouterType>;
  cloudEnvironments: RouterCaller<typeof CloudEnvironmentsRouterType>;
};

// The Worker offers every allocation.
function offerAll(): SandboxSelectionCapabilities {
  return {
    enabled: true,
    options: SELECTABLE_SANDBOX_ALLOCATIONS.map(allocation => ({
      allocation: getSandboxAllocationRequest(allocation),
    })),
  };
}

const mockGetSandboxSelectionOptions = jest.fn(async (_input: GetSandboxSelectionOptionsInput) =>
  offerAll()
);

const mockGetEnvironmentBuildStatus = jest.fn(async (input: { environmentId: string }) => ({
  environmentId: input.environmentId,
  supported: true,
  unsupportedReason: null,
  configurationRevision: 1,
  activeBuild: null,
  latestBuild: null,
  published: null,
  automaticBackoff: null,
  sessionPreparationBudgetMs: 1000,
}));

jest.mock('@/lib/auth/resource-delegation', () => ({
  createControlTokenForRequest: jest.fn(async () => ({ token: 'cloud-agent-token' })),
}));

jest.mock('@/lib/cloud-agent/gitlab-integration-helpers', () => {
  const actual = jest.requireActual<typeof GitLabHelpers>(
    '@/lib/cloud-agent/gitlab-integration-helpers'
  );
  return {
    ...actual,
    getGitLabInstanceUrlForUser: jest.fn((userId: string) =>
      actual.getGitLabInstanceUrlForUser(userId)
    ),
    getGitLabInstanceUrlForOrganization: jest.fn((organizationId: string) =>
      actual.getGitLabInstanceUrlForOrganization(organizationId)
    ),
  };
});

jest.mock('@/lib/cloud-agent-next/cloud-agent-client', () => ({
  createCloudAgentNextClient: jest.fn(() => ({
    getSandboxSelectionOptions: mockGetSandboxSelectionOptions,
    getEnvironmentBuildStatus: mockGetEnvironmentBuildStatus,
  })),
}));

const GITHUB_REPO = 'acme/widgets';
const BITBUCKET_WORKSPACE_UUID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const BITBUCKET_REPOSITORY_UUID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

async function storedValue(environmentId: string, key: string): Promise<string | undefined> {
  const [row] = await db
    .select({ value: cloud_agent_environment_vars.value })
    .from(cloud_agent_environment_vars)
    .where(
      and(
        eq(cloud_agent_environment_vars.environment_id, environmentId),
        eq(cloud_agent_environment_vars.key, key)
      )
    );
  return row?.value;
}

describe('cloudEnvironmentsRouter', () => {
  let createCallerForUser: (userId: string, opts?: CallerForRouterOptions) => Promise<TestCaller>;

  // The router graph loads after the mocks above, so it uses them.
  beforeAll(async () => {
    const [
      { createTRPCRouter },
      { createCallerForRouter },
      { cloudAgentSettingsRouter },
      { cloudEnvironmentsRouter },
    ] = await Promise.all([
      import('@kilocode/web-shared/lib/trpc/init'),
      import('@/routers/router-test-caller'),
      import('./cloud-agent-settings-router'),
      import('./cloud-environments-router'),
    ]);
    const testRouter = createTRPCRouter({
      cloudAgentSettings: cloudAgentSettingsRouter,
      cloudEnvironments: cloudEnvironmentsRouter,
    });
    createCallerForUser = (userId, opts) => createCallerForRouter(testRouter, userId, opts);
  });

  afterEach(async () => {
    mockGetSandboxSelectionOptions.mockImplementation(async () => offerAll());
    const { getGitLabInstanceUrlForUser, getGitLabInstanceUrlForOrganization } =
      await import('@/lib/cloud-agent/gitlab-integration-helpers');
    jest.mocked(getGitLabInstanceUrlForUser).mockClear();
    jest.mocked(getGitLabInstanceUrlForOrganization).mockClear();
    await cleanupDbForTest();
  });

  test('a member can list but cannot create, while owner and admin can create, update, and delete', async () => {
    const owner = await insertTestUser();
    const member = await insertTestUser();
    const admin = await insertTestUser();
    const nonMember = await insertTestUser();
    const organization = await createTestOrganization('Environment permissions org', owner.id, 0);
    await addUserToOrganization(organization.id, member.id, 'member');
    await addUserToOrganization(organization.id, admin.id, 'admin');

    const ownerCaller = await createCallerForUser(owner.id);
    const { id } = await ownerCaller.cloudEnvironments.create({
      organizationId: organization.id,
      name: 'shared',
      repository: { platform: 'github', fullName: GITHUB_REPO },
    });
    expect(id).toBeDefined();

    const memberCaller = await createCallerForUser(member.id);
    const list = await memberCaller.cloudEnvironments.list({
      organizationId: organization.id,
      repository: { platform: 'github', fullName: GITHUB_REPO },
    });
    expect(list.map(environment => environment.id)).toEqual([id]);
    await expect(
      memberCaller.cloudEnvironments.create({
        organizationId: organization.id,
        name: 'member-created',
        repository: { platform: 'github', fullName: GITHUB_REPO },
      })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

    const adminCaller = await createCallerForUser(admin.id);
    const adminCreated = await adminCaller.cloudEnvironments.create({
      organizationId: organization.id,
      name: 'admin-created',
      repository: { platform: 'github', fullName: 'acme/gadgets' },
    });
    expect(adminCreated.id).toBeDefined();

    for (const [caller, environmentId] of [
      [ownerCaller, id],
      [adminCaller, adminCreated.id],
    ] as const) {
      expect(
        await caller.cloudAgentSettings.canManage({ organizationId: organization.id })
      ).toEqual({ canManage: true });
      await caller.cloudEnvironments.update({
        organizationId: organization.id,
        environmentId,
        commands: ['echo updated'],
      });
      expect(
        await caller.cloudEnvironments.get({ organizationId: organization.id, environmentId })
      ).toMatchObject({ commands: ['echo updated'] });
      await caller.cloudEnvironments.delete({ organizationId: organization.id, environmentId });
      await expect(
        caller.cloudEnvironments.get({ organizationId: organization.id, environmentId })
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    }

    const nonMemberCaller = await createCallerForUser(nonMember.id);
    await expect(
      nonMemberCaller.cloudEnvironments.list({
        organizationId: organization.id,
        repository: { platform: 'github', fullName: GITHUB_REPO },
      })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  });

  test('persists the network policy through create, update, and get', async () => {
    const owner = await insertTestUser();
    const caller = await createCallerForUser(owner.id);
    const { id } = await caller.cloudEnvironments.create({
      name: 'limited',
      repository: { platform: 'github', fullName: GITHUB_REPO },
      egressMode: 'allowlist',
      egressAllowlist: ['Z.Example.COM.', 'example.com'],
    });

    expect(await caller.cloudEnvironments.get({ environmentId: id })).toMatchObject({
      egressMode: 'allowlist',
      egressAllowlist: ['example.com', 'z.example.com'],
    });

    await caller.cloudEnvironments.update({
      environmentId: id,
      egressMode: 'unrestricted',
    });
    expect(await caller.cloudEnvironments.get({ environmentId: id })).toMatchObject({
      egressMode: 'unrestricted',
      egressAllowlist: null,
    });

    await caller.cloudEnvironments.update({
      environmentId: id,
      commands: ['echo kept'],
    });
    expect(await caller.cloudEnvironments.get({ environmentId: id })).toMatchObject({
      egressMode: 'unrestricted',
      egressAllowlist: null,
      commands: ['echo kept'],
    });

    await caller.cloudEnvironments.update({
      environmentId: id,
      egressMode: 'allowlist',
    });
    expect(await caller.cloudEnvironments.get({ environmentId: id })).toMatchObject({
      egressMode: 'allowlist',
      egressAllowlist: [],
    });
  });

  test.each([true, false])('rejects unsupported environment auditing: %s', async egressAudit => {
    const owner = await insertTestUser();
    const caller = await createCallerForUser(owner.id);
    const input = {
      name: 'audit-unsupported',
      repository: { platform: 'github' as const, fullName: GITHUB_REPO },
      egressAudit,
    };
    // @ts-expect-error Exercise unsupported input from an API caller.
    await expect(caller.cloudEnvironments.create(input)).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
    expect(await caller.cloudEnvironments.listAll({})).toEqual([]);

    const { id } = await caller.cloudEnvironments.create({
      name: 'unchanged',
      repository: input.repository,
    });
    const update = { environmentId: id, name: 'must-not-save', egressAudit };
    // @ts-expect-error Exercise unsupported input from an API caller.
    await expect(caller.cloudEnvironments.update(update)).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
    expect(await caller.cloudEnvironments.get({ environmentId: id })).toMatchObject({
      name: 'unchanged',
    });
  });

  test('rejects a create with more secrets than the variable cap and too many required hosts', async () => {
    const owner = await insertTestUser();
    const caller = await createCallerForUser(owner.id);
    const secrets = Object.fromEntries(
      Array.from({ length: 51 }, (_, index) => [`SECRET_${index}`, 'value'])
    );
    await expect(
      caller.cloudEnvironments.create({
        name: 'over-secret-cap',
        repository: { platform: 'github', fullName: GITHUB_REPO },
        secrets,
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

    const { id } = await caller.cloudEnvironments.create({
      name: 'host-cap',
      repository: { platform: 'github', fullName: GITHUB_REPO },
    });
    await expect(
      caller.cloudEnvironments.update({
        environmentId: id,
        requiredHosts: Array.from({ length: 51 }, (_, index) => `h${index}.example.com`),
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });

  test('rejects an allowlist domain without allowlist mode and invalid hostnames', async () => {
    const owner = await insertTestUser();
    const caller = await createCallerForUser(owner.id);

    await expect(
      caller.cloudEnvironments.create({
        name: 'no-mode',
        repository: { platform: 'github', fullName: GITHUB_REPO },
        egressAllowlist: ['api.example.com'],
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

    await expect(
      caller.cloudEnvironments.create({
        name: 'wildcard',
        repository: { platform: 'github', fullName: GITHUB_REPO },
        egressMode: 'allowlist',
        egressAllowlist: ['*.example.com'],
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

    const [row] = await db
      .select({ id: cloud_agent_environments.id })
      .from(cloud_agent_environments)
      .where(eq(cloud_agent_environments.repo_full_name, GITHUB_REPO));
    expect(row).toBeUndefined();
  });

  test('billing managers cannot create, update, or delete organization environments', async () => {
    const owner = await insertTestUser();
    const billingManager = await insertTestUser();
    const organization = await createTestOrganization(
      'Environment billing permissions',
      owner.id,
      0
    );
    await addUserToOrganization(organization.id, billingManager.id, 'billing_manager');
    const ownerCaller = await createCallerForUser(owner.id);
    const caller = await createCallerForUser(billingManager.id);
    const { id } = await ownerCaller.cloudEnvironments.create({
      organizationId: organization.id,
      name: 'protected',
      repository: { platform: 'github', fullName: GITHUB_REPO },
      commands: ['echo original'],
    });

    expect(await caller.cloudAgentSettings.canManage({ organizationId: organization.id })).toEqual({
      canManage: false,
    });
    await expect(
      caller.cloudEnvironments.create({
        organizationId: organization.id,
        name: 'unauthorized',
        repository: { platform: 'github', fullName: 'acme/other' },
      })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    await expect(
      caller.cloudEnvironments.update({
        organizationId: organization.id,
        environmentId: id,
        commands: ['echo changed'],
      })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    await expect(
      caller.cloudEnvironments.delete({ organizationId: organization.id, environmentId: id })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    expect(
      await ownerCaller.cloudEnvironments.get({
        organizationId: organization.id,
        environmentId: id,
      })
    ).toMatchObject({ commands: ['echo original'] });
    expect(
      await ownerCaller.cloudEnvironments.listAll({ organizationId: organization.id })
    ).toHaveLength(1);
  });

  test('listAll returns every repository for the owner and honours organization scope', async () => {
    const owner = await insertTestUser();
    const member = await insertTestUser();
    const nonMember = await insertTestUser();
    const organization = await createTestOrganization('Environment listAll org', owner.id, 0);
    await addUserToOrganization(organization.id, member.id, 'member');

    const ownerCaller = await createCallerForUser(owner.id);
    const { id: first } = await ownerCaller.cloudEnvironments.create({
      name: 'one',
      repository: { platform: 'github', fullName: GITHUB_REPO },
    });
    const { id: second } = await ownerCaller.cloudEnvironments.create({
      name: 'two',
      repository: { platform: 'github', fullName: 'acme/gadgets' },
    });
    const { id: shared } = await ownerCaller.cloudEnvironments.create({
      organizationId: organization.id,
      name: 'shared',
      repository: { platform: 'github', fullName: GITHUB_REPO },
    });

    const personal = await ownerCaller.cloudEnvironments.listAll({});
    expect(personal.map(environment => environment.id).sort()).toEqual([first, second].sort());
    expect(personal.map(environment => environment.repoFullName).sort()).toEqual(
      ['acme/gadgets', GITHUB_REPO].sort()
    );

    const memberCaller = await createCallerForUser(member.id);
    const orgList = await memberCaller.cloudEnvironments.listAll({
      organizationId: organization.id,
    });
    expect(orgList.map(environment => environment.id)).toEqual([shared]);

    const nonMemberCaller = await createCallerForUser(nonMember.id);
    await expect(
      nonMemberCaller.cloudEnvironments.listAll({ organizationId: organization.id })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  });

  test('a member cannot update or delete, and a foreign id is not found', async () => {
    const owner = await insertTestUser();
    const member = await insertTestUser();
    const outsider = await insertTestUser();
    const organization = await createTestOrganization('Environment edit org', owner.id, 0);
    await addUserToOrganization(organization.id, member.id, 'member');

    const ownerCaller = await createCallerForUser(owner.id);
    const { id: orgEnvironmentId } = await ownerCaller.cloudEnvironments.create({
      organizationId: organization.id,
      name: 'org-env',
      repository: { platform: 'github', fullName: GITHUB_REPO },
    });

    const memberCaller = await createCallerForUser(member.id);
    await expect(
      memberCaller.cloudEnvironments.update({
        organizationId: organization.id,
        environmentId: orgEnvironmentId,
        name: 'member-edit',
      })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    await expect(
      memberCaller.cloudEnvironments.delete({
        organizationId: organization.id,
        environmentId: orgEnvironmentId,
      })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    await expect(
      memberCaller.cloudEnvironments.update({ environmentId: orgEnvironmentId, name: 'bypass' })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(
      await ownerCaller.cloudEnvironments.get({
        organizationId: organization.id,
        environmentId: orgEnvironmentId,
      })
    ).toMatchObject({ name: 'org-env' });

    const { id: personalId } = await ownerCaller.cloudEnvironments.create({
      name: 'personal',
      repository: { platform: 'github', fullName: GITHUB_REPO },
    });
    const outsiderCaller = await createCallerForUser(outsider.id);
    await expect(
      outsiderCaller.cloudEnvironments.update({ environmentId: personalId, name: 'hijack' })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(
      outsiderCaller.cloudEnvironments.delete({ environmentId: personalId })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });

    const environment = await ownerCaller.cloudEnvironments.get({ environmentId: personalId });
    expect(environment.name).toBe('personal');
  });

  test('rejects a second environment for the repository with CONFLICT, but allows a rename', async () => {
    const owner = await insertTestUser();
    const caller = await createCallerForUser(owner.id);

    const { id } = await caller.cloudEnvironments.create({
      name: 'first',
      repository: { platform: 'github', fullName: GITHUB_REPO },
    });
    await expect(
      caller.cloudEnvironments.create({
        name: 'second',
        repository: { platform: 'github', fullName: 'Acme/Widgets' },
      })
    ).rejects.toMatchObject({
      code: 'CONFLICT',
      message: 'This repository already has an environment.',
    });

    await caller.cloudEnvironments.create({
      name: 'gitlab',
      repository: { platform: 'gitlab', projectPath: 'group/project' },
    });
    await expect(
      caller.cloudEnvironments.create({
        name: 'gitlab again',
        repository: { platform: 'gitlab', projectPath: 'group/project' },
      })
    ).rejects.toMatchObject({ code: 'CONFLICT' });

    await caller.cloudEnvironments.update({ environmentId: id, name: 'renamed' });
    const environment = await caller.cloudEnvironments.get({ environmentId: id });
    expect(environment.name).toBe('renamed');
  });

  test('saves, keeps, and clears the sandbox size, and rejects an unknown key', async () => {
    const owner = await insertTestUser();
    const caller = await createCallerForUser(owner.id);
    const repository = { platform: 'github' as const, fullName: GITHUB_REPO };

    const { id } = await caller.cloudEnvironments.create({
      name: 'sized',
      repository,
      sandboxAllocation: 'cloudflare-containers-standard-3',
    });
    expect((await caller.cloudEnvironments.get({ environmentId: id })).sandboxAllocation).toBe(
      'cloudflare-containers-standard-3'
    );

    await caller.cloudEnvironments.update({ environmentId: id, name: 'still sized' });
    const [summary] = await caller.cloudEnvironments.list({ repository });
    expect(summary).toMatchObject({ sandboxAllocation: 'cloudflare-containers-standard-3' });

    const { configurationRevision } = await caller.cloudEnvironments.update({
      environmentId: id,
      sandboxAllocation: null,
    });
    expect(configurationRevision).toBe(1);
    expect(
      (await caller.cloudEnvironments.get({ environmentId: id })).sandboxAllocation
    ).toBeNull();

    await expect(
      caller.cloudEnvironments.update({
        environmentId: id,
        sandboxAllocation: 'not-a-sandbox' as 'cloudflare-containers-standard-3',
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });

  test('rejects a newly chosen sandbox the owner is not offered', async () => {
    const owner = await insertTestUser();
    const caller = await createCallerForUser(owner.id);

    const { id } = await caller.cloudEnvironments.create({
      name: 'github',
      repository: { platform: 'github', fullName: GITHUB_REPO },
    });
    mockGetSandboxSelectionOptions.mockResolvedValue({ enabled: false, options: [] });
    await expect(
      caller.cloudEnvironments.update({
        environmentId: id,
        sandboxAllocation: 'cloudflare-containers-standard-3',
      })
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'Sandbox selection is not enabled for this owner',
    });
    expect(
      (await caller.cloudEnvironments.get({ environmentId: id })).sandboxAllocation
    ).toBeNull();
  });

  test('keeps an unchanged saved sandbox that is no longer offered', async () => {
    const owner = await insertTestUser();
    const caller = await createCallerForUser(owner.id);
    const { id } = await caller.cloudEnvironments.create({
      name: 'stale',
      repository: { platform: 'github', fullName: GITHUB_REPO },
      sandboxAllocation: 'cloudflare-containers-standard-3',
    });

    mockGetSandboxSelectionOptions.mockResolvedValue({ enabled: false, options: [] });
    mockGetSandboxSelectionOptions.mockClear();
    await caller.cloudEnvironments.update({
      environmentId: id,
      commands: ['pnpm install'],
      sandboxAllocation: 'cloudflare-containers-standard-3',
    });
    await caller.cloudEnvironments.update({ environmentId: id, sandboxAllocation: null });

    expect(mockGetSandboxSelectionOptions).not.toHaveBeenCalled();
    const environment = await caller.cloudEnvironments.get({ environmentId: id });
    expect(environment.commands).toEqual(['pnpm install']);
    expect(environment.sandboxAllocation).toBeNull();
  });

  test('get returns plain variables and secret key names but never secret values', async () => {
    const owner = await insertTestUser();
    const caller = await createCallerForUser(owner.id);
    const plaintext = 'plain-value';
    const secret = 'super-secret-value';
    const { id } = await caller.cloudEnvironments.create({
      name: 'personal',
      repository: { platform: 'github', fullName: GITHUB_REPO },
      plainVars: { PLAIN: plaintext },
      secrets: { API_KEY: secret },
      commands: ['npm ci'],
    });

    const environment = await caller.cloudEnvironments.get({ environmentId: id });

    expect(environment.secretKeys).toEqual(['API_KEY']);
    expect(environment.plainVars).toEqual([
      expect.objectContaining({ key: 'PLAIN', value: plaintext }),
    ]);
    expect(environment.commands).toEqual(['npm ci']);
    expect(JSON.stringify(environment)).not.toContain(secret);
    expect(await storedValue(id, 'API_KEY')).not.toContain(secret);
  });

  test('a GitLab create stores the canonical clone URL and list filters by it', async () => {
    const owner = await insertTestUser();
    const caller = await createCallerForUser(owner.id);
    const { id } = await caller.cloudEnvironments.create({
      name: 'gitlab',
      repository: { platform: 'gitlab', projectPath: 'group/project' },
    });

    const [row] = await db
      .select({ cloneUrl: cloud_agent_environments.gitlab_clone_url })
      .from(cloud_agent_environments)
      .where(eq(cloud_agent_environments.id, id));
    expect(row.cloneUrl).toBe('https://gitlab.com/group/project.git');

    const matching = await caller.cloudEnvironments.list({
      repository: { platform: 'gitlab', projectPath: 'group/project' },
    });
    const other = await caller.cloudEnvironments.list({
      repository: { platform: 'gitlab', projectPath: 'group/other' },
    });

    expect(matching.map(environment => environment.id)).toEqual([id]);
    expect(other).toEqual([]);
  });

  test('a self-hosted GitLab instance stores and lists by its own canonical clone URL', async () => {
    const selfHosted = await insertTestUser();
    const gitlabCom = await insertTestUser();
    await db.insert(platform_integrations).values({
      owned_by_user_id: selfHosted.id,
      platform: 'gitlab',
      integration_type: 'oauth',
      integration_status: 'active',
      metadata: { gitlab_instance_url: 'https://git.example:8443/gitlab' },
    });

    const selfHostedCaller = await createCallerForUser(selfHosted.id);
    const { id } = await selfHostedCaller.cloudEnvironments.create({
      name: 'self-hosted',
      repository: { platform: 'gitlab', projectPath: 'group/repo' },
    });

    const [row] = await db
      .select({ cloneUrl: cloud_agent_environments.gitlab_clone_url })
      .from(cloud_agent_environments)
      .where(eq(cloud_agent_environments.id, id));
    expect(row.cloneUrl).toBe('https://git.example:8443/gitlab/group/repo.git');

    const gitlabComCaller = await createCallerForUser(gitlabCom.id);
    const { id: comId } = await gitlabComCaller.cloudEnvironments.create({
      name: 'gitlab-com',
      repository: { platform: 'gitlab', projectPath: 'group/repo' },
    });
    const [comRow] = await db
      .select({ cloneUrl: cloud_agent_environments.gitlab_clone_url })
      .from(cloud_agent_environments)
      .where(eq(cloud_agent_environments.id, comId));
    expect(comRow.cloneUrl).toBe('https://gitlab.com/group/repo.git');

    const selfHostedList = await selfHostedCaller.cloudEnvironments.list({
      repository: { platform: 'gitlab', projectPath: 'group/repo' },
    });
    expect(selfHostedList.map(environment => environment.id)).toEqual([id]);

    // A session resolves the environment from its clone URL, canonicalized as
    // the Worker does it, so both sides must reach the same identity.
    const sessionCloneUrl = canonicalGitLabCloneUrl(
      'https://GIT.example:8443/gitlab/group/repo.git'
    );
    expect(sessionCloneUrl).not.toBeNull();
    const resolution = await loadEnvironmentForSession(db, {
      owner: { type: 'user', id: selfHosted.id },
      repository: { platform: 'gitlab', cloneUrl: sessionCloneUrl ?? '' },
    });
    expect(resolution.status).toBe('match');
    expect(
      resolution.status === 'match' ? resolution.environment.reference.environmentId : null
    ).toBe(id);

    const comList = await gitlabComCaller.cloudEnvironments.list({
      repository: { platform: 'gitlab', projectPath: 'group/repo' },
    });
    expect(comList.map(environment => environment.id)).toEqual([comId]);
  });

  test('a Bitbucket list filters by the workspace and repository UUID pair', async () => {
    const owner = await insertTestUser();
    const caller = await createCallerForUser(owner.id);
    const { id } = await caller.cloudEnvironments.create({
      name: 'bitbucket',
      repository: {
        platform: 'bitbucket',
        fullName: 'team/repo',
        workspaceUuid: BITBUCKET_WORKSPACE_UUID,
        repositoryUuid: BITBUCKET_REPOSITORY_UUID,
      },
    });

    const matching = await caller.cloudEnvironments.list({
      repository: {
        platform: 'bitbucket',
        workspaceUuid: BITBUCKET_WORKSPACE_UUID,
        repositoryUuid: BITBUCKET_REPOSITORY_UUID,
      },
    });
    const other = await caller.cloudEnvironments.list({
      repository: {
        platform: 'bitbucket',
        workspaceUuid: BITBUCKET_WORKSPACE_UUID,
        repositoryUuid: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      },
    });

    expect(matching.map(environment => environment.id)).toEqual([id]);
    expect(other).toEqual([]);
  });

  test('update keeps untouched secrets, deletes explicitly removed ones, and rejects a placeholder', async () => {
    const owner = await insertTestUser();
    const caller = await createCallerForUser(owner.id);
    const { id } = await caller.cloudEnvironments.create({
      name: 'secrets',
      repository: { platform: 'github', fullName: GITHUB_REPO },
      secrets: { KEEP: 'keep-value', DROP: 'drop-value' },
    });

    await caller.cloudEnvironments.update({
      environmentId: id,
      secrets: [
        { key: 'DROP', delete: true },
        { key: 'ADDED', value: 'added-value' },
      ],
    });

    const environment = await caller.cloudEnvironments.get({ environmentId: id });
    expect(environment.secretKeys).toEqual(['ADDED', 'KEEP']);

    await expect(
      caller.cloudEnvironments.update({
        environmentId: id,
        secrets: [{ key: 'PLACEHOLDER', value: MASKED_SECRET_VALUE }],
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(await storedValue(id, 'PLACEHOLDER')).toBeUndefined();
  });

  test('update returns the configuration revision, which only setup changes advance', async () => {
    const owner = await insertTestUser();
    const caller = await createCallerForUser(owner.id);
    const { id } = await caller.cloudEnvironments.create({
      name: 'revisions',
      repository: { platform: 'github', fullName: GITHUB_REPO },
      commands: ['pnpm install'],
    });
    expect((await caller.cloudEnvironments.get({ environmentId: id })).configurationRevision).toBe(
      1
    );

    const renamed = await caller.cloudEnvironments.update({ environmentId: id, name: 'renamed' });
    expect(renamed.configurationRevision).toBe(1);

    const edited = await caller.cloudEnvironments.update({
      environmentId: id,
      commands: ['pnpm install --frozen-lockfile'],
    });
    expect(edited.configurationRevision).toBe(2);
    expect((await caller.cloudEnvironments.get({ environmentId: id })).configurationRevision).toBe(
      2
    );
  });

  test('a member cannot build, cancel, or read build logs', async () => {
    const owner = await insertTestUser();
    const member = await insertTestUser();
    const organization = await createTestOrganization('Environment build org', owner.id, 0);
    await addUserToOrganization(organization.id, member.id, 'member');
    const ownerCaller = await createCallerForUser(owner.id);
    const { id } = await ownerCaller.cloudEnvironments.create({
      organizationId: organization.id,
      name: 'shared',
      repository: { platform: 'github', fullName: GITHUB_REPO },
    });

    const memberCaller = await createCallerForUser(member.id);
    const buildId = '11111111-1111-4111-8111-111111111111';
    await expect(
      memberCaller.cloudEnvironments.build({
        organizationId: organization.id,
        environmentId: id,
        expectedRevision: 1,
        requestId: '22222222-2222-4222-8222-222222222222',
      })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    await expect(
      memberCaller.cloudEnvironments.cancelBuild({
        organizationId: organization.id,
        environmentId: id,
        buildId,
      })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    await expect(
      memberCaller.cloudEnvironments.buildLogs({
        organizationId: organization.id,
        environmentId: id,
        buildId,
      })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  });

  test('org-scoped environment reads do not perform a redundant organization lookup', async () => {
    const owner = await insertTestUser();
    const organization = await createTestOrganization('No redundant lookup org', owner.id, 0);
    const caller = await createCallerForUser(owner.id);
    const { id } = await caller.cloudEnvironments.create({
      organizationId: organization.id,
      name: 'shared',
      repository: { platform: 'github', fullName: GITHUB_REPO },
    });

    const findOrganization = jest.spyOn(db.query.organizations, 'findFirst');
    try {
      await expect(
        caller.cloudEnvironments.list({
          organizationId: organization.id,
          repository: { platform: 'github', fullName: GITHUB_REPO },
        })
      ).resolves.toMatchObject([{ id }]);
      await expect(
        caller.cloudEnvironments.listAll({ organizationId: organization.id })
      ).resolves.toMatchObject([{ id }]);
      await expect(
        caller.cloudEnvironments.get({ organizationId: organization.id, environmentId: id })
      ).resolves.toMatchObject({ id });
      await caller.cloudEnvironments.buildStatus({
        organizationId: organization.id,
        environmentId: id,
      });
      expect(findOrganization).not.toHaveBeenCalled();
    } finally {
      findOrganization.mockRestore();
    }
  });

  test('a soft-deleted organization is not found for list, get, and create', async () => {
    const owner = await insertTestUser();
    const organization = await createTestOrganization('Soft-deleted org', owner.id, 0);
    const caller = await createCallerForUser(owner.id);
    const { id } = await caller.cloudEnvironments.create({
      organizationId: organization.id,
      name: 'gone',
      repository: { platform: 'github', fullName: GITHUB_REPO },
    });

    await markOrganizationAsDeleted(organization.id);

    await expect(
      caller.cloudEnvironments.list({
        organizationId: organization.id,
        repository: { platform: 'github', fullName: GITHUB_REPO },
      })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(
      caller.cloudEnvironments.get({ organizationId: organization.id, environmentId: id })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });

    // A create after the soft delete committed is rejected by the
    // in-transaction org recheck. The lock serialisation itself is proven by
    // the concurrent test in the service suite.
    await expect(
      caller.cloudEnvironments.create({
        organizationId: organization.id,
        name: 'after-delete',
        repository: { platform: 'github', fullName: GITHUB_REPO },
        secrets: { SECRET: 'never-written' },
      })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    const rows = await db
      .select({ id: cloud_agent_environments.id })
      .from(cloud_agent_environments)
      .where(eq(cloud_agent_environments.owned_by_organization_id, organization.id));
    expect(rows).toEqual([]);
  });
  describe('multi-repository (V2) environments', () => {
    const widgets = { platform: 'github' as const, fullName: GITHUB_REPO };
    const api = { platform: 'github' as const, fullName: 'acme/api' };

    test('personal accounts can create multi-repository environments, including OAuth users', async () => {
      const owner = await insertTestUser({ id: 'oauth/multi-repository-owner' });
      const caller = await createCallerForUser(owner.id);

      await expect(
        caller.cloudEnvironments.create({ name: 'multi', repositories: [widgets, api] })
      ).resolves.toMatchObject({ id: expect.any(String) });
    });

    test('organization accounts can create multi-repository environments', async () => {
      const owner = await insertTestUser();
      const organization = await createTestOrganization('V2 org', owner.id, 0);
      const caller = await createCallerForUser(owner.id);

      await expect(
        caller.cloudEnvironments.create({
          organizationId: organization.id,
          name: 'multi',
          repositories: [widgets, api],
        })
      ).resolves.toMatchObject({ id: expect.any(String) });
    });

    test.each(['member', 'billing_manager'] as const)(
      '%s cannot create or change organization multi-repository environments',
      async role => {
        const owner = await insertTestUser();
        const member = await insertTestUser();
        const organization = await createTestOrganization('V2 permissions org', owner.id, 0);
        await addUserToOrganization(organization.id, member.id, role);
        const ownerCaller = await createCallerForUser(owner.id);
        const caller = await createCallerForUser(member.id);
        const { id } = await ownerCaller.cloudEnvironments.create({
          organizationId: organization.id,
          name: 'multi',
          repositories: [widgets],
        });

        await expect(
          caller.cloudEnvironments.create({
            organizationId: organization.id,
            name: 'unauthorized',
            repositories: [widgets, api],
          })
        ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
        await expect(
          caller.cloudEnvironments.update({
            organizationId: organization.id,
            environmentId: id,
            repositories: [widgets, api],
          })
        ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
        expect(
          (
            await ownerCaller.cloudEnvironments.get({
              organizationId: organization.id,
              environmentId: id,
            })
          ).repositories?.map(repository => repository.repoFullName)
        ).toEqual([GITHUB_REPO]);
        expect(
          await ownerCaller.cloudEnvironments.listAll({ organizationId: organization.id })
        ).toHaveLength(1);
      }
    );

    test('create rejects both repository and repositories, and neither', async () => {
      const owner = await insertTestUser();
      const caller = await createCallerForUser(owner.id);

      await expect(
        caller.cloudEnvironments.create({
          name: 'both',
          repository: widgets,
          repositories: [widgets],
        })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      await expect(caller.cloudEnvironments.create({ name: 'neither' })).rejects.toMatchObject({
        code: 'BAD_REQUEST',
      });
    });

    test('create resolves the GitLab instance URL once for a multi-repository batch', async () => {
      const owner = await insertTestUser();
      const caller = await createCallerForUser(owner.id);
      const { getGitLabInstanceUrlForUser } =
        await import('@/lib/cloud-agent/gitlab-integration-helpers');
      const getUserInstanceUrl = jest.mocked(getGitLabInstanceUrlForUser);
      getUserInstanceUrl.mockClear();

      await caller.cloudEnvironments.create({
        name: 'multi-gitlab',
        repositories: [
          widgets,
          { platform: 'gitlab', projectPath: 'group/one' },
          { platform: 'gitlab', projectPath: 'group/two' },
          { platform: 'gitlab', projectPath: 'group/three' },
        ],
      });

      expect(getUserInstanceUrl).toHaveBeenCalledTimes(1);
      expect(getUserInstanceUrl).toHaveBeenCalledWith(owner.id);
    });

    test('create stores repositories, builds the GitLab clone URL, and lists by containment', async () => {
      const owner = await insertTestUser();
      const caller = await createCallerForUser(owner.id);

      const { id } = await caller.cloudEnvironments.create({
        name: 'multi',
        repositories: [widgets, { platform: 'gitlab', projectPath: 'Group/Tool' }],
      });

      expect(await caller.cloudEnvironments.get({ environmentId: id })).toMatchObject({
        repositories: [
          { platform: 'github', repoFullName: GITHUB_REPO },
          {
            platform: 'gitlab',
            repoFullName: 'group/tool',
            gitlabCloneUrl: 'https://gitlab.com/Group/Tool.git',
          },
        ],
      });
      const listed = await caller.cloudEnvironments.list({
        repository: { platform: 'gitlab', projectPath: 'Group/Tool' },
      });
      expect(listed.map(environment => environment.id)).toEqual([id]);
      // A V1 environment for the same repository does not collide with it.
      await expect(
        caller.cloudEnvironments.create({ name: 'single', repository: widgets })
      ).resolves.toMatchObject({ id: expect.any(String) });
    });

    test('a GitLab entry created by the router matches the identity a session computes', async () => {
      const owner = await insertTestUser();
      const caller = await createCallerForUser(owner.id);
      const { id } = await caller.cloudEnvironments.create({
        name: 'multi',
        repositories: [widgets, { platform: 'gitlab', projectPath: 'Group/Tool' }],
      });

      const cloneUrl = canonicalGitLabCloneUrl('https://gitlab.com/Group/Tool.git');
      expect(cloneUrl).not.toBeNull();
      const resolution = await loadEnvironmentForSession(db, {
        owner: { type: 'user', id: owner.id },
        repository: { platform: 'gitlab', cloneUrl: cloneUrl ?? '' },
      });
      expect(resolution.status).toBe('match');
      expect(
        resolution.status === 'match' ? resolution.environment.reference.environmentId : null
      ).toBe(id);
    });

    test('a self-hosted GitLab entry created by the router matches the identity a session computes', async () => {
      const owner = await insertTestUser();
      await db.insert(platform_integrations).values({
        owned_by_user_id: owner.id,
        platform: 'gitlab',
        integration_type: 'oauth',
        integration_status: 'active',
        metadata: { gitlab_instance_url: 'https://git.example:8443/gitlab' },
      });
      const caller = await createCallerForUser(owner.id);
      const { id } = await caller.cloudEnvironments.create({
        name: 'multi',
        repositories: [widgets, { platform: 'gitlab', projectPath: 'group/repo' }],
      });

      const cloneUrl = canonicalGitLabCloneUrl('https://GIT.example:8443/gitlab/group/repo.git');
      expect(cloneUrl).not.toBeNull();
      const resolution = await loadEnvironmentForSession(db, {
        owner: { type: 'user', id: owner.id },
        repository: { platform: 'gitlab', cloneUrl: cloneUrl ?? '' },
      });
      expect(resolution.status).toBe('match');
      expect(
        resolution.status === 'match' ? resolution.environment.reference.environmentId : null
      ).toBe(id);
    });

    test('create rejects a duplicate leaf with a message that names both repositories', async () => {
      const owner = await insertTestUser();
      const caller = await createCallerForUser(owner.id);

      await expect(
        caller.cloudEnvironments.create({
          name: 'same-leaf',
          repositories: [widgets, { platform: 'github', fullName: 'other/Widgets' }],
        })
      ).rejects.toMatchObject({
        code: 'BAD_REQUEST',
        message: expect.stringContaining('acme/widgets and other/widgets'),
      });
    });

    test.each(['aws-ec2-4g', 'aws-ec2-8g'] as const)(
      'create accepts the %s allocation and an isolated one',
      async allocation => {
        const owner = await insertTestUser();
        const caller = await createCallerForUser(owner.id);

        const { id } = await caller.cloudEnvironments.create({
          name: 'multi',
          repositories: [widgets],
          sandboxAllocation: allocation,
        });
        expect((await caller.cloudEnvironments.get({ environmentId: id })).sandboxAllocation).toBe(
          allocation
        );
        await expect(
          caller.cloudEnvironments.create({
            name: 'multi',
            repositories: [widgets],
            sandboxAllocation: 'cloudflare-containers-standard-3',
          })
        ).resolves.toMatchObject({ id: expect.any(String) });
      }
    );

    test('update replaces repositories and advances the revision', async () => {
      const owner = await insertTestUser();
      const caller = await createCallerForUser(owner.id);
      const { id } = await caller.cloudEnvironments.create({
        name: 'multi',
        repositories: [widgets],
      });

      await expect(
        caller.cloudEnvironments.update({ environmentId: id, name: 'renamed' })
      ).resolves.toMatchObject({ configurationRevision: 1 });

      await expect(
        caller.cloudEnvironments.update({ environmentId: id, repositories: [widgets, api] })
      ).resolves.toMatchObject({ configurationRevision: 2 });
      expect(
        (await caller.cloudEnvironments.get({ environmentId: id })).repositories?.map(
          repository => repository.repoFullName
        )
      ).toEqual([GITHUB_REPO, 'acme/api']);
    });

    test.each(['aws-ec2-4g', 'aws-ec2-8g'] as const)(
      'update accepts the %s allocation on a V2 environment and on a V1 one',
      async allocation => {
        const owner = await insertTestUser();
        const caller = await createCallerForUser(owner.id);
        const multi = await caller.cloudEnvironments.create({
          name: 'multi',
          repositories: [widgets, api],
        });
        const single = await caller.cloudEnvironments.create({
          name: 'single',
          repository: widgets,
        });

        await expect(
          caller.cloudEnvironments.update({
            environmentId: multi.id,
            sandboxAllocation: allocation,
          })
        ).resolves.toMatchObject({ success: true });
        await expect(
          caller.cloudEnvironments.update({
            environmentId: single.id,
            sandboxAllocation: allocation,
          })
        ).resolves.toMatchObject({ success: true });
        expect(
          (await caller.cloudEnvironments.get({ environmentId: single.id })).sandboxAllocation
        ).toBe(allocation);
        expect(
          (await caller.cloudEnvironments.get({ environmentId: multi.id })).sandboxAllocation
        ).toBe(allocation);
      }
    );

    test('update converts a V1 environment when its repositories change', async () => {
      const owner = await insertTestUser();
      const caller = await createCallerForUser(owner.id);
      const { id } = await caller.cloudEnvironments.create({
        name: 'single',
        repository: widgets,
      });

      await expect(
        caller.cloudEnvironments.update({ environmentId: id, repositories: [widgets, api] })
      ).resolves.toMatchObject({ success: true, configurationRevision: 2 });
      expect(await caller.cloudEnvironments.get({ environmentId: id })).toMatchObject({
        repositories: [
          { platform: 'github', repoFullName: GITHUB_REPO },
          { platform: 'github', repoFullName: 'acme/api' },
        ],
      });
    });

    test('conversion rejects a saved retired shared allocation unless it is replaced', async () => {
      const owner = await insertTestUser();
      const caller = await createCallerForUser(owner.id);
      const { id } = await caller.cloudEnvironments.create({ name: 'single', repository: widgets });
      await db
        .update(cloud_agent_environments)
        .set({ sandbox_allocation: 'cloudflare-shared' })
        .where(eq(cloud_agent_environments.id, id));

      await expect(
        caller.cloudEnvironments.update({ environmentId: id, repositories: [widgets, api] })
      ).rejects.toMatchObject({
        code: 'BAD_REQUEST',
        message: 'A multi-repository environment cannot run on the shared sandbox',
      });
      await expect(
        caller.cloudEnvironments.update({
          environmentId: id,
          repositories: [widgets, api],
          sandboxAllocation: null,
        })
      ).resolves.toMatchObject({ success: true, configurationRevision: 2 });
    });

    test.each(['aws-ec2-4g', 'aws-ec2-8g'] as const)(
      'conversion keeps the saved %s allocation',
      async sandboxAllocation => {
        const owner = await insertTestUser();
        const caller = await createCallerForUser(owner.id);
        const { id } = await caller.cloudEnvironments.create({
          name: 'single',
          repository: widgets,
          sandboxAllocation,
        });
        await expect(
          caller.cloudEnvironments.update({ environmentId: id, repositories: [widgets, api] })
        ).resolves.toMatchObject({ success: true, configurationRevision: 2 });
        expect(await caller.cloudEnvironments.get({ environmentId: id })).toMatchObject({
          sandboxAllocation,
        });
      }
    );
  });
});
