/** @jest-environment node */
import { TRPCError } from '@trpc/server';
import { queryAccessibleCloudAgentSession } from '@kilocode/worker-utils/cloud-agent-session-access';
import { getBalanceAndOrgSettings } from '@kilocode/web-shared/lib/organizations/organization-usage';
import { requireActiveSubscriptionOrTrial } from '@kilocode/web-shared/lib/organizations/trial-middleware';
import { utsSignedOrganizationId } from '@/lib/trpc/uts-signed-organization';
import { computeCloudAgentNextBalanceCheckEligibility } from '@/lib/cloud-agent-next/balance-check-eligibility';
import { admitsInteractiveOrganizationCredential } from '@kilocode/worker-utils/organization-sso';
import { POST } from './route';

const admits = jest.mocked(admitsInteractiveOrganizationCredential);

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({ db: {} }));
jest.mock('@kilocode/worker-utils/cloud-agent-session-access', () => ({
  queryAccessibleCloudAgentSession: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/organizations/organization-usage', () => ({
  getBalanceAndOrgSettings: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/organizations/trial-middleware', () => ({
  requireActiveSubscriptionOrTrial: jest.fn(),
}));
/** The interactive SSO marker the authenticated bearer carries, per test. */
let mockInteractiveSso: { amr: readonly string[] | undefined; ssoOrganizationId?: string } = {
  amr: ['sso'],
  ssoOrganizationId: 'org_target',
};
jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getUserFromAuth: jest.fn(async () => ({
    user: { id: 'fixture-user' },
    userBearerFamily: 'uts',
    utsInteractiveSso: mockInteractiveSso,
  })),
}));
jest.mock('@kilocode/worker-utils/organization-sso', () => ({
  ...jest.requireActual<Record<string, unknown>>('@kilocode/worker-utils/organization-sso'),
  admitsInteractiveOrganizationCredential: jest.fn(),
}));
jest.mock('@/lib/trpc/uts-signed-organization', () => ({ utsSignedOrganizationId: jest.fn() }));
jest.mock('@/lib/cloud-agent-next/balance-check-eligibility', () => ({
  computeCloudAgentNextBalanceCheckEligibility: jest.fn(),
}));

