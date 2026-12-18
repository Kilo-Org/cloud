import { beforeEach, describe, expect, test } from '@jest/globals';
import { TRPCError } from '@trpc/server';
import { NextRequest } from 'next/server';
import { ORGANIZATION_BILLING_ROLES } from '@kilocode/app-shared/organizations';
import { ensureMemberOrganizationAccess } from '@kilocode/web-shared/routers/organizations/utils';
import { assertOrganizationSso } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { getDoltHubOAuthUrl } from '@/lib/integrations/dolthub-service';
import {
  handlePlatformOAuthConnect,
  handlePlatformOAuthConnectForAppShell,
} from '@/lib/integrations/oauth/routes';

jest.mock('@kilocode/web-shared/lib/user/server');
jest.mock('@kilocode/web-shared/routers/organizations/utils', () => ({
  ensureMemberOrganizationAccess: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/organizations/organization-sso-policy', () => ({
  assertOrganizationSso: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/organizations/trial-middleware', () => ({
  requireActiveSubscriptionOrTrial: jest.fn(),
}));
jest.mock('@/lib/integrations/dolthub-service', () => ({
  getDoltHubOAuthUrl: jest.fn(),
}));
jest.mock('@/lib/integrations/discord-service', () => ({
  getDiscordOAuthUrl: jest.fn(),
}));
jest.mock('@/lib/integrations/linear-service', () => ({
  getLinearOAuthUrl: jest.fn(),
}));
jest.mock('@/lib/integrations/slack-service', () => ({
  getSlackOAuthUrl: jest.fn(),
}));
jest.mock('@/lib/integrations/provider-oauth-attempts', () => ({
  beginProviderOAuthAttempt: jest.fn(async () => undefined),
}));

const mockedGetUserFromAuth = jest.mocked(getUserFromAuth);
const mockedEnsureMemberOrganizationAccess = jest.mocked(ensureMemberOrganizationAccess);
const mockedAssertOrganizationSso = jest.mocked(assertOrganizationSso);
const mockedGetDoltHubOAuthUrl = jest.mocked(getDoltHubOAuthUrl);

const USER_ID = 'e0c2bd2a-4d1e-4c33-9a2f-6f0f2f3a5b11';
const ORGANIZATION_ID = 'org-fixture-for-connect-route-test';
const AUTHORIZE_URL = 'https://www.dolthub.com/oauth/authorize?client_id=client';

function connectRequest(query = ''): NextRequest {
  return new NextRequest(`http://localhost:3000/api/integrations/dolthub/connect${query}`);
}

function redirectPath(response: Response): string {
  const location = response.headers.get('location');
  expect(location).toBeTruthy();
  const url = new URL(location ?? '');
  return `${url.pathname}${url.search}`;
}

describe('DoltHub OAuth connect route owner authorization', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockedGetUserFromAuth.mockResolvedValue({
      user: { id: USER_ID },
      authFailedResponse: null,
    } as never);
    mockedEnsureMemberOrganizationAccess.mockResolvedValue('owner');
    mockedAssertOrganizationSso.mockResolvedValue(undefined);
    mockedGetDoltHubOAuthUrl.mockReturnValue(AUTHORIZE_URL);
  });

  test('an organization connect checks the billing role that governs integrations', async () => {
    const response = await handlePlatformOAuthConnect(
      connectRequest(`?organizationId=${ORGANIZATION_ID}`),
      'dolthub'
    );

    expect(mockedEnsureMemberOrganizationAccess).toHaveBeenCalledWith(
      expect.objectContaining({ id: USER_ID }),
      ORGANIZATION_ID,
      ORGANIZATION_BILLING_ROLES
    );
    expect(response.headers.get('location')).toContain(AUTHORIZE_URL);
  });

  test('a rejected organization role redirects back to the integration page with the reason', async () => {
    mockedEnsureMemberOrganizationAccess.mockRejectedValueOnce(
      new TRPCError({
        code: 'UNAUTHORIZED',
        message: 'You do not have the required organizational role to access this feature',
      })
    );

    const response = await handlePlatformOAuthConnect(
      connectRequest(`?organizationId=${ORGANIZATION_ID}`),
      'dolthub'
    );

    expect(redirectPath(response)).toBe(
      `/organizations/${ORGANIZATION_ID}/integrations/dolthub?error=permission_required`
    );
  });

  test('a personal connect never consults organization roles', async () => {
    const response = await handlePlatformOAuthConnect(connectRequest(), 'dolthub');

    expect(mockedEnsureMemberOrganizationAccess).not.toHaveBeenCalled();
    expect(mockedAssertOrganizationSso).not.toHaveBeenCalled();
    expect(response.headers.get('location')).toContain(AUTHORIZE_URL);
  });

  test('refuses an organization connect when its live SSO policy denies the caller', async () => {
    mockedAssertOrganizationSso.mockRejectedValueOnce(
      new TRPCError({
        code: 'FORBIDDEN',
        message: 'This organization requires SSO sign-in',
      })
    );

    const response = await handlePlatformOAuthConnect(
      connectRequest(`?organizationId=${ORGANIZATION_ID}`),
      'dolthub'
    );

    expect(mockedAssertOrganizationSso).toHaveBeenCalledWith({ browserSso: {} }, ORGANIZATION_ID);
    expect(redirectPath(response)).toBe(
      `/organizations/${ORGANIZATION_ID}/integrations/dolthub?error=sso_required`
    );
    expect(response.headers.get('location')).not.toContain(AUTHORIZE_URL);
  });

  test('lowercases the organization id passed to the SSO policy check', async () => {
    await handlePlatformOAuthConnect(
      connectRequest(`?organizationId=${ORGANIZATION_ID.toUpperCase()}`),
      'dolthub'
    );

    expect(mockedAssertOrganizationSso).toHaveBeenCalledWith({ browserSso: {} }, ORGANIZATION_ID);
  });

  test.each(['discord', 'dolthub', 'linear', 'slack'])(
    'refuses an organization %s connect when its live SSO policy denies the caller',
    async platform => {
      mockedAssertOrganizationSso.mockRejectedValueOnce(
        new TRPCError({ code: 'FORBIDDEN', message: 'This organization requires SSO sign-in' })
      );

      const response = await handlePlatformOAuthConnect(
        connectRequest(`?organizationId=${ORGANIZATION_ID}`),
        platform
      );

      expect(mockedAssertOrganizationSso).toHaveBeenCalledWith({ browserSso: {} }, ORGANIZATION_ID);
      expect(redirectPath(response)).toBe(
        `/organizations/${ORGANIZATION_ID}/integrations/${platform}?error=sso_required`
      );
    }
  );

  test('app-shell connect forwards verified browser SSO provenance to the policy check', async () => {
    mockedAssertOrganizationSso.mockRejectedValueOnce(
      new TRPCError({ code: 'FORBIDDEN', message: 'This organization requires SSO sign-in' })
    );

    await expect(
      handlePlatformOAuthConnectForAppShell(
        connectRequest(`?organizationId=${ORGANIZATION_ID.toUpperCase()}`),
        'slack',
        {
          user: { id: USER_ID } as never,
          session: { userId: USER_ID, webSessionBinding: null, utsSessionId: null },
          browserSso: { ssoOrganizationId: 'org-source' },
        }
      )
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    expect(mockedAssertOrganizationSso).toHaveBeenCalledWith(
      { browserSso: { ssoOrganizationId: 'org-source' } },
      ORGANIZATION_ID
    );
  });
});
