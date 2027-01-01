import { TRPCError } from '@trpc/server';
import {
  cloud_agent_environment_setup_runs,
  cloud_agent_environments,
  type CloudAgentEnvironmentSetupRun,
  type User,
} from '@kilocode/db/schema';
import type * as Profile from '@kilocode/cloud-agent-profile';
import { db as mockDb } from '@kilocode/web-shared/lib/drizzle';
import type { TRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import type * as DiffModule from './diff';
import {
  setupRunBySessionWithToken,
  setupRunCompactToken,
  setupRunListCompactToken,
  setupRunListResponses,
  setupRunResponse,
  setupRunResponses,
  setupRunsForEnvironmentWithTokens,
} from './read';

const mockDbSelect = jest.fn();
const mockLegacyMint = jest.fn();
const mockCreateClient = jest.fn();
const mockLegacyGetSession = jest.fn();
const mockUtsRead = jest.fn();
const mockGetEnvironment = jest.fn();
const mockGetEnvironments = jest.fn();
const mockGetEnvironmentNames = jest.fn();
const mockBuildSetupRunDiff = jest.fn();

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  db: { select: (selection: Record<string, unknown>) => mockDbSelect(selection) },
}));
jest.mock('./diff', () => ({
  ...jest.requireActual<typeof DiffModule>('./diff'),
  buildSetupRunDiff: (...args: unknown[]) => mockBuildSetupRunDiff(...args),
}));
jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));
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
jest.mock('@kilocode/cloud-agent-profile', () => {
  const actual = jest.requireActual<typeof Profile>('@kilocode/cloud-agent-profile');
  return {
    ...actual,
    getEnvironment: (...args: unknown[]) => mockGetEnvironment(...args),
    getEnvironments: (...args: unknown[]) => mockGetEnvironments(...args),
    getEnvironmentNames: (...args: unknown[]) => mockGetEnvironmentNames(...args),
  };
});

type FakeQueryChain = {
  from: (table: unknown) => FakeQueryChain;
  where: () => FakeQueryChain;
  orderBy: () => FakeQueryChain;
  limit: () => FakeQueryChain;
  then: (
    resolve: (value: unknown[]) => unknown,
    reject?: (reason: unknown) => unknown
  ) => Promise<unknown>;
};

const dbSelectCalls: Array<{ table: 'runs' | 'environments' | 'other'; selection: unknown }> = [];
let dbSelectResults: { runs?: unknown[]; environments?: unknown[] } = {};

function installFakeDbSelect() {
  mockDbSelect.mockImplementation((selection: Record<string, unknown>) => {
    let table: 'runs' | 'environments' | 'other' = 'other';
    const chain: FakeQueryChain = {
      from(next) {
        table =
          next === cloud_agent_environment_setup_runs
            ? 'runs'
            : next === cloud_agent_environments
              ? 'environments'
              : 'other';
        dbSelectCalls.push({ table, selection });
        return chain;
      },
      where: () => chain,
      orderBy: () => chain,
      limit: () => chain,
      then(resolve, reject) {
        const rows =
          table === 'runs'
            ? (dbSelectResults.runs ?? [])
            : table === 'environments'
              ? (dbSelectResults.environments ?? [])
              : [];
        return Promise.resolve(rows).then(resolve, reject);
      },
    };
    return chain;
  });
}

const user = { id: 'synthetic-user' } as User;
const owner = { type: 'user', id: user.id } as const;
const sessionId = 'workspace_84e4feae-4ad1-417d-8174-d733b7452a2f';
const draftEnvironmentId = '11111111-1111-4111-8111-111111111111';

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
    draft_environment_id: draftEnvironmentId,
    target_environment_id: null,
    cloud_agent_session_id: sessionId,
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

function environmentResponse(id: string, name: string) {
  return {
    id,
    name,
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
  };
}

function context(): TRPCContext {
  return {
    user,
    scopedUtsBrowserSession: true,
    headersList: new Headers(),
    webSessionId: 'synthetic-web-session',
    webSessionPepper: null,
  } as unknown as TRPCContext;
}

const ctx = context();

beforeEach(() => {
  jest.resetAllMocks();
  dbSelectCalls.length = 0;
  dbSelectResults = {};
  installFakeDbSelect();
  mockGetEnvironment.mockResolvedValue(null);
  mockGetEnvironments.mockResolvedValue(new Map());
  mockGetEnvironmentNames.mockResolvedValue(new Map());
  mockBuildSetupRunDiff.mockReturnValue(null);
  mockLegacyMint.mockResolvedValue({ token: 'legacy-control-token' });
  mockCreateClient.mockReturnValue({ getSession: mockLegacyGetSession });
  mockLegacyGetSession.mockResolvedValue({ execution: { status: 'completed' } });
  mockUtsRead.mockResolvedValue({ execution: { status: 'running' } });
});

