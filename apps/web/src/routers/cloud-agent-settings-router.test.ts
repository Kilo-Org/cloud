import { describe, test, expect, beforeAll, afterEach, jest } from '@jest/globals';
import { TRPCClientError } from '@trpc/client';
import { TRPCError } from '@trpc/server';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { addUserToOrganization } from '@kilocode/web-shared/lib/organizations/organizations';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  agent_environment_profile_repo_bindings,
  agent_environment_profiles,
  cloud_agent_sandbox_allocation_settings,
  cloud_agent_user_settings,
  organization_memberships,
  organizations,
  type Organization,
  type User,
} from '@kilocode/db/schema';
import { and, eq, inArray, isNull, or } from 'drizzle-orm';
import {
  getSandboxAllocationRequest,
  SELECTABLE_SANDBOX_ALLOCATIONS,
  type SandboxSelectionCapabilities,
} from '@kilocode/worker-utils/sandbox-allocation';
import type { GetSandboxSelectionOptionsInput } from '@/lib/cloud-agent-next/cloud-agent-client';
import type { ProfileOwner } from '@kilocode/cloud-agent-profile';
import type { cloudAgentSettingsRouter as CloudAgentSettingsRouterType } from '@/routers/cloud-agent-settings-router';
import type {
  CallerForRouterOptions,
  RouterCaller,
  UtsBearerCallerForRouterOptions,
} from '@/routers/router-test-caller';

const mockGetSandboxSelectionOptions = jest.fn<
  (input: GetSandboxSelectionOptionsInput) => Promise<SandboxSelectionCapabilities>
>(async () => ({
  enabled: true,
  options: SELECTABLE_SANDBOX_ALLOCATIONS.map(allocation => ({
    allocation: getSandboxAllocationRequest(allocation),
  })),
}));

const mockCreateCloudAgentNextClient = jest.fn((_authToken: string) => ({
  getSandboxSelectionOptions: mockGetSandboxSelectionOptions,
}));

jest.mock('@/lib/auth/resource-delegation', () => ({
  createControlTokenForRequest: jest.fn(async () => ({ token: 'cloud-agent-token' })),
}));

jest.mock('@/lib/cloud-agent-next/cloud-agent-client', () => ({
  createCloudAgentNextClient: mockCreateCloudAgentNextClient,
  createCloudAgentNextClientForModel: jest.fn(),
  rethrowAsPaymentRequired: jest.fn(),
}));

// The suite loads the router and test helpers in beforeAll and seeds users and
// profiles against Postgres, which can exceed the default 5s hook budget under
// full-suite parallelism.
jest.setTimeout(30_000);

async function insertProfile(owner: ProfileOwner, name: string): Promise<string> {
  const [row] = await db
    .insert(agent_environment_profiles)
    .values({
      ...(owner.type === 'user'
        ? { owned_by_user_id: owner.id }
        : { owned_by_organization_id: owner.id }),
      name,
    })
    .returning({ id: agent_environment_profiles.id });
  return row.id;
}

// DB-backed suite: under CI parallel load a cold worker can spend most of
// Jest's 5s default timeout on module transforms and per-test setup/teardown.
jest.setTimeout(60_000);

type CloudAgentSettingsTestCaller = {
  cloudAgentSettings: RouterCaller<typeof CloudAgentSettingsRouterType>;
};

