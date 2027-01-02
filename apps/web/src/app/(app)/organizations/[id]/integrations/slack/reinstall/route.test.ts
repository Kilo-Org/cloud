import { beforeEach, describe, expect, test } from '@jest/globals';
import { NextRequest } from 'next/server';
import { TRPCError } from '@trpc/server';
import { captureException } from '@sentry/nextjs';
import { ORGANIZATION_MANAGE_ROLES } from '@kilocode/app-shared/organizations';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { ensureMemberOrganizationAccess } from '@kilocode/web-shared/routers/organizations/utils';
import { getSlackOAuthUrl } from '@/lib/integrations/slack-service';
import { verifyOAuthState } from '@/lib/integrations/oauth-state';
import { beginProviderOAuthAttempt } from '@/lib/integrations/provider-oauth-attempts';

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
jest.mock('@/lib/integrations/slack-service', () => ({
  getSlackOAuthUrl: jest.fn(),
}));
jest.mock('@/lib/integrations/provider-oauth-attempts', () => ({
  beginProviderOAuthAttempt: jest.fn(async () => undefined),
}));
jest.mock('@sentry/nextjs', () => ({
  ...jest.requireActual<object>('@sentry/nextjs'),
  captureException: jest.fn(),
}));

const mockedGetUserFromAuth = jest.mocked(getUserFromAuth);
const mockedEnsureMemberOrganizationAccess = jest.mocked(ensureMemberOrganizationAccess);
const mockedGetSlackOAuthUrl = jest.mocked(getSlackOAuthUrl);
const mockedBeginProviderOAuthAttempt = jest.mocked(beginProviderOAuthAttempt);
const mockedCaptureException = jest.mocked(captureException);

const USER_ID = '00000000-0000-4000-8000-000000000001';
const ORG_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_ORG_ID = '22222222-2222-4222-8222-222222222222';
const AUTHORIZE_URL = 'https://slack.com/oauth/v2/authorize?state=signed';

async function callReinstall(id = ORG_ID, query = '') {
  const { GET } = await import('./route');
  const path = `/organizations/${encodeURIComponent(id)}/integrations/slack/reinstall${query}`;
  return GET(new NextRequest(`https://example.test${path}`), { params: Promise.resolve({ id }) });
}