afterEach(() => {
  jest.restoreAllMocks();
});

it('takes the agent state from the scoped read when the flag selects it', async () => {
  const response = await setupRunResponse(runFixture(), owner, ctx, undefined);

  expect(response.agentState).toEqual({ kind: 'working' });
  expect(mockUtsRead).toHaveBeenCalledWith(ctx, sessionId);
  expect(mockLegacyMint).not.toHaveBeenCalled();
  expect(mockLegacyGetSession).not.toHaveBeenCalled();
});

it('batches unique environment ids across runs through getEnvironments', async () => {
  const secondDraftId = '22222222-2222-4222-8222-222222222222';
  const targetId = '33333333-3333-4333-8333-333333333333';
  const runs = [
    runFixture(),
    {
      ...runFixture(),
      id: 'run-2',
      draft_environment_id: secondDraftId,
      target_environment_id: targetId,
    },
    {
      ...runFixture(),
      id: 'run-3',
      draft_environment_id: secondDraftId,
      target_environment_id: targetId,
    },
  ];
  mockGetEnvironments.mockResolvedValue(
    new Map([
      [
        draftEnvironmentId,
        {
          id: draftEnvironmentId,
          name: 'Draft environment',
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

  const responses = await setupRunResponses(runs, owner, undefined, undefined);

  expect(mockGetEnvironments).toHaveBeenCalledTimes(1);
  expect(mockGetEnvironments).toHaveBeenCalledWith(
    mockDb,
    [draftEnvironmentId, secondDraftId, targetId],
    owner
  );
  expect(mockGetEnvironment).not.toHaveBeenCalled();
  expect(responses.map(response => response.id)).toEqual(['run-1', 'run-2', 'run-3']);
  expect(responses[0].environmentName).toBe('Draft environment');
  expect(responses[1].environmentName).toBeNull();
});

it('delegates single-run responses with distinct draft and target reads to getEnvironments', async () => {
  const targetId = '44444444-4444-4444-8444-444444444444';
  const run = { ...runFixture(), target_environment_id: targetId };

  await setupRunResponse(run, owner, undefined, undefined);

  expect(mockGetEnvironments).toHaveBeenCalledTimes(1);
  expect(mockGetEnvironments).toHaveBeenCalledWith(mockDb, [draftEnvironmentId, targetId], owner);
  expect(mockGetEnvironment).not.toHaveBeenCalled();
});

it('leaves agent state null without a context so list responses skip session reads', async () => {
  const responses = await setupRunResponses([runFixture()], owner);

  expect(responses[0].agentState).toBeNull();
  expect(mockUtsRead).not.toHaveBeenCalled();
  expect(mockLegacyMint).not.toHaveBeenCalled();
  expect(mockLegacyGetSession).not.toHaveBeenCalled();
});

it('propagates NOT_FOUND errors from batched environment reads', async () => {
  mockGetEnvironments.mockRejectedValue(
    new TRPCError({ code: 'NOT_FOUND', message: 'Environment not found' })
  );

  await expect(setupRunResponses([runFixture()], owner)).rejects.toMatchObject({
    code: 'NOT_FOUND',
  });
});

it('propagates unexpected errors from batched environment reads', async () => {
  mockGetEnvironments.mockRejectedValue(
    new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'db down' })
  );

  await expect(setupRunResponses([runFixture()], owner)).rejects.toMatchObject({
    code: 'INTERNAL_SERVER_ERROR',
  });
});

it('reports unknown on a scoped refusal without falling back to the legacy read', async () => {
  mockUtsRead.mockRejectedValue(new TRPCError({ code: 'FORBIDDEN' }));
  // The legacy read would report a different state, so a fallback would be visible.
  mockLegacyGetSession.mockResolvedValue({ execution: { status: 'completed' } });

  const response = await setupRunResponse(runFixture(), owner, ctx, undefined);

  expect(response.agentState).toEqual({ kind: 'unknown' });
  expect(mockLegacyMint).not.toHaveBeenCalled();
  expect(mockLegacyGetSession).not.toHaveBeenCalled();
});

it('short-circuits list responses for empty runs and runs with no environment ids', async () => {
  expect(await setupRunListResponses([], owner)).toEqual([]);
  expect(mockGetEnvironmentNames).not.toHaveBeenCalled();

  const orphanRun = {
    ...runFixture(),
    draft_environment_id: null,
    target_environment_id: null,
    published_environment_id: null,
  };
  const responses = await setupRunListResponses([orphanRun], owner);

  expect(responses).toHaveLength(1);
  expect(responses[0].environmentName).toBeNull();
  expect(responses[0].diff).toBeNull();
  expect(responses[0].agentState).toBeNull();
  expect(mockGetEnvironmentNames).not.toHaveBeenCalled();
});

it('lists runs with one batched name read and draft-over-target precedence', async () => {
  const runs = [
    {
      ...runFixture(),
      id: 'run-draft-wins',
      draft_environment_id: 'draft-1',
      target_environment_id: 'target-1',
      published_environment_id: 'pub-1',
    },
    {
      ...runFixture(),
      id: 'run-draft-missing',
      draft_environment_id: 'draft-missing',
      target_environment_id: 'target-2',
      published_environment_id: null,
    },
    {
      ...runFixture(),
      id: 'run-published-fallback',
      draft_environment_id: null,
      target_environment_id: 'target-3',
      published_environment_id: 'pub-3',
    },
    {
      ...runFixture(),
      id: 'run-empty-draft-name',
      draft_environment_id: 'draft-empty',
      target_environment_id: 'target-4',
      published_environment_id: null,
    },
  ];
  mockGetEnvironmentNames.mockResolvedValue(
    new Map<string, string>([
      ['draft-1', 'Draft 1'],
      ['pub-1', 'Published 1'],
      ['target-1', 'Target 1'],
      ['target-2', 'Target 2'],
      ['pub-3', 'Published 3'],
      ['target-3', 'Target 3'],
      ['draft-empty', ''],
      ['target-4', 'Target 4'],
    ])
  );

  const responses = await setupRunListResponses(runs, owner);

  expect(mockGetEnvironmentNames).toHaveBeenCalledTimes(1);
  expect(mockGetEnvironmentNames).toHaveBeenCalledWith(
    mockDb,
    ['draft-1', 'pub-1', 'draft-missing', 'target-2', 'pub-3', 'draft-empty', 'target-4'],
    owner
  );
  expect(responses.map(response => response.environmentName)).toEqual([
    'Draft 1',
    'Target 2',
    'Published 3',
    '',
  ]);
  expect(responses.every(response => response.diff === null)).toBe(true);
  expect(responses.every(response => response.agentState === null)).toBe(true);
  expect(mockGetEnvironments).not.toHaveBeenCalled();
  expect(mockGetEnvironment).not.toHaveBeenCalled();
  expect(mockBuildSetupRunDiff).not.toHaveBeenCalled();
  expect(mockUtsRead).not.toHaveBeenCalled();
  expect(mockLegacyGetSession).not.toHaveBeenCalled();
});

it('propagates errors from batched name reads', async () => {
  mockGetEnvironmentNames.mockRejectedValue(
    new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'db down' })
  );

  await expect(setupRunListResponses([runFixture()], owner)).rejects.toMatchObject({
    code: 'INTERNAL_SERVER_ERROR',
  });
});

it('reads a session run with its compact token before the environment payload', async () => {
  let environmentSelectsBeforePayload = -1;
  mockGetEnvironments.mockImplementation(async () => {
    environmentSelectsBeforePayload = dbSelectCalls.filter(
      call => call.table === 'environments'
    ).length;
    return new Map([[draftEnvironmentId, environmentResponse(draftEnvironmentId, 'Draft One')]]);
  });
  dbSelectResults = {
    runs: [{ ...runFixture(), runToken: 'run-token' }],
    environments: [{ id: draftEnvironmentId, token: 'draft-token' }],
  };

  const response = await setupRunBySessionWithToken(sessionId, owner);

  expect(environmentSelectsBeforePayload).toBe(1);

  expect(response).toMatchObject({
    id: 'run-1',
    environmentName: 'Draft One',
    compactToken: setupRunCompactToken({
      runId: 'run-1',
      runToken: 'run-token',
      draftEnvironmentId,
      draftEnvironmentToken: 'draft-token',
      targetEnvironmentId: null,
      targetEnvironmentToken: null,
    }),
  });
  expect(dbSelectCalls.filter(call => call.table === 'runs')).toHaveLength(1);
  expect(dbSelectCalls.filter(call => call.table === 'environments')).toHaveLength(1);
  expect(mockGetEnvironments).toHaveBeenCalledTimes(1);
  expect(mockGetEnvironments).toHaveBeenCalledWith(mockDb, [draftEnvironmentId], owner);
});

it('returns null for an absent session run without reading environments', async () => {
  dbSelectResults = { runs: [] };

  await expect(setupRunBySessionWithToken(sessionId, owner)).resolves.toBeNull();

  expect(dbSelectCalls).toHaveLength(1);
  expect(dbSelectCalls[0]?.table).toBe('runs');
  expect(mockGetEnvironments).not.toHaveBeenCalled();
});

it('lists runs with tokens in one run query and one batched environment name/token query', async () => {
  const targetId = '55555555-5555-4555-8555-555555555555';
  mockGetEnvironments.mockResolvedValue(new Map());
  dbSelectResults = {
    runs: [
      { ...runFixture(), runToken: 'run-token-1' },
      {
        ...runFixture(),
        id: 'run-2',
        draft_environment_id: null,
        target_environment_id: targetId,
        published_environment_id: targetId,
        runToken: 'run-token-2',
      },
    ],
    environments: [
      { id: draftEnvironmentId, name: 'Draft One', token: 'draft-token' },
      { id: targetId, name: 'Target Two', token: 'target-token' },
    ],
  };

  const responses = await setupRunsForEnvironmentWithTokens(draftEnvironmentId, owner);

  expect(responses).toHaveLength(2);
  expect(responses[0]).toMatchObject({
    id: 'run-1',
    environmentName: 'Draft One',
    diff: null,
    agentState: null,
    compactToken: setupRunCompactToken({
      runId: 'run-1',
      runToken: 'run-token-1',
      draftEnvironmentId,
      draftEnvironmentToken: 'draft-token',
      targetEnvironmentId: null,
      targetEnvironmentToken: null,
    }),
  });
  expect(responses[1]).toMatchObject({
    id: 'run-2',
    environmentName: 'Target Two',
    compactToken: setupRunCompactToken({
      runId: 'run-2',
      runToken: 'run-token-2',
      draftEnvironmentId: null,
      draftEnvironmentToken: null,
      targetEnvironmentId: targetId,
      targetEnvironmentToken: 'target-token',
    }),
  });
  expect(dbSelectCalls.filter(call => call.table === 'runs')).toHaveLength(1);
  expect(dbSelectCalls.filter(call => call.table === 'environments')).toHaveLength(1);
  expect(mockGetEnvironments).not.toHaveBeenCalled();
  expect(mockGetEnvironmentNames).not.toHaveBeenCalled();
  expect(mockBuildSetupRunDiff).not.toHaveBeenCalled();
  expect(mockUtsRead).not.toHaveBeenCalled();
  expect(mockLegacyGetSession).not.toHaveBeenCalled();
});

it('combines run and environment identity, membership and values into one change token', () => {
  const base = {
    runId: 'run-1',
    runToken: 'run-token',
    draftEnvironmentId: 'draft-1',
    draftEnvironmentToken: 'draft-token',
    targetEnvironmentId: 'target-1',
    targetEnvironmentToken: 'target-token',
  } as const;
  const token = setupRunCompactToken(base);

  expect(token).not.toBe(base.runToken);
  expect(setupRunCompactToken({ ...base, runToken: 'run-token-2' })).not.toBe(token);
  expect(setupRunCompactToken({ ...base, draftEnvironmentToken: 'draft-token-2' })).not.toBe(token);
  expect(setupRunCompactToken({ ...base, targetEnvironmentToken: 'target-token-2' })).not.toBe(
    token
  );
  expect(setupRunCompactToken({ ...base, targetEnvironmentId: 'target-2' })).not.toBe(token);
  expect(setupRunCompactToken({ ...base, targetEnvironmentId: null })).not.toBe(token);
  expect(setupRunCompactToken({ ...base, targetEnvironmentToken: null })).not.toBe(token);
});

it('includes list order and membership in the compact list token', () => {
  const runs = [
    { id: 'run-1', token: 'token-1' },
    { id: 'run-2', token: 'token-2' },
  ];
  const token = setupRunListCompactToken(runs);

  expect(setupRunListCompactToken([runs[1], runs[0]])).not.toBe(token);
  expect(setupRunListCompactToken([runs[0]])).not.toBe(token);
  expect(setupRunListCompactToken([...runs, { id: 'run-3', token: 'token-3' }])).not.toBe(token);
  expect(setupRunListCompactToken([{ ...runs[0], token: 'changed' }, runs[1]])).not.toBe(token);
  expect(setupRunListCompactToken([])).toBe(setupRunListCompactToken([]));
});