describe('cloud-agent-settings router', () => {
  let createCallerForUser: (
    userId: string,
    opts?: CallerForRouterOptions
  ) => Promise<CloudAgentSettingsTestCaller>;
  let createUtsBearerCallerForUser: (
    userId: string,
    opts?: UtsBearerCallerForRouterOptions
  ) => Promise<CloudAgentSettingsTestCaller>;
  let ownerUser: User;
  let memberUser: User;
  let otherUser: User;
  let organization: Organization;

  test('persists a web search provider or opt-out for the signed-in user only', async () => {
    const owner = await createCallerForUser(ownerUser.id);
    const member = await createCallerForUser(memberUser.id);
    await expect(owner.cloudAgentSettings.getWebSearch()).resolves.toEqual({ provider: 'default' });
    for (const provider of ['parallel', 'off', 'default'] as const) {
      await expect(owner.cloudAgentSettings.setWebSearch({ provider })).resolves.toEqual({
        provider,
      });
      await expect(owner.cloudAgentSettings.getWebSearch()).resolves.toEqual({ provider });
    }
    await expect(member.cloudAgentSettings.getWebSearch()).resolves.toEqual({
      provider: 'default',
    });
  });

  test('degrades an unknown stored web search provider to the default', async () => {
    const owner = await createCallerForUser(ownerUser.id);
    await owner.cloudAgentSettings.setWebSearch({ provider: 'parallel' });
    await db
      .update(cloud_agent_user_settings)
      .set({ web_search_provider: 'retired-provider' })
      .where(eq(cloud_agent_user_settings.kilo_user_id, ownerUser.id));
    await expect(owner.cloudAgentSettings.getWebSearch()).resolves.toEqual({
      provider: 'default',
    });
  });

  test('reads automatic git settings as on for a user with no stored choice', async () => {
    const owner = await createCallerForUser(ownerUser.id);
    const defaults = { autoCommit: true, autoBranch: true };
    await expect(owner.cloudAgentSettings.get({})).resolves.toMatchObject({ autoGit: defaults });
  });

  test('persists automatic git settings for the signed-in user only', async () => {
    const owner = await createCallerForUser(ownerUser.id);
    const member = await createCallerForUser(memberUser.id);
    const saved = { autoCommit: false, autoBranch: true };

    await expect(owner.cloudAgentSettings.setAutoGit(saved)).resolves.toEqual(saved);
    await expect(owner.cloudAgentSettings.get({})).resolves.toMatchObject({ autoGit: saved });
    await expect(member.cloudAgentSettings.get({})).resolves.toMatchObject({
      autoGit: { autoCommit: true, autoBranch: true },
    });
  });

  test('saves one automatic git setting without changing the other', async () => {
    const owner = await createCallerForUser(ownerUser.id);

    await expect(owner.cloudAgentSettings.setAutoGit({ autoCommit: false })).resolves.toEqual({
      autoCommit: false,
      autoBranch: true,
    });
    await expect(owner.cloudAgentSettings.setAutoGit({ autoBranch: false })).resolves.toEqual({
      autoCommit: false,
      autoBranch: false,
    });
    await expect(owner.cloudAgentSettings.get({})).resolves.toMatchObject({
      autoGit: { autoCommit: false, autoBranch: false },
    });
  });

  test('rejects an automatic git save that names no setting', async () => {
    const owner = await createCallerForUser(ownerUser.id);
    await expect(owner.cloudAgentSettings.setAutoGit({})).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
  });

  test('keeps automatic git settings personal in an organization context', async () => {
    const member = await createCallerForUser(memberUser.id);
    const saved = { autoCommit: true, autoBranch: false };
    await member.cloudAgentSettings.setAutoGit(saved);

    await expect(
      member.cloudAgentSettings.get({ organizationId: organization.id })
    ).resolves.toMatchObject({ autoGit: saved });

    const owner = await createCallerForUser(ownerUser.id);
    expect((await owner.cloudAgentSettings.get({})).autoGit).toEqual({
      autoCommit: true,
      autoBranch: true,
    });
  });

  beforeAll(async () => {
    const [
      { createTRPCRouter },
      { createCallerForRouter, createUtsBearerCallerForRouter },
      { cloudAgentSettingsRouter },
    ] = await Promise.all([
      import('@kilocode/web-shared/lib/trpc/init'),
      import('@/routers/router-test-caller'),
      import('@/routers/cloud-agent-settings-router'),
    ]);
    const testRouter = createTRPCRouter({ cloudAgentSettings: cloudAgentSettingsRouter });
    createCallerForUser = (userId, opts) => createCallerForRouter(testRouter, userId, opts);
    createUtsBearerCallerForUser = (userId, opts) =>
      createUtsBearerCallerForRouter(testRouter, userId, opts);
    ownerUser = await insertTestUser({ google_user_email: 'settings-owner@example.com' });
    memberUser = await insertTestUser({ google_user_email: 'settings-member@example.com' });
    otherUser = await insertTestUser({ google_user_email: 'settings-other@example.com' });
    organization = await createTestOrganization('Cloud settings org', ownerUser.id, 100000);
    await addUserToOrganization(organization.id, memberUser.id, 'member');
  }, 30_000);

  afterEach(async () => {
    const userIds = [ownerUser.id, memberUser.id, otherUser.id];
    await db
      .delete(cloud_agent_user_settings)
      .where(inArray(cloud_agent_user_settings.kilo_user_id, userIds));
    await db
      .delete(cloud_agent_sandbox_allocation_settings)
      .where(
        or(
          inArray(cloud_agent_sandbox_allocation_settings.owned_by_user_id, userIds),
          eq(cloud_agent_sandbox_allocation_settings.owned_by_organization_id, organization.id)
        )
      );
    await db
      .delete(agent_environment_profile_repo_bindings)
      .where(
        or(
          inArray(agent_environment_profile_repo_bindings.owned_by_user_id, userIds),
          eq(agent_environment_profile_repo_bindings.owned_by_organization_id, organization.id)
        )
      );
    await db
      .delete(agent_environment_profiles)
      .where(
        or(
          inArray(agent_environment_profiles.owned_by_user_id, userIds),
          eq(agent_environment_profiles.owned_by_organization_id, organization.id)
        )
      );
    mockGetSandboxSelectionOptions.mockClear();
  });

  describe('personal context', () => {
    test('keeps saved settings readable when compute eligibility is unavailable', async () => {
      const caller = await createCallerForUser(ownerUser.id);
      const profileId = await insertProfile({ type: 'user', id: ownerUser.id }, 'Personal');
      await caller.cloudAgentSettings.setContextAllocation({
        allocation: 'cloudflare-containers-standard-4',
      });
      await caller.cloudAgentSettings.setRepositorySettings({
        repoFullName: 'acme/web',
        platform: 'github',
        profileId,
        allocation: 'cloudflare-containers-standard-3',
      });
      mockGetSandboxSelectionOptions.mockClear();
      const failure = TRPCClientError.from({
        error: {
          message: 'Could not check compute billing eligibility. Try again shortly.',
          code: -32003,
          data: { code: 'SERVICE_UNAVAILABLE', httpStatus: 503 },
        },
      });
      mockGetSandboxSelectionOptions.mockRejectedValueOnce(failure);

      const result = await caller.cloudAgentSettings.get({});
      expect(result.contextAllocation).toBe('cloudflare-containers-standard-4');
      expect(result.contextUnavailableReason).toBeUndefined();
      expect(result.capabilities).toBeNull();
      expect(result.capabilitiesByPlatform).toEqual({ github: null, gitlab: null });
      expect(result.repositories).toEqual([
        {
          repositoryFullName: 'acme/web',
          repositoryPlatform: 'github',
          profileId,
          profileName: 'Personal',
          allocation: 'cloudflare-containers-standard-3',
        },
      ]);
      expect(mockGetSandboxSelectionOptions).toHaveBeenCalledTimes(1);

      await caller.cloudAgentSettings.setRepositorySettings({
        repoFullName: 'acme/web',
        platform: 'github',
        profileId: null,
        allocation: 'cloudflare-containers-standard-3',
      });
      expect(mockGetSandboxSelectionOptions).toHaveBeenCalledTimes(1);

      mockGetSandboxSelectionOptions.mockRejectedValueOnce(failure);
      await expect(
        caller.cloudAgentSettings.setContextAllocation({
          allocation: 'cloudflare-containers-standard-3',
        })
      ).rejects.toThrow('Could not check compute billing eligibility');
      expect((await caller.cloudAgentSettings.get({})).capabilities?.enabled).toBe(true);
      expect((await caller.cloudAgentSettings.get({})).contextAllocation).toBe(
        'cloudflare-containers-standard-4'
      );
    });

    test('does not hide capability authorization errors', async () => {
      const caller = await createCallerForUser(ownerUser.id);
      mockGetSandboxSelectionOptions.mockRejectedValueOnce(
        TRPCClientError.from({
          error: {
            message: 'Not authorized',
            code: -32001,
            data: { code: 'UNAUTHORIZED', httpStatus: 401 },
          },
        })
      );
      await expect(caller.cloudAgentSettings.get({})).rejects.toThrow('Not authorized');
    });

    test('keeps settings readable when a repository capability lookup fails', async () => {
      const caller = await createCallerForUser(ownerUser.id);
      const capabilities = await mockGetSandboxSelectionOptions({});
      mockGetSandboxSelectionOptions.mockResolvedValueOnce(capabilities).mockRejectedValueOnce(
        TRPCClientError.from({
          error: {
            message: 'Compute eligibility unavailable',
            code: -32003,
            data: { code: 'SERVICE_UNAVAILABLE', httpStatus: 503 },
          },
        })
      );

      await expect(caller.cloudAgentSettings.get({})).resolves.toMatchObject({
        canManage: true,
        capabilities: null,
        capabilitiesByPlatform: { github: null, gitlab: null },
      });
    });

    test('keeps saved settings when a scoped offers read is unavailable', async () => {
      const caller = await createCallerForUser(ownerUser.id);
      await caller.cloudAgentSettings.setContextAllocation({
        allocation: 'cloudflare-containers-standard-3',
      });
      const capabilities = await mockGetSandboxSelectionOptions({});
      mockGetSandboxSelectionOptions.mockClear();
      mockGetSandboxSelectionOptions.mockResolvedValueOnce(capabilities).mockRejectedValueOnce(
        new TRPCError({
          code: 'SERVICE_UNAVAILABLE',
          message: 'Sandbox allocation offers are unavailable',
        })
      );

      await expect(caller.cloudAgentSettings.get({})).resolves.toMatchObject({
        canManage: true,
        contextAllocation: 'cloudflare-containers-standard-3',
        capabilities: null,
        capabilitiesByPlatform: { github: null, gitlab: null },
      });
      expect(mockGetSandboxSelectionOptions).toHaveBeenCalledTimes(3);
    });

    test('keeps a scoped offers authorization denial fatal', async () => {
      const caller = await createCallerForUser(ownerUser.id);
      mockGetSandboxSelectionOptions.mockRejectedValueOnce(
        new TRPCError({
          code: 'FORBIDDEN',
          message: 'Sandbox allocation offers access denied',
        })
      );
      await expect(caller.cloudAgentSettings.get({})).rejects.toMatchObject({
        code: 'FORBIDDEN',
      });
    });

    test('sets and reads the context default and repository overrides', async () => {
      const caller = await createCallerForUser(ownerUser.id);
      const profileId = await insertProfile({ type: 'user', id: ownerUser.id }, 'Personal');

      await caller.cloudAgentSettings.setContextAllocation({
        allocation: 'cloudflare-containers-standard-3',
      });
      await caller.cloudAgentSettings.setRepositorySettings({
        repoFullName: 'Acme/Web',
        platform: 'github',
        profileId,
        allocation: 'aws-ec2-4g',
      });

      const result = await caller.cloudAgentSettings.get({});
      expect(result.canManage).toBe(true);
      expect(result.contextAllocation).toBe('cloudflare-containers-standard-3');
      expect(result.repositories).toEqual([
        {
          repositoryFullName: 'acme/web',
          repositoryPlatform: 'github',
          profileId,
          profileName: 'Personal',
          allocation: 'aws-ec2-4g',
        },
      ]);
    });

    test('does not leak another user settings', async () => {
      const ownerCaller = await createCallerForUser(ownerUser.id);
      await ownerCaller.cloudAgentSettings.setContextAllocation({
        allocation: 'cloudflare-containers-standard-3',
      });

      const otherCaller = await createCallerForUser(otherUser.id);
      const result = await otherCaller.cloudAgentSettings.get({});
      expect(result.contextAllocation).toBeNull();
      expect(result.repositories).toEqual([]);
      expect(result.builtinAgents).toEqual({});
    });

    test('sets user-scoped built-in agent overrides', async () => {
      const caller = await createCallerForUser(ownerUser.id);

      const saved = await caller.cloudAgentSettings.setBuiltinAgents({
        agents: {
          explore: { model: 'kilo/anthropic/claude-haiku-4.5' },
          compaction: { model: 'kilo/anthropic/claude-haiku-4.5' },
          plan: { disable: true },
        },
      });

      expect(saved.agents).toEqual({
        explore: { model: 'kilo/anthropic/claude-haiku-4.5' },
        compaction: { model: 'kilo/anthropic/claude-haiku-4.5' },
        plan: { disable: true },
      });
      expect((await caller.cloudAgentSettings.get({})).builtinAgents).toEqual(saved.agents);
    });

    test('built-in agent overrides stay user-scoped in an organization context', async () => {
      const caller = await createCallerForUser(memberUser.id);
      await caller.cloudAgentSettings.setBuiltinAgents({
        agents: { explore: { model: 'kilo/anthropic/claude-haiku-4.5' } },
      });

      const result = await caller.cloudAgentSettings.get({ organizationId: organization.id });
      expect(result.builtinAgents).toEqual({
        explore: { model: 'kilo/anthropic/claude-haiku-4.5' },
      });
    });

    test('reads personal picker preferences without loading sandbox capabilities', async () => {
      const caller = await createCallerForUser(memberUser.id);
      const agents = {
        plan: { disable: true },
        debug: { disable: true },
        orchestrator: { disable: true },
        ask: { disable: true },
      };
      await caller.cloudAgentSettings.setBuiltinAgents({ agents });

      expect(await caller.cloudAgentSettings.getBuiltinAgents()).toEqual(agents);
      expect(mockGetSandboxSelectionOptions).not.toHaveBeenCalled();

      const otherCaller = await createCallerForUser(otherUser.id);
      expect(await otherCaller.cloudAgentSettings.getBuiltinAgents()).toEqual({});
    });

    test('rejects disabling an agent that Cloud Agent requires', async () => {
      const caller = await createCallerForUser(ownerUser.id);
      await expect(
        caller.cloudAgentSettings.setBuiltinAgents({ agents: { code: { disable: true } } })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    });

    test('sets user-scoped model context limits', async () => {
      const caller = await createCallerForUser(ownerUser.id);

      const saved = await caller.cloudAgentSettings.setModelContextLimits({
        limits: { 'kilo/openai/gpt-6.1-sol': 300_000 },
      });

      expect(saved.limits).toEqual({ 'openai/gpt-6.1-sol': 300_000 });
      expect((await caller.cloudAgentSettings.get({})).modelContextLimits).toEqual(saved.limits);
      expect(await caller.cloudAgentSettings.getModelContextLimits()).toEqual(saved.limits);
    });

    test('model context limits stay user-scoped in an organization context', async () => {
      const caller = await createCallerForUser(memberUser.id);
      await caller.cloudAgentSettings.setModelContextLimits({
        limits: { 'openai/gpt-6.1-sol': 300_000 },
      });

      const result = await caller.cloudAgentSettings.get({ organizationId: organization.id });
      expect(result.modelContextLimits).toEqual({ 'openai/gpt-6.1-sol': 300_000 });

      const otherCaller = await createCallerForUser(otherUser.id);
      expect((await otherCaller.cloudAgentSettings.get({})).modelContextLimits).toEqual({});
    });

    test('rejects model context limits outside the token bounds', async () => {
      const caller = await createCallerForUser(ownerUser.id);
      await expect(
        caller.cloudAgentSettings.setModelContextLimits({
          limits: { 'openai/gpt-6.1-sol': 10 },
        })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    });

    test('clears model context limits with an empty record', async () => {
      const caller = await createCallerForUser(ownerUser.id);
      await caller.cloudAgentSettings.setModelContextLimits({
        limits: { 'openai/gpt-6.1-sol': 300_000 },
      });
      const saved = await caller.cloudAgentSettings.setModelContextLimits({ limits: {} });
      expect(saved.limits).toEqual({});
      expect((await caller.cloudAgentSettings.get({})).modelContextLimits).toEqual({});
    });

    test('rejects an allocation the owner is not offered', async () => {
      mockGetSandboxSelectionOptions.mockResolvedValueOnce({
        enabled: false,
        options: [],
      });
      const caller = await createCallerForUser(ownerUser.id);
      await expect(
        caller.cloudAgentSettings.setContextAllocation({
          allocation: 'cloudflare-containers-standard-3',
        })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    });
  });

  describe('clear semantics', () => {
    test('clears context and repository halves independently', async () => {
      const caller = await createCallerForUser(ownerUser.id);
      const profileId = await insertProfile({ type: 'user', id: ownerUser.id }, 'Personal');

      await caller.cloudAgentSettings.setContextAllocation({
        allocation: 'cloudflare-containers-standard-3',
      });
      await caller.cloudAgentSettings.setContextAllocation({ allocation: null });
      expect((await caller.cloudAgentSettings.get({})).contextAllocation).toBeNull();

      await caller.cloudAgentSettings.setRepositorySettings({
        repoFullName: 'acme/web',
        platform: 'github',
        profileId,
        allocation: 'cloudflare-containers-standard-4',
      });

      await caller.cloudAgentSettings.setRepositorySettings({
        repoFullName: 'acme/web',
        platform: 'github',
        profileId,
        allocation: null,
      });
      let row = (await caller.cloudAgentSettings.get({})).repositories[0];
      expect(row.profileId).toBe(profileId);
      expect(row.allocation).toBeNull();

      await caller.cloudAgentSettings.setRepositorySettings({
        repoFullName: 'acme/web',
        platform: 'github',
        profileId: null,
        allocation: 'cloudflare-containers-standard-4',
      });
      row = (await caller.cloudAgentSettings.get({})).repositories[0];
      expect(row.profileId).toBeNull();
      expect(row.allocation).toBe('cloudflare-containers-standard-4');
    });

    test('removing both empty fields deletes the whole row atomically', async () => {
      const caller = await createCallerForUser(ownerUser.id);
      const profileId = await insertProfile({ type: 'user', id: ownerUser.id }, 'Personal');

      await caller.cloudAgentSettings.setRepositorySettings({
        repoFullName: 'acme/web',
        platform: 'github',
        profileId,
        allocation: 'cloudflare-containers-standard-4',
      });

      await caller.cloudAgentSettings.setRepositorySettings({
        repoFullName: 'acme/web',
        platform: 'github',
        profileId: null,
        allocation: null,
      });

      expect((await caller.cloudAgentSettings.get({})).repositories).toEqual([]);
      const bindings = await db
        .select()
        .from(agent_environment_profile_repo_bindings)
        .where(eq(agent_environment_profile_repo_bindings.repo_full_name, 'acme/web'));
      expect(bindings).toHaveLength(0);
    });

    test('rolls back the allocation write when the profile is not owned', async () => {
      const caller = await createCallerForUser(ownerUser.id);
      const foreignProfileId = await insertProfile({ type: 'user', id: otherUser.id }, 'Foreign');

      await expect(
        caller.cloudAgentSettings.setRepositorySettings({
          repoFullName: 'acme/web',
          platform: 'github',
          profileId: foreignProfileId,
          allocation: 'cloudflare-containers-standard-4',
        })
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });

      const rows = await db
        .select()
        .from(cloud_agent_sandbox_allocation_settings)
        .where(eq(cloud_agent_sandbox_allocation_settings.owned_by_user_id, ownerUser.id));
      expect(rows).toHaveLength(0);
    });

    test('keeps an unchanged allocation without re-validating it while changing the bound profile', async () => {
      const caller = await createCallerForUser(ownerUser.id);
      const profileId = await insertProfile({ type: 'user', id: ownerUser.id }, 'Personal');
      // The saved choice may be stale, but editing the profile must not require
      // re-validating it.
      await db.insert(cloud_agent_sandbox_allocation_settings).values({
        owned_by_user_id: ownerUser.id,
        repository_full_name: 'acme/legacy',
        repository_platform: 'gitlab',
        allocation: 'aws-ec2-4g',
      });
      mockGetSandboxSelectionOptions.mockClear();

      await caller.cloudAgentSettings.setRepositorySettings({
        repoFullName: 'acme/legacy',
        platform: 'gitlab',
        profileId,
        allocation: 'aws-ec2-4g',
      });
      expect(mockGetSandboxSelectionOptions).not.toHaveBeenCalled();

      const row = (await caller.cloudAgentSettings.get({})).repositories.find(
        candidate => candidate.repositoryFullName === 'acme/legacy'
      );
      expect(row).toMatchObject({
        profileId,
        profileName: 'Personal',
        allocation: 'aws-ec2-4g',
      });
    });
  });

  describe('organization context', () => {
    test('members read but cannot mutate; owners can mutate', async () => {
      const ownerCaller = await createCallerForUser(ownerUser.id);
      const memberCaller = await createCallerForUser(memberUser.id);

      const memberView = await memberCaller.cloudAgentSettings.get({
        organizationId: organization.id,
      });
      expect(memberView.canManage).toBe(false);
      expect(
        (await memberCaller.cloudAgentSettings.canManage({ organizationId: organization.id }))
          .canManage
      ).toBe(false);

      const ownerView = await ownerCaller.cloudAgentSettings.get({
        organizationId: organization.id,
      });
      expect(ownerView.canManage).toBe(true);
      expect(
        (await ownerCaller.cloudAgentSettings.canManage({ organizationId: organization.id }))
          .canManage
      ).toBe(true);
      expect((await ownerCaller.cloudAgentSettings.canManage({})).canManage).toBe(true);

      await expect(
        memberCaller.cloudAgentSettings.setContextAllocation({
          organizationId: organization.id,
          allocation: 'cloudflare-containers-standard-3',
        })
      ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

      await expect(
        memberCaller.cloudAgentSettings.setRepositorySettings({
          organizationId: organization.id,
          repoFullName: 'acme/web',
          platform: 'github',
          allocation: 'cloudflare-containers-standard-3',
        })
      ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

      await expect(
        memberCaller.cloudAgentSettings.removeRepositorySettings({
          organizationId: organization.id,
          repoFullName: 'acme/web',
          platform: 'github',
        })
      ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

      await ownerCaller.cloudAgentSettings.setContextAllocation({
        organizationId: organization.id,
        allocation: 'cloudflare-containers-standard-3',
      });
      expect(
        (await ownerCaller.cloudAgentSettings.get({ organizationId: organization.id }))
          .contextAllocation
      ).toBe('cloudflare-containers-standard-3');
    });

    test('personal and organization settings stay separate', async () => {
      const caller = await createCallerForUser(ownerUser.id);
      await caller.cloudAgentSettings.setContextAllocation({
        allocation: 'cloudflare-containers-standard-3',
      });
      await caller.cloudAgentSettings.setContextAllocation({
        organizationId: organization.id,
        allocation: 'cloudflare-containers-standard-4',
      });

      expect((await caller.cloudAgentSettings.get({})).contextAllocation).toBe(
        'cloudflare-containers-standard-3'
      );
      expect(
        (await caller.cloudAgentSettings.get({ organizationId: organization.id })).contextAllocation
      ).toBe('cloudflare-containers-standard-4');
    });

    test('rejects binding a profile owned by a different scope', async () => {
      const caller = await createCallerForUser(ownerUser.id);
      const personalProfileId = await insertProfile({ type: 'user', id: ownerUser.id }, 'Personal');

      await expect(
        caller.cloudAgentSettings.setRepositorySettings({
          organizationId: organization.id,
          repoFullName: 'acme/web',
          platform: 'github',
          profileId: personalProfileId,
        })
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    });
  });

  describe('repository union and unavailable indicators', () => {
    test('unions profile bindings with allocation-only rows', async () => {
      const caller = await createCallerForUser(ownerUser.id);
      const profileId = await insertProfile({ type: 'user', id: ownerUser.id }, 'Bound');

      await caller.cloudAgentSettings.setRepositorySettings({
        repoFullName: 'acme/bound',
        platform: 'github',
        profileId,
      });
      await caller.cloudAgentSettings.setRepositorySettings({
        repoFullName: 'acme/allocation-only',
        platform: 'gitlab',
        allocation: 'cloudflare-containers-standard-3',
      });

      const rows = (await caller.cloudAgentSettings.get({})).repositories;
      expect(rows.map(row => row.repositoryFullName)).toEqual([
        'acme/allocation-only',
        'acme/bound',
      ]);
      expect(rows[0]).toMatchObject({
        profileId: null,
        allocation: 'cloudflare-containers-standard-3',
      });
      expect(rows[1]).toMatchObject({ profileId, profileName: 'Bound', allocation: null });
    });

    test('marks a saved retired Vercel allocation as no longer offered', async () => {
      const caller = await createCallerForUser(ownerUser.id);
      await db.insert(cloud_agent_sandbox_allocation_settings).values({
        owned_by_user_id: ownerUser.id,
        repository_full_name: 'acme/legacy',
        repository_platform: 'github',
        allocation: 'vercel-small',
      });

      const row = (await caller.cloudAgentSettings.get({})).repositories[0];
      expect(row.allocation).toBe('vercel-small');
      expect(row.allocationUnavailableReason).toBe('This sandbox allocation is no longer offered');
      expect(row.allocationRepositoryUnavailableReason).toBeUndefined();
    });

    test('attributes an owner-only billing reason to the owner, not the repository', async () => {
      const caller = await createCallerForUser(ownerUser.id);
      await db.insert(cloud_agent_sandbox_allocation_settings).values({
        owned_by_user_id: ownerUser.id,
        repository_full_name: 'acme/legacy',
        repository_platform: 'github',
        allocation: 'cloudflare-containers-standard-3',
      });
      const ownerUnavailableCapabilities: SandboxSelectionCapabilities = {
        enabled: true,
        options: SELECTABLE_SANDBOX_ALLOCATIONS.map(allocation => ({
          allocation: getSandboxAllocationRequest(allocation),
          ...(allocation === 'cloudflare-containers-standard-3'
            ? { unavailableReason: 'Cloudflare containers are not enabled for this account' }
            : {}),
        })),
      };
      mockGetSandboxSelectionOptions
        .mockResolvedValueOnce(ownerUnavailableCapabilities)
        .mockResolvedValueOnce(ownerUnavailableCapabilities)
        .mockResolvedValueOnce(ownerUnavailableCapabilities);

      const row = (await caller.cloudAgentSettings.get({})).repositories[0];
      expect(row.allocationUnavailableReason).toBe(
        'Cloudflare containers are not enabled for this account'
      );
      expect(row.allocationRepositoryUnavailableReason).toBeUndefined();
    });

    test('reports an unavailable saved context default', async () => {
      const caller = await createCallerForUser(ownerUser.id);
      await db.insert(cloud_agent_sandbox_allocation_settings).values({
        owned_by_user_id: ownerUser.id,
        allocation: 'cloudflare-containers-standard-3',
      });
      mockGetSandboxSelectionOptions.mockResolvedValueOnce({
        enabled: true,
        options: SELECTABLE_SANDBOX_ALLOCATIONS.map(allocation => ({
          allocation: getSandboxAllocationRequest(allocation),
          ...(allocation === 'cloudflare-containers-standard-3'
            ? { unavailableReason: 'Cloudflare containers are not enabled for this account' }
            : {}),
        })),
      });

      const result = await caller.cloudAgentSettings.get({});
      expect(result.contextAllocation).toBe('cloudflare-containers-standard-3');
      expect(result.contextUnavailableReason).toBe(
        'Cloudflare containers are not enabled for this account'
      );
    });
  });

  describe('direct persistence service', () => {
    test('persists the context default and repository overrides in one snapshot', async () => {
      const {
        getSandboxAllocationSettings,
        setContextSandboxAllocation,
        setRepoSandboxAllocation,
        clearRepoSandboxAllocation,
      } = await import('@kilocode/cloud-agent-profile');
      const owner: ProfileOwner = { type: 'user', id: ownerUser.id };

      await setContextSandboxAllocation(db, owner, 'cloudflare-single');
      await setRepoSandboxAllocation(db, owner, 'Acme/Web', 'github', 'vercel-small');

      let settings = await getSandboxAllocationSettings(db, owner);
      expect(settings.contextAllocation).toBe('cloudflare-single');
      expect(settings.repositories).toEqual([
        {
          repositoryFullName: 'acme/web',
          repositoryPlatform: 'github',
          allocation: 'vercel-small',
        },
      ]);

      await clearRepoSandboxAllocation(db, owner, 'acme/web', 'github');
      settings = await getSandboxAllocationSettings(db, owner);
      expect(settings.contextAllocation).toBe('cloudflare-single');
      expect(settings.repositories).toEqual([]);
    });

    test('updates the context default in place instead of inserting a second row', async () => {
      const { setContextSandboxAllocation, getSandboxAllocationSettings } =
        await import('@kilocode/cloud-agent-profile');
      const owner: ProfileOwner = { type: 'user', id: ownerUser.id };
      await setContextSandboxAllocation(db, owner, 'cloudflare-single');
      await setContextSandboxAllocation(db, owner, 'cloudflare-shared');

      const rows = await db
        .select()
        .from(cloud_agent_sandbox_allocation_settings)
        .where(
          and(
            eq(cloud_agent_sandbox_allocation_settings.owned_by_user_id, ownerUser.id),
            isNull(cloud_agent_sandbox_allocation_settings.repository_full_name)
          )
        );
      expect(rows).toHaveLength(1);
      expect((await getSandboxAllocationSettings(db, owner)).contextAllocation).toBe(
        'cloudflare-shared'
      );
    });

    test('binds a profile and allocation together and removes both on empty input', async () => {
      const { setRepositorySettings, removeRepositorySettings, getSandboxAllocationSettings } =
        await import('@kilocode/cloud-agent-profile');
      const owner: ProfileOwner = { type: 'user', id: ownerUser.id };
      const profileId = await insertProfile(owner, 'Combined');

      await setRepositorySettings(db, owner, 'acme/web', 'github', {
        profileId,
        allocation: 'cloudflare-shared',
      });
      const binding = await db
        .select()
        .from(agent_environment_profile_repo_bindings)
        .where(eq(agent_environment_profile_repo_bindings.owned_by_user_id, ownerUser.id));
      expect(binding).toHaveLength(1);
      expect((await getSandboxAllocationSettings(db, owner)).repositories).toHaveLength(1);

      await setRepositorySettings(db, owner, 'acme/web', 'github', {
        profileId: null,
        allocation: null,
      });
      expect(
        await db
          .select()
          .from(agent_environment_profile_repo_bindings)
          .where(eq(agent_environment_profile_repo_bindings.owned_by_user_id, ownerUser.id))
      ).toHaveLength(0);
      expect((await getSandboxAllocationSettings(db, owner)).repositories).toHaveLength(0);

      await setRepositorySettings(db, owner, 'acme/web', 'github', {
        profileId,
        allocation: null,
      });
      expect((await getSandboxAllocationSettings(db, owner)).repositories).toHaveLength(0);
      expect(
        await db
          .select()
          .from(agent_environment_profile_repo_bindings)
          .where(eq(agent_environment_profile_repo_bindings.owned_by_user_id, ownerUser.id))
      ).toHaveLength(1);
      await removeRepositorySettings(db, owner, 'acme/web', 'github');
      expect(
        await db
          .select()
          .from(agent_environment_profile_repo_bindings)
          .where(eq(agent_environment_profile_repo_bindings.owned_by_user_id, ownerUser.id))
      ).toHaveLength(0);
    });
  });

  describe('organization scope enforcement', () => {
    test('forbids personal reads and mutations when credential is bound to an organization', async () => {
      const personalCaller = await createCallerForUser(ownerUser.id);
      await personalCaller.cloudAgentSettings.setContextAllocation({
        allocation: 'cloudflare-containers-standard-4',
      });
      await personalCaller.cloudAgentSettings.setRepositorySettings({
        repoFullName: 'acme/personal-repo',
        platform: 'github',
        allocation: 'cloudflare-containers-standard-3',
      });
      await personalCaller.cloudAgentSettings.setWebSearch({ provider: 'parallel' });
      await personalCaller.cloudAgentSettings.setAutoGit({ autoCommit: false, autoBranch: false });

      const orgCaller = await createUtsBearerCallerForUser(ownerUser.id, {
        signedOrganizationId: organization.id,
      });
      const forbidden = {
        code: 'FORBIDDEN',
        message: 'Organization does not match the credential',
      };

      await expect(orgCaller.cloudAgentSettings.canManage({})).rejects.toMatchObject(forbidden);
      await expect(orgCaller.cloudAgentSettings.get({})).rejects.toMatchObject(forbidden);
      await expect(
        orgCaller.cloudAgentSettings.setContextAllocation({ allocation: null })
      ).rejects.toMatchObject(forbidden);
      await expect(
        orgCaller.cloudAgentSettings.setRepositorySettings({
          repoFullName: 'acme/personal-repo',
          platform: 'github',
          allocation: null,
        })
      ).rejects.toMatchObject(forbidden);
      await expect(
        orgCaller.cloudAgentSettings.removeRepositorySettings({
          repoFullName: 'acme/personal-repo',
          platform: 'github',
        })
      ).rejects.toMatchObject(forbidden);
      await expect(orgCaller.cloudAgentSettings.getBuiltinAgents()).rejects.toMatchObject(
        forbidden
      );
      await expect(
        orgCaller.cloudAgentSettings.setBuiltinAgents({ agents: { plan: { disable: true } } })
      ).rejects.toMatchObject(forbidden);
      await expect(orgCaller.cloudAgentSettings.getModelContextLimits()).rejects.toMatchObject(
        forbidden
      );
      await expect(
        orgCaller.cloudAgentSettings.setModelContextLimits({ limits: {} })
      ).rejects.toMatchObject(forbidden);
      await expect(orgCaller.cloudAgentSettings.getWorkspaceOrder()).rejects.toMatchObject(
        forbidden
      );
      await expect(
        orgCaller.cloudAgentSettings.setWorkspaceOrder({ workspaceOrder: 'manual' })
      ).rejects.toMatchObject(forbidden);
      await expect(orgCaller.cloudAgentSettings.getWebSearch()).rejects.toMatchObject(forbidden);
      await expect(
        orgCaller.cloudAgentSettings.setWebSearch({ provider: 'off' })
      ).rejects.toMatchObject(forbidden);
      await expect(
        orgCaller.cloudAgentSettings.setAutoGit({ autoCommit: true })
      ).rejects.toMatchObject(forbidden);

      // Personal settings were not modified by any rejected org-scoped call.
      await expect(personalCaller.cloudAgentSettings.get({})).resolves.toMatchObject({
        contextAllocation: 'cloudflare-containers-standard-4',
        autoGit: { autoCommit: false, autoBranch: false },
      });
      await expect(personalCaller.cloudAgentSettings.getWebSearch()).resolves.toEqual({
        provider: 'parallel',
      });

      // The org-bound credential still reads and mutates its own signed organization.
      await expect(
        orgCaller.cloudAgentSettings.canManage({ organizationId: organization.id })
      ).resolves.toEqual({ canManage: true });
      await expect(
        orgCaller.cloudAgentSettings.setContextAllocation({
          organizationId: organization.id,
          allocation: 'cloudflare-containers-standard-3',
        })
      ).resolves.toEqual({ success: true });
      await expect(
        orgCaller.cloudAgentSettings.get({ organizationId: organization.id })
      ).resolves.toMatchObject({
        canManage: true,
        contextAllocation: 'cloudflare-containers-standard-3',
      });
    });

    test('forbids targeting a different organization than the signed organization scope', async () => {
      const otherOrg = await createTestOrganization(
        'Other cloud settings org',
        ownerUser.id,
        100000
      );
      try {
        const orgCaller = await createUtsBearerCallerForUser(ownerUser.id, {
          signedOrganizationId: organization.id,
        });
        const forbidden = {
          code: 'FORBIDDEN',
          message: 'Organization does not match the credential',
        };

        await expect(
          orgCaller.cloudAgentSettings.canManage({ organizationId: otherOrg.id })
        ).rejects.toMatchObject(forbidden);
        await expect(
          orgCaller.cloudAgentSettings.get({ organizationId: otherOrg.id })
        ).rejects.toMatchObject(forbidden);
        await expect(
          orgCaller.cloudAgentSettings.setContextAllocation({
            organizationId: otherOrg.id,
            allocation: null,
          })
        ).rejects.toMatchObject(forbidden);
        await expect(
          orgCaller.cloudAgentSettings.setRepositorySettings({
            organizationId: otherOrg.id,
            repoFullName: 'acme/other-org-repo',
            platform: 'github',
            allocation: null,
          })
        ).rejects.toMatchObject(forbidden);
        await expect(
          orgCaller.cloudAgentSettings.removeRepositorySettings({
            organizationId: otherOrg.id,
            repoFullName: 'acme/other-org-repo',
            platform: 'github',
          })
        ).rejects.toMatchObject(forbidden);
      } finally {
        await db
          .delete(organization_memberships)
          .where(eq(organization_memberships.organization_id, otherOrg.id));
        await db.delete(organizations).where(eq(organizations.id, otherOrg.id));
      }
    });

    it.each([
      ['signedOrganizationId', (id: string) => ({ signedOrganizationId: id })],
      ['utsSignedOrganizationId', (id: string) => ({ utsSignedOrganizationId: id })],
    ] as const)(
      'omits personal user settings when %s org-bound credential calls get({ organizationId })',
      async (_label, scopeFor) => {
        const personalCaller = await createCallerForUser(ownerUser.id);
        await personalCaller.cloudAgentSettings.setAutoGit({
          autoCommit: false,
          autoBranch: false,
        });

        const orgCaller = await createUtsBearerCallerForUser(
          ownerUser.id,
          scopeFor(organization.id)
        );
        const result = await orgCaller.cloudAgentSettings.get({
          organizationId: organization.id,
        });
        expect(result.builtinAgents).toEqual({});
        expect(result.modelContextLimits).toEqual({});
        expect(result.autoGit).toEqual({ autoCommit: true, autoBranch: true });
      }
    );

    it('rejects organization targets for utsPersonalScopeOnly credentials', async () => {
      const personalOnlyCaller = await createUtsBearerCallerForUser(ownerUser.id, {
        utsPersonalScopeOnly: true,
      });
      await expect(
        personalOnlyCaller.cloudAgentSettings.get({ organizationId: organization.id })
      ).rejects.toMatchObject({
        code: 'FORBIDDEN',
        message: 'Organization does not match the credential',
      });
    });
  });
});
