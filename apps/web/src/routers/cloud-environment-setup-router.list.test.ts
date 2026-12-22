import type { CloudAgentEnvironmentSetupRun, User } from '@kilocode/db/schema';
import type * as Profile from '@kilocode/cloud-agent-profile';
import {
  createCallerFactory,
  createTRPCRouter,
  type TRPCContext,
} from '@kilocode/web-shared/lib/trpc/init';
import { cloudEnvironmentSetupRouter } from './cloud-environment-setup-router';

const mockRequireReadOwner = jest.fn();
const mockListSetupRunsForEnvironment = jest.fn();
const mockGetEnvironment = jest.fn();
const mockGetEnvironmentNames = jest.fn();

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({ db: {} }));
jest.mock('@sentry/nextjs', () => ({
  captureException: jest.fn(),
  trpcMiddleware:
    () =>
    ({ next }: { next: () => Promise<unknown> }) =>
      next(),
}));
jest.mock('@/lib/auth/resource-delegation', () => ({ createControlTokenForRequest: jest.fn() }));
jest.mock('@/lib/cloud-agent-next/cloud-agent-client', () => ({
  createCloudAgentNextClient: jest.fn(),
  createCloudAgentNextClientForModel: jest.fn(),
}));
jest.mock('@/lib/cloud-agent-next/personal-session-read', () => ({
  readPersonalUtsSession: jest.fn(),
}));
jest.mock('@/lib/cloud-agent-next/balance-check-eligibility', () => ({
  computeCloudAgentNextBalanceCheckEligibility: jest.fn(),
}));
jest.mock('@/lib/cloud-agent/secret-encryption', () => ({ agentSecretEncryption: jest.fn() }));
jest.mock('@/lib/cloud-agent/environment-setup/access', () => ({
  requireReadOwner: (...args: unknown[]) => mockRequireReadOwner(...args),
  requireManageOwner: jest.fn(),
  requireAgentScope: jest.fn(),
}));
jest.mock('@/lib/cloud-agent-next/sandbox-allocation-offers', () => ({
  loadSandboxCapabilities: jest.fn(),
}));
jest.mock('@/lib/cloud-agent-next/github-prepare-params', () => ({
  resolveGitHubPrepareParams: jest.fn(),
}));
jest.mock('@/lib/cloud-agent-next/environment-build-client', () => ({
  environmentBuildClientFor: jest.fn(),
}));
jest.mock('@kilocode/cloud-agent-profile', () => {
  const actual = jest.requireActual<typeof Profile>('@kilocode/cloud-agent-profile');
  return {
    ...actual,
    listSetupRunsForEnvironment: (...args: unknown[]) => mockListSetupRunsForEnvironment(...args),
    getEnvironment: (...args: unknown[]) => mockGetEnvironment(...args),
    getEnvironmentNames: (...args: unknown[]) => mockGetEnvironmentNames(...args),
  };
});

const user = { id: 'synthetic-user' } as User;
const owner = { type: 'user', id: user.id } as const;
const environmentId = '00000000-0000-0000-0000-000000000000';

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
    draft_environment_id: environmentId,
    target_environment_id: null,
    cloud_agent_session_id: null,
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

const caller = createCallerFactory(createTRPCRouter({ setupRuns: cloudEnvironmentSetupRouter }))({
  user,
} as TRPCContext).setupRuns;

beforeEach(() => {
  jest.resetAllMocks();
  mockRequireReadOwner.mockResolvedValue(owner);
  mockGetEnvironment.mockResolvedValue(null);
  mockGetEnvironmentNames.mockResolvedValue(new Map());
});

afterEach(() => {
  jest.restoreAllMocks();
});

it('returns an empty list without loading environments', async () => {
  mockListSetupRunsForEnvironment.mockResolvedValue([]);

  await expect(caller.listForEnvironment({ environmentId })).resolves.toEqual([]);

  expect(mockListSetupRunsForEnvironment).toHaveBeenCalledWith({}, environmentId, owner);
  expect(mockGetEnvironment).not.toHaveBeenCalled();
  expect(mockGetEnvironmentNames).not.toHaveBeenCalled();
});

it('batches environment names in one query instead of loading each run environment', async () => {
  const draftId = 'env-draft';
  const targetId = 'env-target';
  mockListSetupRunsForEnvironment.mockResolvedValue([
    runFixture({ id: 'run-draft', draft_environment_id: draftId, target_environment_id: targetId }),
    runFixture({ id: 'run-target', draft_environment_id: null, target_environment_id: targetId }),
  ]);
  mockGetEnvironmentNames.mockResolvedValue(
    new Map([
      [draftId, 'Draft name'],
      [targetId, 'Target name'],
    ])
  );

  const responses = await caller.listForEnvironment({ environmentId });

  expect(mockGetEnvironment).not.toHaveBeenCalled();
  expect(mockGetEnvironmentNames).toHaveBeenCalledTimes(1);
  expect(mockGetEnvironmentNames).toHaveBeenCalledWith({}, [draftId, targetId, targetId], owner);
  expect(responses.map(response => response.environmentName)).toEqual([
    'Draft name',
    'Target name',
  ]);
  for (const response of responses) {
    expect(response.diff).toBeNull();
    expect(response.agentState).toBeNull();
  }
});
