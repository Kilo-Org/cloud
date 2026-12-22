import { TRPCError } from '@trpc/server';
import type { CloudAgentEnvironmentSetupRun, User } from '@kilocode/db/schema';
import type * as Profile from '@kilocode/cloud-agent-profile';
import type { TRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import { setupRunListResponses, setupRunResponse } from './read';

const mockLegacyMint = jest.fn();
const mockCreateClient = jest.fn();
const mockLegacyGetSession = jest.fn();
const mockUtsRead = jest.fn();
const mockGetEnvironment = jest.fn();
const mockGetEnvironmentNames = jest.fn();

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({ db: {} }));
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
    getEnvironmentNames: (...args: unknown[]) => mockGetEnvironmentNames(...args),
  };
});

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

function runFixture(
  overrides: Partial<CloudAgentEnvironmentSetupRun> = {}
): CloudAgentEnvironmentSetupRun {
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
    ...overrides,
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
  mockGetEnvironment.mockResolvedValue(null);
  mockGetEnvironmentNames.mockResolvedValue(new Map());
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

it('reports unknown on a scoped refusal without falling back to the legacy read', async () => {
  mockUtsRead.mockRejectedValue(new TRPCError({ code: 'FORBIDDEN' }));
  // The legacy read would report a different state, so a fallback would be visible.
  mockLegacyGetSession.mockResolvedValue({ execution: { status: 'completed' } });

  const response = await setupRunResponse(runFixture(), owner, ctx, undefined);

  expect(response.agentState).toEqual({ kind: 'unknown' });
  expect(mockLegacyMint).not.toHaveBeenCalled();
  expect(mockLegacyGetSession).not.toHaveBeenCalled();
});

it('returns no responses without querying environments for an empty list', async () => {
  await expect(setupRunListResponses([], owner)).resolves.toEqual([]);

  expect(mockGetEnvironment).not.toHaveBeenCalled();
  expect(mockGetEnvironmentNames).not.toHaveBeenCalled();
});

it('skips querying environments when runs reference no environment IDs', async () => {
  const responses = await setupRunListResponses(
    [
      runFixture({
        id: 'run-no-env',
        draft_environment_id: null,
        target_environment_id: null,
        published_environment_id: null,
      }),
    ],
    owner
  );

  expect(mockGetEnvironment).not.toHaveBeenCalled();
  expect(mockGetEnvironmentNames).not.toHaveBeenCalled();
  expect(responses).toHaveLength(1);
  expect(responses[0]?.environmentName).toBeNull();
  expect(responses[0]?.diff).toBeNull();
  expect(responses[0]?.agentState).toBeNull();
});

it('batches environment names across runs and preserves name fallback precedence', async () => {
  const draftId = 'env-draft';
  const targetId = 'env-target';
  const publishedId = 'env-published';
  const missingId = 'env-missing';
  mockGetEnvironmentNames.mockResolvedValue(
    new Map([
      [draftId, 'Draft name'],
      [targetId, 'Target name'],
      [publishedId, 'Published name'],
    ])
  );
  const runs = [
    runFixture({ id: 'run-draft', draft_environment_id: draftId, target_environment_id: targetId }),
    runFixture({
      id: 'run-target',
      draft_environment_id: missingId,
      target_environment_id: targetId,
    }),
    runFixture({
      id: 'run-published',
      draft_environment_id: null,
      published_environment_id: publishedId,
      target_environment_id: targetId,
    }),
    runFixture({ id: 'run-missing', draft_environment_id: missingId, target_environment_id: null }),
  ];

  const responses = await setupRunListResponses(runs, owner);

  expect(mockGetEnvironment).not.toHaveBeenCalled();
  expect(mockGetEnvironmentNames).toHaveBeenCalledTimes(1);
  expect(mockGetEnvironmentNames).toHaveBeenCalledWith(
    {},
    [draftId, targetId, missingId, targetId, publishedId, missingId],
    owner
  );
  expect(responses.map(response => response.environmentName)).toEqual([
    'Draft name',
    'Target name',
    'Published name',
    null,
  ]);
  for (const response of responses) {
    expect(response.diff).toBeNull();
    expect(response.agentState).toBeNull();
  }
});