const ORG = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OTHER = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const SESSION = `workspace_${ORG}`;
const payer = {
  createdAt: '2026-01-01',
  microdollarsUsed: 0,
  totalMicrodollarsAcquired: 2_000_000,
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks() {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

function post(organizationId: string | null = ORG, requiresBalance = true, modelId?: string) {
  return POST(
    new Request('http://localhost/api/cloud-agent-next/write-admission', {
      method: 'POST',
      headers: { Authorization: 'Bearer synthetic' },
      body: JSON.stringify({
        cloudAgentSessionId: SESSION,
        organizationId,
        requiresBalance,
        modelId,
      }),
    })
  );
}

beforeEach(() => {
  jest.clearAllMocks();
  mockInteractiveSso = { amr: ['sso'], ssoOrganizationId: 'org_target' };
  admits.mockReset();
  admits.mockResolvedValue(true);
  jest.mocked(utsSignedOrganizationId).mockReset();
  jest
    .mocked(queryAccessibleCloudAgentSession)
    .mockResolvedValue({ kiloSessionId: ORG, organizationId: ORG });
  jest.mocked(getBalanceAndOrgSettings).mockResolvedValue({ balance: 2, payer });
});

test('checks the resolved organization payer rather than the caller balance', async () => {
  jest.mocked(getBalanceAndOrgSettings).mockResolvedValueOnce({ balance: 0.5, payer });
  expect((await post()).status).toBe(402);
  expect((await post()).status).toBe(204);
  expect(getBalanceAndOrgSettings).toHaveBeenCalledWith(
    ORG,
    expect.objectContaining({ id: 'fixture-user' })
  );
});

test.each([
  { isFree: true, hasUserByokAvailable: false },
  { isFree: false, hasUserByokAvailable: true },
  { isFree: false, hasUserByokAvailable: false },
])(
  'applies $isFree free / $hasUserByokAvailable BYOK eligibility to the verified payer',
  async eligibility => {
    jest.mocked(getBalanceAndOrgSettings).mockResolvedValueOnce({ balance: 0, payer });
    jest.mocked(computeCloudAgentNextBalanceCheckEligibility).mockResolvedValueOnce(eligibility);
    expect((await post(ORG, true, 'kilo/fixture')).status).toBe(
      eligibility.isFree || eligibility.hasUserByokAvailable ? 204 : 402
    );
    expect(computeCloudAgentNextBalanceCheckEligibility).toHaveBeenCalledWith(
      expect.objectContaining({
        modelId: 'kilo/fixture',
        organizationId: ORG,
        user: { id: 'fixture-user' },
      })
    );
  }
);

test('pushes the requested organization scope into the session access query', async () => {
  expect((await post(ORG)).status).toBe(204);
  expect(queryAccessibleCloudAgentSession).toHaveBeenCalledWith(expect.anything(), {
    kiloUserId: 'fixture-user',
    cloudAgentSessionId: SESSION,
    expectedOrganizationId: ORG,
  });
});

test('pushes a null personal scope into the session access query', async () => {
  jest
    .mocked(queryAccessibleCloudAgentSession)
    .mockResolvedValueOnce({ kiloSessionId: ORG, organizationId: null });

  expect((await post(null)).status).toBe(204);
  expect(queryAccessibleCloudAgentSession).toHaveBeenCalledWith(expect.anything(), {
    kiloUserId: 'fixture-user',
    cloudAgentSessionId: SESSION,
    expectedOrganizationId: null,
  });
  expect(admits).not.toHaveBeenCalled();
  expect(requireActiveSubscriptionOrTrial).not.toHaveBeenCalled();
});

test('does not use an organization named in a request that disagrees with the owned session', async () => {
  expect((await post(OTHER)).status).toBe(403);
  expect(queryAccessibleCloudAgentSession).toHaveBeenCalledWith(expect.anything(), {
    kiloUserId: 'fixture-user',
    cloudAgentSessionId: SESSION,
    expectedOrganizationId: OTHER,
  });
  expect(admits).not.toHaveBeenCalled();
  expect(requireActiveSubscriptionOrTrial).not.toHaveBeenCalled();
  expect(getBalanceAndOrgSettings).not.toHaveBeenCalled();
});

test('does not permit a signed organization to authorize another organization', async () => {
  jest.mocked(utsSignedOrganizationId).mockResolvedValue(OTHER);
  expect((await post()).status).toBe(403);
  expect(queryAccessibleCloudAgentSession).not.toHaveBeenCalled();
});

test('refuses a session signed through another organization than the one it pays', async () => {
  mockInteractiveSso = { amr: ['sso'], ssoOrganizationId: 'org_other' };
  admits.mockResolvedValueOnce(false);

  expect((await post()).status).toBe(403);
  expect(admits).toHaveBeenCalledWith(expect.anything(), {
    organizationId: ORG,
    amr: ['sso'],
    ssoOrganizationId: 'org_other',
  });
});

test('refuses a personal token without SSO on an SSO-required organization session', async () => {
  mockInteractiveSso = { amr: ['oauth'] };
  admits.mockResolvedValueOnce(false);

  expect((await post()).status).toBe(403);
  expect(admits).toHaveBeenCalledWith(expect.anything(), {
    organizationId: ORG,
    amr: ['oauth'],
  });
});

test('admits a session signed through the organization it pays', async () => {
  mockInteractiveSso = { amr: ['sso'], ssoOrganizationId: 'org_target' };

  expect((await post()).status).toBe(204);
  expect(admits).toHaveBeenCalledWith(expect.anything(), {
    organizationId: ORG,
    amr: ['sso'],
    ssoOrganizationId: 'org_target',
  });
});

test('does not consult an SSO policy for a personal session', async () => {
  jest
    .mocked(queryAccessibleCloudAgentSession)
    .mockResolvedValue({ kiloSessionId: ORG, organizationId: null });

  expect((await post(null)).status).toBe(204);
  expect(admits).not.toHaveBeenCalled();
});

test('keeps a policy read failure retryable', async () => {
  admits.mockRejectedValueOnce(new Error('database unavailable'));

  expect((await post()).status).toBe(503);
});

test('runs SSO, entitlement, and balance checks concurrently', async () => {
  const sso = deferred<boolean>();
  const entitlement = deferred<Awaited<ReturnType<typeof requireActiveSubscriptionOrTrial>>>();
  const balance = deferred<Awaited<ReturnType<typeof getBalanceAndOrgSettings>>>();
  admits.mockReturnValueOnce(sso.promise);
  jest.mocked(requireActiveSubscriptionOrTrial).mockReturnValueOnce(entitlement.promise);
  jest.mocked(getBalanceAndOrgSettings).mockReturnValueOnce(balance.promise);

  const response = post(ORG);
  await flushMicrotasks();

  expect(admits).toHaveBeenCalledTimes(1);
  expect(requireActiveSubscriptionOrTrial).toHaveBeenCalledWith(ORG);
  expect(getBalanceAndOrgSettings).toHaveBeenCalledWith(
    ORG,
    expect.objectContaining({ id: 'fixture-user' })
  );

  sso.resolve(true);
  entitlement.resolve({ isReadOnly: false, daysRemaining: 10 });
  balance.resolve({ balance: 2, payer });
  expect((await response).status).toBe(204);
});

test('prefers SSO policy failures over concurrent entitlement and balance failures', async () => {
  admits.mockRejectedValueOnce(new Error('sso unavailable'));
  jest
    .mocked(requireActiveSubscriptionOrTrial)
    .mockRejectedValueOnce(new TRPCError({ code: 'FORBIDDEN' }));
  jest.mocked(getBalanceAndOrgSettings).mockRejectedValueOnce(new Error('balance unavailable'));

  expect((await post()).status).toBe(503);
});

test('prefers entitlement refusal over a concurrent balance failure', async () => {
  jest
    .mocked(requireActiveSubscriptionOrTrial)
    .mockRejectedValueOnce(new TRPCError({ code: 'NOT_FOUND' }));
  jest.mocked(getBalanceAndOrgSettings).mockRejectedValueOnce(new Error('balance unavailable'));

  expect((await post()).status).toBe(403);
});

test('never reads balance or eligibility when no new turn is billed', async () => {
  jest.mocked(getBalanceAndOrgSettings).mockResolvedValueOnce({ balance: 0, payer });

  expect((await post(ORG, false, 'kilo/fixture')).status).toBe(204);
  expect(getBalanceAndOrgSettings).not.toHaveBeenCalled();
  expect(computeCloudAgentNextBalanceCheckEligibility).not.toHaveBeenCalled();
});

test('enforces organization entitlement even when no new turn is billed', async () => {
  jest
    .mocked(requireActiveSubscriptionOrTrial)
    .mockRejectedValueOnce(new TRPCError({ code: 'FORBIDDEN' }));
  expect((await post(ORG, false)).status).toBe(403);
  expect(getBalanceAndOrgSettings).not.toHaveBeenCalled();
});