describe('GET /organizations/[id]/integrations/slack/reinstall', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockedGetUserFromAuth.mockResolvedValue({
      user: { id: USER_ID },
      authFailedResponse: null,
    } as never);
    mockedEnsureMemberOrganizationAccess.mockResolvedValue('owner');
    mockAssertOrganizationSso.mockResolvedValue(undefined);
    mockedGetSlackOAuthUrl.mockReturnValue(AUTHORIZE_URL);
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
        `/organizations/${ORG_ID}/integrations/slack/reinstall`
      );
      expect(mockedEnsureMemberOrganizationAccess).not.toHaveBeenCalled();
      expect(mockedGetSlackOAuthUrl).not.toHaveBeenCalled();
    }
  );

  test('redirects users without management access to the Slack permission error', async () => {
    mockedEnsureMemberOrganizationAccess.mockRejectedValueOnce(
      new TRPCError({
        code: 'UNAUTHORIZED',
        message: 'You do not have the required organizational role to access this feature',
      })
    );

    const response = await callReinstall();

    expect(response.status).toBe(307);
    const url = new URL(response.headers.get('location') ?? '');
    expect(`${url.pathname}${url.search}`).toBe(
      `/organizations/${ORG_ID}/integrations/slack?error=permission_required`
    );
    expect(mockedGetSlackOAuthUrl).not.toHaveBeenCalled();
    expect(mockedBeginProviderOAuthAttempt).not.toHaveBeenCalled();
  });

  test('lets an organization owner or admin reinstall Slack', async () => {
    for (const role of ['owner', 'admin'] as const) {
      mockedEnsureMemberOrganizationAccess.mockResolvedValueOnce(role);

      const response = await callReinstall();

      expect(response.headers.get('location')).toBe(AUTHORIZE_URL);
      const state = mockedGetSlackOAuthUrl.mock.calls.at(-1)?.[0];
      expect(await verifyOAuthState(state ?? null)).toEqual(
        expect.objectContaining({
          owner: `org_${ORG_ID}`,
          userId: USER_ID,
          provider: 'slack',
          purpose: 'provider_install',
        })
      );
      expect(mockedBeginProviderOAuthAttempt).toHaveBeenCalledWith(
        expect.objectContaining({
          actorUserId: USER_ID,
          owner: { type: 'org', id: ORG_ID },
          provider: 'slack',
          purpose: 'provider_install',
        })
      );
    }
    expect(mockedEnsureMemberOrganizationAccess).toHaveBeenCalledWith(
      expect.objectContaining({ id: USER_ID }),
      ORG_ID,
      ORGANIZATION_MANAGE_ROLES
    );
    expect(mockAssertOrganizationSso).toHaveBeenCalledWith(
      expect.objectContaining({ browserSso: {} }),
      ORG_ID
    );
  });

  test('ignores a query organizationId and uses the validated route segment', async () => {
    const response = await callReinstall(ORG_ID, `?organizationId=${OTHER_ORG_ID}`);

    expect(response.headers.get('location')).toBe(AUTHORIZE_URL);
    const state = mockedGetSlackOAuthUrl.mock.calls[0]?.[0];
    expect(await verifyOAuthState(state ?? null)).toEqual(
      expect.objectContaining({ owner: `org_${ORG_ID}`, userId: USER_ID })
    );
    expect(mockedEnsureMemberOrganizationAccess).toHaveBeenCalledWith(
      expect.objectContaining({ id: USER_ID }),
      ORG_ID,
      ORGANIZATION_MANAGE_ROLES
    );
    expect(mockedBeginProviderOAuthAttempt).toHaveBeenCalledWith(
      expect.objectContaining({ owner: { type: 'org', id: ORG_ID } })
    );
  });

  test('redirects with error=sso_required when the organization SSO policy denies the session', async () => {
    mockAssertOrganizationSso.mockRejectedValueOnce(
      new TRPCError({ code: 'FORBIDDEN', message: 'This organization requires SSO sign-in' })
    );

    const response = await callReinstall();

    const url = new URL(response.headers.get('location') ?? '');
    expect(`${url.pathname}${url.search}`).toBe(
      `/organizations/${ORG_ID}/integrations/slack?error=sso_required`
    );
    expect(mockAssertOrganizationSso).toHaveBeenCalledWith(
      expect.objectContaining({ browserSso: {} }),
      ORG_ID
    );
    expect(mockedGetSlackOAuthUrl).not.toHaveBeenCalled();
    expect(mockedBeginProviderOAuthAttempt).not.toHaveBeenCalled();
  });

  test('fails closed without redirecting to OAuth connect when the SSO policy lookup is unavailable', async () => {
    mockAssertOrganizationSso.mockRejectedValueOnce(
      new TRPCError({
        code: 'SERVICE_UNAVAILABLE',
        message: 'Organization SSO policy is unavailable',
      })
    );

    const response = await callReinstall();

    const url = new URL(response.headers.get('location') ?? '');
    expect(`${url.pathname}${url.search}`).toBe(
      `/organizations/${ORG_ID}/integrations/slack?error=oauth_init_failed`
    );
    expect(mockedGetSlackOAuthUrl).not.toHaveBeenCalled();
    expect(mockedBeginProviderOAuthAttempt).not.toHaveBeenCalled();
    expect(mockedCaptureException).toHaveBeenCalled();
  });

  test('refuses an organization-scoped credential targeting another organization', async () => {
    mockedGetUserFromAuth.mockResolvedValueOnce({
      user: { id: USER_ID },
      authFailedResponse: null,
      signedOrganizationId: OTHER_ORG_ID,
    } as never);

    const response = await callReinstall();

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({ error: 'org_mismatch' });
    expect(mockedEnsureMemberOrganizationAccess).not.toHaveBeenCalled();
    expect(mockedGetSlackOAuthUrl).not.toHaveBeenCalled();
  });
});
