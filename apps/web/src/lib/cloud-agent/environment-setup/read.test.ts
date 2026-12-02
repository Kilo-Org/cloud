import { TRPCError } from '@trpc/server';
import type { CloudAgentEnvironmentSetupRun, User } from '@kilocode/db/schema';
import type * as Profile from '@kilocode/cloud-agent-profile';
import type { TRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import { setupRunResponse } from './read';

const mockLegacyMint = jest.fn();
const mockCreateClient = jest.fn();
const mockLegacyGetSession = jest.fn();
const mockUtsRead = jest.fn();
const mockGetEnvironment = jest.fn();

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
  return { ...actual, getEnvironment: (...args: unknown[]) => mockGetEnvironment(...args) };
});

const flag = 'CLOUD_AGENT_ENVIRONMENT_SETUP_READ_TOKEN_ISSUER';
const originalFlag = process.env[flag];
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
  process.env[flag] = 'uts';
  mockGetEnvironment.mockResolvedValue(null);
  mockLegacyMint.mockResolvedValue({ token: 'legacy-control-token' });
  mockCreateClient.mockReturnValue({ getSession: mockLegacyGetSession });
  mockLegacyGetSession.mockResolvedValue({ execution: { status: 'completed' } });
  mockUtsRead.mockResolvedValue({ execution: { status: 'running' } });
});

afterEach(() => {
  jest.restoreAllMocks();
  if (originalFlag === undefined) delete process.env[flag];
  else process.env[flag] = originalFlag;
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

it('takes the agent state from the legacy read when the flag is unset', async () => {
  delete process.env[flag];
  mockLegacyGetSession.mockResolvedValue({ execution: { status: 'running' } });

  const response = await setupRunResponse(runFixture(), owner, ctx, undefined);

  expect(response.agentState).toEqual({ kind: 'working' });
  expect(mockLegacyMint).toHaveBeenCalledTimes(1);
  expect(mockLegacyGetSession).toHaveBeenCalledWith(sessionId, undefined);
  expect(mockUtsRead).not.toHaveBeenCalled();
});
