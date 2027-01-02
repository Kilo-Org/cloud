import { generateKeyPairSync } from 'node:crypto';
import { canContinueEnvironmentSetup } from '@/components/cloud-agent-next/environment-setup-display';
import type * as SetupWorker from '@/lib/cloud-agent/environment-setup/worker';
import type * as PublishValidation from '@/lib/cloud-agent/environment-setup/publish-validation';
import type * as GitLabIntegrationHelpers from '@/lib/cloud-agent/gitlab-integration-helpers';
import type * as CloudAgentProfile from '@kilocode/cloud-agent-profile';
import { beforeAll, beforeEach, afterEach, describe, expect, jest, test } from '@jest/globals';
import {
  createCallerFactory,
  createTRPCRouter,
  type TRPCContext,
} from '@kilocode/web-shared/lib/trpc/init';
import { db, cleanupDbForTest } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { addUserToOrganization } from '@kilocode/web-shared/lib/organizations/organizations';
import {
  cloud_agent_environment_setup_runs as runs,
  cloud_agent_environments as environments,
  type User,
} from '@kilocode/db/schema';
import {
  createSetupRunWithDraft,
  getSetupRun,
  getEnvironment,
  attachSetupSession,
  reserveVerification,
  attachVerificationChild,
  updateEnvironment,
  type EnvironmentOwner,
  createEnvironment,
  deleteEnvironment,
  addSecretRequests,
  addNetworkRequests,
  recordVerification,
  cancelSetupRun,
  ENVIRONMENT_SETUP_LIMITS,
} from '@kilocode/cloud-agent-profile';
import {
  getSandboxAllocationRequest,
  type SandboxAllocationRequest,
} from '@kilocode/worker-utils/sandbox-allocation';
import {
  cloudAgentAuthorityProcedures,
  ParentCallbackTargetSchema,
  type CloudAgentAuthority,
} from '@kilocode/worker-utils/cloud-agent-authority';
import { eq, sql } from 'drizzle-orm';
import { z } from 'zod';

const mockBeforePublish = jest.fn<() => void>();
jest.mock('@/lib/cloud-agent/environment-setup/publish-validation', () => {
  const actual = jest.requireActual<typeof PublishValidation>(
    '@/lib/cloud-agent/environment-setup/publish-validation'
  );
  return {
    ...actual,
    assertDraftPublishable: (draft: Parameters<typeof actual.assertDraftPublishable>[0]) => {
      actual.assertDraftPublishable(draft);
      mockBeforePublish();
    },
  };
});

const mockEnabled = jest.fn(async () => true);
const mockPrepare =
  jest.fn<(input: unknown) => Promise<{ cloudAgentSessionId: string; kiloSessionId: string }>>();
const mockGetSession = jest.fn<(id: string) => Promise<unknown>>();
const mockSendMessage = jest.fn<(input: unknown) => Promise<unknown>>();
const mockGetEgressAudit =
  jest.fn<
    (
      input: unknown
    ) => Promise<{ records: { hostname: string; decision: string }[]; nextCursor: number | null }>
  >();
const mockClient = {
  prepareSession: mockPrepare,
  getSession: mockGetSession,
  sendMessage: mockSendMessage,
  interruptSession: jest.fn<(sessionId: string) => Promise<unknown>>().mockResolvedValue({}),
  getEgressAudit: mockGetEgressAudit,
};
const mockUserCloudAgentClient = jest.fn<() => Promise<typeof mockClient>>(async () => mockClient);
const mockResolveGitHubPrepareParams = jest.fn(async (input: { githubRepo: string }) => ({
  githubRepo: input.githubRepo,
  platform: 'github',
}));
const mockGetGitLabInstanceUrlForUser = jest.fn<(userId: string) => Promise<string>>(
  async () => 'https://gitlab.com'
);
const mockCapabilities = jest.fn<
  () => Promise<{
    enabled: boolean;
    options: { allocation: SandboxAllocationRequest }[];
  }>
>(async () => ({
  enabled: true,
  options: [
    { allocation: getSandboxAllocationRequest('cloudflare-containers-standard-3') },
    { allocation: getSandboxAllocationRequest('cloudflare-containers-standard-4') },
  ],
}));

jest.mock('@kilocode/web-shared/lib/posthog-feature-flags', () => ({
  isReleaseToggleEnabled: mockEnabled,
}));
jest.mock('@kilocode/cloud-agent-profile', () => {
  const actual = jest.requireActual<typeof CloudAgentProfile>('@kilocode/cloud-agent-profile');
  return {
    ...actual,
    ENVIRONMENT_SETUP_LIMITS: {
      ...actual.ENVIRONMENT_SETUP_LIMITS,
      MAX_REQUIREMENTS_LENGTH: 120,
      MAX_SECRET_REQUESTS_PER_RUN: 3,
      MAX_NETWORK_HOSTS_PER_REQUEST: 4,
    },
    getEnvironment: jest.fn(actual.getEnvironment),
  };
});
jest.mock('@/lib/cloud-agent/environment-setup/worker', () => ({
  ...jest.requireActual<typeof SetupWorker>('@/lib/cloud-agent/environment-setup/worker'),
  userCloudAgentClient: mockUserCloudAgentClient,
}));
jest.mock('@/lib/cloud-agent-next/sandbox-allocation-offers', () => ({
  loadSandboxCapabilities: mockCapabilities,
}));
jest.mock('@/lib/cloud-agent-next/github-prepare-params', () => ({
  resolveGitHubPrepareParams: mockResolveGitHubPrepareParams,
}));
jest.mock('@/lib/cloud-agent/gitlab-integration-helpers', () => ({
  ...jest.requireActual<typeof GitLabIntegrationHelpers>(
    '@/lib/cloud-agent/gitlab-integration-helpers'
  ),
  getGitLabInstanceUrlForUser: mockGetGitLabInstanceUrlForUser,
}));

