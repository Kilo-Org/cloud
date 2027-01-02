/** @jest-environment node */
import { TRPCError } from '@trpc/server';
import { queryAccessibleCloudAgentSession } from '@kilocode/worker-utils/cloud-agent-session-access';
import { getBalanceAndOrgSettings } from '@kilocode/web-shared/lib/organizations/organization-usage';
import { requireActiveSubscriptionOrTrial } from '@kilocode/web-shared/lib/organizations/trial-middleware';
import { utsSignedOrganizationId } from '@/lib/trpc/uts-signed-organization';
import { computeCloudAgentNextBalanceCheckEligibility } from '@/lib/cloud-agent-next/balance-check-eligibility';
import { admitsInteractiveOrganizationCredential } from '@kilocode/worker-utils/organization-sso';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { KILO_API_UTS_SCOPES } from '@kilocode/web-shared/lib/user/kilo-api-bearer';
import { MAX_AUTHORIZATION_LENGTH } from '@kilocode/verify';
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

function post(
  organizationId: string | null = ORG,
  requiresBalance = true,
  modelId?: string,
  input: Record<string, unknown> = {
    cloudAgentSessionId: SESSION,
    organizationId,
    requiresBalance,
    modelId,
  }
) {
  return POST(
    new Request('http://localhost/api/cloud-agent-next/write-admission', {
      method: 'POST',
      headers: { Authorization: 'Bearer synthetic' },
      body: JSON.stringify(input),
    })
  );
}

