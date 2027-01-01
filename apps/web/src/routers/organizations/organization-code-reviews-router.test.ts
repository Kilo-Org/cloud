const mockSyncWebhooksForRepositories = jest.fn();
const mockGetValidGitLabToken = jest.fn();
const mockIsGitLabCredentialConnected = jest.fn();
const mockGetBitbucketCodeReviewerReadiness = jest.fn();
const mockEnrollSelectedGitLabProjects = jest.fn();
const mockLoadSandboxCapabilities = jest.fn();
const mockAssertReviewAllocationOffered = jest.fn();
const mockGetIntegrationForOrganization = jest.fn();

jest.mock('@/lib/integrations/platforms/gitlab/webhook-sync', () => ({
  ...jest.requireActual<Record<string, unknown>>(
    '@/lib/integrations/platforms/gitlab/webhook-sync'
  ),
  syncWebhooksForRepositories: (...args: unknown[]) => mockSyncWebhooksForRepositories(...args),
}));

jest.mock('@/lib/integrations/gitlab-service', () => ({
  getValidGitLabToken: (...args: unknown[]) => mockGetValidGitLabToken(...args),
  isGitLabCredentialConnected: (...args: unknown[]) => mockIsGitLabCredentialConnected(...args),
  enrollSelectedGitLabProjects: (...args: unknown[]) => mockEnrollSelectedGitLabProjects(...args),
  repairGitLabForgeGrantEnrollment: jest.fn(),
}));

jest.mock('@/lib/integrations/platforms/bitbucket/workspace-access-token-repository-cache', () => ({
  getBitbucketCodeReviewerReadiness: (...args: unknown[]) =>
    mockGetBitbucketCodeReviewerReadiness(...args),
}));

jest.mock('@/lib/cloud-agent-next/sandbox-allocation-offers', () => ({
  loadSandboxCapabilities: (...args: unknown[]) => mockLoadSandboxCapabilities(...args),
  assertReviewAllocationOffered: (...args: unknown[]) => mockAssertReviewAllocationOffered(...args),
}));

jest.mock('@/lib/integrations/db/platform-integrations', () => {
  const actual = jest.requireActual<Record<string, unknown>>(
    '@/lib/integrations/db/platform-integrations'
  );
  const actualGetIntegrationForOrganization = actual.getIntegrationForOrganization as (
    ...args: unknown[]
  ) => Promise<unknown>;
  return {
    ...actual,
    getIntegrationForOrganization: (...args: unknown[]) => {
      mockGetIntegrationForOrganization(...args);
      return actualGetIntegrationForOrganization(...args);
    },
  };
});

// NOTE: `jest` is intentionally NOT imported from '@jest/globals' here. The
// @swc/jest transform only hoists `jest.mock(...)` above the static imports
// when `jest` is the global binding; importing it as a local binding disables
// that hoist, so the mocks below would register AFTER `createCallerForUser`
// pulls in the real gitlab-service. Using global `jest` keeps the mocks hoisted.
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { TRPCError } from '@trpc/server';
import { GATE_THRESHOLDS, REVIEW_STYLES } from '@kilocode/app-shared/code-review';
import { createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import { createCallerForRouter, type CallerForRouterOptions } from '@/routers/router-test-caller';
import { organizationReviewAgentRouter } from './organization-code-reviews-router';
import { runWithConcurrentAgentConfigWrite } from '@/lib/agent-config/db/agent-config-lock-waiter';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { getAgentConfig } from '@/lib/agent-config/db/agent-configs';
import { setCodeReviewEnabled } from '@/lib/code-reviews/enable-code-review';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  agent_configs,
  github_app_installations,
  organization_audit_logs,
  organization_memberships,
  organizations,
  platform_integrations,
  work_grant_root_retirements,
} from '@kilocode/db/schema';
import { and, eq, inArray } from 'drizzle-orm';

const testRouter = createTRPCRouter({
  organizations: createTRPCRouter({ reviewAgent: organizationReviewAgentRouter }),
});
const createCallerForUser = (userId: string, opts?: CallerForRouterOptions) =>
  createCallerForRouter(testRouter, userId, opts);
const createdOrganizationIds: string[] = [];

async function createFixtureOrganization() {
  const owner = await insertTestUser();
  // require_seats=false grants the trial-bypass that organizationBillingMutationProcedure needs.
  const organization = await createTestOrganization(
    `Code Reviews ${crypto.randomUUID()}`,
    owner.id,
    0,
    {},
    false
  );
  createdOrganizationIds.push(organization.id);
  return { owner, organization };
}

async function settingsChangeAuditLogs(organizationId: string) {
  return db
    .select({ message: organization_audit_logs.message })
    .from(organization_audit_logs)
    .where(
      and(
        eq(organization_audit_logs.organization_id, organizationId),
        eq(organization_audit_logs.action, 'organization.settings.change')
      )
    );
}

