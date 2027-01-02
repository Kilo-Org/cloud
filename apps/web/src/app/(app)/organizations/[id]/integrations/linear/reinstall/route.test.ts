import { beforeEach, describe, expect, test } from '@jest/globals';
import { NextRequest } from 'next/server';
import { TRPCError } from '@trpc/server';
import { captureException } from '@sentry/nextjs';
import { ORGANIZATION_MANAGE_ROLES } from '@kilocode/app-shared/organizations';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { ensureMemberOrganizationAccess } from '@kilocode/web-shared/routers/organizations/utils';
import { requireActiveSubscriptionOrTrial } from '@kilocode/web-shared/lib/organizations/trial-middleware';
import { getLinearOAuthUrl } from '@/lib/integrations/linear-service';
import { verifyOAuthState } from '@/lib/integrations/oauth-state';
import { beginProviderOAuthAttempt } from '@/lib/integrations/provider-oauth-attempts';
import type { OrganizationRole } from '@kilocode/web-shared/lib/organizations/organization-types';

const mockAssertOrganizationSso = jest.fn(
  async (_context: unknown, _organizationId: unknown) => undefined
);

jest.mock('@kilocode/web-shared/lib/user/server');
jest.mock('@kilocode/web-shared/lib/organizations/organization-sso-policy', () => ({
  ...jest.requireActual<object>('@kilocode/web-shared/lib/organizations/organization-sso-policy'),
  assertOrganizationSso: (context: unknown, organizationId: unknown) =>
    mockAssertOrganizationSso(context, organizationId),
}));
jest.mock('@kilocode/web-shared/routers/organizations/utils', () => ({
  ...jest.requireActual<object>('@kilocode/web-shared/routers/organizations/utils'),
  ensureMemberOrganizationAccess: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/organizations/trial-middleware', () => ({
  requireActiveSubscriptionOrTrial: jest.fn(),
}));
jest.mock('@/lib/integrations/linear-service', () => ({
  getLinearOAuthUrl: jest.fn(),
}));
jest.mock('@/lib/integrations/provider-oauth-attempts', () => ({
  beginProviderOAuthAttempt: jest.fn(async () => undefined),
  cancelProviderOAuthAttempt: jest.fn(async () => undefined),
}));
jest.mock('@sentry/nextjs', () => ({
  ...jest.requireActual<object>('@sentry/nextjs'),
  captureException: jest.fn(),
}));

const mockedGetUserFromAuth = jest.mocked(getUserFromAuth);
const mockedEnsureMemberOrganizationAccess = jest.mocked(ensureMemberOrganizationAccess);
const mockedRequireActiveSubscriptionOrTrial = jest.mocked(requireActiveSubscriptionOrTrial);
const mockedGetLinearOAuthUrl = jest.mocked(getLinearOAuthUrl);
const mockedBeginProviderOAuthAttempt = jest.mocked(beginProviderOAuthAttempt);
const mockedCaptureException = jest.mocked(captureException);

const USER_ID = '00000000-0000-4000-8000-000000000001';
const ORG_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_ORG_ID = '22222222-2222-4222-8222-222222222222';
const AUTHORIZE_URL = 'https://linear.app/oauth/authorize?state=signed';

async function callReinstall(id = ORG_ID, query = '') {
  const { GET } = await import('./route');
  const path = `/organizations/${encodeURIComponent(id)}/integrations/linear/reinstall${query}`;
  return GET(new NextRequest(`https://example.test${path}`), { params: Promise.resolve({ id }) });
}

function enforceRole(role: OrganizationRole) {
  mockedEnsureMemberOrganizationAccess.mockImplementation(async (_user, _org, roles) => {
    if (!roles?.includes(role)) {
      throw new TRPCError({
        code: 'UNAUTHORIZED',
        message: 'You do not have the required organizational role',
      });
    }
    return role;
  });
}