function postPrepare(
  organizationId: string | null = ORG,
  requiresBalance = true,
  modelId?: string
) {
  return post(organizationId, requiresBalance, modelId, {
    operation: 'prepare',
    organizationId,
    requiresBalance,
    modelId,
  });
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
  expect(getBalanceAndOrgSettings).toHaveBeenCalledTimes(2);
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

test.each([
  { label: 'sufficient balance', balance: 2, hasUserByokAvailable: false },
  { label: 'low balance', balance: 0.5, hasUserByokAvailable: false },
  { label: 'BYOK available', balance: 0.5, hasUserByokAvailable: true },
])(
  'refuses a model requiring billing reconnection with 403 when $label',
  async ({ balance, hasUserByokAvailable }) => {
    jest.mocked(getBalanceAndOrgSettings).mockResolvedValueOnce({ balance, payer });
    jest.mocked(computeCloudAgentNextBalanceCheckEligibility).mockResolvedValueOnce({
      isFree: false,
      hasUserByokAvailable,
      reconnectRequired: 'claude_billing',
    });

    expect((await post(ORG, true, 'anthropic/claude')).status).toBe(403);
  }
);

test('does not use an organization named in a request that disagrees with the owned session', async () => {
  expect((await post(OTHER)).status).toBe(403);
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

test('prefers an SSO refusal over concurrent entitlement and balance failures', async () => {
  admits.mockResolvedValueOnce(false);
  jest
    .mocked(requireActiveSubscriptionOrTrial)
    .mockRejectedValueOnce(new TRPCError({ code: 'FORBIDDEN' }));
  jest.mocked(getBalanceAndOrgSettings).mockRejectedValueOnce(new Error('balance unavailable'));

  expect((await post()).status).toBe(403);
});

test('pushes the expected organization scope into the session access query', async () => {
  expect((await post()).status).toBe(204);
  expect(queryAccessibleCloudAgentSession).toHaveBeenCalledWith(expect.anything(), {
    kiloUserId: 'fixture-user',
    cloudAgentSessionId: SESSION,
    expectedOrganizationId: ORG,
  });
});

test('pushes a personal session scope into the session access query', async () => {
  jest.mocked(queryAccessibleCloudAgentSession).mockResolvedValueOnce({
    kiloSessionId: ORG,
    organizationId: null,
  });

  expect((await post(null)).status).toBe(204);
  expect(queryAccessibleCloudAgentSession).toHaveBeenCalledWith(expect.anything(), {
    kiloUserId: 'fixture-user',
    cloudAgentSessionId: SESSION,
    expectedOrganizationId: null,
  });
});

test('runs SSO, entitlement, and balance checks concurrently', async () => {
  let started = 0;
  let release = () => {};
  const allStarted = new Promise<void>(resolve => {
    release = resolve;
  });
  const waitForAll = async () => {
    started += 1;
    if (started === 3) release();
    await allStarted;
  };
  admits.mockImplementation(async () => {
    await waitForAll();
    return true;
  });
  jest.mocked(requireActiveSubscriptionOrTrial).mockImplementation(async () => {
    await waitForAll();
    return { isReadOnly: false, daysRemaining: 30 };
  });
  jest.mocked(getBalanceAndOrgSettings).mockImplementation(async () => {
    await waitForAll();
    return { balance: 2, payer };
  });

  expect((await post()).status).toBe(204);
  expect(started).toBe(3);
});

test('enforces organization entitlement even when no new turn is billed', async () => {
  jest
    .mocked(requireActiveSubscriptionOrTrial)
    .mockRejectedValueOnce(new TRPCError({ code: 'FORBIDDEN' }));
  expect((await post(ORG, false)).status).toBe(403);
  expect(getBalanceAndOrgSettings).not.toHaveBeenCalled();
});

test('requires the prepare operation for a session-less admission request', async () => {
  jest.mocked(utsSignedOrganizationId).mockResolvedValue(ORG);

  expect(
    (await post(ORG, true, undefined, { organizationId: ORG, requiresBalance: true })).status
  ).toBe(400);
  expect(getBalanceAndOrgSettings).not.toHaveBeenCalled();
});

test('admits a session-less prepare under the signed organization payer', async () => {
  jest.mocked(utsSignedOrganizationId).mockResolvedValue(ORG);

  expect((await postPrepare()).status).toBe(204);
  expect(getUserFromAuth).toHaveBeenCalledWith({
    adminOnly: false,
    requestHeaders: expect.any(Headers),
    uts: { scope: KILO_API_UTS_SCOPES.cloudAgentSessionsWrite, organizationId: ORG },
  });
  expect(queryAccessibleCloudAgentSession).not.toHaveBeenCalled();
  expect(getBalanceAndOrgSettings).toHaveBeenCalledWith(
    ORG,
    expect.objectContaining({ id: 'fixture-user' })
  );
  expect(requireActiveSubscriptionOrTrial).toHaveBeenCalledWith(ORG);
  expect(admits).toHaveBeenCalledWith(expect.anything(), {
    organizationId: ORG,
    amr: ['sso'],
    ssoOrganizationId: 'org_target',
  });
});

test('rejects a session-less prepare without credits', async () => {
  jest.mocked(utsSignedOrganizationId).mockResolvedValue(ORG);
  jest.mocked(getBalanceAndOrgSettings).mockResolvedValueOnce({ balance: 0.5, payer });

  expect((await postPrepare()).status).toBe(402);
});

test('applies free and BYOK eligibility to a session-less prepare model', async () => {
  jest.mocked(utsSignedOrganizationId).mockResolvedValue(ORG);
  jest.mocked(getBalanceAndOrgSettings).mockResolvedValueOnce({ balance: 0, payer });
  jest
    .mocked(computeCloudAgentNextBalanceCheckEligibility)
    .mockResolvedValueOnce({ isFree: true, hasUserByokAvailable: false });

  expect((await postPrepare(ORG, true, 'kilo/fixture')).status).toBe(204);
  expect(computeCloudAgentNextBalanceCheckEligibility).toHaveBeenCalledWith(
    expect.objectContaining({
      modelId: 'kilo/fixture',
      organizationId: ORG,
      user: { id: 'fixture-user' },
    })
  );
});

test('does not permit a session-less prepare to name another organization than the credential', async () => {
  jest.mocked(utsSignedOrganizationId).mockResolvedValue(OTHER);

  expect((await postPrepare(ORG)).status).toBe(403);
  expect(getBalanceAndOrgSettings).not.toHaveBeenCalled();
  expect(requireActiveSubscriptionOrTrial).not.toHaveBeenCalled();
});

test('does not permit a personal credential to prepare an organization session', async () => {
  jest.mocked(utsSignedOrganizationId).mockResolvedValue(undefined);

  expect((await postPrepare(ORG)).status).toBe(403);
  expect(getBalanceAndOrgSettings).not.toHaveBeenCalled();
  expect(queryAccessibleCloudAgentSession).not.toHaveBeenCalled();
});

test('admits a personal session-less prepare against the personal payer', async () => {
  jest.mocked(utsSignedOrganizationId).mockResolvedValue(undefined);

  expect((await postPrepare(null)).status).toBe(204);
  expect(getBalanceAndOrgSettings).toHaveBeenCalledWith(
    undefined,
    expect.objectContaining({ id: 'fixture-user' })
  );
  expect(requireActiveSubscriptionOrTrial).not.toHaveBeenCalled();
  expect(admits).not.toHaveBeenCalled();
});

function expectBearerChallenge(response: Response) {
  expect(response.status).toBe(401);
  expect(response.headers.get('www-authenticate')).toBe('Bearer');
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(response.body).toBeNull();
}

test.each([
  { label: 'missing', headers: undefined },
  {
    label: 'overlong',
    headers: { Authorization: `Bearer ${'a'.repeat(MAX_AUTHORIZATION_LENGTH)}` },
  },
])(
  'returns a Bearer challenge without reading auth on a $label Authorization header',
  async ({ headers }) => {
    const response = await POST(
      new Request('https://example.test/api/cloud-agent-next/write-admission', {
        method: 'POST',
        headers,
        body: JSON.stringify({ operation: 'prepare', organizationId: ORG, requiresBalance: false }),
      })
    );

    expectBearerChallenge(response);
    expect(getUserFromAuth).not.toHaveBeenCalled();
    expect(getBalanceAndOrgSettings).not.toHaveBeenCalled();
    expect(queryAccessibleCloudAgentSession).not.toHaveBeenCalled();
  }
);

test('returns a Bearer challenge when the credential is not a UTS bearer', async () => {
  jest.mocked(getUserFromAuth).mockResolvedValueOnce({
    user: { id: 'fixture-user' },
    userBearerFamily: 'pat',
  } as never);

  const response = await postPrepare();

  expectBearerChallenge(response);
  expect(requireActiveSubscriptionOrTrial).not.toHaveBeenCalled();
  expect(getBalanceAndOrgSettings).not.toHaveBeenCalled();
  expect(queryAccessibleCloudAgentSession).not.toHaveBeenCalled();
});
