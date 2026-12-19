/** @jest-environment node */
import { TRPCError } from '@trpc/server';
import { queryAccessibleCloudAgentSession } from '@kilocode/worker-utils/cloud-agent-session-access';
import { getBalanceAndOrgSettings } from '@kilocode/web-shared/lib/organizations/organization-usage';
import { requireActiveSubscriptionOrTrial } from '@kilocode/web-shared/lib/organizations/trial-middleware';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import type { KiloApiUserVerifierState } from '@kilocode/web-shared/lib/user/kilo-api-uts-transport';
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
const mockVerifierState = jest.fn<KiloApiUserVerifierState, []>();
jest.mock('@kilocode/web-shared/lib/user/kilo-api-uts-transport', () => ({
  kiloApiUserVerifier: () => mockVerifierState(),
}));
jest.mock('@kilocode/worker-utils/organization-sso', () => ({
  ...jest.requireActual<Record<string, unknown>>('@kilocode/worker-utils/organization-sso'),
  admitsInteractiveOrganizationCredential: jest.fn(),
}));
jest.mock('@/lib/trpc/uts-signed-organization', () => ({ utsSignedOrganizationId: jest.fn() }));
jest.mock('@/lib/cloud-agent-next/balance-check-eligibility', () => ({
  computeCloudAgentNextBalanceCheckEligibility: jest.fn(),
}));

const RESOURCE = 'https://kilo.test';
const METADATA = `resource_metadata="${RESOURCE}/.well-known/oauth-protected-resource"`;
const ORG = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OTHER = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const SESSION = `workspace_${ORG}`;
const payer = {
  createdAt: '2026-01-01',
  microdollarsUsed: 0,
  totalMicrodollarsAcquired: 2_000_000,
};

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
  mockVerifierState.mockReset();
  mockVerifierState.mockReturnValue({ status: 'ready', resource: RESOURCE });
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
  expect(getBalanceAndOrgSettings).not.toHaveBeenCalled();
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
  expect(getBalanceAndOrgSettings).not.toHaveBeenCalled();
});

test('enforces organization entitlement even when no new turn is billed', async () => {
  jest
    .mocked(requireActiveSubscriptionOrTrial)
    .mockRejectedValueOnce(new TRPCError({ code: 'FORBIDDEN' }));
  expect((await post(ORG, false)).status).toBe(403);
  expect(getBalanceAndOrgSettings).not.toHaveBeenCalled();
});

function rawPost(authorization?: string): Promise<Response> {
  return POST(
    new Request('https://example.test/api/cloud-agent-next/write-admission', {
      method: 'POST',
      headers: authorization === undefined ? undefined : { Authorization: authorization },
      body: JSON.stringify({
        cloudAgentSessionId: SESSION,
        organizationId: ORG,
        requiresBalance: true,
      }),
    })
  );
}

test.each([
  {
    label: 'ready verifier',
    verifierState: { status: 'ready', resource: RESOURCE } as KiloApiUserVerifierState,
    challenge: `Bearer ${METADATA}`,
  },
  {
    label: 'unconfigured verifier',
    verifierState: { status: 'unconfigured', reason: 'test' } as KiloApiUserVerifierState,
    challenge: 'Bearer',
  },
])(
  'a missing Authorization header returns a discovery challenge without an error ($label)',
  async ({ verifierState, challenge }) => {
    mockVerifierState.mockReturnValue(verifierState);
    const response = await rawPost();
    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toBe(challenge);
    expect(response.headers.get('cache-control')).toBe('no-store');
  }
);

test('an oversized Authorization header returns an invalid_token challenge', async () => {
  const response = await rawPost('Bearer ' + 'x'.repeat(9000));
  expect(response.status).toBe(401);
  expect(response.headers.get('www-authenticate')).toBe(
    `Bearer error="invalid_token", ${METADATA}`
  );
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(utsSignedOrganizationId).not.toHaveBeenCalled();
});

test('a non-UTS bearer returns an invalid_token challenge', async () => {
  jest.mocked(getUserFromAuth).mockResolvedValueOnce({
    user: { id: 'fixture-user' },
    userBearerFamily: 'pat',
  } as never);
  const response = await post();
  expect(response.status).toBe(401);
  expect(response.headers.get('www-authenticate')).toBe(
    `Bearer error="invalid_token", ${METADATA}`
  );
  expect(response.headers.get('cache-control')).toBe('no-store');
});

test('a bare 401 authFailedResponse gains the invalid_token challenge and no-store', async () => {
  jest.mocked(getUserFromAuth).mockResolvedValueOnce({
    user: null,
    authFailedResponse: new Response(null, { status: 401 }),
  } as never);
  const response = await post();
  expect(response.status).toBe(401);
  expect(response.headers.get('www-authenticate')).toBe(
    `Bearer error="invalid_token", ${METADATA}`
  );
  expect(response.headers.get('cache-control')).toBe('no-store');
});

test('a 401 authFailedResponse keeps its existing challenge and gains no-store', async () => {
  const challenge = 'Bearer error="invalid_token"';
  jest.mocked(getUserFromAuth).mockResolvedValueOnce({
    user: null,
    authFailedResponse: new Response(null, {
      status: 401,
      headers: { 'www-authenticate': challenge },
    }),
  } as never);
  const response = await post();
  expect(response.status).toBe(401);
  expect(response.headers.get('www-authenticate')).toBe(challenge);
  expect(response.headers.get('cache-control')).toBe('no-store');
});