describe('GET /organizations/[id]/integrations/linear/reinstall', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockedGetUserFromAuth.mockResolvedValue({
      user: { id: USER_ID },
      authFailedResponse: null,
    } as never);
    mockedEnsureMemberOrganizationAccess.mockResolvedValue('owner');
    mockedRequireActiveSubscriptionOrTrial.mockResolvedValue({
      isReadOnly: false,
      daysRemaining: 30,
    });
    mockedGetLinearOAuthUrl.mockReturnValue(AUTHORIZE_URL);
    mockAssertOrganizationSso.mockResolvedValue(undefined);
  });

  test.each(['../..//evil.example', '../evil.example', 'x'])(
    'rejects invalid organization ID %s before authentication',
    async id => {
      const response = await callReinstall(id);

      expect(response.status).toBe(400);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(response.headers.has('location')).toBe(false);
      expect(await response.json()).toEqual({ error: 'Invalid organization ID' });
      expect(mockedGetUserFromAuth).not.toHaveBeenCalled();
      expect(mockedEnsureMemberOrganizationAccess).not.toHaveBeenCalled();
    }
  );

  test.each([
    ['missing user', null],
    ['auth failure', new Response(null, { status: 401 })],
  ] as const)(
    'redirects signed-out users (%s) to sign in with the reinstall callback',
    async (_label, authFailedResponse) => {
      mockedGetUserFromAuth.mockResolvedValueOnce({
        user: null,
        authFailedResponse,
      } as never);

      const response = await callReinstall();

      expect(response.status).toBe(307);
      const url = new URL(response.headers.get('location') ?? '');
      expect(url.pathname).toBe('/users/sign_in');
      expect(url.searchParams.get('callbackPath')).toBe(
        `/organizations/${ORG_ID}/integrations/linear/reinstall`
      );
      expect(mockedEnsureMemberOrganizationAccess).not.toHaveBeenCalled();
      expect(mockedGetLinearOAuthUrl).not.toHaveBeenCalled();
    }
  );

  test('redirects with error=sso_required when the organization SSO policy denies the session', async () => {
    mockAssertOrganizationSso.mockRejectedValueOnce(
      new TRPCError({ code: 'FORBIDDEN', message: 'This organization requires SSO sign-in' })
    );

    const response = await callReinstall();

    const url = new URL(response.headers.get('location') ?? '');
    expect(`${url.pathname}${url.search}`).toBe(
      `/organizations/${ORG_ID}/integrations/linear?error=sso_required`
    );
    expect(mockAssertOrganizationSso).toHaveBeenCalledWith(
      expect.objectContaining({ browserSso: {} }),
      ORG_ID
    );
    expect(mockedRequireActiveSubscriptionOrTrial).toHaveBeenCalledWith(ORG_ID);
    expect(mockedGetLinearOAuthUrl).not.toHaveBeenCalled();
    expect(mockedBeginProviderOAuthAttempt).not.toHaveBeenCalled();
  });

  test('fails closed with oauth_init_failed when the SSO policy lookup is unavailable', async () => {
    mockAssertOrganizationSso.mockRejectedValueOnce(
      new TRPCError({
        code: 'SERVICE_UNAVAILABLE',
        message: 'Organization SSO policy is unavailable',
      })
    );

    const response = await callReinstall();

    const url = new URL(response.headers.get('location') ?? '');
    expect(`${url.pathname}${url.search}`).toBe(
      `/organizations/${ORG_ID}/integrations/linear?error=oauth_init_failed`
    );
    expect(url.pathname).not.toBe('/api/integrations/linear/connect');
    expect(mockedCaptureException).toHaveBeenCalled();
    expect(mockedGetLinearOAuthUrl).not.toHaveBeenCalled();
    expect(mockedBeginProviderOAuthAttempt).not.toHaveBeenCalled();
  });

  test('redirects with organization_access_required when the user lacks membership', async () => {
    mockedEnsureMemberOrganizationAccess.mockRejectedValueOnce(
      new TRPCError({
        code: 'UNAUTHORIZED',
        message: 'You do not have access to this organization',
      })
    );

    const response = await callReinstall();

    const url = new URL(response.headers.get('location') ?? '');
    expect(`${url.pathname}${url.search}`).toBe(
      `/organizations/${ORG_ID}/integrations/linear?error=organization_access_required`
    );
    expect(mockedRequireActiveSubscriptionOrTrial).toHaveBeenCalledWith(ORG_ID);
    expect(mockedGetLinearOAuthUrl).not.toHaveBeenCalled();
  });

  test('rejects an inactive organization subscription before starting OAuth', async () => {
    mockedRequireActiveSubscriptionOrTrial.mockRejectedValueOnce(
      new TRPCError({ code: 'FORBIDDEN', message: 'Trial expired' })
    );

    const response = await callReinstall();

    const url = new URL(response.headers.get('location') ?? '');
    expect(`${url.pathname}${url.search}`).toBe(
      `/organizations/${ORG_ID}/integrations/linear?error=oauth_init_failed`
    );
    expect(mockedGetLinearOAuthUrl).not.toHaveBeenCalled();
    expect(mockedBeginProviderOAuthAttempt).not.toHaveBeenCalled();
  });

  test('rejects an organization billing manager from reinstalling Linear', async () => {
    enforceRole('billing_manager');

    const response = await callReinstall();

    const url = new URL(response.headers.get('location') ?? '');
    expect(`${url.pathname}${url.search}`).toBe(
      `/organizations/${ORG_ID}/integrations/linear?error=permission_required`
    );
    expect(mockedEnsureMemberOrganizationAccess).toHaveBeenCalledWith(
      expect.objectContaining({ id: USER_ID }),
      ORG_ID,
      ORGANIZATION_MANAGE_ROLES
    );
    expect(mockedRequireActiveSubscriptionOrTrial).toHaveBeenCalledWith(ORG_ID);
    expect(mockedGetLinearOAuthUrl).not.toHaveBeenCalled();
  });

  test('rejects a plain organization member from reinstalling Linear', async () => {
    enforceRole('member');

    const response = await callReinstall();

    const url = new URL(response.headers.get('location') ?? '');
    expect(`${url.pathname}${url.search}`).toBe(
      `/organizations/${ORG_ID}/integrations/linear?error=permission_required`
    );
    expect(mockedEnsureMemberOrganizationAccess).toHaveBeenCalledWith(
      expect.objectContaining({ id: USER_ID }),
      ORG_ID,
      ORGANIZATION_MANAGE_ROLES
    );
    expect(mockedRequireActiveSubscriptionOrTrial).toHaveBeenCalledWith(ORG_ID);
    expect(mockedGetLinearOAuthUrl).not.toHaveBeenCalled();
  });

  test.each(['owner', 'admin'] as const)('lets an organization %s reinstall Linear', async role => {
    mockedEnsureMemberOrganizationAccess.mockResolvedValue(role);

    const response = await callReinstall();

    expect(response.headers.get('location')).toBe(AUTHORIZE_URL);
    expect(mockedRequireActiveSubscriptionOrTrial).toHaveBeenCalledWith(ORG_ID);
    expect(mockAssertOrganizationSso).toHaveBeenCalledWith(
      expect.objectContaining({ browserSso: {} }),
      ORG_ID
    );
    const state = mockedGetLinearOAuthUrl.mock.calls[0]?.[0];
    expect(await verifyOAuthState(state ?? null)).toEqual(
      expect.objectContaining({
        owner: `org_${ORG_ID}`,
        userId: USER_ID,
        purpose: 'provider_install',
      })
    );
    expect(mockedBeginProviderOAuthAttempt).toHaveBeenCalledWith({
      actorUserId: USER_ID,
      owner: { type: 'org', id: ORG_ID },
      provider: 'linear',
      state,
      purpose: 'provider_install',
    });
  });

  test('uses the path organization ID over a conflicting query organizationId', async () => {
    const response = await callReinstall(ORG_ID, `?organizationId=${OTHER_ORG_ID}`);

    expect(response.headers.get('location')).toBe(AUTHORIZE_URL);
    expect(mockedEnsureMemberOrganizationAccess).toHaveBeenCalledWith(
      expect.objectContaining({ id: USER_ID }),
      ORG_ID,
      ORGANIZATION_MANAGE_ROLES
    );
    expect(mockedEnsureMemberOrganizationAccess).not.toHaveBeenCalledWith(
      expect.anything(),
      OTHER_ORG_ID,
      expect.anything()
    );
    expect(mockedRequireActiveSubscriptionOrTrial).toHaveBeenCalledWith(ORG_ID);
    const state = mockedGetLinearOAuthUrl.mock.calls[0]?.[0];
    expect(await verifyOAuthState(state ?? null)).toEqual(
      expect.objectContaining({
        owner: `org_${ORG_ID}`,
        userId: USER_ID,
      })
    );
  });

  test('uses the path organization ID for error redirects over a query organizationId', async () => {
    mockedEnsureMemberOrganizationAccess.mockRejectedValueOnce(
      new TRPCError({
        code: 'UNAUTHORIZED',
        message: 'You do not have access to this organization',
      })
    );

    const response = await callReinstall(ORG_ID, `?organizationId=${OTHER_ORG_ID}`);

    const url = new URL(response.headers.get('location') ?? '');
    expect(`${url.pathname}${url.search}`).toBe(
      `/organizations/${ORG_ID}/integrations/linear?error=organization_access_required`
    );
  });

  test('refuses a personal-scope-only credential targeting an organization', async () => {
    mockedGetUserFromAuth.mockResolvedValueOnce({
      user: { id: USER_ID },
      authFailedResponse: null,
      utsPersonalScopeOnly: true,
    } as never);

    const response = await callReinstall();

    expect(response.status).toBe(403);
    expect(response.headers.get('cache-control')).toBe('no-store');
    await expect(response.json()).resolves.toEqual({ error: 'org_mismatch' });
    expect(mockedEnsureMemberOrganizationAccess).not.toHaveBeenCalled();
    expect(mockedRequireActiveSubscriptionOrTrial).not.toHaveBeenCalled();
    expect(mockedGetLinearOAuthUrl).not.toHaveBeenCalled();
  });
});
