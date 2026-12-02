import { TRPCError } from '@trpc/server';
import type { User } from '@kilocode/db/schema';
import type { TRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import { readEnvironmentSetupSession } from './worker';

const mockLegacyMint = jest.fn();
const mockCreateClient = jest.fn();
const mockCreateClientForModel = jest.fn();
const mockLegacyGetSession = jest.fn();
const mockUtsRead = jest.fn();

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({ db: {} }));
jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));
jest.mock('@/lib/auth/resource-delegation', () => ({
  createControlTokenForRequest: (...args: unknown[]) => mockLegacyMint(...args),
}));
jest.mock('@/lib/cloud-agent-next/cloud-agent-client', () => ({
  createCloudAgentNextClient: (...args: unknown[]) => mockCreateClient(...args),
  createCloudAgentNextClientForModel: (...args: unknown[]) => mockCreateClientForModel(...args),
}));
jest.mock('@/lib/cloud-agent-next/personal-session-read', () => ({
  readPersonalUtsSession: (...args: unknown[]) => mockUtsRead(...args),
}));
jest.mock('@/lib/cloud-agent-next/balance-check-eligibility', () => ({
  computeCloudAgentNextBalanceCheckEligibility: jest.fn(),
}));

const flag = 'CLOUD_AGENT_ENVIRONMENT_SETUP_READ_TOKEN_ISSUER';
const originalFlag = process.env[flag];
const user = { id: 'synthetic-user' } as User;
const sessionId = 'workspace_84e4feae-4ad1-417d-8174-d733b7452a2f';
const session = { sessionId, userId: user.id, execution: null, timestamp: 1, version: 1 };

function context(scopedUtsBrowserSession: true | undefined = true): TRPCContext {
  return {
    user,
    scopedUtsBrowserSession,
    headersList: new Headers(),
    webSessionId: 'synthetic-web-session',
    webSessionPepper: null,
  } as unknown as TRPCContext;
}

beforeEach(() => {
  jest.resetAllMocks();
  process.env[flag] = 'uts';
  mockLegacyMint.mockResolvedValue({ token: 'legacy-control-token' });
  mockCreateClient.mockReturnValue({ getSession: mockLegacyGetSession });
  mockCreateClientForModel.mockReturnValue({ getSession: mockLegacyGetSession });
  mockLegacyGetSession.mockResolvedValue(session);
  mockUtsRead.mockResolvedValue(session);
});

afterEach(() => {
  jest.restoreAllMocks();
  if (originalFlag === undefined) delete process.env[flag];
  else process.env[flag] = originalFlag;
});

it('keeps the legacy control-token read when the flag is unset', async () => {
  delete process.env[flag];

  await expect(readEnvironmentSetupSession(context(), undefined, sessionId)).resolves.toBe(session);

  expect(mockLegacyMint).toHaveBeenCalledTimes(1);
  expect(mockCreateClient).toHaveBeenCalledWith('legacy-control-token');
  expect(mockLegacyGetSession).toHaveBeenCalledWith(sessionId, undefined);
  expect(mockUtsRead).not.toHaveBeenCalled();
});

it('reads a personal scoped setup session without minting a control token', async () => {
  await expect(readEnvironmentSetupSession(context(), undefined, sessionId)).resolves.toBe(session);

  expect(mockUtsRead).toHaveBeenCalledWith(context(), sessionId);
  expect(mockLegacyMint).not.toHaveBeenCalled();
  expect(mockLegacyGetSession).not.toHaveBeenCalled();
});

it('leaves organization setup runs on the legacy path', async () => {
  const organizationId = 'org_84e4feae-4ad1-417d-8174-d733b7452a2f';

  await expect(
    readEnvironmentSetupSession(context(), organizationId, sessionId)
  ).resolves.toBe(session);

  expect(mockUtsRead).not.toHaveBeenCalled();
  expect(mockLegacyMint).toHaveBeenCalledWith(user, 'cloud-agent-next', {
    headers: expect.any(Headers),
    organizationId,
    tokenSource: 'cloud-agent',
  });
  expect(mockLegacyGetSession).toHaveBeenCalledWith(sessionId, organizationId);
});

it('leaves a non-UTS browser request on the legacy path', async () => {
  await expect(
    readEnvironmentSetupSession(context(undefined), undefined, sessionId)
  ).resolves.toBe(session);

  expect(mockUtsRead).not.toHaveBeenCalled();
  expect(mockLegacyGetSession).toHaveBeenCalledWith(sessionId, undefined);
});

it('does not retry with a control token after a scoped refusal', async () => {
  mockUtsRead.mockRejectedValue(new TRPCError({ code: 'FORBIDDEN' }));

  await expect(readEnvironmentSetupSession(context(), undefined, sessionId)).rejects.toMatchObject({
    code: 'FORBIDDEN',
  });

  expect(mockLegacyMint).not.toHaveBeenCalled();
  expect(mockLegacyGetSession).not.toHaveBeenCalled();
});

it('refuses a malformed session id before minting any credential', async () => {
  await expect(
    readEnvironmentSetupSession(context(), undefined, '../other-session')
  ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });

  expect(mockUtsRead).not.toHaveBeenCalled();
  expect(mockLegacyMint).not.toHaveBeenCalled();
});
