import { beforeAll, beforeEach, expect, jest, test } from '@jest/globals';
import type { CloudAgentEnvironmentSetupRun } from '@kilocode/db/schema';
import type * as Profile from '@kilocode/cloud-agent-profile';
import type { TRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import type * as TrpcInit from '@kilocode/web-shared/lib/trpc/init';
import type * as AccessModule from '@/lib/cloud-agent/environment-setup/access';
import type * as DiffModule from '@/lib/cloud-agent/environment-setup/diff';
import type * as ReadModule from '@/lib/cloud-agent/environment-setup/read';
import { createCallerFactory, createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';

const mockRequireReadOwner = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockGetEnvironmentNames = jest.fn<(...args: unknown[]) => Promise<Map<string, string>>>();
const mockGetEnvironments = jest.fn<(...args: unknown[]) => Promise<Map<string, unknown>>>();
const mockListSetupRunsForEnvironment =
  jest.fn<(...args: unknown[]) => Promise<CloudAgentEnvironmentSetupRun[]>>();
const mockListOpenSetupRunsForOwner = jest.fn<(...args: unknown[]) => Promise<unknown[]>>();
const mockSetupRunCompact = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockSetupRunBySessionCompact = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockSetupRunBySessionWithCompact = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockSetupRunsForEnvironmentCompact = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockSetupRunsForEnvironmentWithCompact = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockBuildSetupRunDiff = jest.fn<(...args: unknown[]) => null>();
const mockUtsRead = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockLegacyMint = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockCreateClient = jest.fn<(...args: unknown[]) => unknown>();
const mockLegacyGetSession = jest.fn<(...args: unknown[]) => Promise<unknown>>();

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({ db: {} }));
jest.mock('@sentry/nextjs', () => ({
  ...jest.requireActual<object>('@sentry/nextjs'),
  captureException: jest.fn(),
}));
jest.mock('./cloud-environment-setup-agent-router', () => {
  const { createTRPCRouter: createRouter } = jest.requireActual<typeof TrpcInit>(
    '@kilocode/web-shared/lib/trpc/init'
  );
  return { cloudEnvironmentSetupAgentRouter: createRouter({}) };
});
jest.mock('@/lib/cloud-agent/environment-setup/access', () => ({
  ...jest.requireActual<typeof AccessModule>('@/lib/cloud-agent/environment-setup/access'),
  requireReadOwner: (...args: unknown[]) => mockRequireReadOwner(...args),
}));
jest.mock('@/lib/auth/resource-delegation', () => ({
  createControlTokenForRequest: (...args: unknown[]) => mockLegacyMint(...args),
}));
jest.mock('@/lib/cloud-agent-next/cloud-agent-client', () => ({
  createCloudAgentNextClient: (...args: unknown[]) => mockCreateClient(...args),
  createCloudAgentNextClientForModel: jest.fn(),
}));
jest.mock('@/lib/cloud-agent-next/personal-session-read', () => ({
  readPersonalUtsSession: (...args: unknown[]) => mockUtsRead(...args),
}));
jest.mock('@/lib/cloud-agent-next/balance-check-eligibility', () => ({
  computeCloudAgentNextBalanceCheckEligibility: jest.fn(),
}));
jest.mock('@/lib/cloud-agent/environment-setup/diff', () => ({
  ...jest.requireActual<typeof DiffModule>('@/lib/cloud-agent/environment-setup/diff'),
  buildSetupRunDiff: (...args: unknown[]) => mockBuildSetupRunDiff(...args),
}));
jest.mock('@kilocode/cloud-agent-profile', () => {
  const actual = jest.requireActual<typeof Profile>('@kilocode/cloud-agent-profile');
  return {
    ...actual,
    getEnvironmentNames: (...args: unknown[]) => mockGetEnvironmentNames(...args),
    getEnvironments: (...args: unknown[]) => mockGetEnvironments(...args),
    listSetupRunsForEnvironment: (...args: unknown[]) => mockListSetupRunsForEnvironment(...args),
    listOpenSetupRunsForOwner: (...args: unknown[]) => mockListOpenSetupRunsForOwner(...args),
  };
});
jest.mock('@/lib/cloud-agent/environment-setup/read', () => {
  const actual = jest.requireActual<typeof ReadModule>('@/lib/cloud-agent/environment-setup/read');
  return {
    ...actual,
    setupRunCompact: (...args: unknown[]) => mockSetupRunCompact(...args),
    setupRunBySessionCompact: (...args: unknown[]) => mockSetupRunBySessionCompact(...args),
    setupRunBySessionWithCompact: (...args: unknown[]) => mockSetupRunBySessionWithCompact(...args),
    setupRunsForEnvironmentCompact: (...args: unknown[]) =>
      mockSetupRunsForEnvironmentCompact(...args),
    setupRunsForEnvironmentWithCompact: (...args: unknown[]) =>
      mockSetupRunsForEnvironmentWithCompact(...args),
  };
});

const user = { id: 'synthetic-user' } as TRPCContext['user'];
const owner = { type: 'user', id: user.id } as const;
const inputEnvironmentId = '00000000-0000-0000-0000-000000000000';

const runData: CloudAgentEnvironmentSetupRun['data'] = {
  requirements: 'synthetic requirements',
  model: 'synthetic/model',
  variant: null,
  launch_repo_full_name: 'synthetic/repo',
  sandbox_options: [],
  kilo_session_id: null,
  target_revision_at_fork: null,
  target_settings_at_fork: null,
  status_reason: null,
  status_detail: null,
  summary: null,
  secret_requests: [],
  network_requests: [],
  generated_secret_keys: [],
  pending_verification: null,
  last_verification: null,
  previous_configuration: null,
  published_revision: null,
  published_settings: null,
};

function runFixture(): CloudAgentEnvironmentSetupRun {
  return {
    id: 'run-1',
    owned_by_organization_id: null,
    owned_by_user_id: user.id,
    created_by_user_id: user.id,
    draft_environment_id: 'draft-1',
    target_environment_id: null,
    cloud_agent_session_id: 'session-1',
    status: 'running',
    data: runData,
    verification_count: 0,
    verification_limit: 6,
    published_environment_id: null,
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
    completed_at: null,
  };
}

async function buildCaller() {
  const { cloudEnvironmentSetupRouter } = await import('./cloud-environment-setup-router');
  return createCallerFactory(createTRPCRouter({ cloudEnvironmentSetupRouter }));
}
let callerFactory: Awaited<ReturnType<typeof buildCaller>>;

beforeAll(async () => {
  callerFactory = await buildCaller();
});

beforeEach(() => {
  jest.resetAllMocks();
  mockRequireReadOwner.mockResolvedValue(owner);
  mockListSetupRunsForEnvironment.mockResolvedValue([runFixture()]);
  mockListOpenSetupRunsForOwner.mockResolvedValue([
    {
      id: 'run-1',
      status: 'running',
      draftEnvironmentId: 'draft-1',
      targetEnvironmentId: null,
      publishedEnvironmentId: null,
    },
  ]);
  mockSetupRunCompact.mockResolvedValue({
    id: 'run-1',
    status: 'running',
    draftEnvironmentId: 'draft-1',
    targetEnvironmentId: null,
    publishedEnvironmentId: null,
    cloudAgentSessionId: 'session-1',
    token: 'compact-token',
  });
  mockSetupRunBySessionCompact.mockResolvedValue({
    id: 'run-1',
    status: 'running',
    draftEnvironmentId: 'draft-1',
    targetEnvironmentId: null,
    publishedEnvironmentId: null,
    cloudAgentSessionId: 'session-1',
    token: 'compact-token',
  });
  mockSetupRunBySessionWithCompact.mockResolvedValue({
    run: {
      id: 'run-1',
      status: 'running',
      draftEnvironmentId: 'draft-1',
      targetEnvironmentId: null,
      publishedEnvironmentId: null,
      environmentName: 'Draft One',
      diff: null,
      agentState: null,
    },
    compact: {
      id: 'run-1',
      status: 'running',
      draftEnvironmentId: 'draft-1',
      targetEnvironmentId: null,
      publishedEnvironmentId: null,
      cloudAgentSessionId: 'session-1',
      token: 'compact-token',
    },
  });
  mockSetupRunsForEnvironmentCompact.mockResolvedValue({
    token: 'list-token',
    runs: [],
  });
  mockSetupRunsForEnvironmentWithCompact.mockResolvedValue({
    runs: [],
    compact: {
      token: 'list-token',
      runs: [],
    },
  });
  mockGetEnvironmentNames.mockResolvedValue(new Map([['draft-1', 'Draft One']]));
  mockGetEnvironments.mockResolvedValue(
    new Map([
      [
        'draft-1',
        {
          id: 'draft-1',
          name: 'Draft One',
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
          plainVars: [],
          commands: [],
          startCommands: [],
          configurationRevision: 1,
          sandboxAllocation: null,
          egressMode: null,
          egressAllowlist: null,
          egressRequiredHosts: [],
          isDraft: true,
          secretKeys: [],
          networkSecrets: [],
          platform: 'github',
          repoFullName: 'synthetic/repo',
          gitlabCloneUrl: null,
          bitbucketWorkspaceUuid: null,
          bitbucketRepositoryUuid: null,
        },
      ],
    ])
  );
  mockBuildSetupRunDiff.mockReturnValue(null);
  mockUtsRead.mockResolvedValue({ execution: { status: 'running' } });
  mockLegacyMint.mockResolvedValue({ token: 'legacy-control-token' });
  mockCreateClient.mockReturnValue({ getSession: mockLegacyGetSession });
  mockLegacyGetSession.mockResolvedValue({ execution: { status: 'running' } });
});

test('listOpen returns lightweight open summaries scoped to the read owner', async () => {
  const caller = callerFactory({ user } as TRPCContext).cloudEnvironmentSetupRouter;

  const result = await caller.listOpen({});

  expect(mockRequireReadOwner).toHaveBeenCalledWith(expect.objectContaining({ user }), undefined);
  expect(mockListOpenSetupRunsForOwner).toHaveBeenCalledWith({}, owner);
  expect(mockListSetupRunsForEnvironment).not.toHaveBeenCalled();
  expect(mockGetEnvironmentNames).not.toHaveBeenCalled();
  expect(mockGetEnvironments).not.toHaveBeenCalled();
  expect(mockUtsRead).not.toHaveBeenCalled();
  expect(result).toEqual([
    {
      id: 'run-1',
      status: 'running',
      draftEnvironmentId: 'draft-1',
      targetEnvironmentId: null,
      publishedEnvironmentId: null,
    },
  ]);
});

const compactRunId = '00000000-0000-4000-8000-000000000021';

test('compact procedures use the same read owner and avoid full reads, diffs and session lookup', async () => {
  const caller = callerFactory({ user } as TRPCContext).cloudEnvironmentSetupRouter;

  await expect(caller.getCompact({ runId: compactRunId })).resolves.toMatchObject({
    id: 'run-1',
    token: 'compact-token',
  });
  await expect(
    caller.getBySessionCompact({ cloudAgentSessionId: 'session-1' })
  ).resolves.toMatchObject({ id: 'run-1', token: 'compact-token' });
  await expect(
    caller.listForEnvironmentCompact({ environmentId: inputEnvironmentId })
  ).resolves.toEqual({ token: 'list-token', runs: [] });

  expect(mockRequireReadOwner).toHaveBeenCalledTimes(3);
  expect(mockRequireReadOwner).toHaveBeenCalledWith(expect.objectContaining({ user }), undefined);
  expect(mockSetupRunCompact).toHaveBeenCalledWith(compactRunId, owner);
  expect(mockSetupRunBySessionCompact).toHaveBeenCalledWith('session-1', owner);
  expect(mockSetupRunsForEnvironmentCompact).toHaveBeenCalledWith(inputEnvironmentId, owner);
  expect(mockListSetupRunsForEnvironment).not.toHaveBeenCalled();
  expect(mockGetEnvironments).not.toHaveBeenCalled();
  expect(mockGetEnvironmentNames).not.toHaveBeenCalled();
  expect(mockBuildSetupRunDiff).not.toHaveBeenCalled();
  expect(mockUtsRead).not.toHaveBeenCalled();
  expect(mockLegacyGetSession).not.toHaveBeenCalled();
});

test('compact procedures reject a reader that is not allowed to read', async () => {
  const { TRPCError } = await import('@trpc/server');
  mockRequireReadOwner.mockRejectedValue(new TRPCError({ code: 'FORBIDDEN' }));
  const caller = callerFactory({ user } as TRPCContext).cloudEnvironmentSetupRouter;

  await expect(caller.getCompact({ runId: compactRunId })).rejects.toMatchObject({
    code: 'FORBIDDEN',
  });
  await expect(
    caller.getBySessionCompact({ cloudAgentSessionId: 'session-1' })
  ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  await expect(
    caller.listForEnvironmentCompact({ environmentId: inputEnvironmentId })
  ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  expect(mockSetupRunCompact).not.toHaveBeenCalled();
  expect(mockSetupRunBySessionCompact).not.toHaveBeenCalled();
  expect(mockSetupRunsForEnvironmentCompact).not.toHaveBeenCalled();
});

test('withCompact procedures use the read owner and return combined payloads', async () => {
  const caller = callerFactory({ user } as TRPCContext).cloudEnvironmentSetupRouter;

  await expect(
    caller.getBySessionWithCompact({ cloudAgentSessionId: 'session-1' })
  ).resolves.toMatchObject({
    run: { id: 'run-1', environmentName: 'Draft One' },
    compact: { id: 'run-1', token: 'compact-token' },
  });
  await expect(
    caller.listForEnvironmentWithCompact({ environmentId: inputEnvironmentId })
  ).resolves.toEqual({ runs: [], compact: { token: 'list-token', runs: [] } });

  expect(mockRequireReadOwner).toHaveBeenCalledTimes(2);
  expect(mockRequireReadOwner).toHaveBeenCalledWith(expect.objectContaining({ user }), undefined);
  expect(mockSetupRunBySessionWithCompact).toHaveBeenCalledWith(
    'session-1',
    owner,
    expect.objectContaining({ user }),
    undefined
  );
  expect(mockSetupRunsForEnvironmentWithCompact).toHaveBeenCalledWith(inputEnvironmentId, owner);
  expect(mockGetEnvironments).not.toHaveBeenCalled();
  expect(mockGetEnvironmentNames).not.toHaveBeenCalled();
  expect(mockBuildSetupRunDiff).not.toHaveBeenCalled();
});

test('withCompact procedures reject a reader that is not allowed to read', async () => {
  const { TRPCError } = await import('@trpc/server');
  mockRequireReadOwner.mockRejectedValue(new TRPCError({ code: 'FORBIDDEN' }));
  const caller = callerFactory({ user } as TRPCContext).cloudEnvironmentSetupRouter;

  await expect(
    caller.getBySessionWithCompact({ cloudAgentSessionId: 'session-1' })
  ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  await expect(
    caller.listForEnvironmentWithCompact({ environmentId: inputEnvironmentId })
  ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  expect(mockSetupRunBySessionWithCompact).not.toHaveBeenCalled();
  expect(mockSetupRunsForEnvironmentWithCompact).not.toHaveBeenCalled();
});

test('listForEnvironment reads environment names without loading vars or computing diffs', async () => {
  const caller = callerFactory({ user } as TRPCContext).cloudEnvironmentSetupRouter;

  const result = await caller.listForEnvironment({
    environmentId: inputEnvironmentId,
  });

  expect(mockRequireReadOwner).toHaveBeenCalledWith(expect.objectContaining({ user }), undefined);
  expect(mockListSetupRunsForEnvironment).toHaveBeenCalledWith({}, inputEnvironmentId, owner);
  expect(mockGetEnvironmentNames).toHaveBeenCalledTimes(1);
  expect(mockGetEnvironmentNames).toHaveBeenCalledWith({}, ['draft-1'], owner);
  expect(mockGetEnvironments).not.toHaveBeenCalled();
  expect(mockBuildSetupRunDiff).not.toHaveBeenCalled();
  expect(mockUtsRead).not.toHaveBeenCalled();
  expect(mockLegacyGetSession).not.toHaveBeenCalled();
  expect(mockLegacyMint).not.toHaveBeenCalled();
  expect(result).toHaveLength(1);
  expect(result[0]).toMatchObject({
    id: 'run-1',
    draftEnvironmentId: 'draft-1',
    environmentName: 'Draft One',
    diff: null,
    agentState: null,
  });
});