async function buildCaller() {
  const { cloudEnvironmentsRouter } = await import('./cloud-environments-router');
  return createCallerFactory(createTRPCRouter({ cloudEnvironments: cloudEnvironmentsRouter }));
}
let callerFactory: Awaited<ReturnType<typeof buildCaller>>;
beforeAll(async () => {
  callerFactory = await buildCaller();
});
const setupSessionId = 'workspace_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const childSessionId = 'workspace_bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const kiloSessionId = 'ses_12345678901234567890123456';
const repositories = [{ platform: 'github' as const, fullName: 'acme/widgets' }];
const checks = [{ name: 'smoke', command: 'true', expect: 'success' }];
function caller(user: User, cloudAgentAuthority?: CloudAgentAuthority) {
  return callerFactory({ user, cloudAgentAuthority } as TRPCContext).cloudEnvironments.setupRuns;
}
async function runFor(user: User, owner: EnvironmentOwner = { type: 'user', id: user.id }) {
  const created = await db.transaction(tx =>
    createSetupRunWithDraft(tx, '', {
      owner,
      createdByUserId: user.id,
      repositories: [{ platform: 'github', repoFullName: 'acme/widgets' }],
      requirements: 'Run tests',
      egressMode: 'allowlist',
      model: 'test/model',
      variant: 'test-variant',
      launchRepoFullName: 'acme/widgets',
      sandboxOptions: ['cloudflare-containers-standard-3'],
    })
  );
  await db.transaction(tx =>
    attachSetupSession(tx, {
      runId: created.runId,
      owner,
      cloudAgentSessionId: setupSessionId,
      kiloSessionId,
    })
  );
  return { ...created, owner };
}
function authority(
  user: User,
  runId: string,
  environmentId: string,
  organizationId: string | null = null
): CloudAgentAuthority {
  return {
    version: 1,
    ownerId: user.id,
    parentSessionId: setupSessionId,
    organizationId,
    authorizationId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
    expiresAt: Math.floor(Date.now() / 1000) + 3600,
    environmentSetup: { runId, environmentId },
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  mockEnabled.mockResolvedValue(true);
  mockCapabilities.mockResolvedValue({
    enabled: true,
    options: [
      { allocation: getSandboxAllocationRequest('cloudflare-containers-standard-3') },
      { allocation: getSandboxAllocationRequest('cloudflare-containers-standard-4') },
    ],
  });
  mockPrepare.mockResolvedValue({ cloudAgentSessionId: setupSessionId, kiloSessionId });
  mockGetSession.mockResolvedValue({ execution: { status: 'running' } });
  mockSendMessage.mockResolvedValue({});
  mockGetEgressAudit.mockResolvedValue({ records: [], nextCursor: null });
});
afterEach(async () => {
  await cleanupDbForTest();
});

