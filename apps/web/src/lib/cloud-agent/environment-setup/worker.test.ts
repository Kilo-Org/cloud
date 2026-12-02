import { TRPCError } from '@trpc/server';
import type { User } from '@kilocode/db/schema';
import type { TRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import { readEnvironmentSetupUtsSession, usesEnvironmentSetupUtsRead } from './worker';

const mockLegacyMint = jest.fn();
const mockUtsRead = jest.fn();

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({ db: {} }));
jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));
jest.mock('@/lib/auth/resource-delegation', () => ({
  createControlTokenForRequest: (...args: unknown[]) => mockLegacyMint(...args),
}));
jest.mock('@/lib/cloud-agent-next/personal-session-read', () => ({
  readPersonalUtsSession: (...args: unknown[]) => mockUtsRead(...args),
}));
jest.mock('@/lib/cloud-agent-next/cloud-agent-client', () => ({
  createCloudAgentNextClient: jest.fn(),
  createCloudAgentNextClientForModel: jest.fn(),
}));
jest.mock('@/lib/cloud-agent-next/balance-check-eligibility', () => ({
  computeCloudAgentNextBalanceCheckEligibility: jest.fn(),
}));

const flag = 'CLOUD_AGENT_ENVIRONMENT_SETUP_READ_TOKEN_ISSUER';
const originalFlag = process.env[flag];
const user = { id: 'synthetic-user' } as User;
const sessionId = 'workspace_84e4feae-4ad1-417d-8174-d733b7452a2f';
const session = { sessionId, userId: user.id, execution: null, timestamp: 1, version: 1 };

function context(scoped: { uts?: boolean } = {}): TRPCContext {
  return {
    user,
    scopedUtsBrowserSession: scoped.uts === false ? undefined : true,
    headersList: new Headers(),
    webSessionId: 'synthetic-web-session',
    webSessionPepper: null,
  } as unknown as TRPCContext;
}

beforeEach(() => {
  jest.resetAllMocks();
  process.env[flag] = 'uts';
  mockUtsRead.mockResolvedValue(session);
});

afterEach(() => {
  jest.restoreAllMocks();
  if (originalFlag === undefined) delete process.env[flag];
  else process.env[flag] = originalFlag;
});

it('selects the UTS read only for a personal scoped UTS browser session', () => {
  expect(usesEnvironmentSetupUtsRead(context(), undefined)).toBe(true);
  expect(usesEnvironmentSetupUtsRead(context(), null)).toBe(true);
  expect(usesEnvironmentSetupUtsRead(context(), 'org_84e4feae-4ad1-417d-8174-d733b7452a2f')).toBe(
    false
  );
  expect(usesEnvironmentSetupUtsRead(context({ uts: false }), undefined)).toBe(false);

  delete process.env[flag];
  expect(usesEnvironmentSetupUtsRead(context(), undefined)).toBe(false);
});

it('reads the setup session through the scoped UTS helper', async () => {
  await expect(readEnvironmentSetupUtsSession(context(), sessionId)).resolves.toBe(session);

  expect(mockUtsRead).toHaveBeenCalledWith(context(), sessionId);
  expect(mockLegacyMint).not.toHaveBeenCalled();
});

it('propagates a scoped refusal without minting a control token', async () => {
  mockUtsRead.mockRejectedValue(new TRPCError({ code: 'FORBIDDEN' }));

  await expect(readEnvironmentSetupUtsSession(context(), sessionId)).rejects.toMatchObject({
    code: 'FORBIDDEN',
  });

  expect(mockLegacyMint).not.toHaveBeenCalled();
});

it('refuses a malformed session id before minting any credential', async () => {
  await expect(readEnvironmentSetupUtsSession(context(), '../other-session')).rejects.toMatchObject(
    { code: 'SERVICE_UNAVAILABLE' }
  );

  expect(mockUtsRead).not.toHaveBeenCalled();
  expect(mockLegacyMint).not.toHaveBeenCalled();
});
