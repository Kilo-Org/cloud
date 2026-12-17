import { GET, POST } from './route';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { getBalanceAndOrgSettings } from '@kilocode/web-shared/lib/organizations/organization-usage';
import { NextResponse } from 'next/server';
import type { User } from '@kilocode/db/schema';
import { findUserById } from '@kilocode/web-shared/lib/user/find-user-by-id';
import { queryPersonalRuntimeControlTarget } from '@kilocode/worker-utils/cloud-agent-session-access';
import { TRPCError } from '@trpc/server';

const mockVerify = jest.fn();
const mockAssertOrganizationSso = jest.fn();
const mockResolveOrganizationSsoPolicy = jest.fn();
jest.mock('@kilocode/verify', () => ({ createVerifier: () => ({ verify: mockVerify }) }));
jest.mock('@kilocode/web-shared/lib/user/uts-environment-transport', () => ({
  utsEnvironmentTransport: () => ({
    status: 'configured',
    transport: { environment: 'development' },
  }),
}));
jest.mock('@kilocode/web-shared/lib/user/find-user-by-id', () => ({ findUserById: jest.fn() }));
jest.mock('@kilocode/worker-utils/cloud-agent-session-access', () => ({
  queryPersonalRuntimeControlTarget: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/user/server', () => ({ getUserFromAuth: jest.fn() }));
jest.mock('@kilocode/web-shared/lib/organizations/organization-usage', () => ({
  getBalanceAndOrgSettings: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/organizations/organization-sso-policy', () => ({
  ...jest.requireActual<typeof import('@kilocode/app-shared/organizations/sso-policy')>(
    '@kilocode/app-shared/organizations/sso-policy'
  ),
  assertOrganizationSso: (...args: unknown[]) => mockAssertOrganizationSso(...args),
  resolveEffectiveOrganizationSsoPolicy: (...args: unknown[]) =>
    mockResolveOrganizationSsoPolicy(...args),
}));

const auth = jest.mocked(getUserFromAuth);
const balance = jest.mocked(getBalanceAndOrgSettings);

afterEach(() => jest.resetAllMocks());

it('requires Cloud Agent audience authentication and uses the authorized organization', async () => {
  const user = { id: 'user_123' };
  auth.mockResolvedValue({ user, organizationId: 'org_123' } as Awaited<
    ReturnType<typeof getUserFromAuth>
  >);
  mockResolveOrganizationSsoPolicy.mockResolvedValue({
    status: 'not_required',
    organizationId: 'org_123',
  });
  balance.mockResolvedValue({ balance: 12 } as Awaited<
    ReturnType<typeof getBalanceAndOrgSettings>
  >);

  const response = await GET();

  expect(auth).toHaveBeenCalledWith({ adminOnly: false, expectedAudience: 'cloud-agent-next' });
  expect(mockResolveOrganizationSsoPolicy).toHaveBeenCalledWith('org_123');
  expect(balance).toHaveBeenCalledWith('org_123', user);
  expect(await response.json()).toEqual({ balance: 12, isDepleted: false });
});

it('bypasses organization SSO checks for personal balances', async () => {
  const user = { id: 'user_123' };
  auth.mockResolvedValue({ user } as Awaited<ReturnType<typeof getUserFromAuth>>);
  balance.mockResolvedValue({ balance: 12 } as Awaited<
    ReturnType<typeof getBalanceAndOrgSettings>
  >);

  const response = await GET();

  expect(response.status).toBe(200);
  expect(mockResolveOrganizationSsoPolicy).not.toHaveBeenCalled();
  expect(mockAssertOrganizationSso).not.toHaveBeenCalled();
  expect(balance).toHaveBeenCalledWith(undefined, user);
});

it('admits an organization-bound non-UTS token', async () => {
  const user = { id: 'user_123' };
  auth.mockResolvedValue({
    user,
    organizationId: 'org_123',
    signedOrganizationId: 'org_123',
  } as Awaited<ReturnType<typeof getUserFromAuth>>);
  balance.mockResolvedValue({ balance: 12 } as Awaited<
    ReturnType<typeof getBalanceAndOrgSettings>
  >);

  const response = await GET();

  expect(response.status).toBe(200);
  expect(mockResolveOrganizationSsoPolicy).not.toHaveBeenCalled();
  expect(balance).toHaveBeenCalledWith('org_123', user);
});

it.each(['required', 'misconfigured'] as const)(
  'refuses a header-resolved organization when SSO policy is %s',
  async status => {
    const user = { id: 'user_123' };
    auth.mockResolvedValue({ user, organizationId: 'org_123' } as Awaited<
      ReturnType<typeof getUserFromAuth>
    >);
    mockResolveOrganizationSsoPolicy.mockResolvedValue({
      status,
      organizationId: 'org_123',
      ...(status === 'required'
        ? { source: 'self', sourceOrganizationId: 'org_123', domains: ['example.com'] }
        : { reason: 'ambiguous_domain' }),
    });

    const response = await GET();

    expect(response.status).toBe(403);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(balance).not.toHaveBeenCalled();
  }
);

it('fails closed when the header-resolved organization SSO policy cannot be read', async () => {
  const user = { id: 'user_123' };
  auth.mockResolvedValue({ user, organizationId: 'org_123' } as Awaited<
    ReturnType<typeof getUserFromAuth>
  >);
  mockResolveOrganizationSsoPolicy.mockRejectedValue(new Error('policy lookup failed'));

  const response = await GET();

  expect(response.status).toBe(503);
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(balance).not.toHaveBeenCalled();
});

it('enforces SSO policy for UTS bearers with an organization', async () => {
  const user = { id: 'user_123' };
  const utsInteractiveSso = { amr: ['sso'] };
  auth.mockResolvedValue({
    user,
    organizationId: 'org_123',
    userBearerFamily: 'uts',
    utsInteractiveSso,
    signedOrganizationId: 'org_123',
  } as Awaited<ReturnType<typeof getUserFromAuth>>);
  mockAssertOrganizationSso.mockRejectedValue(
    new TRPCError({ code: 'FORBIDDEN', message: 'This organization requires SSO sign-in' })
  );

  const response = await GET();

  expect(response.status).toBe(403);
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(mockAssertOrganizationSso).toHaveBeenCalledWith(
    {
      userBearerFamily: 'uts',
      utsInteractiveSso,
      signedOrganizationId: 'org_123',
    },
    'org_123'
  );
  expect(balance).not.toHaveBeenCalled();
});

it('maps SSO policy unavailability for UTS bearers to 503', async () => {
  const user = { id: 'user_123' };
  auth.mockResolvedValue({
    user,
    organizationId: 'org_123',
    userBearerFamily: 'uts',
    utsInteractiveSso: { amr: ['sso'] },
  } as Awaited<ReturnType<typeof getUserFromAuth>>);
  mockAssertOrganizationSso.mockRejectedValue(
    new TRPCError({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Organization SSO policy is unavailable',
    })
  );

  const response = await GET();

  expect(response.status).toBe(503);
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(balance).not.toHaveBeenCalled();
});

it('enforces SSO policy for browser sessions with an organization', async () => {
  const user = { id: 'user_123' };
  auth.mockResolvedValue({
    user,
    organizationId: 'org_123',
    webSessionId: 'session-123',
    ssoSourceOrganizationId: 'org_123',
  } as Awaited<ReturnType<typeof getUserFromAuth>>);
  mockAssertOrganizationSso.mockRejectedValue(
    new TRPCError({ code: 'FORBIDDEN', message: 'This organization requires SSO sign-in' })
  );

  const response = await GET();

  expect(response.status).toBe(403);
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(mockAssertOrganizationSso).toHaveBeenCalledWith(
    {
      browserSso: { ssoOrganizationId: 'org_123' },
    },
    'org_123'
  );
  expect(balance).not.toHaveBeenCalled();
});

it.each([401, 403])(
  'does not read balances when authentication or organization access fails (%s)',
  async status => {
    const authFailedResponse = NextResponse.json({ error: 'Unauthorized' }, { status });
    auth.mockResolvedValue({ authFailedResponse } as Awaited<ReturnType<typeof getUserFromAuth>>);

    expect(await GET()).toBe(authFailedResponse);
    expect(balance).not.toHaveBeenCalled();
  }
);

describe('scoped continuation balance', () => {
  const sessionId = 'workspace_11111111-1111-4111-8111-111111111111';
  const user = { id: 'test-owner' };
  const request = () =>
    new Request('http://127.0.0.1/api/cloud-agent-next/balance', {
      method: 'POST',
      headers: { authorization: 'Bearer fixture', 'content-type': 'application/json' },
      body: JSON.stringify({ operation: 'answerQuestion', sessionId }),
    });

  function verified(amr: string[]) {
    mockVerify.mockResolvedValue({
      ok: true,
      credential: 'access_token',
      caller: { kind: 'user', clientId: 'kilo-web', subject: user.id, org: null, actor: null },
      claims: { cloud_session: sessionId, exp: 120, iat: 60, amr },
    });
  }

  it('admits a funded exact scoped reply while browser issuance is off', async () => {
    const saved = jest.replaceProperty(process, 'env', {
      ...process.env,
    });
    try {
      verified(['sso']);
      jest.mocked(findUserById).mockResolvedValue(user as User);
      jest.mocked(queryPersonalRuntimeControlTarget).mockResolvedValue({
        kiloSessionId: 'test-session',
        worktreeId: 'test-worktree',
      });
      balance.mockResolvedValue({ balance: 12 });
      expect((await POST(request())).status).toBe(204);
      expect(mockVerify).toHaveBeenCalledWith(
        'Bearer fixture',
        { issuer: 'uts', scope: 'cloud-agent-next:questions.answer', requiresSession: true },
        expect.anything()
      );
      expect(balance).toHaveBeenCalledWith(undefined, user);
      expect(auth).not.toHaveBeenCalled();
    } finally {
      saved.restore();
    }
  });

  it('refuses verified legacy SSO claims before consulting any payer', async () => {
    verified(['legacy_session', 'sso']);
    expect((await POST(request())).status).toBe(403);
    expect(findUserById).not.toHaveBeenCalled();
    expect(balance).not.toHaveBeenCalled();
    expect(auth).not.toHaveBeenCalled();
  });
});