describe('environment setup user procedures', () => {
  test('rejects inputs beyond the canonical setup limits', async () => {
    const user = await insertTestUser();
    const api = caller(user);
    const runId = '00000000-0000-4000-8000-000000000001';

    await expect(
      api.start({
        repositories,
        requirements: 'x'.repeat(ENVIRONMENT_SETUP_LIMITS.MAX_REQUIREMENTS_LENGTH + 1),
        model: 'test/model',
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

    await expect(
      api.resolveSecretRequests({
        runId,
        skipped: Array.from(
          { length: ENVIRONMENT_SETUP_LIMITS.MAX_SECRET_REQUESTS_PER_RUN + 1 },
          (_, index) => `SKIPPED_${index}`
        ),
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

    const hosts = Array.from(
      { length: ENVIRONMENT_SETUP_LIMITS.MAX_NETWORK_HOSTS_PER_REQUEST + 1 },
      (_, index) => `host${index}.example.com`
    );
    await expect(
      api.resolveNetworkRequests({ runId, approved: hosts, declined: [] })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(
      api.resolveNetworkRequests({ runId, approved: [], declined: hosts })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });

  test.each([undefined, '', '   '])('starts without guidance: %j', async requirements => {
    const user = await insertTestUser();
    const result = await caller(user).start({ repositories, requirements, model: 'test/model' });
    const run = await getSetupRun(db, result.runId, { type: 'user', id: user.id });
    expect(run.data.requirements).toBe('');
    expect(mockPrepare).toHaveBeenCalledWith(
      expect.objectContaining({
        prompt: expect.stringContaining('No guidance was provided. Inspect the repositories'),
      })
    );
    const draft = await getEnvironment(db, run.draft_environment_id!, {
      type: 'user',
      id: user.id,
    });
    expect(draft.egressMode).toBe('unrestricted');
    expect(draft.egressRequiredHosts).toEqual([]);
  });

  test.each([false, true])(
    'handles attachment failure when interruption fails: %s',
    async interruptFails => {
      const existingUser = await insertTestUser();
      await runFor(existingUser);
      const user = await insertTestUser();
      if (interruptFails)
        mockClient.interruptSession.mockRejectedValueOnce(new Error('Worker unavailable'));
      await expect(
        caller(user).start({
          repositories,
          requirements: 'Run tests',
          model: 'test/model',
        })
      ).rejects.toThrow();
      expect(mockClient.interruptSession).toHaveBeenCalledWith(setupSessionId);
      expect(await db.select().from(runs).where(eq(runs.owned_by_user_id, user.id))).toEqual([
        expect.objectContaining({ status: 'cancelled', cloud_agent_session_id: null }),
      ]);
    }
  );

  test.each(['Sandbox preparation failed', null])(
    'surfaces failed preparation with safeError %s',
    async safeError => {
      const user = await insertTestUser();
      const run = await runFor(user);
      mockGetSession.mockResolvedValue({
        execution: null,
        latestPreparation: { status: 'failed', safeError },
      });
      expect(await caller(user).get({ runId: run.runId })).toMatchObject({
        agentState: { kind: 'stopped', reason: safeError ?? 'Session preparation failed' },
      });
    }
  );
  test('setup is available when release toggles are disabled', async () => {
    const user = await insertTestUser();
    mockEnabled.mockResolvedValue(false);
    const api = caller(user);
    expect(await api.isEnabled({})).toEqual({ enabled: true, canStart: true });
    const started = await api.start({
      repositories,
      requirements: 'Run tests',
      model: 'test/model',
    });
    expect(await api.get({ runId: started.runId })).toMatchObject({ id: started.runId });
  });
  test('GitLab-first input is rejected before creating or preparing a setup', async () => {
    const user = await insertTestUser();
    await expect(
      caller(user).start({
        repositories: [{ platform: 'gitlab', projectPath: 'acme/widgets' }, ...repositories],
        requirements: 'Run tests',
        model: 'test/model',
      })
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'The first repository must be a GitHub repository.',
    });
    expect(await db.select().from(runs)).toEqual([]);
    expect(await db.select().from(environments)).toEqual([]);
    expect(mockCapabilities).not.toHaveBeenCalled();
    expect(mockGetGitLabInstanceUrlForUser).not.toHaveBeenCalled();
    expect(mockPrepare).not.toHaveBeenCalled();
  });
  test.each([undefined, 'unrestricted', 'allowlist'] as const)(
    'start applies network choice %s and attaches the setup session',
    async egressMode => {
      const user = await insertTestUser();
      const result = await caller(user).start({
        repositories,
        requirements: 'Run tests',
        model: 'test/model',
        egressMode,
      });
      const run = await getSetupRun(db, result.runId, { type: 'user', id: user.id });
      expect(run).toMatchObject({
        status: 'running',
        cloud_agent_session_id: setupSessionId,
        data: {
          kilo_session_id: kiloSessionId,
        },
      });
      expect(
        await getEnvironment(db, run.draft_environment_id!, { type: 'user', id: user.id })
      ).toMatchObject({
        isDraft: true,
        egressMode: egressMode ?? 'unrestricted',
        sandboxAllocation: 'cloudflare-containers-standard-3',
      });
      expect(mockPrepare).toHaveBeenCalledWith(
        expect.objectContaining({
          sandboxAllocation: 'cloudflare-containers-standard-4',
          environmentSetupRunId: run.id,
          requestedEnvironment: { id: run.draft_environment_id },
          operationKey: run.id,
          autoCommit: false,
          runtimeSkills: [expect.objectContaining({ name: 'environment-setup' })],
        })
      );
    }
  );
  test.each(['cloudflare-containers-standard-3', 'cloudflare-containers-standard-4'] as const)(
    'start requires both sizes when only %s is available',
    async allocation => {
      const user = await insertTestUser();
      mockCapabilities.mockResolvedValue({
        enabled: true,
        options: [{ allocation: getSandboxAllocationRequest(allocation) }],
      });
      await expect(
        caller(user).start({ repositories, requirements: 'Run tests', model: 'test/model' })
      ).rejects.toMatchObject({
        code: 'PRECONDITION_FAILED',
        message: 'Environment setup needs standard-4 for setup and standard-3 for verification.',
      });
      expect(await db.select().from(runs)).toEqual([]);
      expect(mockPrepare).not.toHaveBeenCalled();
    }
  );
  test('refinement develops on standard-4 and reserves default-size verification', async () => {
    const user = await insertTestUser();
    const owner = { type: 'user', id: user.id } as const;
    const target = await db.transaction(tx =>
      createEnvironment(tx, '', {
        owner,
        createdByUserId: user.id,
        name: 'Existing large environment',
        repositories: [{ platform: 'github', repoFullName: 'acme/widgets' }],
        sandboxAllocation: 'cloudflare-containers-standard-4',
      })
    );
    const created = await caller(user).start({
      repositories,
      requirements: 'Run tests',
      model: 'test/model',
      targetEnvironmentId: target.id,
    });
    const run = await getSetupRun(db, created.runId, owner);
    if (!run.draft_environment_id) throw new Error('Expected draft');
    expect(mockPrepare).toHaveBeenLastCalledWith(
      expect.objectContaining({ sandboxAllocation: 'cloudflare-containers-standard-4' })
    );
    expect(await getEnvironment(db, target.id, owner)).toMatchObject({
      sandboxAllocation: 'cloudflare-containers-standard-4',
    });
    expect(await getEnvironment(db, run.draft_environment_id, owner)).toMatchObject({
      sandboxAllocation: 'cloudflare-containers-standard-3',
    });
    mockPrepare.mockResolvedValueOnce({ cloudAgentSessionId: childSessionId, kiloSessionId });
    await caller(user, authority(user, run.id, run.draft_environment_id)).agent.startVerification({
      runId: run.id,
      checks,
    });
    expect(mockPrepare.mock.lastCall?.[0]).not.toHaveProperty('sandboxAllocation');
    expect(mockPrepare).toHaveBeenLastCalledWith(
      expect.objectContaining({ requestedEnvironment: { id: run.draft_environment_id } })
    );
    expect((await getSetupRun(db, run.id, owner)).data.pending_verification).toMatchObject({
      sandboxAllocation: 'cloudflare-containers-standard-3',
    });
  });
  test('start parallelizes independent I/O without a preflight target lookup', async () => {
    const user = await insertTestUser();
    const owner = { type: 'user', id: user.id } as const;
    const target = await db.transaction(tx =>
      createEnvironment(tx, '', {
        owner,
        createdByUserId: user.id,
        name: 'Existing large environment',
        repositories: [{ platform: 'github', repoFullName: 'acme/widgets' }],
        sandboxAllocation: 'cloudflare-containers-standard-4',
      })
    );
    let gitLabStarted!: () => void;
    const gitLabStartedPromise = new Promise<void>(resolve => {
      gitLabStarted = resolve;
    });
    let releaseGitLab!: () => void;
    const gitLabGate = new Promise<void>(resolve => {
      releaseGitLab = resolve;
    });
    let gitLabFinished = false;
    let capabilitiesRanConcurrently = false;
    mockGetGitLabInstanceUrlForUser.mockImplementationOnce(async () => {
      gitLabStarted();
      await gitLabGate;
      gitLabFinished = true;
      return 'https://gitlab.com';
    });
    mockCapabilities.mockImplementationOnce(async () => {
      capabilitiesRanConcurrently = !gitLabFinished;
      return {
        enabled: true,
        options: [
          { allocation: getSandboxAllocationRequest('cloudflare-containers-standard-3') },
          { allocation: getSandboxAllocationRequest('cloudflare-containers-standard-4') },
        ],
      };
    });
    let clientStarted!: () => void;
    const clientStartedPromise = new Promise<void>(resolve => {
      clientStarted = resolve;
    });
    let releaseClient!: () => void;
    const clientGate = new Promise<void>(resolve => {
      releaseClient = resolve;
    });
    let clientFinished = false;
    let prepareParamsRanConcurrently = false;
    mockUserCloudAgentClient.mockImplementationOnce(async () => {
      clientStarted();
      await clientGate;
      clientFinished = true;
      return mockClient;
    });
    mockResolveGitHubPrepareParams.mockImplementationOnce(async input => {
      prepareParamsRanConcurrently = !clientFinished;
      return { githubRepo: input.githubRepo, platform: 'github' };
    });

    const started = caller(user).start({
      repositories: [...repositories, { platform: 'gitlab', projectPath: 'acme/other' }],
      requirements: 'Run tests',
      model: 'test/model',
      targetEnvironmentId: target.id,
    });
    await gitLabStartedPromise;
    releaseGitLab();
    await clientStartedPromise;
    releaseClient();
    const result = await started;

    expect(result.runId).toBeTruthy();
    expect(capabilitiesRanConcurrently).toBe(true);
    expect(prepareParamsRanConcurrently).toBe(true);
    const mockedGetEnvironment = jest.requireMock<typeof CloudAgentProfile>(
      '@kilocode/cloud-agent-profile'
    ).getEnvironment;
    expect(jest.mocked(mockedGetEnvironment)).not.toHaveBeenCalled();
    expect(mockPrepare).toHaveBeenCalledWith(expect.objectContaining({ autoInitiate: true }));
  });
  test('start cancels the run when its session fails to start', async () => {
    const user = await insertTestUser();
    mockPrepare.mockRejectedValue(new Error('integration unavailable'));
    await expect(
      caller(user).start({ repositories, requirements: 'Run tests', model: 'test/model' })
    ).rejects.toThrow('integration unavailable');
    expect(await db.select().from(runs).where(eq(runs.owned_by_user_id, user.id))).toEqual([
      expect.objectContaining({
        status: 'cancelled',
        data: expect.objectContaining({
          status_reason: 'session_start_failed',
          status_detail: 'integration unavailable',
        }),
      }),
    ]);
  });
  test('unavailable isolated allocations create no rows', async () => {
    const user = await insertTestUser();
    mockCapabilities.mockResolvedValue({ enabled: true, options: [] });
    await expect(
      caller(user).start({ repositories, requirements: 'Run tests', model: 'test/model' })
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect(await db.select().from(runs)).toEqual([]);
  });
  test('members and billing managers can read, but cannot manage runs', async () => {
    const ownerUser = await insertTestUser();
    const org = await createTestOrganization('Setup org', ownerUser.id, 0);
    const run = await runFor(ownerUser, { type: 'organization', id: org.id });
    for (const role of ['member', 'billing_manager'] as const) {
      const user = await insertTestUser();
      await addUserToOrganization(org.id, user.id, role);
      const api = caller(user);
      const input = { organizationId: org.id, runId: run.runId };
      expect(await api.get(input)).toMatchObject({ id: run.runId });
      for (const operation of [
        () => api.start({ organizationId: org.id, repositories, requirements: 'x', model: 'x' }),
        () => api.resolveSecretRequests({ ...input, skipped: [] }),
        () => api.publish(input),
        () => api.revert(input),
        () => api.cancel(input),
        () => api.resume(input),
      ])
        await expect(operation()).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
      expect(await api.isEnabled({ organizationId: org.id })).toMatchObject({ canStart: false });
    }
  });
  test('get reports stopped execution', async () => {
    const user = await insertTestUser();
    const run = await runFor(user);
    mockGetSession.mockResolvedValue({ execution: { status: 'failed', error: 'execution_limit' } });
    expect(await caller(user).get({ runId: run.runId })).toMatchObject({
      agentState: { kind: 'stopped', reason: 'execution_limit' },
    });
  });
  test.each(['publish_conflict', 'failed'] as const)(
    'publish requires confirmation for a %s run',
    async status => {
      const user = await insertTestUser();
      const run = await runFor(user);
      await db.update(runs).set({ status }).where(eq(runs.id, run.runId));
      await expect(caller(user).publish({ runId: run.runId })).rejects.toMatchObject({
        code: 'BAD_REQUEST',
      });
      expect(await caller(user).publish({ runId: run.runId, force: true })).toMatchObject({
        status: 'published',
      });
    }
  );
  test.each(['running', 'verifying'] as const)(
    'owner can publish a %s run after the agent reported verification results',
    async status => {
      const user = await insertTestUser();
      const run = await runFor(user);
      const draft = await getEnvironment(db, run.draftEnvironmentId, run.owner);
      const pendingVerification = {
        operationKey: '11111111-1111-4111-8111-111111111111',
        childSessionId,
        childKiloSessionId: kiloSessionId,
        configurationRevision: draft.configurationRevision,
        checks,
        startedAt: new Date().toISOString(),
        sandboxAllocation: draft.sandboxAllocation,
        egressAllowlist: draft.egressAllowlist,
      };
      await db
        .update(runs)
        .set({
          status,
          data: sql`${runs.data} || ${JSON.stringify({
            pending_verification: pendingVerification,
            last_verification: {
              childSessionId,
              childKiloSessionId: kiloSessionId,
              configurationRevision: draft.configurationRevision,
              preparation: 'completed',
              preparationError: null,
              setupDurationMs: 12,
              egressMode: draft.egressMode,
              egressAllowlist: draft.egressAllowlist,
              checks,
              results: [{ name: 'smoke', passed: true, evidence: 'reported' }],
              resultsAttested: false,
              recordedAt: new Date().toISOString(),
            },
          })}::jsonb`,
        })
        .where(eq(runs.id, run.runId));

      await expect(caller(user).publish({ runId: run.runId })).resolves.toMatchObject({
        status: 'published',
      });
      expect(await getEnvironment(db, run.draftEnvironmentId, run.owner)).toMatchObject({
        isDraft: false,
      });
      expect(await getSetupRun(db, run.runId, run.owner)).toMatchObject({
        status: 'published',
        data: { pending_verification: null },
      });
      expect(mockClient.interruptSession).toHaveBeenCalledWith(setupSessionId);
      expect(mockClient.interruptSession).toHaveBeenCalledWith(childSessionId);
    }
  );
  test('owner publish that ends in a conflict stops active sessions', async () => {
    const user = await insertTestUser();
    const owner: EnvironmentOwner = { type: 'user', id: user.id };
    const target = await db.transaction(tx =>
      createEnvironment(tx, '', {
        owner,
        createdByUserId: user.id,
        name: 'target',
        repositories: [{ platform: 'github', repoFullName: 'acme/widgets' }],
      })
    );
    const created = await db.transaction(tx =>
      createSetupRunWithDraft(tx, '', {
        owner,
        createdByUserId: user.id,
        targetEnvironmentId: target.id,
        repositories: [{ platform: 'github', repoFullName: 'acme/widgets' }],
        requirements: 'Run tests',
        model: 'test/model',
        launchRepoFullName: 'acme/widgets',
        sandboxOptions: ['cloudflare-containers-standard-3'],
      })
    );
    await db.transaction(tx =>
      attachSetupSession(tx, {
        runId: created.runId,
        owner,
        cloudAgentSessionId: setupSessionId,
        kiloSessionId,
      })
    );
    const draft = await getEnvironment(db, created.draftEnvironmentId, owner);
    await db
      .update(runs)
      .set({
        status: 'verifying',
        data: sql`${runs.data} || ${JSON.stringify({
          pending_verification: {
            operationKey: '22222222-2222-4222-8222-222222222222',
            childSessionId,
            childKiloSessionId: kiloSessionId,
            configurationRevision: draft.configurationRevision,
            checks,
            startedAt: new Date().toISOString(),
            sandboxAllocation: draft.sandboxAllocation,
            egressAllowlist: draft.egressAllowlist,
          },
        })}::jsonb`,
      })
      .where(eq(runs.id, created.runId));
    await db.transaction(tx =>
      updateEnvironment(tx, '', {
        environmentId: target.id,
        owner,
        commands: ['echo user edit'],
      })
    );

    await expect(caller(user).publish({ runId: created.runId })).resolves.toEqual({
      status: 'publish_conflict',
    });
    expect(await getSetupRun(db, created.runId, owner)).toMatchObject({
      status: 'publish_conflict',
      data: { pending_verification: null },
    });
    expect(mockClient.interruptSession).toHaveBeenCalledWith(setupSessionId);
    expect(mockClient.interruptSession).toHaveBeenCalledWith(childSessionId);
  });
});

describe('environment setup agent procedures', () => {
  test('requires a matching authority claim', async () => {
    const user = await insertTestUser();
    const run = await runFor(user);
    await expect(caller(user).agent.getDraft({ runId: run.runId })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await expect(
      caller(user, authority(user, crypto.randomUUID(), run.draftEnvironmentId)).agent.getDraft({
        runId: run.runId,
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });
  test('getDraft exposes keys and offered allocations without secret values', async () => {
    const user = await insertTestUser();
    const run = await runFor(user);
    await db.transaction(tx =>
      updateEnvironment(tx, '', {
        environmentId: run.draftEnvironmentId,
        owner: run.owner,
        plainVars: { PUBLIC: 'test' },
      })
    );
    const draft = await caller(
      user,
      authority(user, run.runId, run.draftEnvironmentId)
    ).agent.getDraft({ runId: run.runId });
    expect(draft).toMatchObject({
      offeredSandboxAllocations: ['cloudflare-containers-standard-3'],
      secretKeys: [],
      plainVars: { PUBLIC: 'test' },
    });
    expect(draft).not.toHaveProperty('secrets');
  });
  test('verification creates a callback child and releases failed reservations', async () => {
    const user = await insertTestUser();
    const run = await runFor(user);
    const api = caller(user, authority(user, run.runId, run.draftEnvironmentId));
    mockPrepare.mockRejectedValueOnce(new Error('launch failed'));
    await expect(api.agent.startVerification({ runId: run.runId, checks })).rejects.toThrow(
      'launch failed'
    );
    expect(await getSetupRun(db, run.runId, run.owner)).toMatchObject({
      verification_count: 0,
      data: {
        pending_verification: null,
      },
    });
    mockPrepare.mockResolvedValueOnce({ cloudAgentSessionId: childSessionId, kiloSessionId });
    await api.agent.startVerification({ runId: run.runId, checks });
    expect(
      z.object({ callbackTarget: ParentCallbackTargetSchema }).parse(mockPrepare.mock.lastCall?.[0])
    ).toEqual({ callbackTarget: { url: `workspace:${setupSessionId}` } });
    expect(mockPrepare).toHaveBeenLastCalledWith(
      expect.objectContaining({
        verificationOf: { runId: run.runId },
        requestedEnvironment: { id: run.draftEnvironmentId },
        callbackTarget: { url: `workspace:${setupSessionId}` },
      })
    );
  });
  test('verification without a setup session fails before reserving or launching a child', async () => {
    const user = await insertTestUser();
    const run = await runFor(user);
    await db.update(runs).set({ cloud_agent_session_id: null }).where(eq(runs.id, run.runId));
    const before = await getSetupRun(db, run.runId, run.owner);
    await expect(
      caller(user, authority(user, run.runId, run.draftEnvironmentId)).agent.startVerification({
        runId: run.runId,
        checks,
      })
    ).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
      message: 'Setup session is not available.',
    });
    expect(mockPrepare).not.toHaveBeenCalled();
    expect(await getSetupRun(db, run.runId, run.owner)).toEqual(before);
  });
  test('duplicate check names fail before reserving or launching a verification', async () => {
    const user = await insertTestUser();
    const run = await runFor(user);
    const before = await getSetupRun(db, run.runId, run.owner);
    await expect(
      caller(user, authority(user, run.runId, run.draftEnvironmentId)).agent.startVerification({
        runId: run.runId,
        checks: [checks[0], { ...checks[0], command: 'false' }],
      })
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'Verification check names must be unique.',
    });
    expect(mockPrepare).not.toHaveBeenCalled();
    expect(await getSetupRun(db, run.runId, run.owner)).toEqual(before);
  });

  test('duplicate result names fail without clearing the pending verification', async () => {
    const user = await insertTestUser();
    const run = await runFor(user);
    const api = caller(user, authority(user, run.runId, run.draftEnvironmentId));
    mockPrepare.mockResolvedValueOnce({ cloudAgentSessionId: childSessionId, kiloSessionId });
    await api.agent.startVerification({ runId: run.runId, checks });
    const before = await getSetupRun(db, run.runId, run.owner);
    mockGetSession.mockResolvedValue({
      kiloSessionId,
      environment: { configurationRevision: 1 },
      latestPreparation: { status: 'completed', setupDurationMs: 17 },
      egress: { mode: 'allowlist', allowlist: [] },
    });
    await expect(
      api.agent.recordVerification({
        runId: run.runId,
        childSessionId,
        results: [
          { name: 'smoke', passed: true, evidence: 'ok' },
          { name: 'smoke', passed: false, evidence: 'failed command' },
        ],
      })
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'Verification result names must be unique.',
    });
    expect(await getSetupRun(db, run.runId, run.owner)).toEqual(before);
    const result = await api.agent.recordVerification({
      runId: run.runId,
      childSessionId,
      results: [{ name: 'smoke', passed: true, evidence: 'ok' }],
    });
    expect(result.verification.resultsAttested).toBe(false);
    expect(result.gate).toEqual({
      ok: false,
      reason: expect.stringContaining('attested'),
    });
  });

  test('interrupts a verification child when cancellation prevents attachment', async () => {
    const user = await insertTestUser();
    const run = await runFor(user);
    const api = caller(user, authority(user, run.runId, run.draftEnvironmentId));
    mockPrepare.mockImplementationOnce(async () => {
      await db.transaction(tx => cancelSetupRun(tx, { runId: run.runId, owner: run.owner }));
      return { cloudAgentSessionId: childSessionId, kiloSessionId };
    });
    await expect(api.agent.startVerification({ runId: run.runId, checks })).rejects.toMatchObject({
      code: 'CONFLICT',
    });
    expect(mockClient.interruptSession).toHaveBeenCalledWith(childSessionId);
    expect((await getSetupRun(db, run.runId, run.owner)).status).toBe('cancelled');
  });

  test('a pending Worker launch blocks a second verification before child attachment', async () => {
    const user = await insertTestUser();
    const run = await runFor(user);
    const api = caller(user, authority(user, run.runId, run.draftEnvironmentId));
    let releaseLaunch: (result: {
      cloudAgentSessionId: string;
      kiloSessionId: string;
    }) => void = () => {};
    let markLaunchStarted: () => void = () => {};
    const launchStarted = new Promise<void>(resolve => {
      markLaunchStarted = resolve;
    });
    const launchResult = new Promise<{ cloudAgentSessionId: string; kiloSessionId: string }>(
      resolve => {
        releaseLaunch = resolve;
      }
    );
    mockPrepare.mockImplementationOnce(async () => {
      markLaunchStarted();
      return launchResult;
    });
    const first = api.agent.startVerification({ runId: run.runId, checks });
    await launchStarted;
    try {
      await expect(api.agent.startVerification({ runId: run.runId, checks })).rejects.toMatchObject(
        {
          code: 'CONFLICT',
        }
      );
      expect(mockPrepare).toHaveBeenCalledTimes(1);
    } finally {
      releaseLaunch({ cloudAgentSessionId: childSessionId, kiloSessionId });
      await first;
    }
    expect(await getSetupRun(db, run.runId, run.owner)).toMatchObject({
      verification_count: 1,
      status: 'verifying',
      data: {
        pending_verification: { childSessionId },
      },
    });
  });
  test('recordVerification uses observed preparation and rejects stale revisions at the gate', async () => {
    const user = await insertTestUser();
    const run = await runFor(user);
    const api = caller(user, authority(user, run.runId, run.draftEnvironmentId));
    const reserved = await db.transaction(tx =>
      reserveVerification(tx, { runId: run.runId, owner: run.owner, checks })
    );
    if (reserved.status !== 'reserved') throw new Error('Expected reservation');
    await db.transaction(tx =>
      attachVerificationChild(tx, {
        runId: run.runId,
        owner: run.owner,
        operationKey: reserved.operationKey,
        childSessionId,
        childKiloSessionId: kiloSessionId,
      })
    );
    await db.transaction(tx =>
      updateEnvironment(tx, '', {
        environmentId: run.draftEnvironmentId,
        owner: run.owner,
        commands: ['true'],
      })
    );
    mockGetSession.mockResolvedValue({
      kiloSessionId,
      environment: { configurationRevision: 1 },
      latestPreparation: { status: 'completed', setupDurationMs: 17 },
      egress: { mode: 'allowlist', allowlist: [] },
      execution: { status: 'completed' },
    });
    const result = await api.agent.recordVerification({
      runId: run.runId,
      childSessionId,
      results: [{ name: 'smoke', passed: true, evidence: 'ok' }],
    });
    expect(result.verification).toMatchObject({
      preparation: 'completed',
      configurationRevision: 1,
      setupDurationMs: 17,
    });
    expect(result.gate).toEqual({ ok: false, reason: expect.stringContaining('revision') });
    expect((await getSetupRun(db, run.runId, run.owner)).data.last_verification).toMatchObject({
      preparation: 'completed',
      setupDurationMs: 17,
    });
  });
  test('complete rejects missing verification without publishing', async () => {
    const user = await insertTestUser();
    const run = await runFor(user);
    await expect(
      caller(user, authority(user, run.runId, run.draftEnvironmentId)).agent.complete({
        runId: run.runId,
        summary: 'done',
      })
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect((await getEnvironment(db, run.draftEnvironmentId, run.owner)).isDraft).toBe(true);
  });
});

async function verifyRun(run: Awaited<ReturnType<typeof runFor>>) {
  const draft = await getEnvironment(db, run.draftEnvironmentId, run.owner);
  const reservation = await db.transaction(tx =>
    reserveVerification(tx, { runId: run.runId, owner: run.owner, checks })
  );
  if (reservation.status !== 'reserved') throw new Error('Expected reservation');
  await db.transaction(tx =>
    attachVerificationChild(tx, {
      runId: run.runId,
      owner: run.owner,
      operationKey: reservation.operationKey,
      childSessionId,
      childKiloSessionId: kiloSessionId,
    })
  );
  await db.transaction(tx =>
    recordVerification(tx, {
      runId: run.runId,
      owner: run.owner,
      childSessionId,
      verification: {
        childSessionId,
        childKiloSessionId: kiloSessionId,
        configurationRevision: draft.configurationRevision,
        preparation: 'completed',
        preparationError: null,
        setupDurationMs: 10,
        egressMode: draft.egressMode,
        egressAllowlist: [...(draft.egressAllowlist ?? []), ...draft.egressRequiredHosts],
        checks,
        results: [{ name: 'smoke', passed: true, evidence: 'ok' }],
        resultsAttested: true,
        recordedAt: new Date().toISOString(),
      },
    })
  );
}

describe('environment setup integration boundaries', () => {
  test('full access requires explicit owner publication after full-access verification with user-set required hosts', async () => {
    const user = await insertTestUser();
    const owner: EnvironmentOwner = { type: 'user', id: user.id };
    const created = await caller(user).start({
      repositories,
      requirements: 'Run tests',
      model: 'test/model',
      egressMode: 'unrestricted',
    });
    const run = await getSetupRun(db, created.runId, owner);
    if (!run.draft_environment_id) throw new Error('Expected draft');
    const api = caller(user, authority(user, run.id, run.draft_environment_id));
    await db.transaction(tx =>
      updateEnvironment(tx, '', {
        owner,
        environmentId: run.draft_environment_id!,
        requiredHosts: ['registry.npmjs.org'],
      })
    );
    mockPrepare.mockResolvedValue({ cloudAgentSessionId: childSessionId, kiloSessionId });
    await api.agent.startVerification({ runId: run.id, checks });
    mockGetSession.mockResolvedValue({
      kiloSessionId,
      environment: { configurationRevision: 2 },
      latestPreparation: { status: 'completed' },
      egress: { mode: 'unrestricted' },
    });
    const recorded = await api.agent.recordVerification({
      runId: run.id,
      childSessionId,
      results: [{ name: 'smoke', passed: true, evidence: 'ok' }],
    });
    expect(recorded.verification.resultsAttested).toBe(false);
    expect(recorded.gate).toEqual({
      ok: false,
      reason: expect.stringContaining('attested'),
    });
    await expect(
      api.agent.complete({
        runId: run.id,
        summary: 'Full access selected; restricted access with registry.npmjs.org is recommended.',
      })
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect(
      (await getSetupRun(db, run.id, { type: 'user', id: user.id })).data.network_requests
    ).toEqual([]);
    expect(
      await getEnvironment(db, run.draft_environment_id, { type: 'user', id: user.id })
    ).toMatchObject({
      isDraft: true,
      egressMode: 'unrestricted',
      egressRequiredHosts: ['registry.npmjs.org'],
    });
  });
  test('discovers hosts, requires denied verification evidence, waits for approval, then requires explicit owner publication', async () => {
    const user = await insertTestUser();
    const run = await runFor(user);
    const api = caller(user, authority(user, run.runId, run.draftEnvironmentId));
    mockGetEgressAudit.mockResolvedValue({
      records: [
        { hostname: 'registry.npmjs.org', decision: 'allowed' },
        { hostname: 'telemetry.example.com', decision: 'allowed' },
      ],
      nextCursor: null,
    });
    const draft = await api.agent.getDraft({ runId: run.runId });
    expect(draft).not.toHaveProperty('network');
    expect(mockGetEgressAudit).not.toHaveBeenCalled();
    mockPrepare.mockResolvedValue({ cloudAgentSessionId: childSessionId, kiloSessionId });
    await api.agent.startVerification({ runId: run.runId, checks });
    await db.transaction(tx =>
      addNetworkRequests(tx, {
        runId: run.runId,
        owner: run.owner,
        requests: [
          {
            host: 'registry.npmjs.org',
            reason: 'Install dependencies',
            evidence: { sessionId: childSessionId, requestCount: 1 },
          },
          {
            host: 'telemetry.example.com',
            reason: 'Optional tool telemetry',
            evidence: { sessionId: childSessionId, requestCount: 1 },
          },
        ],
      })
    );
    expect((await getSetupRun(db, run.runId, run.owner)).data.network_requests[0]).toMatchObject({
      state: 'pending',
      evidence: { sessionId: childSessionId, requestCount: 1 },
    });
    await expect(api.agent.startVerification({ runId: run.runId, checks })).rejects.toMatchObject({
      code: 'CONFLICT',
      message: expect.stringContaining('review the discovered network hosts'),
    });
    expect(mockPrepare).toHaveBeenCalledTimes(1);

    await caller(user).resolveNetworkRequests({
      runId: run.runId,
      approved: ['registry.npmjs.org'],
      declined: ['telemetry.example.com'],
    });
    const approved = await getEnvironment(db, run.draftEnvironmentId, run.owner);
    expect(approved).toMatchObject({
      egressMode: 'allowlist',
      egressRequiredHosts: ['registry.npmjs.org'],
    });
    expect(
      (await getEnvironment(db, run.draftEnvironmentId, run.owner)).egressRequiredHosts
    ).toContain('registry.npmjs.org');
    mockPrepare.mockResolvedValue({ cloudAgentSessionId: childSessionId, kiloSessionId });
    await api.agent.startVerification({ runId: run.runId, checks });
    mockGetSession.mockResolvedValue({
      kiloSessionId,
      environment: { configurationRevision: approved.configurationRevision },
      latestPreparation: { status: 'completed' },
      egress: { mode: 'unrestricted' },
    });
    expect(
      (
        await api.agent.recordVerification({
          runId: run.runId,
          childSessionId,
          results: [{ name: 'smoke', passed: true, evidence: 'ok' }],
        })
      ).gate
    ).toEqual({ ok: false, reason: expect.stringContaining('different network mode') });
    await expect(api.agent.complete({ runId: run.runId, summary: 'done' })).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
    });

    await api.agent.startVerification({ runId: run.runId, checks });
    mockGetSession.mockResolvedValue({
      kiloSessionId,
      environment: { configurationRevision: approved.configurationRevision },
      latestPreparation: { status: 'completed' },
      egress: { mode: 'allowlist', allowlist: ['registry.npmjs.org'] },
    });
    const recorded = await api.agent.recordVerification({
      runId: run.runId,
      childSessionId,
      results: [{ name: 'smoke', passed: true, evidence: 'ok' }],
    });
    expect(recorded.verification.resultsAttested).toBe(false);
    expect(recorded.gate).toEqual({
      ok: false,
      reason: expect.stringContaining('attested'),
    });
    await expect(
      api.agent.complete({ runId: run.runId, summary: 'Verified with approved hosts' })
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect(await getEnvironment(db, run.draftEnvironmentId, run.owner)).toMatchObject({
      isDraft: true,
      egressMode: 'allowlist',
      egressRequiredHosts: ['registry.npmjs.org'],
    });
  });

  test('completed verification publishes a new environment', async () => {
    const user = await insertTestUser();
    const run = await runFor(user);
    await verifyRun(run);
    const result = await caller(
      user,
      authority(user, run.runId, run.draftEnvironmentId)
    ).agent.complete({ runId: run.runId, summary: 'Tests pass' });
    expect(result).toMatchObject({ status: 'published' });
    expect(await getEnvironment(db, run.draftEnvironmentId, run.owner)).toMatchObject({
      isDraft: false,
    });
    expect(await getSetupRun(db, run.runId, run.owner)).toMatchObject({
      status: 'published',
      data: {
        summary: 'Tests pass',
      },
    });
  });
  test('deleting a published environment clears its reference and disables revert', async () => {
    const user = await insertTestUser();
    const run = await runFor(user);
    await verifyRun(run);
    await caller(user, authority(user, run.runId, run.draftEnvironmentId)).agent.complete({
      runId: run.runId,
      summary: 'Tests pass',
    });
    expect(await caller(user).get({ runId: run.runId })).toMatchObject({ canRevert: true });
    await deleteEnvironment(db, run.draftEnvironmentId, run.owner);
    expect((await getSetupRun(db, run.runId, run.owner)).published_environment_id).toBeNull();
    expect(await caller(user).get({ runId: run.runId })).toMatchObject({ canRevert: false });
    await expect(caller(user).revert({ runId: run.runId })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
  });

  test('repeated completion preserves the published summary and environment', async () => {
    const user = await insertTestUser();
    const run = await runFor(user);
    await verifyRun(run);
    const api = caller(user, authority(user, run.runId, run.draftEnvironmentId));
    await api.agent.complete({ runId: run.runId, summary: 'Published summary' });
    const before = await getSetupRun(db, run.runId, run.owner);
    const environment = await getEnvironment(db, run.draftEnvironmentId, run.owner);
    await expect(
      api.agent.complete({ runId: run.runId, summary: 'Unauthorized summary' })
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(await getSetupRun(db, run.runId, run.owner)).toEqual(before);
    expect(await getEnvironment(db, run.draftEnvironmentId, run.owner)).toEqual(environment);
  });
  test('cancellation that wins completion preserves the summary and draft', async () => {
    const user = await insertTestUser();
    const run = await runFor(user);
    await verifyRun(run);
    const draft = await getEnvironment(db, run.draftEnvironmentId, run.owner);
    let cancel = Promise.resolve();
    const transaction = db.transaction.bind(db);
    mockBeforePublish.mockImplementationOnce(() => {
      cancel = transaction(tx => cancelSetupRun(tx, { runId: run.runId, owner: run.owner }));
    });
    const transactionSpy = jest.spyOn(db, 'transaction').mockImplementation(async (...args) => {
      await cancel;
      return transaction(...args);
    });
    try {
      await expect(
        caller(user, authority(user, run.runId, run.draftEnvironmentId)).agent.complete({
          runId: run.runId,
          summary: 'Unauthorized summary',
        })
      ).rejects.toMatchObject({ code: 'CONFLICT' });
    } finally {
      transactionSpy.mockRestore();
    }
    expect(await getSetupRun(db, run.runId, run.owner)).toMatchObject({
      status: 'cancelled',
      data: {
        summary: null,
      },
    });
    expect(await getEnvironment(db, run.draftEnvironmentId, run.owner)).toEqual(draft);
  });
  test.each(['failed', 'publish_conflict'] as const)(
    'agent failure preserves a %s user decision',
    async status => {
      const user = await insertTestUser();
      const run = await runFor(user);
      await db
        .update(runs)
        .set({
          status,
          data: sql`${runs.data} || ${JSON.stringify({
            status_reason: 'agent_failed',
            status_detail: 'Original reason',
          })}::jsonb`,
        })
        .where(eq(runs.id, run.runId));
      const before = await getSetupRun(db, run.runId, run.owner);
      const draft = await getEnvironment(db, run.draftEnvironmentId, run.owner);
      await expect(
        caller(user, authority(user, run.runId, run.draftEnvironmentId)).agent.fail({
          runId: run.runId,
          reason: 'Replacement reason',
        })
      ).rejects.toMatchObject({ code: 'CONFLICT' });
      expect(await getSetupRun(db, run.runId, run.owner)).toEqual(before);
      expect(await getEnvironment(db, run.draftEnvironmentId, run.owner)).toEqual(draft);
    }
  );
  test.each(['running', 'needs_input', 'verifying'] as const)(
    'agent can fail a %s run',
    async status => {
      const user = await insertTestUser();
      const run = await runFor(user);
      await db.update(runs).set({ status }).where(eq(runs.id, run.runId));
      expect(
        await caller(user, authority(user, run.runId, run.draftEnvironmentId)).agent.fail({
          runId: run.runId,
          reason: 'Cannot continue',
        })
      ).toEqual({ status: 'failed' });
      expect(await getSetupRun(db, run.runId, run.owner)).toMatchObject({
        status: 'failed',
        draft_environment_id: run.draftEnvironmentId,
        data: {
          status_reason: 'agent_failed',
          status_detail: 'Cannot continue',
        },
      });
    }
  );
  test('completion preserves target edits and reports conflict', async () => {
    const user = await insertTestUser();
    const owner: EnvironmentOwner = { type: 'user', id: user.id };
    const target = await db.transaction(tx =>
      createEnvironment(tx, '', {
        owner,
        createdByUserId: user.id,
        name: 'target',
        repositories: [{ platform: 'github', repoFullName: 'acme/widgets' }],
      })
    );
    const created = await db.transaction(tx =>
      createSetupRunWithDraft(tx, '', {
        owner,
        createdByUserId: user.id,
        targetEnvironmentId: target.id,
        repositories: [{ platform: 'github', repoFullName: 'acme/widgets' }],
        requirements: 'Run tests',
        model: 'test/model',
        launchRepoFullName: 'acme/widgets',
        sandboxOptions: ['cloudflare-containers-standard-3'],
      })
    );
    await db.transaction(tx =>
      attachSetupSession(tx, {
        runId: created.runId,
        owner,
        cloudAgentSessionId: setupSessionId,
        kiloSessionId,
      })
    );
    await verifyRun({ ...created, owner });
    await db.transaction(tx =>
      updateEnvironment(tx, '', { environmentId: target.id, owner, commands: ['echo user edit'] })
    );
    expect(
      await caller(user, authority(user, created.runId, created.draftEnvironmentId)).agent.complete(
        { runId: created.runId, summary: 'done' }
      )
    ).toMatchObject({ status: 'publish_conflict' });
    expect((await getEnvironment(db, target.id, owner)).commands).toEqual(['echo user edit']);
  });
  test('secret resolution follows up with keys and excludes saved values', async () => {
    const user = await insertTestUser();
    const run = await runFor(user);
    await db.transaction(tx =>
      addSecretRequests(tx, {
        runId: run.runId,
        owner: run.owner,
        requests: [{ key: 'TEST_TOKEN', reason: 'tests', references: [] }],
      })
    );
    const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const key = Buffer.from(publicKey.export({ type: 'spki', format: 'pem' })).toString('base64');
    await db.transaction(tx =>
      updateEnvironment(tx, key, {
        environmentId: run.draftEnvironmentId,
        owner: run.owner,
        secrets: [{ key: 'TEST_TOKEN', value: 'private-value-must-stay-hidden' }],
      })
    );
    const result = await caller(user).resolveSecretRequests({ runId: run.runId, skipped: [] });
    expect(result).toMatchObject({ provided: ['TEST_TOKEN'], resumed: true });
    const followUp = JSON.stringify(mockSendMessage.mock.calls);
    expect(followUp).toContain('TEST_TOKEN');
    expect(followUp).not.toContain('private-value-must-stay-hidden');
    const draft = await caller(
      user,
      authority(user, run.runId, run.draftEnvironmentId)
    ).agent.getDraft({ runId: run.runId });
    expect(draft.secretKeys).toEqual(['TEST_TOKEN']);
    expect(JSON.stringify(draft)).not.toContain('private-value-must-stay-hidden');
  });
  test('failed input follow-up retains resolution and can resume the idle parent with its stored model', async () => {
    const user = await insertTestUser();
    const run = await runFor(user);
    await db.transaction(tx =>
      addSecretRequests(tx, {
        runId: run.runId,
        owner: run.owner,
        requests: [{ key: 'OPTIONAL_TOKEN', reason: 'Optional integration', references: [] }],
      })
    );
    mockGetSession.mockResolvedValue({
      execution: null,
      latestPreparation: { status: 'completed' },
    });
    mockSendMessage.mockRejectedValueOnce(new Error('Temporary message delivery failure'));
    const api = caller(user);
    expect(
      await api.resolveSecretRequests({ runId: run.runId, skipped: ['OPTIONAL_TOKEN'] })
    ).toMatchObject({ resumed: true, skipped: ['OPTIONAL_TOKEN'] });
    const idle = await api.get({ runId: run.runId });
    expect(idle).toMatchObject({
      status: 'running',
      agentState: { kind: 'idle' },
      secretRequests: [{ key: 'OPTIONAL_TOKEN', state: 'skipped' }],
    });
    expect(canContinueEnvironmentSetup(idle)).toBe(true);
    expect(await api.resume({ runId: run.runId })).toEqual({ status: 'running' });
    expect(mockSendMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({
        cloudAgentSessionId: setupSessionId,
        payload: expect.objectContaining({ model: 'test/model', variant: 'test-variant' }),
      })
    );
    mockGetSession.mockResolvedValue({ execution: { status: 'running' } });
    expect(await api.get({ runId: run.runId })).toMatchObject({ agentState: { kind: 'working' } });
    expect(
      await caller(user, authority(user, run.runId, run.draftEnvironmentId)).agent.updateDraft({
        runId: run.runId,
        expectedRevision: 1,
        script: 'echo continued',
      })
    ).toBeDefined();
    expect((await getEnvironment(db, run.draftEnvironmentId, run.owner)).commands).toEqual([
      'echo continued',
    ]);
  });
  test.each([
    [{ execution: null }, 'idle'],
    [{ execution: { status: 'completed' } }, 'idle'],
    [{ execution: null, latestPreparation: { status: 'running' } }, 'working'],
    [{ execution: { status: 'pending' } }, 'working'],
  ] as const)('maps parent execution %j to %s', async (session, kind) => {
    const user = await insertTestUser();
    const run = await runFor(user);
    mockGetSession.mockResolvedValue(session);
    expect(await caller(user).get({ runId: run.runId })).toMatchObject({ agentState: { kind } });
  });
  test('failed parent reads remain unknown', async () => {
    const user = await insertTestUser();
    const run = await runFor(user);
    mockGetSession.mockRejectedValueOnce(new Error('Unavailable'));
    expect(await caller(user).get({ runId: run.runId })).toMatchObject({
      agentState: { kind: 'unknown' },
    });
  });
  test('member claims cannot use agent tools after role revocation', async () => {
    const user = await insertTestUser();
    const org = await createTestOrganization('Setup org', user.id, 0);
    const member = await insertTestUser();
    await addUserToOrganization(org.id, member.id, 'member');
    const run = await runFor(user, { type: 'organization', id: org.id });
    await expect(
      caller(member, authority(member, run.runId, run.draftEnvironmentId, org.id)).agent.getDraft({
        runId: run.runId,
      })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  });
  test('setup agent tokens cannot request network hosts or set required hosts', async () => {
    const user = await insertTestUser();
    const run = await runFor(user);
    await verifyRun(run);
    await db.transaction(tx =>
      updateEnvironment(tx, '', {
        environmentId: run.draftEnvironmentId,
        owner: run.owner,
        egressMode: 'allowlist',
        egressAllowlist: [],
      })
    );
    const setupAuthority = authority(user, run.runId, run.draftEnvironmentId);
    expect(cloudAgentAuthorityProcedures(setupAuthority)).not.toContain(
      'cloudEnvironments.setupRuns.agent.requestNetworkHosts'
    );
    const api = caller(user, setupAuthority);
    const draft = await api.agent.getDraft({ runId: run.runId });
    await expect(
      api.agent.updateDraft({
        runId: run.runId,
        expectedRevision: draft.configurationRevision,
        requiredHosts: ['registry.npmjs.org'],
      } as never)
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(
      (await getEnvironment(db, run.draftEnvironmentId, run.owner)).egressRequiredHosts
    ).toEqual([]);
    expect((await getSetupRun(db, run.runId, run.owner)).data.network_requests).toEqual([]);
  });

  test('full access rejects agent requiredHosts updates and leaves network state unchanged', async () => {
    const user = await insertTestUser();
    const run = await runFor(user);
    await db.transaction(tx =>
      updateEnvironment(tx, '', {
        owner: run.owner,
        environmentId: run.draftEnvironmentId,
        egressMode: 'unrestricted',
      })
    );
    const api = caller(user, authority(user, run.runId, run.draftEnvironmentId));
    const draft = await api.agent.getDraft({ runId: run.runId });
    expect(draft).not.toHaveProperty('network');
    await expect(
      api.agent.updateDraft({
        runId: run.runId,
        expectedRevision: draft.configurationRevision,
        requiredHosts: ['registry.npmjs.org'],
      } as never)
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(
      (await getEnvironment(db, run.draftEnvironmentId, run.owner)).egressRequiredHosts
    ).toEqual([]);
    expect((await getSetupRun(db, run.runId, run.owner)).data.network_requests).toEqual([]);
  });
});
