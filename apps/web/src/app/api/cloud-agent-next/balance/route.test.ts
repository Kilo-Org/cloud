import { GET, POST } from './route';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { getProfileBalance } from '@kilocode/web-shared/lib/organizations/organization-usage';
import { NextResponse } from 'next/server';
import type { User } from '@kilocode/db/schema';
import { findUserById } from '@kilocode/web-shared/lib/user/find-user-by-id';
import { isUserBlacklistedByDomain } from '@kilocode/web-shared/lib/user/domain-gates';
import { queryPersonalRuntimeControlTarget } from '@kilocode/worker-utils/cloud-agent-session-access';
import { invalidateAllOrganizationSsoPolicyCache } from '@kilocode/web-shared/lib/organizations/organization-sso-policy-cache';

const mockVerify = jest.fn();
const mockResolveOrganizationSsoPolicy = jest.fn();
const mockUtsEnvironmentTransport = jest.fn();
jest.mock('@kilocode/verify', () => ({
  ...jest.requireActual('@kilocode/verify'),
  createVerifier: () => ({ verify: mockVerify }),
}));
jest.mock('@kilocode/web-shared/lib/user/uts-environment-transport', () => ({
  utsEnvironmentTransport: () => mockUtsEnvironmentTransport(),
}));
jest.mock('@kilocode/web-shared/lib/user/find-user-by-id', () => ({ findUserById: jest.fn() }));
jest.mock('@kilocode/web-shared/lib/user/domain-gates', () => ({
  isUserBlacklistedByDomain: jest.fn(),
}));
jest.mock('@kilocode/worker-utils/cloud-agent-session-access', () => ({
  queryPersonalRuntimeControlTarget: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/user/server', () => ({ getUserFromAuth: jest.fn() }));
jest.mock('@kilocode/web-shared/lib/organizations/organization-usage', () => ({
  getProfileBalance: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/organizations/organization-sso-policy', () => ({
  resolveEffectiveOrganizationSsoPolicy: (...args: unknown[]) =>
    mockResolveOrganizationSsoPolicy(...args),
}));

const auth = jest.mocked(getUserFromAuth);
const balance = jest.mocked(getProfileBalance);

beforeEach(() => {
  invalidateAllOrganizationSsoPolicyCache();
  mockUtsEnvironmentTransport.mockReturnValue({
    status: 'configured',
    transport: { environment: 'production' },
  });
});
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
  balance.mockResolvedValue(12);

  const response = await GET();

  expect(auth).toHaveBeenCalledWith({ adminOnly: false, expectedAudience: 'cloud-agent-next' });
  expect(mockResolveOrganizationSsoPolicy).toHaveBeenCalledWith('org_123');
  expect(balance).toHaveBeenCalledWith('org_123', user);
  expect(await response.json()).toEqual({ balance: 12, isDepleted: false });
});

it('reuses the cached SSO policy across repeated org-scoped requests while authorizing and reading balances each time', async () => {
  const user = { id: 'user_123' };
  auth.mockResolvedValue({ user, organizationId: 'org_123' } as Awaited<
    ReturnType<typeof getUserFromAuth>
  >);
  mockResolveOrganizationSsoPolicy.mockResolvedValue({
    status: 'not_required',
    organizationId: 'org_123',
  });
  balance.mockResolvedValue(12);

  const first = await GET();
  const second = await GET();

  expect(first.status).toBe(200);
  expect(second.status).toBe(200);
  expect(await second.json()).toEqual({ balance: 12, isDepleted: false });
  expect(auth).toHaveBeenCalledTimes(2);
  expect(balance).toHaveBeenCalledTimes(2);
  expect(mockResolveOrganizationSsoPolicy).toHaveBeenCalledTimes(1);
  expect(mockResolveOrganizationSsoPolicy).toHaveBeenCalledWith('org_123');
});

it('skips organization SSO checks for personal balances', async () => {
  const user = { id: 'user_123' };
  auth.mockResolvedValue({ user } as Awaited<ReturnType<typeof getUserFromAuth>>);
  balance.mockResolvedValue(12);

  const response = await GET();

  expect(response.status).toBe(200);
  expect(mockResolveOrganizationSsoPolicy).not.toHaveBeenCalled();
  expect(balance).toHaveBeenCalledWith(undefined, user);
});

it('admits an organization-bound non-UTS token', async () => {
  const user = { id: 'user_123' };
  auth.mockResolvedValue({
    user,
    organizationId: 'org_123',
    signedOrganizationId: 'org_123',
  } as Awaited<ReturnType<typeof getUserFromAuth>>);
  balance.mockResolvedValue(12);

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

it.each([401, 403])(
  'does not read balances when authentication or organization access fails (%s)',
  async status => {
    const authFailedResponse = NextResponse.json({ error: 'Unauthorized' }, { status });
    auth.mockResolvedValue({ authFailedResponse } as Awaited<ReturnType<typeof getUserFromAuth>>);

    expect(await GET()).toBe(authFailedResponse);
    expect(balance).not.toHaveBeenCalled();
  }
);

it('challenges a missing Authorization header with the protected resource metadata', async () => {
  const response = await POST(
    new Request('https://cloud-agent-next.kilosessions.ai/api/cloud-agent-next/balance', {
      method: 'POST',
    })
  );

  expect(response.status).toBe(401);
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(response.headers.get('www-authenticate')).toBe(
    'Bearer resource_metadata="https://cloud-agent-next.kilosessions.ai/.well-known/oauth-protected-resource"'
  );
  expect(await response.text()).toBe('');
});

it('falls back to a bare Bearer challenge when the environment transport is unconfigured', async () => {
  mockUtsEnvironmentTransport.mockReturnValue({ status: 'unconfigured', reason: 'test' });

  const response = await POST(
    new Request('https://cloud-agent-next.kilosessions.ai/api/cloud-agent-next/balance', {
      method: 'POST',
    })
  );

  expect(response.status).toBe(401);
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(response.headers.get('www-authenticate')).toBe('Bearer');
});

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
      balance.mockResolvedValue(12);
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

  it('refuses a verified delegated actor before consulting any payer', async () => {
    mockVerify.mockResolvedValue({
      ok: true,
      credential: 'access_token',
      caller: {
        kind: 'user',
        clientId: 'kilo-web',
        subject: user.id,
        org: null,
        actor: { sub: 'service:agent' },
      },
      claims: { cloud_session: sessionId, exp: 120, iat: 60, amr: ['sso'] },
    });

    const response = await POST(request());

    expect(response.status).toBe(403);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(findUserById).not.toHaveBeenCalled();
    expect(queryPersonalRuntimeControlTarget).not.toHaveBeenCalled();
    expect(balance).not.toHaveBeenCalled();
    expect(auth).not.toHaveBeenCalled();
  });

  it('dispatches the user and session lookups concurrently', async () => {
    verified(['sso']);
    let resolveUser!: (value: User) => void;
    let resolveSession!: (value: { kiloSessionId: string; worktreeId: string }) => void;
    jest.mocked(findUserById).mockReturnValue(
      new Promise<User>(resolve => {
        resolveUser = resolve;
      })
    );
    jest.mocked(queryPersonalRuntimeControlTarget).mockReturnValue(
      new Promise(resolve => {
        resolveSession = resolve;
      })
    );

    const responsePromise = POST(request());
    await new Promise<void>(resolve => setImmediate(resolve));

    expect(findUserById).toHaveBeenCalledWith(user.id);
    expect(queryPersonalRuntimeControlTarget).toHaveBeenCalledTimes(1);

    resolveUser(user as User);
    resolveSession({ kiloSessionId: 'test-session', worktreeId: 'test-worktree' });
    balance.mockResolvedValue(1);

    expect((await responsePromise).status).toBe(204);
  });

  it('refuses an oversized body before verifying the token', async () => {
    const oversized = new Request('http://127.0.0.1/api/cloud-agent-next/balance', {
      method: 'POST',
      headers: { authorization: 'Bearer fixture', 'content-type': 'application/json' },
      body: JSON.stringify({ operation: 'answerQuestion', sessionId, pad: 'x'.repeat(5_000) }),
    });

    expect((await POST(oversized)).status).toBe(413);
    expect(mockVerify).not.toHaveBeenCalled();
  });

  it('refuses an account whose email domain is blocked before reading its balance', async () => {
    verified(['sso']);
    jest.mocked(findUserById).mockResolvedValue(user as User);
    jest.mocked(isUserBlacklistedByDomain).mockResolvedValue(true);
    jest.mocked(queryPersonalRuntimeControlTarget).mockResolvedValue({
      kiloSessionId: 'test-session',
      worktreeId: 'test-worktree',
    });

    const response = await POST(request());

    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toContain('error="invalid_token"');
    expect(balance).not.toHaveBeenCalled();
  });

  it('returns 401 before 403 when the user is blocked and the session is missing', async () => {
    verified(['sso']);
    jest.mocked(findUserById).mockResolvedValue({
      id: user.id,
      blocked_at: '2026-01-01T00:00:00.000Z',
      blocked_reason: 'abuse',
    } as unknown as User);
    jest.mocked(queryPersonalRuntimeControlTarget).mockResolvedValue(null);

    const response = await POST(request());

    expect(response.status).toBe(401);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('www-authenticate')).toBe(
      'Bearer error="invalid_token", resource_metadata="https://cloud-agent-next.kilosessions.ai/.well-known/oauth-protected-resource"'
    );
    expect(balance).not.toHaveBeenCalled();
  });

  it('challenges a non-user or non-access-token credential with invalid_token', async () => {
    mockVerify.mockResolvedValue({
      ok: true,
      credential: 'session',
      caller: { kind: 'user', subject: user.id },
    });

    const response = await POST(request());

    expect(response.status).toBe(401);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('www-authenticate')).toBe(
      'Bearer error="invalid_token", resource_metadata="https://cloud-agent-next.kilosessions.ai/.well-known/oauth-protected-resource"'
    );
    expect(findUserById).not.toHaveBeenCalled();
    expect(balance).not.toHaveBeenCalled();
  });

  it('challenges a missing user with invalid_token', async () => {
    verified(['sso']);
    jest.mocked(findUserById).mockResolvedValue(undefined);
    jest.mocked(queryPersonalRuntimeControlTarget).mockResolvedValue({
      kiloSessionId: 'test-session',
      worktreeId: 'test-worktree',
    });

    const response = await POST(request());

    expect(response.status).toBe(401);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('www-authenticate')).toBe(
      'Bearer error="invalid_token", resource_metadata="https://cloud-agent-next.kilosessions.ai/.well-known/oauth-protected-resource"'
    );
    expect(balance).not.toHaveBeenCalled();
  });

  it('returns 403 when the session is missing for a valid user', async () => {
    verified(['sso']);
    jest.mocked(findUserById).mockResolvedValue(user as User);
    jest.mocked(queryPersonalRuntimeControlTarget).mockResolvedValue(null);

    const response = await POST(request());

    expect(response.status).toBe(403);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(balance).not.toHaveBeenCalled();
  });

  it('returns 402 when the balance is depleted', async () => {
    verified(['sso']);
    jest.mocked(findUserById).mockResolvedValue(user as User);
    jest.mocked(queryPersonalRuntimeControlTarget).mockResolvedValue({
      kiloSessionId: 'test-session',
      worktreeId: 'test-worktree',
    });
    balance.mockResolvedValue(0);

    const response = await POST(request());

    expect(response.status).toBe(402);
    expect(balance).toHaveBeenCalledWith(undefined, user);
  });
});