describe('organization review agent router: toggleReviewAgent', () => {
  afterAll(async () => {
    for (const organizationId of createdOrganizationIds) {
      await db
        .delete(platform_integrations)
        .where(eq(platform_integrations.owned_by_organization_id, organizationId));
      await db
        .delete(organization_audit_logs)
        .where(eq(organization_audit_logs.organization_id, organizationId));
      await db
        .delete(agent_configs)
        .where(eq(agent_configs.owned_by_organization_id, organizationId));
      await db.delete(organizations).where(eq(organizations.id, organizationId));
    }
  });

  it('does not audit a disable for a platform that never had a config', async () => {
    const { owner, organization } = await createFixtureOrganization();
    const caller = await createCallerForUser(owner.id);

    const result = await caller.organizations.reviewAgent.toggleReviewAgent({
      organizationId: organization.id,
      platform: 'github',
      isEnabled: false,
    });

    expect(result).toEqual(
      expect.objectContaining({
        success: true,
        isEnabled: false,
        config: expect.objectContaining({ isEnabled: false }),
      })
    );
    // No config row was created and nothing was disabled, so no state transition to audit.
    expect(await getAgentConfig(organization.id, 'code_review', 'github')).toBeNull();
    expect(await settingsChangeAuditLogs(organization.id)).toHaveLength(0);
  });

  it('audits enabling the agent for the first time', async () => {
    const { owner, organization } = await createFixtureOrganization();
    const caller = await createCallerForUser(owner.id);

    const result = await caller.organizations.reviewAgent.toggleReviewAgent({
      organizationId: organization.id,
      platform: 'github',
      isEnabled: true,
    });

    expect(result).toEqual(
      expect.objectContaining({
        success: true,
        isEnabled: true,
        config: expect.objectContaining({ isEnabled: true }),
      })
    );
    expect(await getAgentConfig(organization.id, 'code_review', 'github')).not.toBeNull();
    const logs = await settingsChangeAuditLogs(organization.id);
    expect(logs).toEqual([{ message: 'Enabled AI Code Review Agent for github' }]);
  });

  it('does not audit re-enabling an already-enabled agent', async () => {
    const { owner, organization } = await createFixtureOrganization();
    const caller = await createCallerForUser(owner.id);

    // First enable creates the config and audits once.
    await caller.organizations.reviewAgent.toggleReviewAgent({
      organizationId: organization.id,
      platform: 'github',
      isEnabled: true,
    });

    // Repeating the same enable is a no-op and must not add another audit row.
    const result = await caller.organizations.reviewAgent.toggleReviewAgent({
      organizationId: organization.id,
      platform: 'github',
      isEnabled: true,
    });

    expect(result).toEqual(
      expect.objectContaining({
        success: true,
        isEnabled: true,
        config: expect.objectContaining({ isEnabled: true }),
      })
    );
    const logs = await settingsChangeAuditLogs(organization.id);
    expect(logs).toEqual([{ message: 'Enabled AI Code Review Agent for github' }]);
  });

  it('stores the selected repository mode when a GitLab agent is enabled for the first time', async () => {
    const { owner, organization } = await createFixtureOrganization();
    const caller = await createCallerForUser(owner.id);

    await caller.organizations.reviewAgent.toggleReviewAgent({
      organizationId: organization.id,
      platform: 'gitlab',
      isEnabled: true,
    });

    const stored = await getAgentConfig(organization.id, 'code_review', 'gitlab');
    expect(stored?.is_enabled).toBe(true);
    expect(stored?.config).toEqual(
      expect.objectContaining({
        repository_selection_mode: 'selected',
        selected_repository_ids: [],
      })
    );
  });

  it('keeps the all repository mode when a GitHub agent is enabled for the first time', async () => {
    const { owner, organization } = await createFixtureOrganization();
    const caller = await createCallerForUser(owner.id);

    await caller.organizations.reviewAgent.toggleReviewAgent({
      organizationId: organization.id,
      platform: 'github',
      isEnabled: true,
    });

    const stored = await getAgentConfig(organization.id, 'code_review', 'github');
    expect(stored?.config).toEqual(expect.objectContaining({ repository_selection_mode: 'all' }));
  });

  it('prunes skipped GitLab repositories atomically on enable and surfaces them to the caller', async () => {
    const { owner, organization } = await createFixtureOrganization();
    await db.insert(platform_integrations).values({
      owned_by_organization_id: organization.id,
      platform: 'gitlab',
      integration_type: 'oauth',
      integration_status: 'active',
      repositories: [
        { id: 101, name: 'healthy-repo', full_name: 'group/healthy-repo', private: true },
        { id: 202, name: 'broken-repo', full_name: 'group/broken-repo', private: true },
        { id: 303, name: 'healthy-manual', full_name: 'group/healthy-manual', private: true },
      ],
      repositories_synced_at: new Date().toISOString(),
      metadata: { gitlab_instance_url: 'https://gitlab.example.com' },
    });
    await db.insert(agent_configs).values({
      owned_by_organization_id: organization.id,
      agent_type: 'code_review',
      platform: 'gitlab',
      config: {
        review_style: 'balanced',
        focus_areas: [],
        model_slug: 'test-model',
        repository_selection_mode: 'selected',
        selected_repository_ids: [101, 202],
        manually_added_repositories: [
          { id: 202, name: 'broken-repo', full_name: 'group/broken-repo', private: true },
          { id: 303, name: 'healthy-manual', full_name: 'group/healthy-manual', private: true },
        ],
      },
      is_enabled: false,
      created_by: owner.id,
    });
    const skipped = [
      {
        projectId: 202,
        repoFullName: 'group/broken-repo',
        reason: 'GitLab returned a server error (HTTP 500) while setting up this project.',
      },
    ];
    mockEnrollSelectedGitLabProjects.mockImplementationOnce(async (...args: unknown[]) => {
      const onCommitInTx = args[2];
      const options = args[5] as
        | { partialEnrollment?: { onSkippedProjects?: (items: typeof skipped) => void } }
        | undefined;
      if (typeof onCommitInTx !== 'function') throw new Error('missing commit callback');
      await db.transaction(async tx => {
        expect(await onCommitInTx(tx, skipped)).toBe(true);
      });
      options?.partialEnrollment?.onSkippedProjects?.(skipped);
      return 'enrolled';
    });

    const caller = await createCallerForUser(owner.id);
    const result = await caller.organizations.reviewAgent.toggleReviewAgent({
      organizationId: organization.id,
      platform: 'gitlab',
      isEnabled: true,
      allowPartialEnable: true,
    });

    expect(result).toEqual({
      success: true,
      isEnabled: true,
      skippedRepositories: skipped,
      config: expect.objectContaining({ isEnabled: true }),
    });
    const stored = await getAgentConfig(organization.id, 'code_review', 'gitlab');
    expect(stored?.is_enabled).toBe(true);
    expect(stored?.config).toEqual(
      expect.objectContaining({
        selected_repository_ids: [101],
        manually_added_repositories: [
          { id: 303, name: 'healthy-manual', full_name: 'group/healthy-manual', private: true },
        ],
      })
    );
    const audits = await settingsChangeAuditLogs(organization.id);
    expect(audits).toEqual([
      {
        message: 'Enabled AI Code Review Agent for gitlab (turned off 1 failing repository)',
      },
    ]);
  });

  it('does not opt into partial GitLab enrollment when allowPartialEnable is omitted or config is already enabled', async () => {
    const { owner, organization } = await createFixtureOrganization();
    await db.insert(platform_integrations).values({
      owned_by_organization_id: organization.id,
      platform: 'gitlab',
      integration_type: 'oauth',
      integration_status: 'active',
      repositories: [
        { id: 101, name: 'one', full_name: 'group/one', private: true },
        { id: 202, name: 'two', full_name: 'group/two', private: true },
      ],
      repositories_synced_at: new Date().toISOString(),
      metadata: { gitlab_instance_url: 'https://gitlab.example.com' },
    });
    await db.insert(agent_configs).values({
      owned_by_organization_id: organization.id,
      agent_type: 'code_review',
      platform: 'gitlab',
      config: {
        review_style: 'balanced',
        focus_areas: [],
        model_slug: 'test-model',
        repository_selection_mode: 'selected',
        selected_repository_ids: [101, 202],
      },
      is_enabled: false,
      created_by: owner.id,
    });
    const seenOptions: unknown[] = [];
    mockEnrollSelectedGitLabProjects.mockImplementation(async (...args: unknown[]) => {
      seenOptions.push(args[5]);
      const onCommitInTx = args[2];
      if (typeof onCommitInTx === 'function') {
        await db.transaction(async tx => {
          await onCommitInTx(tx);
        });
      }
      return 'enrolled';
    });

    const caller = await createCallerForUser(owner.id);
    // Without allowPartialEnable (e.g. mobile or API callers), partial enrollment stays off.
    await caller.organizations.reviewAgent.toggleReviewAgent({
      organizationId: organization.id,
      platform: 'gitlab',
      isEnabled: true,
    });
    // Repeat enable on an already-enabled config must never enable partial pruning either.
    await caller.organizations.reviewAgent.toggleReviewAgent({
      organizationId: organization.id,
      platform: 'gitlab',
      isEnabled: true,
      allowPartialEnable: true,
    });

    expect(seenOptions).toEqual([undefined, undefined]);
    mockEnrollSelectedGitLabProjects.mockReset();
  });

  it('validates written GitLab scope through the enrollment transaction connection', async () => {
    const { owner, organization } = await createFixtureOrganization();
    await db.insert(platform_integrations).values({
      owned_by_organization_id: organization.id,
      platform: 'gitlab',
      integration_type: 'oauth',
      integration_status: 'active',
      repositories: [{ id: 101, name: 'one', full_name: 'group/one', private: true }],
      repositories_synced_at: new Date().toISOString(),
      metadata: { gitlab_instance_url: 'https://gitlab.example.com' },
    });
    await db.insert(agent_configs).values({
      owned_by_organization_id: organization.id,
      agent_type: 'code_review',
      platform: 'gitlab',
      config: {
        review_style: 'balanced',
        focus_areas: [],
        model_slug: 'test-model',
        repository_selection_mode: 'selected',
        selected_repository_ids: [101],
      },
      is_enabled: false,
      created_by: owner.id,
    });
    let transactionConnection: unknown;
    mockEnrollSelectedGitLabProjects.mockImplementationOnce(async (...args: unknown[]) => {
      const onCommitInTx = args[2] as (tx: unknown) => Promise<boolean>;
      await db.transaction(async tx => {
        transactionConnection = tx;
        await onCommitInTx(tx);
      });
      return 'enrolled';
    });
    mockGetIntegrationForOrganization.mockClear();

    try {
      const result = await setCodeReviewEnabled({
        owner: { type: 'org', id: organization.id },
        platform: 'gitlab',
        isEnabled: true,
        createdBy: owner.id,
      });

      expect(result.changed).toBe(true);
      const scopeValidationCalls = mockGetIntegrationForOrganization.mock.calls.filter(
        call => call[0] === organization.id && call[1] === 'gitlab'
      );
      expect(scopeValidationCalls.at(-1)?.[3]).toBe(transactionConnection);
    } finally {
      mockGetIntegrationForOrganization.mockClear();
      mockEnrollSelectedGitLabProjects.mockReset();
    }
  });

  it('rolls back enabling when the written GitLab config is out of scope', async () => {
    const { owner, organization } = await createFixtureOrganization();
    await db.insert(platform_integrations).values({
      owned_by_organization_id: organization.id,
      platform: 'gitlab',
      integration_type: 'oauth',
      integration_status: 'active',
      repositories: [{ id: 101, name: 'one', full_name: 'group/one', private: true }],
      repositories_synced_at: new Date().toISOString(),
      metadata: { gitlab_instance_url: 'https://gitlab.example.com' },
    });
    await db.insert(agent_configs).values({
      owned_by_organization_id: organization.id,
      agent_type: 'code_review',
      platform: 'gitlab',
      config: {
        review_style: 'balanced',
        focus_areas: [],
        model_slug: 'test-model',
        repository_selection_mode: 'selected',
        selected_repository_ids: [999999],
      },
      is_enabled: false,
      created_by: owner.id,
    });
    mockEnrollSelectedGitLabProjects.mockImplementationOnce(async (...args: unknown[]) => {
      const onCommitInTx = args[2] as (tx: unknown) => Promise<boolean>;
      await db.transaction(async tx => {
        expect(await onCommitInTx(tx)).toBe(true);
      });
      return 'enrolled';
    });

    try {
      await expect(
        setCodeReviewEnabled({
          owner: { type: 'org', id: organization.id },
          platform: 'gitlab',
          isEnabled: true,
          createdBy: owner.id,
        })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

      const stored = await getAgentConfig(organization.id, 'code_review', 'gitlab');
      expect(stored?.is_enabled).toBe(false);
    } finally {
      mockEnrollSelectedGitLabProjects.mockReset();
    }
  });
});

describe('organization review agent router: council config', () => {
  afterAll(async () => {
    for (const organizationId of createdOrganizationIds) {
      await db
        .delete(organization_audit_logs)
        .where(eq(organization_audit_logs.organization_id, organizationId));
      await db
        .delete(agent_configs)
        .where(eq(agent_configs.owned_by_organization_id, organizationId));
      await db.delete(organizations).where(eq(organizations.id, organizationId));
    }
  });

  const activeCouncil = {
    enabled: true as const,
    aggregation_strategy: 'unanimous' as const,
    specialists: [
      {
        id: 'security',
        role: 'security' as const,
        name: 'Security',
        enabled: true,
        required: false,
        lens: 'x',
      },
      {
        id: 'performance',
        role: 'performance' as const,
        name: 'Performance',
        enabled: true,
        required: false,
        lens: 'y',
      },
    ],
  };

  it('getReviewConfig exposes council fields (null/empty by default)', async () => {
    const { owner, organization } = await createFixtureOrganization();
    const caller = await createCallerForUser(owner.id);

    const cfg = await caller.organizations.reviewAgent.getReviewConfig({
      organizationId: organization.id,
      platform: 'github',
    });

    expect(cfg.council).toBeNull();
    expect(cfg.councilEnabledRepositoryIds).toEqual([]);
  });

  it('saves and reloads the council config + per-repo opt-ins for an entitled org', async () => {
    // The fixture org has the trial bypass, which grants council entitlement (require_seats=false).
    const { owner, organization } = await createFixtureOrganization();
    const caller = await createCallerForUser(owner.id);

    await caller.organizations.reviewAgent.saveReviewConfig({
      organizationId: organization.id,
      platform: 'github',
      reviewStyle: 'balanced',
      focusAreas: [],
      modelSlug: 'anthropic/claude-sonnet-5',
      council: activeCouncil,
      councilEnabledRepositoryIds: [123, 456],
    });

    const cfg = await caller.organizations.reviewAgent.getReviewConfig({
      organizationId: organization.id,
      platform: 'github',
    });
    expect(cfg.council?.enabled).toBe(true);
    expect(cfg.council?.aggregation_strategy).toBe('unanimous');
    expect(cfg.council?.specialists).toHaveLength(2);
    expect(cfg.councilEnabledRepositoryIds).toEqual([123, 456]);
  });

  it('round-trips the council required_labels selection gate', async () => {
    const { owner, organization } = await createFixtureOrganization();
    const caller = await createCallerForUser(owner.id);

    await caller.organizations.reviewAgent.saveReviewConfig({
      organizationId: organization.id,
      platform: 'github',
      reviewStyle: 'balanced',
      focusAreas: [],
      modelSlug: 'anthropic/claude-sonnet-5',
      council: { ...activeCouncil, required_labels: ['council', 'needs-deep-review'] },
      councilEnabledRepositoryIds: [123],
    });

    const cfg = await caller.organizations.reviewAgent.getReviewConfig({
      organizationId: organization.id,
      platform: 'github',
    });
    expect(cfg.council?.required_labels).toEqual(['council', 'needs-deep-review']);
  });
});

describe('organization review agent router: patchReviewConfig', () => {
  const createdInstallationIds: string[] = [];
  const activeCouncil = {
    enabled: true as const,
    aggregation_strategy: 'unanimous' as const,
    specialists: [
      {
        id: 'security',
        role: 'security' as const,
        name: 'Security',
        enabled: true,
        required: false,
        lens: 'x',
      },
      {
        id: 'performance',
        role: 'performance' as const,
        name: 'Performance',
        enabled: true,
        required: false,
        lens: 'y',
      },
    ],
  };

  // A fully-populated org config that the field-merge PATCH must NOT
  // touch when the patch omits those fields: council, councilEnabled,
  // manuallyAddedRepositories, repositoryModelOverrides, plus the
  // review_memory_enabled / review_analytics_enabled feature flags.
  async function seedOrgGithubConfig(
    organization: { id: string },
    owner: { id: string }
  ): Promise<void> {
    await db.insert(agent_configs).values({
      owned_by_organization_id: organization.id,
      agent_type: 'code_review',
      platform: 'github',
      config: {
        review_style: 'balanced',
        focus_areas: ['bugs'],
        custom_instructions: 'be terse',
        model_slug: 'anthropic/claude-sonnet-5',
        thinking_effort: null,
        gate_threshold: 'off',
        repository_selection_mode: 'all',
        selected_repository_ids: [101, 202],
        manually_added_repositories: [
          { id: 9, name: 'manual', full_name: 'manual/repo', private: true },
        ],
        repository_model_overrides: [
          {
            repository_id: 101,
            repo_full_name: 'acme/api',
            model_slug: 'openai/gpt-5',
            thinking_effort: 'high',
          },
        ],
        council: activeCouncil,
        council_enabled_repository_ids: [101, 202],
        disable_review_md: true,
        // Web-only setting the patch schema never carries; `false` proves
        // the patch passes it through instead of resetting to the default.
        skip_bot_pull_requests: false,
        review_memory_enabled: true,
        review_analytics_enabled: true,
      },
      is_enabled: false,
      created_by: owner.id,
    });
  }

  it('creates a disabled config from the getReviewConfig defaults when none is stored', async () => {
    const { owner, organization } = await createFixtureOrganization();
    const caller = await createCallerForUser(owner.id);
    const input = { organizationId: organization.id, platform: 'github' as const };
    const defaults = await caller.organizations.reviewAgent.getReviewConfig(input);

    const result = await caller.organizations.reviewAgent.patchReviewConfig({
      ...input,
      reviewStyle: 'strict',
      selectedRepositoryDelta: { add: [303], remove: [] },
    });

    expect(result).toEqual(
      expect.objectContaining({
        success: true,
        webhookSync: null,
        config: {
          ...defaults,
          reviewStyle: 'strict',
          selectedRepositoryIds: [303],
        },
      })
    );
    expect(await caller.organizations.reviewAgent.getReviewConfig(input)).toEqual({
      ...defaults,
      reviewStyle: 'strict',
      selectedRepositoryIds: [303],
    });
    const stored = await getAgentConfig(organization.id, 'code_review', 'github');
    expect(stored?.is_enabled).toBe(false);
  });

  it('enables and returns the updated mapping when a patch carries isEnabled', async () => {
    const { owner, organization } = await createFixtureOrganization();
    const caller = await createCallerForUser(owner.id);

    const result = await caller.organizations.reviewAgent.patchReviewConfig({
      organizationId: organization.id,
      platform: 'github',
      reviewStyle: 'strict',
      isEnabled: true,
    });

    expect(result).toEqual(
      expect.objectContaining({
        success: true,
        isEnabled: true,
        webhookSync: null,
        config: expect.objectContaining({
          isEnabled: true,
          reviewStyle: 'strict',
        }),
      })
    );
    const stored = await getAgentConfig(organization.id, 'code_review', 'github');
    expect(stored?.is_enabled).toBe(true);
    expect(stored?.config).toEqual(expect.objectContaining({ review_style: 'strict' }));
    expect(await settingsChangeAuditLogs(organization.id)).toEqual([
      { message: 'Patched Review Agent configuration for github (style: strict)' },
      { message: 'Enabled AI Code Review Agent for github' },
    ]);
  });

  it('rejects a combined GitLab enable with an out-of-scope stored config before writing', async () => {
    const { owner, organization } = await createFixtureOrganization();
    await db.insert(platform_integrations).values({
      owned_by_organization_id: organization.id,
      platform: 'gitlab',
      integration_type: 'oauth',
      integration_status: 'active',
      repositories: [{ id: 101, name: 'one', full_name: 'group/one', private: true }],
      repositories_synced_at: new Date().toISOString(),
      metadata: { gitlab_instance_url: 'https://gitlab.example.com' },
    });
    await db.insert(agent_configs).values({
      owned_by_organization_id: organization.id,
      agent_type: 'code_review',
      platform: 'gitlab',
      config: {
        review_style: 'balanced',
        focus_areas: [],
        model_slug: 'test-model',
        custom_instructions: 'before',
        repository_selection_mode: 'selected',
        selected_repository_ids: [999999],
      },
      is_enabled: false,
      created_by: owner.id,
    });
    const caller = await createCallerForUser(owner.id);

    await expect(
      caller.organizations.reviewAgent.patchReviewConfig({
        organizationId: organization.id,
        platform: 'gitlab',
        customInstructions: 'after',
        isEnabled: true,
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

    const stored = await getAgentConfig(organization.id, 'code_review', 'gitlab');
    expect(stored?.is_enabled).toBe(false);
    expect(stored?.config).toEqual(expect.objectContaining({ custom_instructions: 'before' }));
  });

  it('rejects a combined GitLab enable with a preserved legacy string selection before writing', async () => {
    const { owner, organization } = await createFixtureOrganization();
    await db.insert(platform_integrations).values({
      owned_by_organization_id: organization.id,
      platform: 'gitlab',
      integration_type: 'oauth',
      integration_status: 'active',
      repositories: [{ id: 101, name: 'one', full_name: 'group/one', private: true }],
      repositories_synced_at: new Date().toISOString(),
      metadata: { gitlab_instance_url: 'https://gitlab.example.com' },
    });
    await db.insert(agent_configs).values({
      owned_by_organization_id: organization.id,
      agent_type: 'code_review',
      platform: 'gitlab',
      config: {
        review_style: 'balanced',
        focus_areas: [],
        model_slug: 'test-model',
        custom_instructions: 'before',
        repository_selection_mode: 'selected',
        selected_repository_ids: ['999999'],
      },
      is_enabled: false,
      created_by: owner.id,
    });
    const caller = await createCallerForUser(owner.id);

    await expect(
      caller.organizations.reviewAgent.patchReviewConfig({
        organizationId: organization.id,
        platform: 'gitlab',
        customInstructions: 'after',
        isEnabled: true,
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

    const stored = await getAgentConfig(organization.id, 'code_review', 'gitlab');
    expect(stored?.is_enabled).toBe(false);
    expect(stored?.config).toEqual(expect.objectContaining({ custom_instructions: 'before' }));
  });

  it('rejects a combined GitHub enable with an agent_only connection before writing', async () => {
    const { owner, organization } = await createFixtureOrganization();
    const installationId = crypto.randomUUID();
    const installationNumber = String(
      100_000_000_000 +
        (parseInt(crypto.randomUUID().replace(/-/g, '').slice(0, 10), 16) % 900_000_000_000)
    );
    await db.insert(github_app_installations).values({
      id: installationId,
      github_app_type: 'standard',
      installation_id: installationNumber,
      lifecycle_state: 'active',
    });
    createdInstallationIds.push(installationId);
    await db.insert(platform_integrations).values({
      owned_by_organization_id: organization.id,
      platform: 'github',
      integration_type: 'app',
      integration_status: 'active',
      platform_installation_id: installationNumber,
      github_installation_id: installationId,
      github_app_type: 'standard',
      github_connection_role: 'agent_only',
    });
    const caller = await createCallerForUser(owner.id);

    await expect(
      caller.organizations.reviewAgent.patchReviewConfig({
        organizationId: organization.id,
        platform: 'github',
        reviewStyle: 'strict',
        isEnabled: true,
      })
    ).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
      message: 'Agent access connections support Slack and Cloud Agent only',
    });

    expect(await getAgentConfig(organization.id, 'code_review', 'github')).toBeNull();
    expect(await settingsChangeAuditLogs(organization.id)).toHaveLength(0);
  });

  it('rejects a combined GitHub enable when work-grant selection is invalid before writing', async () => {
    const { owner, organization } = await createFixtureOrganization();
    const installationId = crypto.randomUUID();
    const installationNumber = String(
      100_000_000_000 +
        (parseInt(crypto.randomUUID().replace(/-/g, '').slice(0, 10), 16) % 900_000_000_000)
    );
    await db.insert(github_app_installations).values({
      id: installationId,
      github_app_type: 'standard',
      installation_id: installationNumber,
      lifecycle_state: 'active',
      repositories: [{ id: 101, name: 'one', full_name: 'acme/one', private: true }],
    });
    createdInstallationIds.push(installationId);
    await db.insert(platform_integrations).values({
      owned_by_organization_id: organization.id,
      platform: 'github',
      integration_type: 'app',
      integration_status: 'active',
      platform_installation_id: installationNumber,
      github_installation_id: installationId,
      github_app_type: 'standard',
      github_connection_role: 'workflow',
    });
    await db.insert(agent_configs).values({
      owned_by_organization_id: organization.id,
      agent_type: 'code_review',
      platform: 'github',
      config: {
        review_style: 'balanced',
        focus_areas: [],
        model_slug: 'test-model',
        custom_instructions: 'before',
        repository_selection_mode: 'selected',
        selected_repository_ids: [101, 999999],
      },
      is_enabled: false,
      created_by: owner.id,
    });
    const env = jest.replaceProperty(process, 'env', {
      ...process.env,
      CODE_REVIEW_WORK_GRANT_ISSUER: 'uts',
    });
    try {
      const caller = await createCallerForUser(owner.id);
      await expect(
        caller.organizations.reviewAgent.patchReviewConfig({
          organizationId: organization.id,
          platform: 'github',
          customInstructions: 'after',
          isEnabled: true,
        })
      ).rejects.toMatchObject({
        code: 'PRECONDITION_FAILED',
        message:
          'Select accessible repositories on an active installation before enabling Code Reviewer.',
      });

      const stored = await getAgentConfig(organization.id, 'code_review', 'github');
      expect(stored?.is_enabled).toBe(false);
      expect(stored?.config).toEqual(expect.objectContaining({ custom_instructions: 'before' }));
    } finally {
      env.restore();
    }
  });

  it('rejects a combined GitHub enable with a missing browser enrollment session before writing', async () => {
    const { owner, organization } = await createFixtureOrganization();
    const installationId = crypto.randomUUID();
    const installationNumber = String(
      100_000_000_000 +
        (parseInt(crypto.randomUUID().replace(/-/g, '').slice(0, 10), 16) % 900_000_000_000)
    );
    await db.insert(github_app_installations).values({
      id: installationId,
      github_app_type: 'standard',
      installation_id: installationNumber,
      lifecycle_state: 'active',
      repositories: [{ id: 101, name: 'one', full_name: 'acme/one', private: true }],
    });
    createdInstallationIds.push(installationId);
    await db.insert(platform_integrations).values({
      owned_by_organization_id: organization.id,
      platform: 'github',
      integration_type: 'app',
      integration_status: 'active',
      platform_installation_id: installationNumber,
      github_installation_id: installationId,
      github_app_type: 'standard',
      github_connection_role: 'workflow',
    });
    await db.insert(agent_configs).values({
      owned_by_organization_id: organization.id,
      agent_type: 'code_review',
      platform: 'github',
      config: {
        review_style: 'balanced',
        focus_areas: [],
        model_slug: 'test-model',
        custom_instructions: 'before',
        repository_selection_mode: 'selected',
        selected_repository_ids: [101],
      },
      is_enabled: false,
      created_by: owner.id,
    });
    const env = jest.replaceProperty(process, 'env', {
      ...process.env,
      CODE_REVIEW_WORK_GRANT_ISSUER: 'uts',
    });
    try {
      const caller = await createCallerForUser(owner.id);
      await expect(
        caller.organizations.reviewAgent.patchReviewConfig({
          organizationId: organization.id,
          platform: 'github',
          customInstructions: 'after',
          isEnabled: true,
        })
      ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

      const stored = await getAgentConfig(organization.id, 'code_review', 'github');
      expect(stored?.is_enabled).toBe(false);
      expect(stored?.config).toEqual(expect.objectContaining({ custom_instructions: 'before' }));
      expect(await settingsChangeAuditLogs(organization.id)).toHaveLength(0);
    } finally {
      env.restore();
    }
  });

  it('returns the saved config with enableError when enabling fails after the GitLab patch write', async () => {
    const { owner, organization } = await createFixtureOrganization();
    await db.insert(platform_integrations).values({
      owned_by_organization_id: organization.id,
      platform: 'gitlab',
      integration_type: 'oauth',
      integration_status: 'active',
      repositories: [{ id: 101, name: 'one', full_name: 'group/one', private: true }],
      repositories_synced_at: new Date().toISOString(),
      metadata: { gitlab_instance_url: 'https://gitlab.example.com' },
    });
    await db.insert(agent_configs).values({
      owned_by_organization_id: organization.id,
      agent_type: 'code_review',
      platform: 'gitlab',
      config: {
        review_style: 'balanced',
        focus_areas: [],
        model_slug: 'test-model',
        custom_instructions: 'before',
        repository_selection_mode: 'selected',
        selected_repository_ids: [101],
      },
      is_enabled: false,
      created_by: owner.id,
    });
    mockEnrollSelectedGitLabProjects.mockRejectedValueOnce(new Error('enrollment unavailable'));
    const caller = await createCallerForUser(owner.id);

    try {
      const result = await caller.organizations.reviewAgent.patchReviewConfig({
        organizationId: organization.id,
        platform: 'gitlab',
        customInstructions: 'after',
        isEnabled: true,
      });

      expect(result).toEqual(
        expect.objectContaining({
          success: true,
          webhookSync: null,
          isEnabled: false,
          enableError: expect.objectContaining({
            code: 'INTERNAL_SERVER_ERROR',
            message: 'Code review could not finish enabling. Try again.',
          }),
          config: expect.objectContaining({
            isEnabled: false,
            customInstructions: 'after',
          }),
        })
      );
      const stored = await getAgentConfig(organization.id, 'code_review', 'gitlab');
      expect(stored?.is_enabled).toBe(false);
      expect(stored?.config).toEqual(expect.objectContaining({ custom_instructions: 'after' }));
      expect(await settingsChangeAuditLogs(organization.id)).toEqual([
        { message: 'Patched Review Agent configuration for gitlab (style: balanced)' },
      ]);
    } finally {
      mockEnrollSelectedGitLabProjects.mockReset();
    }
  });

  it('refuses unbounded fields and a delta that grows the selection past the cap', async () => {
    const { owner, organization } = await createFixtureOrganization();
    const caller = await createCallerForUser(owner.id);
    const patch = (field: object) =>
      caller.organizations.reviewAgent.patchReviewConfig({
        organizationId: organization.id,
        platform: 'github',
        ...field,
      });
    const ids = (count: number, from = 0) => Array.from({ length: count }, (_, i) => from + i);

    for (const field of [
      { focusAreas: Array.from({ length: 51 }, () => 'bugs') },
      { customInstructions: 'x'.repeat(50_001) },
      { modelSlug: 'x'.repeat(513) },
      { selectedRepositoryIds: ids(1001) },
      { councilEnabledRepositoryIds: ids(1001) },
      { selectedRepositoryIds: ['x'.repeat(101)] },
    ]) {
      await expect(patch(field)).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    }

    await patch({ selectedRepositoryIds: ids(900) });
    await expect(
      patch({ selectedRepositoryDelta: { add: ids(101, 900), remove: [] } })
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'At most 1000 repositories can be selected.',
    });
    await patch({ selectedRepositoryDelta: { add: ids(100, 900), remove: [] } });
  });

  it('saves an offered compute allocation and returns it on read', async () => {
    const { owner, organization } = await createFixtureOrganization();
    const caller = await createCallerForUser(owner.id);
    const capabilities = { enabled: true, options: [] };
    mockLoadSandboxCapabilities.mockResolvedValueOnce(capabilities);

    await caller.organizations.reviewAgent.patchReviewConfig({
      organizationId: organization.id,
      platform: 'github',
      sandboxAllocation: 'aws-ec2-4g',
    });

    expect(mockLoadSandboxCapabilities).toHaveBeenCalledWith(
      expect.anything(),
      organization.id,
      'github',
      'review'
    );
    expect(mockAssertReviewAllocationOffered).toHaveBeenCalledWith(capabilities, 'aws-ec2-4g');
    expect(
      await caller.organizations.reviewAgent.getReviewConfig({
        organizationId: organization.id,
        platform: 'github',
      })
    ).toMatchObject({ sandboxAllocation: 'aws-ec2-4g' });
    expect((await getAgentConfig(organization.id, 'code_review', 'github'))?.config).toMatchObject({
      sandbox_allocation: 'aws-ec2-4g',
    });
  });

  it('clears the compute allocation with null', async () => {
    const { owner, organization } = await createFixtureOrganization();
    const caller = await createCallerForUser(owner.id);
    await caller.organizations.reviewAgent.patchReviewConfig({
      organizationId: organization.id,
      platform: 'github',
      sandboxAllocation: 'aws-ec2-4g',
    });

    await caller.organizations.reviewAgent.patchReviewConfig({
      organizationId: organization.id,
      platform: 'github',
      sandboxAllocation: null,
    });

    expect((await getAgentConfig(organization.id, 'code_review', 'github'))?.config).toMatchObject({
      sandbox_allocation: null,
    });
    expect(
      await caller.organizations.reviewAgent.getReviewConfig({
        organizationId: organization.id,
        platform: 'github',
      })
    ).toMatchObject({ sandboxAllocation: null });
  });

  it('preserves the compute allocation on a full save', async () => {
    const { owner, organization } = await createFixtureOrganization();
    const caller = await createCallerForUser(owner.id);
    await caller.organizations.reviewAgent.patchReviewConfig({
      organizationId: organization.id,
      platform: 'github',
      sandboxAllocation: 'aws-ec2-8g',
    });

    await caller.organizations.reviewAgent.saveReviewConfig({
      organizationId: organization.id,
      platform: 'github',
      reviewStyle: 'balanced',
      focusAreas: [],
      modelSlug: 'anthropic/claude-sonnet-5',
      repositorySelectionMode: 'all',
      selectedRepositoryIds: [],
      disableReviewMd: true,
    });

    expect(
      await caller.organizations.reviewAgent.getReviewConfig({
        organizationId: organization.id,
        platform: 'github',
      })
    ).toMatchObject({ sandboxAllocation: 'aws-ec2-8g' });
  });

  it('refuses a compute allocation the live offers reject', async () => {
    const { owner, organization } = await createFixtureOrganization();
    const caller = await createCallerForUser(owner.id);
    mockLoadSandboxCapabilities.mockResolvedValueOnce({ enabled: true, options: [] });
    mockAssertReviewAllocationOffered.mockImplementationOnce(() => {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'This sandbox allocation is no longer offered',
      });
    });

    await expect(
      caller.organizations.reviewAgent.patchReviewConfig({
        organizationId: organization.id,
        platform: 'github',
        sandboxAllocation: 'aws-ec2-8g',
      })
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'This sandbox allocation is no longer offered',
    });
    expect(await getAgentConfig(organization.id, 'code_review', 'github')).toBeNull();
  });

  it('preserves council, councilEnabled, manuallyAddedRepositories, and overrides when the mobile-shaped patch omits them', async () => {
    const { owner, organization } = await createFixtureOrganization();
    await seedOrgGithubConfig(organization, owner);
    const caller = await createCallerForUser(owner.id);

    await caller.organizations.reviewAgent.patchReviewConfig({
      organizationId: organization.id,
      platform: 'github',
      // Only the mobile-shaped fields. Council / councilEnabled /
      // manuallyAddedRepositories / repositoryModelOverrides are absent
      // and must round-trip through the patch unchanged.
      reviewStyle: 'strict',
      focusAreas: ['security'],
      modelSlug: 'openai/gpt-5',
    });

    const stored = await getAgentConfig(organization.id, 'code_review', 'github');
    expect(stored?.config).toEqual(
      expect.objectContaining({
        review_style: 'strict',
        focus_areas: ['security'],
        model_slug: 'openai/gpt-5',
        council: expect.objectContaining({ enabled: true, aggregation_strategy: 'unanimous' }),
        council_enabled_repository_ids: [101, 202],
        manually_added_repositories: [
          { id: 9, name: 'manual', full_name: 'manual/repo', private: true },
        ],
        repository_model_overrides: [
          {
            repository_id: 101,
            repo_full_name: 'acme/api',
            model_slug: 'openai/gpt-5',
            thinking_effort: 'high',
          },
        ],
        // Feature flags preserved by `preserveCodeReviewFeatureSettings`:
        review_memory_enabled: true,
        review_analytics_enabled: true,
      })
    );
  });

  it('updates per-repository settings without changing the review scope', async () => {
    const { owner, organization } = await createFixtureOrganization();
    await seedOrgGithubConfig(organization, owner);
    const caller = await createCallerForUser(owner.id);

    await caller.organizations.reviewAgent.patchReviewConfig({
      organizationId: organization.id,
      platform: 'github',
      repositoryModelOverrides: [
        {
          repositoryId: 202,
          repoFullName: 'acme/web',
          modelSlug: 'openai/gpt-5',
          thinkingEffort: 'high',
        },
      ],
      repositoryExcludedBaseBranches: [
        { repositoryId: 202, repoFullName: 'acme/web', branches: ['release'] },
      ],
    });

    const stored = await getAgentConfig(organization.id, 'code_review', 'github');
    expect(stored?.config).toEqual(
      expect.objectContaining({
        repository_selection_mode: 'all',
        selected_repository_ids: [101, 202],
        manually_added_repositories: [
          { id: 9, name: 'manual', full_name: 'manual/repo', private: true },
        ],
        repository_model_overrides: [
          {
            repository_id: 202,
            repo_full_name: 'acme/web',
            model_slug: 'openai/gpt-5',
            thinking_effort: 'high',
          },
        ],
        repository_excluded_base_branches: [
          { repository_id: 202, repo_full_name: 'acme/web', branches: ['release'] },
        ],
        council_enabled_repository_ids: [101, 202],
      })
    );
  });

  it('keeps saved per-repository settings when the review scope changes', async () => {
    const { owner, organization } = await createFixtureOrganization();
    await seedOrgGithubConfig(organization, owner);
    const caller = await createCallerForUser(owner.id);

    await caller.organizations.reviewAgent.patchReviewConfig({
      organizationId: organization.id,
      platform: 'github',
      repositorySelectionMode: 'selected',
      selectedRepositoryIds: [101],
    });

    const stored = await getAgentConfig(organization.id, 'code_review', 'github');
    expect(stored?.config).toEqual(
      expect.objectContaining({
        repository_selection_mode: 'selected',
        selected_repository_ids: [101],
        repository_model_overrides: [
          {
            repository_id: 101,
            repo_full_name: 'acme/api',
            model_slug: 'openai/gpt-5',
            thinking_effort: 'high',
          },
        ],
        // The other repository left the review scope but its council opt-in
        // is preserved, so the setting applies again if it returns.
        council_enabled_repository_ids: [101, 202],
      })
    );
  });

  it('preserves council when the patch edits an unrelated field (entitlement gate NOT triggered)', async () => {
    // The fixture org is entitled, but the assertion here is behavioral:
    // an unrelated field edit (reviewStyle) must NOT re-evaluate the
    // entitlement gate. We verify by checking the gate would have failed
    // had it run against a NON-entitled org: if the helper decides to
    // re-trigger the gate on every patch, the assertion would either
    // silently pass (entitled) or, in a non-entitled setup, throw — so
    // this test also documents the omit-council preservation contract.
    const { owner, organization } = await createFixtureOrganization();
    await seedOrgGithubConfig(organization, owner);
    const caller = await createCallerForUser(owner.id);

    await caller.organizations.reviewAgent.patchReviewConfig({
      organizationId: organization.id,
      platform: 'github',
      reviewStyle: 'lenient',
    });

    const stored = await getAgentConfig(organization.id, 'code_review', 'github');
    expect(stored?.config).toEqual(
      expect.objectContaining({
        review_style: 'lenient',
        // Council preserved unchanged.
        council: expect.objectContaining({
          enabled: true,
          aggregation_strategy: 'unanimous',
          specialists: expect.arrayContaining([
            expect.objectContaining({ id: 'security' }),
            expect.objectContaining({ id: 'performance' }),
          ]),
        }),
        council_enabled_repository_ids: [101, 202],
      })
    );
  });

  it('writes a PATCH audit log identifying the patch action', async () => {
    const { owner, organization } = await createFixtureOrganization();
    await seedOrgGithubConfig(organization, owner);
    const caller = await createCallerForUser(owner.id);

    await caller.organizations.reviewAgent.patchReviewConfig({
      organizationId: organization.id,
      platform: 'github',
      reviewStyle: 'roast',
    });

    const logs = await settingsChangeAuditLogs(organization.id);
    expect(logs).toHaveLength(1);
    expect(logs[0]?.message).toMatch(/^Patched Review Agent configuration for github/);
    expect(logs[0]?.message).toContain('roast');
  });

  it('accepts every canonical review style and gate threshold', async () => {
    const { owner, organization } = await createFixtureOrganization();
    const caller = await createCallerForUser(owner.id);

    for (const reviewStyle of REVIEW_STYLES) {
      await caller.organizations.reviewAgent.patchReviewConfig({
        organizationId: organization.id,
        platform: 'github',
        reviewStyle,
      });
      expect(
        (await getAgentConfig(organization.id, 'code_review', 'github'))?.config
      ).toMatchObject({ review_style: reviewStyle });
    }

    for (const gateThreshold of GATE_THRESHOLDS) {
      await caller.organizations.reviewAgent.patchReviewConfig({
        organizationId: organization.id,
        platform: 'github',
        gateThreshold,
      });
      expect(
        (await getAgentConfig(organization.id, 'code_review', 'github'))?.config
      ).toMatchObject({ gate_threshold: gateThreshold });
    }
  });

  // P0-B-13b: real mobile→server contract guard. The mobile
  // useSaveReviewConfig hook now sends a partial org patch whose shape
  // is exactly { organizationId, platform, ...editedFields } — no
  // manuallyAddedRepositories, no council, no councilEnabledRepositoryIds,
  // no autoConfigureWebhooks. The server PATCH must field-merge those
  // absent keys from the stored config so mobile edits do not clobber
  // org-only state the mobile UI does not surface.
  it('preserves a config seeded with council + manuallyAddedRepositories + councilEnabledRepositoryIds when a mobile-shaped patch is applied', async () => {
    const { owner, organization } = await createFixtureOrganization();
    await seedOrgGithubConfig(organization, owner);
    const caller = await createCallerForUser(owner.id);

    // Mobile-shaped patch: ONLY the keys the mobile UI lets the user
    // edit. council, councilEnabledRepositoryIds, manuallyAddedRepositories,
    // and repositoryModelOverrides are ALL absent — the server must
    // preserve them.
    await caller.organizations.reviewAgent.patchReviewConfig({
      organizationId: organization.id,
      platform: 'github',
      reviewStyle: 'strict',
      focusAreas: ['security'],
    });

    const stored = await getAgentConfig(organization.id, 'code_review', 'github');

    // Patched fields applied.
    expect(stored?.config).toEqual(
      expect.objectContaining({
        review_style: 'strict',
        focus_areas: ['security'],
      })
    );
    // Stored fields NOT in the mobile-shaped patch must round-trip
    // unchanged. The org schema accepts council /
    // councilEnabledRepositoryIds / manuallyAddedRepositories, but mobile
    // never sends them — the field-merge must keep them as-is.
    expect(stored?.config).toEqual(
      expect.objectContaining({
        council: expect.objectContaining({
          enabled: true,
          aggregation_strategy: 'unanimous',
          specialists: expect.arrayContaining([
            expect.objectContaining({ id: 'security' }),
            expect.objectContaining({ id: 'performance' }),
          ]),
        }),
        council_enabled_repository_ids: [101, 202],
        manually_added_repositories: [
          { id: 9, name: 'manual', full_name: 'manual/repo', private: true },
        ],
        repository_model_overrides: [
          {
            repository_id: 101,
            repo_full_name: 'acme/api',
            model_slug: 'openai/gpt-5',
            thinking_effort: 'high',
          },
        ],
      })
    );
    // Other stored fields that the mobile client never read or sent must
    // also be preserved.
    expect(stored?.config).toEqual(
      expect.objectContaining({
        selected_repository_ids: [101, 202],
        repository_selection_mode: 'all',
        gate_threshold: 'off',
        disable_review_md: true,
        skip_bot_pull_requests: false,
      })
    );
  });

  // P2-GH-45c: delta repository save on the org surface. Mirrors the
  // personal contract: next = (stored ∪ add) \ remove, remove wins on
  // overlap, and a both-fields patch is rejected.
  async function seedOrgSelection(
    organization: { id: string },
    owner: { id: string },
    selectedRepositoryIds: Array<number | string>,
    platform: 'github' | 'gitlab' = 'github'
  ): Promise<void> {
    await db.insert(agent_configs).values({
      owned_by_organization_id: organization.id,
      agent_type: 'code_review',
      platform,
      config: {
        review_style: 'balanced',
        focus_areas: [],
        model_slug: 'test-model',
        repository_selection_mode: 'selected',
        selected_repository_ids: selectedRepositoryIds,
      },
      is_enabled: false,
      created_by: owner.id,
    });
  }

  it('applies a delta add to the stored org selection', async () => {
    const { owner, organization } = await createFixtureOrganization();
    await seedOrgSelection(organization, owner, [101, 202]);
    const caller = await createCallerForUser(owner.id);

    await caller.organizations.reviewAgent.patchReviewConfig({
      organizationId: organization.id,
      platform: 'github',
      selectedRepositoryDelta: { add: [303], remove: [] },
    });

    const stored = await getAgentConfig(organization.id, 'code_review', 'github');
    expect(stored?.config).toEqual(
      expect.objectContaining({ selected_repository_ids: [101, 202, 303] })
    );
  });

  it('lets remove win over add on an overlapping org delta', async () => {
    const { owner, organization } = await createFixtureOrganization();
    await seedOrgSelection(organization, owner, [101, 202]);
    const caller = await createCallerForUser(owner.id);

    await caller.organizations.reviewAgent.patchReviewConfig({
      organizationId: organization.id,
      platform: 'github',
      selectedRepositoryDelta: { add: [202, 303], remove: [202] },
    });

    const stored = await getAgentConfig(organization.id, 'code_review', 'github');
    expect(stored?.config).toEqual(
      expect.objectContaining({ selected_repository_ids: [101, 303] })
    );
  });

  it('applies a delta add to an empty stored org selection', async () => {
    const { owner, organization } = await createFixtureOrganization();
    await seedOrgSelection(organization, owner, []);
    const caller = await createCallerForUser(owner.id);

    await caller.organizations.reviewAgent.patchReviewConfig({
      organizationId: organization.id,
      platform: 'github',
      selectedRepositoryDelta: { add: [505], remove: [] },
    });

    const stored = await getAgentConfig(organization.id, 'code_review', 'github');
    expect(stored?.config).toEqual(expect.objectContaining({ selected_repository_ids: [505] }));
  });

  // The full save validates selection ids against the platform's id type; the
  // PATCH must too, or a GitHub/GitLab selection of string ids persists and the
  // automated trigger can never match a repository.
  it.each([
    ['github' as const, 'GitHub repository IDs must be numbers'],
    ['gitlab' as const, 'GitLab repository IDs must be numbers'],
  ])('rejects a %s full-array patch of string repository ids', async (platform, message) => {
    const { owner, organization } = await createFixtureOrganization();
    await seedOrgSelection(organization, owner, [101, 202], platform);
    const caller = await createCallerForUser(owner.id);

    await expect(
      caller.organizations.reviewAgent.patchReviewConfig({
        organizationId: organization.id,
        platform,
        selectedRepositoryIds: ['{repo-uuid}'],
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST', message });

    const stored = await getAgentConfig(organization.id, 'code_review', platform);
    expect(stored?.config).toEqual(
      expect.objectContaining({ selected_repository_ids: [101, 202] })
    );
  });

  it.each([
    ['github' as const, 'GitHub repository IDs must be numbers'],
    ['gitlab' as const, 'GitLab repository IDs must be numbers'],
  ])('rejects a %s delta patch of string repository ids', async (platform, message) => {
    const { owner, organization } = await createFixtureOrganization();
    await seedOrgSelection(organization, owner, [101], platform);
    const caller = await createCallerForUser(owner.id);

    await expect(
      caller.organizations.reviewAgent.patchReviewConfig({
        organizationId: organization.id,
        platform,
        selectedRepositoryDelta: { add: ['{repo-uuid}'], remove: [] },
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST', message });

    const stored = await getAgentConfig(organization.id, 'code_review', platform);
    expect(stored?.config).toEqual(expect.objectContaining({ selected_repository_ids: [101] }));
  });

  it('rejects an org patch carrying both selectedRepositoryIds and selectedRepositoryDelta', async () => {
    const { owner, organization } = await createFixtureOrganization();
    await seedOrgSelection(organization, owner, [101, 202]);
    const caller = await createCallerForUser(owner.id);

    await expect(
      caller.organizations.reviewAgent.patchReviewConfig({
        organizationId: organization.id,
        platform: 'github',
        selectedRepositoryIds: [101],
        selectedRepositoryDelta: { add: [303], remove: [] },
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

    const stored = await getAgentConfig(organization.id, 'code_review', 'github');
    expect(stored?.config).toEqual(
      expect.objectContaining({ selected_repository_ids: [101, 202] })
    );
  });

  // P2-GH-45c: the org webhook-sync delta path. A delta-only GitLab patch
  // must drive syncWebhooksForRepositories with the computed next array
  // ((stored ∪ add) \ remove) and the previous stored array.
  it('runs GitLab webhook sync with computed next/previous arrays on a delta-only patch', async () => {
    const { owner, organization } = await createFixtureOrganization();
    await db.insert(agent_configs).values({
      owned_by_organization_id: organization.id,
      agent_type: 'code_review',
      platform: 'gitlab',
      config: {
        review_style: 'balanced',
        focus_areas: [],
        model_slug: 'test-model',
        repository_selection_mode: 'selected',
        selected_repository_ids: [101, 202],
        review_memory_enabled: true,
        review_analytics_enabled: true,
      },
      is_enabled: false,
      created_by: owner.id,
    });
    await db.insert(platform_integrations).values({
      owned_by_organization_id: organization.id,
      platform: 'gitlab',
      integration_type: 'oauth',
      integration_status: 'active',
      repositories: [
        { id: 101, name: 'one', full_name: 'group/one', private: true },
        { id: 202, name: 'two', full_name: 'group/two', private: true },
        { id: 303, name: 'three', full_name: 'group/three', private: true },
      ],
      repositories_synced_at: new Date().toISOString(),
      metadata: {
        webhook_secret: 'webhook-secret',
        gitlab_instance_url: 'https://gitlab.example.com',
        configured_webhooks: {},
      },
    });
    mockGetValidGitLabToken.mockResolvedValue('gitlab-token');
    mockSyncWebhooksForRepositories.mockResolvedValue({
      result: { created: [], updated: [], deleted: [], errors: [] },
      updatedWebhooks: {},
    });
    const caller = await createCallerForUser(owner.id);

    await caller.organizations.reviewAgent.patchReviewConfig({
      organizationId: organization.id,
      platform: 'gitlab',
      selectedRepositoryDelta: { add: [303], remove: [101] },
    });

    expect(mockSyncWebhooksForRepositories).toHaveBeenCalledWith(
      'gitlab-token',
      { secret: 'webhook-secret', integrationId: expect.any(String) },
      [202, 303],
      [101, 202],
      {},
      'https://gitlab.example.com'
    );
  });

  it('rolls a GitLab patch back and fails retryably when deferred work-grant settlement fails', async () => {
    const { owner, organization } = await createFixtureOrganization();
    await db.insert(platform_integrations).values({
      owned_by_organization_id: organization.id,
      platform: 'gitlab',
      integration_type: 'oauth',
      integration_status: 'active',
      repositories: [
        { id: 101, name: 'one', full_name: 'group/one', private: true },
        { id: 202, name: 'two', full_name: 'group/two', private: true },
        { id: 303, name: 'three', full_name: 'group/three', private: true },
      ],
      repositories_synced_at: new Date().toISOString(),
      metadata: { gitlab_instance_url: 'https://gitlab.example.com' },
    });
    await db.insert(agent_configs).values({
      owned_by_organization_id: organization.id,
      agent_type: 'code_review',
      platform: 'gitlab',
      config: {
        review_style: 'balanced',
        focus_areas: [],
        model_slug: 'test-model',
        repository_selection_mode: 'selected',
        selected_repository_ids: [101, 202],
      },
      is_enabled: false,
      created_by: owner.id,
      // Malformed grant state makes the deferred settlement transaction fail when it
      // reconciles `runtime_state`; the patch must not report success over stale grants.
      runtime_state: {
        uts_work_grants: { [`review-installation:${crypto.randomUUID()}`]: 'not-a-uuid' },
      },
    });
    const before = await getAgentConfig(organization.id, 'code_review', 'gitlab');
    const caller = await createCallerForUser(owner.id);

    await expect(
      caller.organizations.reviewAgent.patchReviewConfig({
        organizationId: organization.id,
        platform: 'gitlab',
        selectedRepositoryDelta: { add: [303], remove: [101] },
      })
    ).rejects.toMatchObject({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Code review settings could not finish applying. Try saving again.',
    });

    const stored = await getAgentConfig(organization.id, 'code_review', 'gitlab');
    expect(stored?.config).toEqual(before?.config);
    expect(stored?.config_revision).toBe(before?.config_revision);
  });

  it('keeps the previous reviewer grant active when GitLab enrolment fails', async () => {
    const { owner, organization } = await createFixtureOrganization();
    await db.insert(platform_integrations).values({
      owned_by_organization_id: organization.id,
      platform: 'gitlab',
      integration_type: 'oauth',
      integration_status: 'active',
      repositories: [
        { id: 101, name: 'one', full_name: 'group/one', private: true },
        { id: 202, name: 'two', full_name: 'group/two', private: true },
        { id: 303, name: 'three', full_name: 'group/three', private: true },
      ],
      repositories_synced_at: new Date().toISOString(),
      metadata: { gitlab_instance_url: 'https://gitlab.example.com' },
    });
    const grantId = crypto.randomUUID();
    const target = `review-installation:${crypto.randomUUID()}`;
    const runtimeState = {
      uts_work_grants: { [target]: grantId },
      uts_work_grant_integrations: { [target]: crypto.randomUUID() },
      uts_work_grant_authorizers: { [target]: owner.id },
    };
    await db.insert(agent_configs).values({
      owned_by_organization_id: organization.id,
      agent_type: 'code_review',
      platform: 'gitlab',
      config: {
        review_style: 'balanced',
        focus_areas: [],
        model_slug: 'test-model',
        repository_selection_mode: 'selected',
        selected_repository_ids: [101, 202],
      },
      is_enabled: false,
      created_by: owner.id,
      runtime_state: runtimeState,
    });
    const before = await getAgentConfig(organization.id, 'code_review', 'gitlab');
    mockEnrollSelectedGitLabProjects.mockRejectedValueOnce(
      new TRPCError({
        code: 'CONFLICT',
        message: 'GitLab authorization changed. Reload the integration and try again.',
      })
    );
    const caller = await createCallerForUser(owner.id);

    await expect(
      caller.organizations.reviewAgent.patchReviewConfig({
        organizationId: organization.id,
        platform: 'gitlab',
        selectedRepositoryDelta: { add: [303], remove: [101] },
      })
    ).rejects.toMatchObject({ code: 'CONFLICT' });

    const stored = await getAgentConfig(organization.id, 'code_review', 'gitlab');
    expect(stored?.config).toEqual(before?.config);
    expect(stored?.config_revision).toBe(before?.config_revision);
    // The settlement runs inside enrolment's binding transaction, so a failed enrolment
    // staged no grant swap and inserted no outbox retirement: the previous grant stays active.
    expect(stored?.runtime_state).toEqual(runtimeState);
    expect(
      await db
        .select()
        .from(work_grant_root_retirements)
        .where(eq(work_grant_root_retirements.grant_id, grantId))
    ).toEqual([]);
  });

  it('commits the reviewer grant swap inside the enrolment transaction and stages the old grant retirement', async () => {
    const { owner, organization } = await createFixtureOrganization();
    await db.insert(platform_integrations).values({
      owned_by_organization_id: organization.id,
      platform: 'gitlab',
      integration_type: 'oauth',
      integration_status: 'active',
      repositories: [
        { id: 101, name: 'one', full_name: 'group/one', private: true },
        { id: 202, name: 'two', full_name: 'group/two', private: true },
        { id: 303, name: 'three', full_name: 'group/three', private: true },
      ],
      repositories_synced_at: new Date().toISOString(),
      metadata: { gitlab_instance_url: 'https://gitlab.example.com' },
    });
    const grantId = crypto.randomUUID();
    const target = `review-installation:${crypto.randomUUID()}`;
    await db.insert(agent_configs).values({
      owned_by_organization_id: organization.id,
      agent_type: 'code_review',
      platform: 'gitlab',
      config: {
        review_style: 'balanced',
        focus_areas: [],
        model_slug: 'test-model',
        repository_selection_mode: 'selected',
        selected_repository_ids: [101, 202],
      },
      is_enabled: false,
      created_by: owner.id,
      runtime_state: {
        uts_work_grants: { [target]: grantId },
        uts_work_grant_integrations: { [target]: crypto.randomUUID() },
        uts_work_grant_authorizers: { [target]: owner.id },
      },
    });
    mockEnrollSelectedGitLabProjects.mockImplementationOnce(async (...args: unknown[]) => {
      const onCommitInTx = args[2];
      if (typeof onCommitInTx !== 'function') throw new Error('missing commit callback');
      await db.transaction(async tx => {
        expect(await onCommitInTx(tx)).toBe(true);
      });
    });
    const caller = await createCallerForUser(owner.id);

    await caller.organizations.reviewAgent.patchReviewConfig({
      organizationId: organization.id,
      platform: 'gitlab',
      selectedRepositoryDelta: { add: [303], remove: [101] },
    });

    const stored = await getAgentConfig(organization.id, 'code_review', 'gitlab');
    expect(stored?.config).toEqual(
      expect.objectContaining({ selected_repository_ids: [202, 303] })
    );
    expect(stored?.runtime_state?.uts_work_grants).toEqual({});
    const retirements = await db
      .select()
      .from(work_grant_root_retirements)
      .where(eq(work_grant_root_retirements.grant_id, grantId));
    expect(retirements).toHaveLength(1);
    await db
      .delete(work_grant_root_retirements)
      .where(eq(work_grant_root_retirements.grant_id, grantId));
  });

  it('refuses a GitLab patch superseded by a newer save without rolling the newer save back', async () => {
    const { owner, organization } = await createFixtureOrganization();
    await db.insert(platform_integrations).values({
      owned_by_organization_id: organization.id,
      platform: 'gitlab',
      integration_type: 'oauth',
      integration_status: 'active',
      repositories: [
        { id: 101, name: 'one', full_name: 'group/one', private: true },
        { id: 202, name: 'two', full_name: 'group/two', private: true },
        { id: 303, name: 'three', full_name: 'group/three', private: true },
      ],
      repositories_synced_at: new Date().toISOString(),
      metadata: { gitlab_instance_url: 'https://gitlab.example.com' },
    });
    await db.insert(agent_configs).values({
      owned_by_organization_id: organization.id,
      agent_type: 'code_review',
      platform: 'gitlab',
      config: {
        review_style: 'balanced',
        focus_areas: [],
        model_slug: 'test-model',
        repository_selection_mode: 'selected',
        selected_repository_ids: [101, 202],
      },
      is_enabled: false,
      created_by: owner.id,
    });
    const newerConfig = {
      review_style: 'balanced',
      focus_areas: [],
      model_slug: 'test-model',
      repository_selection_mode: 'selected',
      selected_repository_ids: [555],
    };
    mockEnrollSelectedGitLabProjects.mockImplementationOnce(async () => {
      await db
        .update(agent_configs)
        .set({ config: newerConfig, config_revision: 99 })
        .where(
          and(
            eq(agent_configs.owned_by_organization_id, organization.id),
            eq(agent_configs.platform, 'gitlab')
          )
        );
    });
    const caller = await createCallerForUser(owner.id);

    await expect(
      caller.organizations.reviewAgent.patchReviewConfig({
        organizationId: organization.id,
        platform: 'gitlab',
        selectedRepositoryDelta: { add: [303], remove: [101] },
      })
    ).rejects.toMatchObject({
      code: 'CONFLICT',
      message: 'Code review settings were changed by a newer save. Reload and try again.',
    });

    const stored = await getAgentConfig(organization.id, 'code_review', 'gitlab');
    expect(stored?.config).toEqual(newerConfig);
    expect(stored?.config_revision).toBe(99);
  });

  // A webhook sync can fail after the selection is already stored. The form
  // retries by re-sending the stored selection unchanged, so a patch that
  // repeats the stored ids must still run the sync and report its errors.
  it('re-runs GitLab webhook sync for a patch that repeats the stored selection', async () => {
    const { owner, organization } = await createFixtureOrganization();
    await db.insert(agent_configs).values({
      owned_by_organization_id: organization.id,
      agent_type: 'code_review',
      platform: 'gitlab',
      config: {
        review_style: 'balanced',
        focus_areas: [],
        model_slug: 'test-model',
        repository_selection_mode: 'selected',
        selected_repository_ids: [101, 202],
        review_memory_enabled: true,
        review_analytics_enabled: true,
      },
      is_enabled: false,
      created_by: owner.id,
    });
    await db.insert(platform_integrations).values({
      owned_by_organization_id: organization.id,
      platform: 'gitlab',
      integration_type: 'oauth',
      integration_status: 'active',
      repositories: [
        { id: 101, name: 'one', full_name: 'group/one', private: true },
        { id: 202, name: 'two', full_name: 'group/two', private: true },
      ],
      repositories_synced_at: new Date().toISOString(),
      metadata: {
        webhook_secret: 'webhook-secret',
        gitlab_instance_url: 'https://gitlab.example.com',
        configured_webhooks: {},
      },
    });
    mockGetValidGitLabToken.mockResolvedValue('gitlab-token');
    mockSyncWebhooksForRepositories.mockResolvedValue({
      result: {
        created: [],
        updated: [],
        deleted: [],
        errors: [{ projectId: 202, error: 'Permission denied', operation: 'create' }],
      },
      updatedWebhooks: {},
    });
    const caller = await createCallerForUser(owner.id);

    const result = await caller.organizations.reviewAgent.patchReviewConfig({
      organizationId: organization.id,
      platform: 'gitlab',
      selectedRepositoryIds: [101, 202],
      autoConfigureWebhooks: true,
    });

    expect(mockSyncWebhooksForRepositories).toHaveBeenCalledWith(
      'gitlab-token',
      { secret: 'webhook-secret', integrationId: expect.any(String) },
      [101, 202],
      [101, 202],
      {},
      'https://gitlab.example.com'
    );
    expect(result.webhookSync?.errors).toEqual([
      { projectId: 202, error: 'Permission denied', operation: 'create' },
    ]);
  });

  it('sets up GitLab webhooks from the stored selection and leaves the config unchanged', async () => {
    const { owner, organization } = await createFixtureOrganization();
    await db.insert(agent_configs).values({
      owned_by_organization_id: organization.id,
      agent_type: 'code_review',
      platform: 'gitlab',
      config: {
        review_style: 'balanced',
        focus_areas: [],
        model_slug: 'test-model',
        repository_selection_mode: 'selected',
        selected_repository_ids: [101, 202],
      },
      is_enabled: false,
      created_by: owner.id,
    });
    await db.insert(platform_integrations).values({
      owned_by_organization_id: organization.id,
      platform: 'gitlab',
      integration_type: 'oauth',
      integration_status: 'active',
      repositories: [
        { id: 101, name: 'one', full_name: 'group/one', private: true },
        { id: 202, name: 'two', full_name: 'group/two', private: true },
      ],
      repositories_synced_at: new Date().toISOString(),
      metadata: {
        webhook_secret: 'webhook-secret',
        gitlab_instance_url: 'https://gitlab.example.com',
        configured_webhooks: {},
      },
    });
    mockGetValidGitLabToken.mockResolvedValue('gitlab-token');
    mockSyncWebhooksForRepositories.mockResolvedValue({
      result: {
        created: [{ projectId: 101, hookId: 1 }],
        updated: [],
        deleted: [],
        errors: [],
      },
      updatedWebhooks: { 101: { hook_id: 1, created_at: '2026-01-01T00:00:00.000Z' } },
    });
    const before = await getAgentConfig(organization.id, 'code_review', 'gitlab');
    const caller = await createCallerForUser(owner.id);

    const result = await caller.organizations.reviewAgent.reconcileGitLabWebhooks({
      organizationId: organization.id,
    });

    expect(mockSyncWebhooksForRepositories).toHaveBeenCalledWith(
      'gitlab-token',
      { secret: 'webhook-secret', integrationId: expect.any(String) },
      [101, 202],
      [101, 202],
      {},
      'https://gitlab.example.com'
    );
    expect(result.webhookSync).toEqual({ created: 1, updated: 0, deleted: 0, errors: [] });
    const after = await getAgentConfig(organization.id, 'code_review', 'gitlab');
    expect(after?.config).toEqual(before?.config);
  });

  it('reconciles the newer stored selection after another save changed it', async () => {
    const { owner, organization } = await createFixtureOrganization();
    await db.insert(agent_configs).values({
      owned_by_organization_id: organization.id,
      agent_type: 'code_review',
      platform: 'gitlab',
      config: {
        review_style: 'balanced',
        focus_areas: [],
        model_slug: 'test-model',
        repository_selection_mode: 'selected',
        selected_repository_ids: [101],
      },
      is_enabled: false,
      created_by: owner.id,
    });
    // A newer save from another page replaces the stored scope.
    await db
      .update(agent_configs)
      .set({
        config: {
          review_style: 'balanced',
          focus_areas: [],
          model_slug: 'test-model',
          repository_selection_mode: 'selected',
          selected_repository_ids: [202],
        },
      })
      .where(
        and(
          eq(agent_configs.owned_by_organization_id, organization.id),
          eq(agent_configs.agent_type, 'code_review'),
          eq(agent_configs.platform, 'gitlab')
        )
      );
    await db.insert(platform_integrations).values({
      owned_by_organization_id: organization.id,
      platform: 'gitlab',
      integration_type: 'oauth',
      integration_status: 'active',
      repositories: [{ id: 202, name: 'two', full_name: 'group/two', private: true }],
      repositories_synced_at: new Date().toISOString(),
      metadata: {
        webhook_secret: 'webhook-secret',
        gitlab_instance_url: 'https://gitlab.example.com',
        configured_webhooks: {},
      },
    });
    mockGetValidGitLabToken.mockResolvedValue('gitlab-token');
    mockSyncWebhooksForRepositories.mockResolvedValue({
      result: { created: [], updated: [], deleted: [], errors: [] },
      updatedWebhooks: {},
    });
    const caller = await createCallerForUser(owner.id);

    await caller.organizations.reviewAgent.reconcileGitLabWebhooks({
      organizationId: organization.id,
    });

    expect(mockSyncWebhooksForRepositories).toHaveBeenCalledWith(
      'gitlab-token',
      { secret: 'webhook-secret', integrationId: expect.any(String) },
      [202],
      [202],
      {},
      'https://gitlab.example.com'
    );
  });

  it('sets up from a legacy GitLab row stored as all without rewriting it', async () => {
    const { owner, organization } = await createFixtureOrganization();
    await db.insert(agent_configs).values({
      owned_by_organization_id: organization.id,
      agent_type: 'code_review',
      platform: 'gitlab',
      config: {
        review_style: 'balanced',
        focus_areas: [],
        model_slug: 'test-model',
        repository_selection_mode: 'all',
        selected_repository_ids: [101],
      },
      is_enabled: false,
      created_by: owner.id,
    });
    await db.insert(platform_integrations).values({
      owned_by_organization_id: organization.id,
      platform: 'gitlab',
      integration_type: 'oauth',
      integration_status: 'active',
      repositories: [{ id: 101, name: 'one', full_name: 'group/one', private: true }],
      repositories_synced_at: new Date().toISOString(),
      metadata: {
        webhook_secret: 'webhook-secret',
        gitlab_instance_url: 'https://gitlab.example.com',
        configured_webhooks: {},
      },
    });
    mockGetValidGitLabToken.mockResolvedValue('gitlab-token');
    mockSyncWebhooksForRepositories.mockResolvedValue({
      result: { created: [], updated: [], deleted: [], errors: [] },
      updatedWebhooks: {},
    });
    const before = await getAgentConfig(organization.id, 'code_review', 'gitlab');
    const caller = await createCallerForUser(owner.id);

    const result = await caller.organizations.reviewAgent.reconcileGitLabWebhooks({
      organizationId: organization.id,
    });

    // GitLab reads clamp a legacy `all` row to `selected`.
    expect(mockSyncWebhooksForRepositories).toHaveBeenCalledWith(
      'gitlab-token',
      { secret: 'webhook-secret', integrationId: expect.any(String) },
      [101],
      [101],
      {},
      'https://gitlab.example.com'
    );
    expect(result.webhookSync).toEqual({ created: 0, updated: 0, deleted: 0, errors: [] });
    const after = await getAgentConfig(organization.id, 'code_review', 'gitlab');
    expect(after?.config).toEqual(before?.config);
  });

  it('removes tracked hooks when the saved scope is empty', async () => {
    const { owner, organization } = await createFixtureOrganization();
    await db.insert(agent_configs).values({
      owned_by_organization_id: organization.id,
      agent_type: 'code_review',
      platform: 'gitlab',
      config: {
        review_style: 'balanced',
        focus_areas: [],
        model_slug: 'test-model',
        repository_selection_mode: 'selected',
        selected_repository_ids: [],
      },
      is_enabled: false,
      created_by: owner.id,
    });
    await db.insert(platform_integrations).values({
      owned_by_organization_id: organization.id,
      platform: 'gitlab',
      integration_type: 'oauth',
      integration_status: 'active',
      metadata: {
        webhook_secret: 'webhook-secret',
        gitlab_instance_url: 'https://gitlab.example.com',
        configured_webhooks: {
          '101': { hook_id: 7, created_at: '2026-01-01T00:00:00.000Z' },
        },
      },
    });
    mockGetValidGitLabToken.mockResolvedValue('gitlab-token');
    mockSyncWebhooksForRepositories.mockResolvedValue({
      result: {
        created: [],
        updated: [],
        deleted: [{ projectId: 101, hookId: 7 }],
        errors: [],
      },
      updatedWebhooks: {},
    });
    const caller = await createCallerForUser(owner.id);

    const result = await caller.organizations.reviewAgent.reconcileGitLabWebhooks({
      organizationId: organization.id,
    });

    expect(mockSyncWebhooksForRepositories).toHaveBeenCalledWith(
      'gitlab-token',
      { secret: 'webhook-secret', integrationId: expect.any(String) },
      [],
      [],
      { '101': { hook_id: 7, created_at: '2026-01-01T00:00:00.000Z' } },
      'https://gitlab.example.com'
    );
    expect(result.webhookSync).toEqual({ created: 0, updated: 0, deleted: 1, errors: [] });
  });

  afterAll(async () => {
    for (const organizationId of createdOrganizationIds) {
      await db
        .delete(platform_integrations)
        .where(eq(platform_integrations.owned_by_organization_id, organizationId));
    }
    if (createdInstallationIds.length) {
      await db
        .delete(github_app_installations)
        .where(inArray(github_app_installations.id, [...createdInstallationIds]));
      createdInstallationIds.length = 0;
    }
  });
});

describe('organization review agent router: patchReviewConfig Bitbucket validation', () => {
  const REPO_A = '11111111-1111-4111-8111-111111111111';
  const REPO_B = '22222222-2222-4222-9222-222222222222';
  const UNKNOWN_REPO = '99999999-9999-4999-a999-999999999999';

  function bitbucketReadiness(
    overrides: {
      repositoryCache?: {
        status: 'available' | 'uninitialized' | 'temporarily_unavailable';
        repositories: Array<{ id: string; fullName: string }>;
        syncedAt: string | null;
      };
    } = {}
  ) {
    return {
      connected: true,
      ready: true,
      integrationId: 'integration-id',
      workspace: {
        uuid: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
        slug: 'acme',
        displayName: 'Acme Workspace',
      },
      missingRequiredScopes: [],
      repositoryCache: {
        status: 'available' as const,
        repositories: [
          { id: REPO_A, fullName: 'acme/api' },
          { id: REPO_B, fullName: 'acme/web' },
        ],
        syncedAt: '2026-06-24T08:00:00.000Z',
        ...overrides.repositoryCache,
      },
    };
  }

  async function seedOrgBitbucketConfig(
    organization: { id: string },
    owner: { id: string },
    selectedRepositoryIds: Array<string | number>
  ): Promise<void> {
    await db.insert(agent_configs).values({
      owned_by_organization_id: organization.id,
      agent_type: 'code_review',
      platform: 'bitbucket',
      config: {
        review_style: 'balanced',
        focus_areas: [],
        model_slug: 'test-model',
        repository_selection_mode: 'selected',
        selected_repository_ids: selectedRepositoryIds,
        gate_threshold: 'off',
        disable_review_md: true,
        manually_added_repositories: [],
        council: null,
        council_enabled_repository_ids: [],
      },
      is_enabled: false,
      created_by: owner.id,
    });
  }

  afterAll(async () => {
    for (const organizationId of createdOrganizationIds) {
      await db
        .delete(agent_configs)
        .where(eq(agent_configs.owned_by_organization_id, organizationId));
      await db.delete(organizations).where(eq(organizations.id, organizationId));
    }
  });

  it('rejects a Bitbucket delta add with a repository UUID missing from the cache', async () => {
    const { owner, organization } = await createFixtureOrganization();
    await seedOrgBitbucketConfig(organization, owner, [REPO_A]);
    mockGetBitbucketCodeReviewerReadiness.mockResolvedValue(bitbucketReadiness());
    const caller = await createCallerForUser(owner.id);

    await expect(
      caller.organizations.reviewAgent.patchReviewConfig({
        organizationId: organization.id,
        platform: 'bitbucket',
        selectedRepositoryDelta: {
          add: [UNKNOWN_REPO],
          remove: [],
        },
      })
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message:
        'Every selected Bitbucket repository must exactly match the current repository cache',
    });

    const stored = await getAgentConfig(organization.id, 'code_review', 'bitbucket');
    expect(stored?.config).toEqual(expect.objectContaining({ selected_repository_ids: [REPO_A] }));
  });

  it('rejects a Bitbucket delta that removes the last selected repository', async () => {
    const { owner, organization } = await createFixtureOrganization();
    await seedOrgBitbucketConfig(organization, owner, [REPO_A]);
    mockGetBitbucketCodeReviewerReadiness.mockResolvedValue(bitbucketReadiness());
    const caller = await createCallerForUser(owner.id);

    await expect(
      caller.organizations.reviewAgent.patchReviewConfig({
        organizationId: organization.id,
        platform: 'bitbucket',
        selectedRepositoryDelta: { add: [], remove: [REPO_A] },
      })
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'Select at least one cached Bitbucket repository',
    });

    const stored = await getAgentConfig(organization.id, 'code_review', 'bitbucket');
    expect(stored?.config).toEqual(expect.objectContaining({ selected_repository_ids: [REPO_A] }));
  });

  it('rejects duplicate Bitbucket repository IDs in a full-array patch', async () => {
    const { owner, organization } = await createFixtureOrganization();
    await seedOrgBitbucketConfig(organization, owner, [REPO_A]);
    mockGetBitbucketCodeReviewerReadiness.mockResolvedValue(bitbucketReadiness());
    const caller = await createCallerForUser(owner.id);

    await expect(
      caller.organizations.reviewAgent.patchReviewConfig({
        organizationId: organization.id,
        platform: 'bitbucket',
        selectedRepositoryIds: [REPO_A, REPO_A],
      })
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'Bitbucket repository selections must be unique',
    });

    const stored = await getAgentConfig(organization.id, 'code_review', 'bitbucket');
    expect(stored?.config).toEqual(expect.objectContaining({ selected_repository_ids: [REPO_A] }));
  });

  it('rejects a combined enable when Bitbucket readiness checks fail before writing', async () => {
    const { owner, organization } = await createFixtureOrganization();
    await seedOrgBitbucketConfig(organization, owner, [REPO_A]);
    const before = await getAgentConfig(organization.id, 'code_review', 'bitbucket');
    mockGetBitbucketCodeReviewerReadiness.mockResolvedValue({
      ...bitbucketReadiness(),
      missingRequiredScopes: ['webhook'],
    });
    const caller = await createCallerForUser(owner.id);

    await expect(
      caller.organizations.reviewAgent.patchReviewConfig({
        organizationId: organization.id,
        platform: 'bitbucket',
        customInstructions: 'after',
        isEnabled: true,
      })
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'Replace the Bitbucket Workspace Access Token with one that includes: webhook',
    });

    const stored = await getAgentConfig(organization.id, 'code_review', 'bitbucket');
    expect(stored?.is_enabled).toBe(false);
    expect(stored?.config).toEqual(before?.config);
  });

  it('rejects a combined enable with a preserved invalid Bitbucket selection before writing', async () => {
    const { owner, organization } = await createFixtureOrganization();
    await seedOrgBitbucketConfig(organization, owner, [REPO_A, 999999]);
    const before = await getAgentConfig(organization.id, 'code_review', 'bitbucket');
    mockGetBitbucketCodeReviewerReadiness.mockResolvedValue(bitbucketReadiness());
    const caller = await createCallerForUser(owner.id);

    await expect(
      caller.organizations.reviewAgent.patchReviewConfig({
        organizationId: organization.id,
        platform: 'bitbucket',
        customInstructions: 'after',
        isEnabled: true,
      })
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'Select at least one cached Bitbucket repository',
    });

    const stored = await getAgentConfig(organization.id, 'code_review', 'bitbucket');
    expect(stored?.is_enabled).toBe(false);
    expect(stored?.config).toEqual(before?.config);
  });

  it('rejects a Bitbucket delta when the repository cache is unavailable', async () => {
    const { owner, organization } = await createFixtureOrganization();
    await seedOrgBitbucketConfig(organization, owner, [REPO_A]);
    mockGetBitbucketCodeReviewerReadiness.mockResolvedValue(
      bitbucketReadiness({
        repositoryCache: {
          status: 'temporarily_unavailable',
          repositories: [],
          syncedAt: null,
        },
      })
    );
    const caller = await createCallerForUser(owner.id);

    await expect(
      caller.organizations.reviewAgent.patchReviewConfig({
        organizationId: organization.id,
        platform: 'bitbucket',
        selectedRepositoryDelta: { add: [REPO_B], remove: [] },
      })
    ).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
      message: 'Refresh the Bitbucket repository cache before configuring Code Reviewer',
    });

    const stored = await getAgentConfig(organization.id, 'code_review', 'bitbucket');
    expect(stored?.config).toEqual(expect.objectContaining({ selected_repository_ids: [REPO_A] }));
  });
});

describe('organization review agent router: skip bot pull requests', () => {
  afterAll(async () => {
    for (const organizationId of createdOrganizationIds) {
      await db
        .delete(organization_audit_logs)
        .where(eq(organization_audit_logs.organization_id, organizationId));
      await db
        .delete(agent_configs)
        .where(eq(agent_configs.owned_by_organization_id, organizationId));
      await db.delete(organizations).where(eq(organizations.id, organizationId));
    }
  });

  it('defaults skipBotPullRequests to true and round-trips an explicit false', async () => {
    const { owner, organization } = await createFixtureOrganization();
    const caller = await createCallerForUser(owner.id);

    // Default (no config saved) is to skip bot PRs.
    const defaults = await caller.organizations.reviewAgent.getReviewConfig({
      organizationId: organization.id,
      platform: 'github',
    });
    expect(defaults.skipBotPullRequests).toBe(true);

    // Saving false persists and reloads as false.
    await caller.organizations.reviewAgent.saveReviewConfig({
      organizationId: organization.id,
      platform: 'github',
      reviewStyle: 'balanced',
      focusAreas: [],
      modelSlug: 'anthropic/claude-sonnet-5',
      skipBotPullRequests: false,
    });
    const cfg = await caller.organizations.reviewAgent.getReviewConfig({
      organizationId: organization.id,
      platform: 'github',
    });
    expect(cfg.skipBotPullRequests).toBe(false);
  });

  it('persists skipBotPullRequests from a patch and keeps the stored value when a patch omits it', async () => {
    const { owner, organization } = await createFixtureOrganization();
    const caller = await createCallerForUser(owner.id);

    await caller.organizations.reviewAgent.saveReviewConfig({
      organizationId: organization.id,
      platform: 'github',
      reviewStyle: 'balanced',
      focusAreas: [],
      modelSlug: 'anthropic/claude-sonnet-5',
      skipBotPullRequests: true,
    });

    // The mobile overview's toggle sends only this field.
    await caller.organizations.reviewAgent.patchReviewConfig({
      organizationId: organization.id,
      platform: 'github',
      skipBotPullRequests: false,
    });
    expect(
      (
        await caller.organizations.reviewAgent.getReviewConfig({
          organizationId: organization.id,
          platform: 'github',
        })
      ).skipBotPullRequests
    ).toBe(false);

    // A patch that does not carry it must not reset it to the default.
    await caller.organizations.reviewAgent.patchReviewConfig({
      organizationId: organization.id,
      platform: 'github',
      reviewStyle: 'strict',
    });
    const stored = await getAgentConfig(organization.id, 'code_review', 'github');
    expect(stored?.config).toEqual(
      expect.objectContaining({
        review_style: 'strict',
        skip_bot_pull_requests: false,
      })
    );
  });

  it('clamps GitLab capability settings when reading a stored organization config', async () => {
    const { owner, organization } = await createFixtureOrganization();
    await db.insert(agent_configs).values({
      owned_by_organization_id: organization.id,
      agent_type: 'code_review',
      platform: 'gitlab',
      is_enabled: false,
      created_by: owner.id,
      config: {
        review_style: 'balanced',
        focus_areas: [],
        model_slug: 'test-model',
        repository_selection_mode: 'all',
        selected_repository_ids: [101],
        skip_bot_pull_requests: false,
      },
    });
    const caller = await createCallerForUser(owner.id);

    const returned = await caller.organizations.reviewAgent.getReviewConfig({
      organizationId: organization.id,
      platform: 'gitlab',
    });
    expect(returned.repositorySelectionMode).toBe('selected');
    expect(returned.skipBotPullRequests).toBe(true);
  });
});

describe('organization review agent router: getGitHubStatus connection rule', () => {
  afterAll(async () => {
    for (const organizationId of createdOrganizationIds) {
      await db
        .delete(organization_audit_logs)
        .where(eq(organization_audit_logs.organization_id, organizationId));
      await db
        .delete(agent_configs)
        .where(eq(agent_configs.owned_by_organization_id, organizationId));
      await db.delete(organizations).where(eq(organizations.id, organizationId));
    }
  });

  async function seedOrgGitHubIntegration(
    organizationId: string,
    overrides: Partial<typeof platform_integrations.$inferInsert> = {}
  ) {
    const [row] = await db
      .insert(platform_integrations)
      .values({
        owned_by_organization_id: organizationId,
        platform: 'github',
        integration_type: 'app',
        platform_installation_id: `inst-${crypto.randomUUID()}`,
        github_app_type: 'standard',
        github_connection_role: 'workflow',
        integration_status: 'active',
        repository_access: 'all',
        platform_account_login: 'octo-org',
        installed_at: '2026-01-01T00:00:00Z',
        ...overrides,
      })
      .returning();
    return row;
  }

  it('reports the healthy active workflow installation as connected', async () => {
    const { owner, organization } = await createFixtureOrganization();
    await seedOrgGitHubIntegration(organization.id);

    const caller = await createCallerForUser(owner.id);
    const status = await caller.organizations.reviewAgent.getGitHubStatus({
      organizationId: organization.id,
    });

    expect(status).toEqual({
      connected: true,
      integration: {
        accountLogin: 'octo-org',
        repositorySelection: 'all',
        installedAt: '2026-01-01 00:00:00+00',
      },
    });
  });

  it('reports a suspended installation as not connected', async () => {
    const { owner, organization } = await createFixtureOrganization();
    await seedOrgGitHubIntegration(organization.id, {
      integration_status: 'suspended',
      suspended_at: '2026-02-01T00:00:00Z',
    });

    const caller = await createCallerForUser(owner.id);
    const status = await caller.organizations.reviewAgent.getGitHubStatus({
      organizationId: organization.id,
    });

    expect(status).toEqual({ connected: false, integration: null });
  });

  it('reports a locally disconnected installation as not connected', async () => {
    const { owner, organization } = await createFixtureOrganization();
    await seedOrgGitHubIntegration(organization.id, {
      github_disconnected_at: '2026-02-01T00:00:00Z',
    });

    const caller = await createCallerForUser(owner.id);
    const status = await caller.organizations.reviewAgent.getGitHubStatus({
      organizationId: organization.id,
    });

    expect(status).toEqual({ connected: false, integration: null });
  });
});

describe('organization review agent router: repository_selection_mode', () => {
  afterAll(async () => {
    for (const organizationId of createdOrganizationIds) {
      await db
        .delete(organization_audit_logs)
        .where(eq(organization_audit_logs.organization_id, organizationId));
      await db
        .delete(agent_configs)
        .where(eq(agent_configs.owned_by_organization_id, organizationId));
      await db.delete(organizations).where(eq(organizations.id, organizationId));
    }
  });

  it('forces GitLab repository_selection_mode to selected on a full save with the mode "all"', async () => {
    const { owner, organization } = await createFixtureOrganization();
    await db.insert(platform_integrations).values({
      owned_by_organization_id: organization.id,
      platform: 'gitlab',
      integration_type: 'oauth',
      integration_status: 'active',
      repositories: [{ id: 303, name: 'three', full_name: 'group/three', private: true }],
      repositories_synced_at: new Date().toISOString(),
      metadata: { gitlab_instance_url: 'https://gitlab.example.com' },
    });
    const caller = await createCallerForUser(owner.id);

    await caller.organizations.reviewAgent.saveReviewConfig({
      organizationId: organization.id,
      platform: 'gitlab',
      reviewStyle: 'balanced',
      focusAreas: [],
      modelSlug: 'test-model',
      repositorySelectionMode: 'all',
      selectedRepositoryIds: [303],
      autoConfigureWebhooks: false,
    });

    const stored = await db.query.agent_configs.findFirst({
      where: and(
        eq(agent_configs.agent_type, 'code_review'),
        eq(agent_configs.platform, 'gitlab'),
        eq(agent_configs.owned_by_organization_id, organization.id)
      ),
    });
    expect(stored?.config).toEqual(
      expect.objectContaining({
        repository_selection_mode: 'selected',
        selected_repository_ids: [303],
      })
    );
  });

  it('forces GitLab repository_selection_mode to selected on a full save with the mode omitted', async () => {
    const { owner, organization } = await createFixtureOrganization();
    await db.insert(platform_integrations).values({
      owned_by_organization_id: organization.id,
      platform: 'gitlab',
      integration_type: 'oauth',
      integration_status: 'active',
      repositories: [{ id: 404, name: 'four', full_name: 'group/four', private: true }],
      repositories_synced_at: new Date().toISOString(),
      metadata: { gitlab_instance_url: 'https://gitlab.example.com' },
    });
    const caller = await createCallerForUser(owner.id);

    await caller.organizations.reviewAgent.saveReviewConfig({
      organizationId: organization.id,
      platform: 'gitlab',
      reviewStyle: 'balanced',
      focusAreas: [],
      modelSlug: 'test-model',
      selectedRepositoryIds: [404],
      autoConfigureWebhooks: false,
    });

    const stored = await db.query.agent_configs.findFirst({
      where: and(
        eq(agent_configs.agent_type, 'code_review'),
        eq(agent_configs.platform, 'gitlab'),
        eq(agent_configs.owned_by_organization_id, organization.id)
      ),
    });
    expect(stored?.config).toEqual(
      expect.objectContaining({
        repository_selection_mode: 'selected',
        selected_repository_ids: [404],
      })
    );
  });

  it('runs the GitLab hook sync for the resolved selected mode when the save sends "all"', async () => {
    const { owner, organization } = await createFixtureOrganization();
    await db.insert(platform_integrations).values({
      owned_by_organization_id: organization.id,
      platform: 'gitlab',
      integration_type: 'oauth',
      integration_status: 'active',
      repositories: [{ id: 303, name: 'three', full_name: 'group/three', private: true }],
      repositories_synced_at: new Date().toISOString(),
      metadata: {
        webhook_secret: 'webhook-secret',
        gitlab_instance_url: 'https://gitlab.example.com',
        configured_webhooks: {},
      },
    });
    mockGetValidGitLabToken.mockResolvedValue('gitlab-token');
    mockSyncWebhooksForRepositories.mockResolvedValue({
      result: { created: [], updated: [], deleted: [], errors: [] },
      updatedWebhooks: {},
    });
    const caller = await createCallerForUser(owner.id);

    await caller.organizations.reviewAgent.saveReviewConfig({
      organizationId: organization.id,
      platform: 'gitlab',
      reviewStyle: 'balanced',
      focusAreas: [],
      modelSlug: 'test-model',
      repositorySelectionMode: 'all',
      selectedRepositoryIds: [303],
    });

    // The resolved mode is 'selected', so the stored selection gets its hooks
    // even though the client asked for 'all'.
    expect(mockSyncWebhooksForRepositories).toHaveBeenCalledWith(
      'gitlab-token',
      { secret: 'webhook-secret', integrationId: expect.any(String) },
      [303],
      [],
      {},
      'https://gitlab.example.com'
    );
  });

  it('reports selected for the organization GitLab default config and keeps GitHub unchanged', async () => {
    const { owner, organization } = await createFixtureOrganization();
    const caller = await createCallerForUser(owner.id);

    const gitlab = await caller.organizations.reviewAgent.getReviewConfig({
      organizationId: organization.id,
      platform: 'gitlab',
    });
    expect(gitlab.repositorySelectionMode).toBe('selected');

    const github = await caller.organizations.reviewAgent.getReviewConfig({
      organizationId: organization.id,
      platform: 'github',
    });
    expect(github.repositorySelectionMode).toBe('all');
  });

  it('reports selected for a stored organization GitLab config with the mode "all"', async () => {
    const { owner, organization } = await createFixtureOrganization();
    await db.insert(agent_configs).values({
      owned_by_organization_id: organization.id,
      agent_type: 'code_review',
      platform: 'gitlab',
      config: {
        review_style: 'balanced',
        focus_areas: [],
        model_slug: 'test-model',
        repository_selection_mode: 'all',
        selected_repository_ids: [303],
      },
      is_enabled: true,
      created_by: owner.id,
    });
    const caller = await createCallerForUser(owner.id);

    const returned = await caller.organizations.reviewAgent.getReviewConfig({
      organizationId: organization.id,
      platform: 'gitlab',
    });
    expect(returned.repositorySelectionMode).toBe('selected');
    expect(returned.selectedRepositoryIds).toEqual([303]);
  });
});

// rotateGitLabWebhookSecret returns a new webhook credential, so only a real
// owner or billing_manager membership rotates it. A platform admin without one
// gets the ordinary non-member refusal whatever the support switch says, and
// the stored secret stays untouched.
describe('organization review agent router: rotateGitLabWebhookSecret', () => {
  let fixture: { owner: { id: string }; organization: { id: string } };

  let billingManagerId: string;
  let memberId: string;
  let staffId: string;

  async function storedSecret() {
    const [row] = await db
      .select({ metadata: platform_integrations.metadata })
      .from(platform_integrations)
      .where(eq(platform_integrations.owned_by_organization_id, fixture.organization.id));
    return (row?.metadata as { webhook_secret?: string } | null)?.webhook_secret;
  }

  async function resetSecret() {
    await db
      .update(platform_integrations)
      .set({ metadata: { webhook_secret: 'fixture-secret' } })
      .where(eq(platform_integrations.owned_by_organization_id, fixture.organization.id));
  }

  beforeAll(async () => {
    fixture = await createFixtureOrganization();

    const [billingManager, member, staff] = await Promise.all([
      insertTestUser(),
      insertTestUser(),
      insertTestUser({ is_admin: true }),
    ]);
    billingManagerId = billingManager.id;
    memberId = member.id;
    staffId = staff.id;
    await db.insert(organization_memberships).values([
      {
        organization_id: fixture.organization.id,
        kilo_user_id: billingManagerId,
        role: 'billing_manager',
      },
      { organization_id: fixture.organization.id, kilo_user_id: memberId, role: 'member' },
    ]);
    await db.insert(platform_integrations).values({
      owned_by_organization_id: fixture.organization.id,
      platform: 'gitlab',
      integration_type: 'oauth',
      integration_status: 'active',
      metadata: { webhook_secret: 'fixture-secret' },
    });
  });

  afterAll(async () => {
    await db
      .delete(platform_integrations)

      .where(eq(platform_integrations.owned_by_organization_id, fixture.organization.id));
    await db
      .delete(organization_audit_logs)
      .where(eq(organization_audit_logs.organization_id, fixture.organization.id));
    await db.delete(organizations).where(eq(organizations.id, fixture.organization.id));
  });

  it('refuses a platform admin without a membership and keeps the stored secret', async () => {
    await resetSecret();
    const caller = await createCallerForUser(staffId);
    await expect(
      caller.organizations.reviewAgent.rotateGitLabWebhookSecret({
        organizationId: fixture.organization.id,
      })
    ).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
      message: 'You do not have access to this organization',
    });
    expect(await storedSecret()).toBe('fixture-secret');
  });

  it('refuses an ordinary member', async () => {
    await resetSecret();
    const caller = await createCallerForUser(memberId);
    await expect(
      caller.organizations.reviewAgent.rotateGitLabWebhookSecret({
        organizationId: fixture.organization.id,
      })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    expect(await storedSecret()).toBe('fixture-secret');
  });

  it.each([
    ['owner', () => fixture.owner.id],
    ['billing_manager', () => billingManagerId],
  ])('rotates for the %s', async (_role, userId) => {
    await resetSecret();
    const caller = await createCallerForUser(userId());
    const result = await caller.organizations.reviewAgent.rotateGitLabWebhookSecret({
      organizationId: fixture.organization.id,
    });
    const stored = await storedSecret();
    // Compare without printing the generated secret.
    expect(stored !== 'fixture-secret' && stored === result.webhookSecret).toBe(true);
    expect(result.configuredWebhookCount).toBe(0);
  });
});

describe('organization review agent router: source branch exclusions', () => {
  afterAll(async () => {
    for (const organizationId of createdOrganizationIds) {
      await db
        .delete(organization_audit_logs)
        .where(eq(organization_audit_logs.organization_id, organizationId));
      await db
        .delete(agent_configs)
        .where(eq(agent_configs.owned_by_organization_id, organizationId));
      await db.delete(organizations).where(eq(organizations.id, organizationId));
    }
  });

  const baseSave = {
    platform: 'github' as const,
    reviewStyle: 'balanced' as const,
    focusAreas: [] as string[],
    modelSlug: 'test-model',
    autoConfigureWebhooks: false,
  };

  // A canonical lowercase UUID with hex letters, as the Bitbucket webhook normalizes and compares
  // exactly. The letters make an uppercased value genuinely noncanonical.
  const BITBUCKET_REPO = 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d';

  function bitbucketReadiness() {
    return {
      connected: true,
      ready: true,
      integrationId: 'integration-id',
      workspace: {
        uuid: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
        slug: 'acme',
        displayName: 'Acme Workspace',
      },
      missingRequiredScopes: [],
      repositoryCache: {
        status: 'available' as const,
        repositories: [{ id: BITBUCKET_REPO, fullName: 'acme/api' }],
        syncedAt: '2026-06-24T08:00:00.000Z',
      },
    };
  }

  const baseBitbucketSave = {
    platform: 'bitbucket' as const,
    reviewStyle: 'balanced' as const,
    focusAreas: [] as string[],
    modelSlug: 'test-model',
    repositorySelectionMode: 'selected' as const,
    selectedRepositoryIds: [BITBUCKET_REPO],
    autoConfigureWebhooks: false,
  };

  it('round-trips trimmed names, same display names, and numeric vs string IDs', async () => {
    const { owner, organization } = await createFixtureOrganization();
    const caller = await createCallerForUser(owner.id);

    await caller.organizations.reviewAgent.saveReviewConfig({
      organizationId: organization.id,
      ...baseSave,
      excludedBaseBranches: ['  release  '],
      repositoryExcludedBaseBranches: [
        { repositoryId: 17, repoFullName: 'acme/one', branches: [' main '] },
        { repositoryId: 18, repoFullName: 'acme/one', branches: ['develop'] },
      ],
    });

    const stored = await getAgentConfig(organization.id, 'code_review', 'github');
    expect(stored?.config).toEqual(
      expect.objectContaining({
        excluded_base_branches: ['release'],
        repository_excluded_base_branches: [
          { repository_id: 17, repo_full_name: 'acme/one', branches: ['main'] },
          { repository_id: 18, repo_full_name: 'acme/one', branches: ['develop'] },
        ],
      })
    );

    const returned = await caller.organizations.reviewAgent.getReviewConfig({
      organizationId: organization.id,
      platform: 'github',
    });
    expect(returned.excludedBaseBranches).toEqual(['release']);
    expect(returned.repositoryExcludedBaseBranches).toEqual([
      { repositoryId: 17, repoFullName: 'acme/one', branches: ['main'] },
      { repositoryId: 18, repoFullName: 'acme/one', branches: ['develop'] },
    ]);
  });

  it('preserves omitted lists on full save and patch and clears only the explicit list', async () => {
    const { owner, organization } = await createFixtureOrganization();
    const caller = await createCallerForUser(owner.id);
    const savedRepositoryEntry = { repositoryId: 17, repoFullName: 'acme/one', branches: ['main'] };

    await caller.organizations.reviewAgent.saveReviewConfig({
      organizationId: organization.id,
      ...baseSave,
      excludedBaseBranches: ['release'],
      repositoryExcludedBaseBranches: [savedRepositoryEntry],
    });

    await caller.organizations.reviewAgent.saveReviewConfig({
      organizationId: organization.id,
      ...baseSave,
    });
    let stored = await getAgentConfig(organization.id, 'code_review', 'github');
    expect(stored?.config).toEqual(
      expect.objectContaining({
        excluded_base_branches: ['release'],
        repository_excluded_base_branches: [
          { repository_id: 17, repo_full_name: 'acme/one', branches: ['main'] },
        ],
      })
    );

    await caller.organizations.reviewAgent.patchReviewConfig({
      organizationId: organization.id,
      platform: 'github',
      reviewStyle: 'strict',
    });
    stored = await getAgentConfig(organization.id, 'code_review', 'github');
    expect(stored?.config).toEqual(
      expect.objectContaining({
        excluded_base_branches: ['release'],
        repository_excluded_base_branches: [
          { repository_id: 17, repo_full_name: 'acme/one', branches: ['main'] },
        ],
      })
    );

    await caller.organizations.reviewAgent.patchReviewConfig({
      organizationId: organization.id,
      platform: 'github',
      excludedBaseBranches: [],
    });
    stored = await getAgentConfig(organization.id, 'code_review', 'github');
    expect(stored?.config).toEqual(
      expect.objectContaining({
        excluded_base_branches: [],
        repository_excluded_base_branches: [
          { repository_id: 17, repo_full_name: 'acme/one', branches: ['main'] },
        ],
      })
    );
  });

  it('round-trips a non-empty patch and clears each list explicitly', async () => {
    const { owner, organization } = await createFixtureOrganization();
    const caller = await createCallerForUser(owner.id);
    const read = () =>
      caller.organizations.reviewAgent.getReviewConfig({
        organizationId: organization.id,
        platform: 'github',
      });

    await caller.organizations.reviewAgent.patchReviewConfig({
      organizationId: organization.id,
      platform: 'github',
      excludedBaseBranches: ['release'],
      repositoryExcludedBaseBranches: [
        { repositoryId: 17, repoFullName: 'acme/one', branches: ['main'] },
      ],
    });
    let returned = await read();
    expect(returned.excludedBaseBranches).toEqual(['release']);
    expect(returned.repositoryExcludedBaseBranches).toEqual([
      { repositoryId: 17, repoFullName: 'acme/one', branches: ['main'] },
    ]);

    await caller.organizations.reviewAgent.patchReviewConfig({
      organizationId: organization.id,
      platform: 'github',
      excludedBaseBranches: [],
    });
    returned = await read();
    expect(returned.excludedBaseBranches).toEqual([]);
    expect(returned.repositoryExcludedBaseBranches).toEqual([
      { repositoryId: 17, repoFullName: 'acme/one', branches: ['main'] },
    ]);

    await caller.organizations.reviewAgent.patchReviewConfig({
      organizationId: organization.id,
      platform: 'github',
      excludedBaseBranches: ['develop'],
      repositoryExcludedBaseBranches: [],
    });
    returned = await read();
    expect(returned.excludedBaseBranches).toEqual(['develop']);
    expect(returned.repositoryExcludedBaseBranches).toEqual([]);
  });

  it.each(['github', 'gitlab'] as const)(
    'requires positive safe %s repository IDs on organization save and patch',
    async platform => {
      const { owner, organization } = await createFixtureOrganization();
      const caller = (await createCallerForUser(owner.id)).organizations.reviewAgent;
      const scope = { organizationId: organization.id, platform };
      const entry = (repositoryId: number) => ({
        repositoryId,
        repoFullName: 'example/widgets',
        branches: ['release'],
      });
      const rejection = {
        code: 'BAD_REQUEST',
        message: expect.stringContaining('positive safe integers'),
      };

      for (const repositoryId of [-1, 0, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
        const repositoryExcludedBaseBranches = [entry(repositoryId)];
        await expect(
          caller.saveReviewConfig({ ...baseSave, ...scope, repositoryExcludedBaseBranches })
        ).rejects.toMatchObject(rejection);
        await expect(
          caller.patchReviewConfig({ ...scope, repositoryExcludedBaseBranches })
        ).rejects.toMatchObject(rejection);
      }

      const saved = entry(1);
      await caller.saveReviewConfig({
        ...baseSave,
        ...scope,
        repositoryExcludedBaseBranches: [saved],
      });
      expect((await caller.getReviewConfig(scope)).repositoryExcludedBaseBranches).toEqual([saved]);
      const patched = entry(Number.MAX_SAFE_INTEGER);
      await caller.patchReviewConfig({ ...scope, repositoryExcludedBaseBranches: [patched] });
      expect((await caller.getReviewConfig(scope)).repositoryExcludedBaseBranches).toEqual([
        patched,
      ]);
    }
  );

  it('accepts canonical Bitbucket UUIDs and rejects braced, uppercase or numeric IDs on save and patch', async () => {
    const { owner, organization } = await createFixtureOrganization();
    mockGetBitbucketCodeReviewerReadiness.mockResolvedValue(bitbucketReadiness());
    const caller = await createCallerForUser(owner.id);

    await caller.organizations.reviewAgent.saveReviewConfig({
      organizationId: organization.id,
      ...baseBitbucketSave,
      excludedBaseBranches: ['release'],
      repositoryExcludedBaseBranches: [
        { repositoryId: BITBUCKET_REPO, repoFullName: 'acme/api', branches: ['main'] },
      ],
    });

    // A valid nonempty patch updates the stored entry.
    await caller.organizations.reviewAgent.patchReviewConfig({
      organizationId: organization.id,
      platform: 'bitbucket',
      repositoryExcludedBaseBranches: [
        { repositoryId: BITBUCKET_REPO, repoFullName: 'acme/api', branches: ['develop'] },
      ],
    });
    const stored = await getAgentConfig(organization.id, 'code_review', 'bitbucket');
    expect(stored?.config).toEqual(
      expect.objectContaining({
        excluded_base_branches: ['release'],
        repository_excluded_base_branches: [
          { repository_id: BITBUCKET_REPO, repo_full_name: 'acme/api', branches: ['develop'] },
        ],
      })
    );

    const beforeRejections = stored?.config;
    const invalidIds: Array<number | string> = [
      `{${BITBUCKET_REPO}}`,
      BITBUCKET_REPO.toUpperCase(),
      17,
    ];
    for (const repositoryId of invalidIds) {
      await expect(
        caller.organizations.reviewAgent.saveReviewConfig({
          organizationId: organization.id,
          ...baseBitbucketSave,
          repositoryExcludedBaseBranches: [
            { repositoryId, repoFullName: 'acme/api', branches: ['main'] },
          ],
        })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

      await expect(
        caller.organizations.reviewAgent.patchReviewConfig({
          organizationId: organization.id,
          platform: 'bitbucket',
          repositoryExcludedBaseBranches: [
            { repositoryId, repoFullName: 'acme/api', branches: ['main'] },
          ],
        })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    }

    // The rejected calls left the durable settings exactly as the valid patch left them.
    expect((await getAgentConfig(organization.id, 'code_review', 'bitbucket'))?.config).toEqual(
      beforeRejections
    );
  });

  it('persists compute and repository selection from one Bitbucket save', async () => {
    const { owner, organization } = await createFixtureOrganization();
    const secondRepo = 'b2c3d4e5-f6a7-4b8c-9d0e-1f2a3b4c5d6e';
    mockGetBitbucketCodeReviewerReadiness.mockResolvedValue({
      ...bitbucketReadiness(),
      repositoryCache: {
        status: 'available',
        repositories: [
          { id: BITBUCKET_REPO, fullName: 'acme/api' },
          { id: secondRepo, fullName: 'acme/web' },
        ],
        syncedAt: '2026-06-24T08:00:00.000Z',
      },
    });
    mockLoadSandboxCapabilities.mockResolvedValueOnce({ enabled: true, options: [] });
    const caller = await createCallerForUser(owner.id);

    await caller.organizations.reviewAgent.saveReviewConfig({
      organizationId: organization.id,
      ...baseBitbucketSave,
      selectedRepositoryIds: [BITBUCKET_REPO, secondRepo],
      sandboxAllocation: 'aws-ec2-4g',
    });

    expect(mockLoadSandboxCapabilities).toHaveBeenCalledWith(
      expect.anything(),
      organization.id,
      'bitbucket',
      'review'
    );
    expect((await getAgentConfig(organization.id, 'code_review', 'bitbucket'))?.config).toEqual(
      expect.objectContaining({
        sandbox_allocation: 'aws-ec2-4g',
        selected_repository_ids: [BITBUCKET_REPO, secondRepo],
      })
    );
    expect(
      await caller.organizations.reviewAgent.getReviewConfig({
        organizationId: organization.id,
        platform: 'bitbucket',
      })
    ).toMatchObject({
      sandboxAllocation: 'aws-ec2-4g',
      selectedRepositoryIds: [BITBUCKET_REPO, secondRepo],
    });
  });

  it('refuses a compute allocation the live review offers reject on a full save', async () => {
    const { owner, organization } = await createFixtureOrganization();
    mockLoadSandboxCapabilities.mockResolvedValueOnce({ enabled: true, options: [] });
    mockAssertReviewAllocationOffered.mockImplementationOnce(() => {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'Connect AWS BYOC in Cloud Agent settings to use AWS compute',
      });
    });
    const caller = await createCallerForUser(owner.id);

    await expect(
      caller.organizations.reviewAgent.saveReviewConfig({
        organizationId: organization.id,
        ...baseBitbucketSave,
        sandboxAllocation: 'aws-ec2-4g',
      })
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'Connect AWS BYOC in Cloud Agent settings to use AWS compute',
    });
    expect(await getAgentConfig(organization.id, 'code_review', 'bitbucket')).toBeNull();
  });

  it('normalizes unsupported settings on Bitbucket save and patch', async () => {
    const { owner, organization } = await createFixtureOrganization();
    mockGetBitbucketCodeReviewerReadiness.mockResolvedValue(bitbucketReadiness());
    const caller = await createCallerForUser(owner.id);
    const council = {
      enabled: true as const,
      aggregation_strategy: 'unanimous' as const,
      specialists: [
        {
          id: 'security',
          role: 'security' as const,
          name: 'Security',
          enabled: true,
          required: false,
          lens: 'x',
        },
        {
          id: 'performance',
          role: 'performance' as const,
          name: 'Performance',
          enabled: true,
          required: false,
          lens: 'y',
        },
      ],
    };
    const unsupportedSettings = {
      gateThreshold: 'critical' as const,
      disableReviewMd: false,
      skipBotPullRequests: false,
      council,
      councilEnabledRepositoryIds: [BITBUCKET_REPO],
    };

    await caller.organizations.reviewAgent.saveReviewConfig({
      organizationId: organization.id,
      ...baseBitbucketSave,
      ...unsupportedSettings,
    });

    let stored = await getAgentConfig(organization.id, 'code_review', 'bitbucket');
    expect(stored?.config).toEqual(
      expect.objectContaining({
        repository_selection_mode: 'selected',
        gate_threshold: 'off',
        disable_review_md: true,
        skip_bot_pull_requests: true,
        council_enabled_repository_ids: [],
      })
    );
    expect(stored?.config.council).toBeUndefined();

    await caller.organizations.reviewAgent.patchReviewConfig({
      organizationId: organization.id,
      platform: 'bitbucket',
      ...unsupportedSettings,
    });

    stored = await getAgentConfig(organization.id, 'code_review', 'bitbucket');
    expect(stored?.config).toEqual(
      expect.objectContaining({
        repository_selection_mode: 'selected',
        gate_threshold: 'off',
        disable_review_md: true,
        skip_bot_pull_requests: true,
        council_enabled_repository_ids: [],
      })
    );
    expect(stored?.config.council).toBeUndefined();
  });

  it('rejects a string repository ID for the organization save and patch (default GitHub)', async () => {
    const { owner, organization } = await createFixtureOrganization();
    const caller = await createCallerForUser(owner.id);
    const stringIdEntry = { repositoryId: '17', repoFullName: 'acme/one', branches: ['main'] };

    // The save omits the platform field entirely, so the schema default (GitHub) applies.
    await expect(
      caller.organizations.reviewAgent.saveReviewConfig({
        organizationId: organization.id,
        reviewStyle: 'balanced',
        focusAreas: [],
        modelSlug: 'test-model',
        autoConfigureWebhooks: false,
        repositoryExcludedBaseBranches: [stringIdEntry],
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

    await expect(
      caller.organizations.reviewAgent.patchReviewConfig({
        organizationId: organization.id,
        platform: 'github',
        repositoryExcludedBaseBranches: [stringIdEntry],
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });

  it('keeps concurrent allocation and list changes when the organization save omits them', async () => {
    const { owner, organization } = await createFixtureOrganization();
    const caller = await createCallerForUser(owner.id);
    await caller.organizations.reviewAgent.saveReviewConfig({
      organizationId: organization.id,
      ...baseSave,
      excludedBaseBranches: ['seed-global'],
      repositoryExcludedBaseBranches: [
        { repositoryId: 1, repoFullName: 'acme/seed', branches: ['seed'] },
      ],
    });

    await runWithConcurrentAgentConfigWrite({
      owner: { type: 'org', id: organization.id },
      platform: 'github',
      concurrentConfigPatch: {
        sandbox_allocation: 'aws-ec2-4g',
        excluded_base_branches: ['concurrent-global'],
        repository_excluded_base_branches: [
          { repository_id: 17, repo_full_name: 'acme/one', branches: ['concurrent'] },
        ],
      },
      settingsCall: () =>
        caller.organizations.reviewAgent.saveReviewConfig({
          organizationId: organization.id,
          ...baseSave,
          excludedBaseBranches: [],
        }),
    });

    const stored = await getAgentConfig(organization.id, 'code_review', 'github');
    expect(stored?.config).toEqual(
      expect.objectContaining({
        sandbox_allocation: 'aws-ec2-4g',
        excluded_base_branches: [],
        repository_excluded_base_branches: [
          { repository_id: 17, repo_full_name: 'acme/one', branches: ['concurrent'] },
        ],
      })
    );
  });

  it('keeps concurrent allocation and list changes when the organization patch omits them', async () => {
    const { owner, organization } = await createFixtureOrganization();
    const caller = await createCallerForUser(owner.id);
    await caller.organizations.reviewAgent.saveReviewConfig({
      organizationId: organization.id,
      ...baseSave,
      excludedBaseBranches: ['seed-global'],
      repositoryExcludedBaseBranches: [
        { repositoryId: 1, repoFullName: 'acme/seed', branches: ['seed'] },
      ],
    });

    await runWithConcurrentAgentConfigWrite({
      owner: { type: 'org', id: organization.id },
      platform: 'github',
      concurrentConfigPatch: {
        sandbox_allocation: 'aws-ec2-4g',
        excluded_base_branches: ['concurrent-global'],
        repository_excluded_base_branches: [
          { repository_id: 17, repo_full_name: 'acme/one', branches: ['concurrent'] },
        ],
      },
      settingsCall: () =>
        caller.organizations.reviewAgent.patchReviewConfig({
          organizationId: organization.id,
          platform: 'github',
          reviewStyle: 'strict',
        }),
    });

    const stored = await getAgentConfig(organization.id, 'code_review', 'github');
    expect(stored?.config).toEqual(
      expect.objectContaining({
        sandbox_allocation: 'aws-ec2-4g',
        excluded_base_branches: ['concurrent-global'],
        repository_excluded_base_branches: [
          { repository_id: 17, repo_full_name: 'acme/one', branches: ['concurrent'] },
        ],
      })
    );
  });

  it('keeps the revision when a settings patch preserves a concurrently written GitLab selection', async () => {
    const { owner, organization } = await createFixtureOrganization();
    await db.insert(platform_integrations).values({
      owned_by_organization_id: organization.id,
      platform: 'gitlab',
      integration_type: 'oauth',
      integration_status: 'active',
      repositories: [
        { id: 101, name: 'one', full_name: 'group/one', private: true },
        { id: 202, name: 'two', full_name: 'group/two', private: true },
      ],
      repositories_synced_at: new Date().toISOString(),
      metadata: { gitlab_instance_url: 'https://gitlab.example.com' },
    });
    const caller = await createCallerForUser(owner.id);
    await caller.organizations.reviewAgent.saveReviewConfig({
      organizationId: organization.id,
      platform: 'gitlab',
      reviewStyle: 'balanced',
      focusAreas: [],
      modelSlug: 'test-model',
      selectedRepositoryIds: [101],
      autoConfigureWebhooks: false,
    });
    const before = await getAgentConfig(organization.id, 'code_review', 'gitlab');

    // The settings patch reads [101] before the selection write commits, then queues on the row
    // lock. Its request config keeps the stale [101], but the stored row ends with [202], so the
    // revision must not move: [202] was not enrolled by this write.
    await runWithConcurrentAgentConfigWrite({
      owner: { type: 'org', id: organization.id },
      platform: 'gitlab',
      concurrentConfigPatch: { selected_repository_ids: [202] },
      settingsCall: () =>
        caller.organizations.reviewAgent.patchReviewConfig({
          organizationId: organization.id,
          platform: 'gitlab',
          focusAreas: ['security'],
        }),
    });

    const stored = await getAgentConfig(organization.id, 'code_review', 'gitlab');
    expect(stored?.config).toEqual(
      expect.objectContaining({ selected_repository_ids: [202], focus_areas: ['security'] })
    );
    expect(stored?.config_revision).toBe(before?.config_revision);
  });

  // The Bitbucket save keeps `preserveCodeReviewFeatureSettings` false, so this covers the
  // exclusion preservation with the review-memory/analytics overlay off.
  it('keeps a concurrently written list when the Bitbucket save omits it', async () => {
    const { owner, organization } = await createFixtureOrganization();
    mockGetBitbucketCodeReviewerReadiness.mockResolvedValue(bitbucketReadiness());
    const caller = await createCallerForUser(owner.id);
    await caller.organizations.reviewAgent.saveReviewConfig({
      organizationId: organization.id,
      ...baseBitbucketSave,
      excludedBaseBranches: ['seed-global'],
      repositoryExcludedBaseBranches: [
        { repositoryId: BITBUCKET_REPO, repoFullName: 'acme/api', branches: ['seed'] },
      ],
    });

    await runWithConcurrentAgentConfigWrite({
      owner: { type: 'org', id: organization.id },
      platform: 'bitbucket',
      concurrentConfigPatch: {
        excluded_base_branches: ['concurrent-global'],
        repository_excluded_base_branches: [
          { repository_id: BITBUCKET_REPO, repo_full_name: 'acme/api', branches: ['concurrent'] },
        ],
      },
      settingsCall: () =>
        caller.organizations.reviewAgent.saveReviewConfig({
          organizationId: organization.id,
          ...baseBitbucketSave,
          excludedBaseBranches: [],
        }),
    });

    const stored = await getAgentConfig(organization.id, 'code_review', 'bitbucket');
    expect(stored?.config).toEqual(
      expect.objectContaining({
        excluded_base_branches: [],
        repository_excluded_base_branches: [
          { repository_id: BITBUCKET_REPO, repo_full_name: 'acme/api', branches: ['concurrent'] },
        ],
      })
    );
  });

  it('keeps concurrent lists when the Bitbucket patch omits them', async () => {
    const { owner, organization } = await createFixtureOrganization();
    mockGetBitbucketCodeReviewerReadiness.mockResolvedValue(bitbucketReadiness());
    const caller = await createCallerForUser(owner.id);
    await caller.organizations.reviewAgent.saveReviewConfig({
      organizationId: organization.id,
      ...baseBitbucketSave,
      excludedBaseBranches: ['seed-global'],
      repositoryExcludedBaseBranches: [
        { repositoryId: BITBUCKET_REPO, repoFullName: 'acme/api', branches: ['seed'] },
      ],
    });

    await runWithConcurrentAgentConfigWrite({
      owner: { type: 'org', id: organization.id },
      platform: 'bitbucket',
      concurrentConfigPatch: {
        excluded_base_branches: ['concurrent-global'],
        repository_excluded_base_branches: [
          { repository_id: BITBUCKET_REPO, repo_full_name: 'acme/api', branches: ['concurrent'] },
        ],
      },
      settingsCall: () =>
        caller.organizations.reviewAgent.patchReviewConfig({
          organizationId: organization.id,
          platform: 'bitbucket',
          reviewStyle: 'strict',
        }),
    });

    const stored = await getAgentConfig(organization.id, 'code_review', 'bitbucket');
    expect(stored?.config).toEqual(
      expect.objectContaining({
        excluded_base_branches: ['concurrent-global'],
        repository_excluded_base_branches: [
          { repository_id: BITBUCKET_REPO, repo_full_name: 'acme/api', branches: ['concurrent'] },
        ],
      })
    );
  });

  it('rejects invalid branch names, too many branches, and duplicate IDs', async () => {
    const { owner, organization } = await createFixtureOrganization();
    const caller = await createCallerForUser(owner.id);
    const save = (overrides: Record<string, unknown>) =>
      caller.organizations.reviewAgent.saveReviewConfig({
        organizationId: organization.id,
        ...baseSave,
        ...overrides,
      });

    await expect(save({ excludedBaseBranches: ['ma in'] })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
    await expect(
      save({ excludedBaseBranches: Array.from({ length: 101 }, (_, index) => `b-${index}`) })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(save({ excludedBaseBranches: ['main', ' main '] })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
    await expect(
      save({
        repositoryExcludedBaseBranches: [
          { repositoryId: 17, repoFullName: 'acme/one', branches: ['main'] },
          { repositoryId: 17, repoFullName: 'acme/two', branches: ['develop'] },
        ],
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

    await expect(
      save({
        repositoryExcludedBaseBranches: [
          {
            repositoryId: 17,
            repoFullName: 'acme/one',
            branches: Array.from({ length: 101 }, (_, index) => `b-${index}`),
          },
        ],
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

    await expect(
      save({
        repositoryExcludedBaseBranches: Array.from({ length: 1001 }, (_, index) => ({
          repositoryId: index,
          repoFullName: `acme/r${index}`,
          branches: ['main'],
        })),
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

    await expect(
      save({
        repositoryExcludedBaseBranches: [
          { repositoryId: 17, repoFullName: 'acme/one', branches: ['main', ' main '] },
        ],
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });

  it('refuses an ordinary member on save and patch and keeps the stored lists', async () => {
    const { owner, organization } = await createFixtureOrganization();
    const ownerCaller = await createCallerForUser(owner.id);
    await ownerCaller.organizations.reviewAgent.saveReviewConfig({
      organizationId: organization.id,
      ...baseSave,
      excludedBaseBranches: ['release'],
      repositoryExcludedBaseBranches: [
        { repositoryId: 17, repoFullName: 'acme/one', branches: ['main'] },
      ],
    });
    const seeded = await getAgentConfig(organization.id, 'code_review', 'github');

    const member = await insertTestUser();
    await db.insert(organization_memberships).values({
      organization_id: organization.id,
      kilo_user_id: member.id,
      role: 'member',
    });
    const memberCaller = await createCallerForUser(member.id);

    await expect(
      memberCaller.organizations.reviewAgent.saveReviewConfig({
        organizationId: organization.id,
        ...baseSave,
        excludedBaseBranches: ['member-save'],
        repositoryExcludedBaseBranches: [
          { repositoryId: 18, repoFullName: 'acme/member', branches: ['member-branch'] },
        ],
      })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

    await expect(
      memberCaller.organizations.reviewAgent.patchReviewConfig({
        organizationId: organization.id,
        platform: 'github',
        excludedBaseBranches: ['member-patch'],
        repositoryExcludedBaseBranches: [
          { repositoryId: 19, repoFullName: 'acme/patch', branches: ['patch-branch'] },
        ],
      })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

    expect((await getAgentConfig(organization.id, 'code_review', 'github'))?.config).toEqual(
      seeded?.config
    );
  });
});

describe('organization review agent router: GitLab cached repository scope validation', () => {
  afterAll(async () => {
    for (const organizationId of createdOrganizationIds) {
      await db
        .delete(platform_integrations)
        .where(eq(platform_integrations.owned_by_organization_id, organizationId));
    }
  });

  const baseGitLabSave = {
    platform: 'gitlab' as const,
    reviewStyle: 'balanced' as const,
    focusAreas: [] as string[],
    modelSlug: 'test-model',
    repositorySelectionMode: 'selected' as const,
    autoConfigureWebhooks: false,
  };

  it('rejects uncached GitLab project IDs on saveReviewConfig and patchReviewConfig even when CODE_REVIEW_WORK_GRANT_ISSUER is unset', async () => {
    const previousIssuer = process.env.CODE_REVIEW_WORK_GRANT_ISSUER;
    delete process.env.CODE_REVIEW_WORK_GRANT_ISSUER;
    try {
      const { owner, organization } = await createFixtureOrganization();
      await db.insert(platform_integrations).values({
        owned_by_organization_id: organization.id,
        platform: 'gitlab',
        integration_type: 'oauth',
        integration_status: 'active',
        repositories: [
          { id: 101, name: 'one', full_name: 'group/one', private: true },
          { id: '202', name: 'two', full_name: 'group/two', private: true },
        ],
        repositories_synced_at: new Date().toISOString(),
        metadata: { gitlab_instance_url: 'https://gitlab.example.com' },
      });

      const caller = await createCallerForUser(owner.id);

      // Valid cached IDs (matching both numeric and numeric-string cached IDs) succeed.
      await caller.organizations.reviewAgent.saveReviewConfig({
        organizationId: organization.id,
        ...baseGitLabSave,
        selectedRepositoryIds: [101, 202],
      });

      // Uncached foreign project ID is rejected on full save.
      await expect(
        caller.organizations.reviewAgent.saveReviewConfig({
          organizationId: organization.id,
          ...baseGitLabSave,
          selectedRepositoryIds: [101, 999999],
        })
      ).rejects.toMatchObject({
        code: 'BAD_REQUEST',
        message: 'Every selected GitLab repository must exactly match the current repository cache',
      });

      // Uncached foreign project ID is rejected on full-array patch and delta patch.
      await expect(
        caller.organizations.reviewAgent.patchReviewConfig({
          organizationId: organization.id,
          platform: 'gitlab',
          selectedRepositoryIds: [999999],
        })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

      await expect(
        caller.organizations.reviewAgent.patchReviewConfig({
          organizationId: organization.id,
          platform: 'gitlab',
          selectedRepositoryDelta: { add: [999999], remove: [] },
        })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

      const stored = await getAgentConfig(organization.id, 'code_review', 'gitlab');
      expect(stored?.config).toEqual(
        expect.objectContaining({ selected_repository_ids: [101, 202] })
      );

      // Clearing selection to empty array remains allowed.
      await caller.organizations.reviewAgent.saveReviewConfig({
        organizationId: organization.id,
        ...baseGitLabSave,
        selectedRepositoryIds: [],
      });
      const cleared = await getAgentConfig(organization.id, 'code_review', 'gitlab');
      expect(cleared?.config).toEqual(expect.objectContaining({ selected_repository_ids: [] }));
    } finally {
      if (previousIssuer !== undefined) process.env.CODE_REVIEW_WORK_GRANT_ISSUER = previousIssuer;
    }
  });

  it('rejects non-empty GitLab repository selections when the integration cache is unpopulated or empty', async () => {
    const previousIssuer = process.env.CODE_REVIEW_WORK_GRANT_ISSUER;
    delete process.env.CODE_REVIEW_WORK_GRANT_ISSUER;
    try {
      const { owner, organization } = await createFixtureOrganization();
      const [integration] = await db
        .insert(platform_integrations)
        .values({
          owned_by_organization_id: organization.id,
          platform: 'gitlab',
          integration_type: 'oauth',
          integration_status: 'active',
          repositories: null,
          repositories_synced_at: null,
          metadata: { gitlab_instance_url: 'https://gitlab.example.com' },
        })
        .returning({ id: platform_integrations.id });

      const caller = await createCallerForUser(owner.id);

      await expect(
        caller.organizations.reviewAgent.saveReviewConfig({
          organizationId: organization.id,
          ...baseGitLabSave,
          selectedRepositoryIds: [101],
        })
      ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });

      // An explicitly synced empty repository cache rejects any non-empty selection.
      await db
        .update(platform_integrations)
        .set({ repositories: [], repositories_synced_at: new Date().toISOString() })
        .where(eq(platform_integrations.id, integration.id));

      await expect(
        caller.organizations.reviewAgent.saveReviewConfig({
          organizationId: organization.id,
          ...baseGitLabSave,
          selectedRepositoryIds: [101],
        })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    } finally {
      if (previousIssuer !== undefined) process.env.CODE_REVIEW_WORK_GRANT_ISSUER = previousIssuer;
    }
  });

  it('rejects enabling GitLab Code Reviewer when stored selected_repository_ids are not in the integration cache', async () => {
    const previousIssuer = process.env.CODE_REVIEW_WORK_GRANT_ISSUER;
    delete process.env.CODE_REVIEW_WORK_GRANT_ISSUER;
    try {
      const { owner, organization } = await createFixtureOrganization();
      await db.insert(agent_configs).values({
        owned_by_organization_id: organization.id,
        agent_type: 'code_review',
        platform: 'gitlab',
        config: {
          review_style: 'balanced',
          focus_areas: [],
          model_slug: 'test-model',
          repository_selection_mode: 'selected',
          selected_repository_ids: [999999],
        },
        is_enabled: false,
        created_by: owner.id,
      });
      await db.insert(platform_integrations).values({
        owned_by_organization_id: organization.id,
        platform: 'gitlab',
        integration_type: 'oauth',
        integration_status: 'active',
        repositories: [{ id: 101, name: 'one', full_name: 'group/one', private: true }],
        repositories_synced_at: new Date().toISOString(),
        metadata: { gitlab_instance_url: 'https://gitlab.example.com' },
      });

      const caller = await createCallerForUser(owner.id);

      await expect(
        caller.organizations.reviewAgent.toggleReviewAgent({
          organizationId: organization.id,
          platform: 'gitlab',
          isEnabled: true,
        })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    } finally {
      if (previousIssuer !== undefined) process.env.CODE_REVIEW_WORK_GRANT_ISSUER = previousIssuer;
    }
  });

  it('fails closed when non-empty GitLab project IDs are saved or patched without an active GitLab integration', async () => {
    const previousIssuer = process.env.CODE_REVIEW_WORK_GRANT_ISSUER;
    delete process.env.CODE_REVIEW_WORK_GRANT_ISSUER;
    try {
      const { owner, organization } = await createFixtureOrganization();
      const caller = await createCallerForUser(owner.id);

      await expect(
        caller.organizations.reviewAgent.saveReviewConfig({
          organizationId: organization.id,
          ...baseGitLabSave,
          selectedRepositoryIds: [101],
        })
      ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });

      await expect(
        caller.organizations.reviewAgent.patchReviewConfig({
          organizationId: organization.id,
          platform: 'gitlab',
          selectedRepositoryIds: [101],
        })
      ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });

      await expect(
        caller.organizations.reviewAgent.patchReviewConfig({
          organizationId: organization.id,
          platform: 'gitlab',
          manuallyAddedRepositories: [
            { id: 101, name: 'one', full_name: 'group/one', private: true },
          ],
        })
      ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    } finally {
      if (previousIssuer !== undefined) process.env.CODE_REVIEW_WORK_GRANT_ISSUER = previousIssuer;
    }
  });

  it('rejects uncached manuallyAddedRepositories on saveReviewConfig and patchReviewConfig', async () => {
    const previousIssuer = process.env.CODE_REVIEW_WORK_GRANT_ISSUER;
    delete process.env.CODE_REVIEW_WORK_GRANT_ISSUER;
    try {
      const { owner, organization } = await createFixtureOrganization();
      await db.insert(platform_integrations).values({
        owned_by_organization_id: organization.id,
        platform: 'gitlab',
        integration_type: 'oauth',
        integration_status: 'active',
        repositories: [{ id: 101, name: 'one', full_name: 'group/one', private: true }],
        repositories_synced_at: new Date().toISOString(),
        metadata: { gitlab_instance_url: 'https://gitlab.example.com' },
      });
      const caller = await createCallerForUser(owner.id);

      await expect(
        caller.organizations.reviewAgent.saveReviewConfig({
          organizationId: organization.id,
          ...baseGitLabSave,
          selectedRepositoryIds: [],
          manuallyAddedRepositories: [
            { id: 999999, name: 'foreign', full_name: 'victim/foreign', private: true },
          ],
        })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

      await expect(
        caller.organizations.reviewAgent.patchReviewConfig({
          organizationId: organization.id,
          platform: 'gitlab',
          manuallyAddedRepositories: [
            { id: 999999, name: 'foreign', full_name: 'victim/foreign', private: true },
          ],
        })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    } finally {
      if (previousIssuer !== undefined) process.env.CODE_REVIEW_WORK_GRANT_ISSUER = previousIssuer;
    }
  });

  it('rejects uncached decimal-string IDs and unparseable GitLab configs on toggleReviewAgent', async () => {
    const previousIssuer = process.env.CODE_REVIEW_WORK_GRANT_ISSUER;
    delete process.env.CODE_REVIEW_WORK_GRANT_ISSUER;
    try {
      const { owner, organization } = await createFixtureOrganization();
      await db.insert(platform_integrations).values({
        owned_by_organization_id: organization.id,
        platform: 'gitlab',
        integration_type: 'oauth',
        integration_status: 'active',
        repositories: [{ id: 101, name: 'one', full_name: 'group/one', private: true }],
        repositories_synced_at: new Date().toISOString(),
        metadata: { gitlab_instance_url: 'https://gitlab.example.com' },
      });
      const [configRow] = await db
        .insert(agent_configs)
        .values({
          owned_by_organization_id: organization.id,
          agent_type: 'code_review',
          platform: 'gitlab',
          config: {
            review_style: 'balanced',
            focus_areas: [],
            model_slug: 'test-model',
            repository_selection_mode: 'selected',
            selected_repository_ids: ['999999'],
          },
          is_enabled: false,
          created_by: owner.id,
        })
        .returning({ id: agent_configs.id });

      const caller = await createCallerForUser(owner.id);

      await expect(
        caller.organizations.reviewAgent.toggleReviewAgent({
          organizationId: organization.id,
          platform: 'gitlab',
          isEnabled: true,
        })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

      // Corrupt/unparseable stored config must never silently bypass validation.
      await db
        .update(agent_configs)
        .set({
          config: {
            selected_repository_ids: [999999],
          },
        })
        .where(eq(agent_configs.id, configRow.id));

      await expect(
        caller.organizations.reviewAgent.toggleReviewAgent({
          organizationId: organization.id,
          platform: 'gitlab',
          isEnabled: true,
        })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    } finally {
      if (previousIssuer !== undefined) process.env.CODE_REVIEW_WORK_GRANT_ISSUER = previousIssuer;
    }
  });
});
