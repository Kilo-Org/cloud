import { beforeEach, describe, expect, test } from '@jest/globals';
import { TRPCError } from '@trpc/server';
import { NextRequest } from 'next/server';
import { ORGANIZATION_BILLING_ROLES } from '@kilocode/app-shared/organizations';
import { ensureMemberOrganizationAccess } from '@kilocode/web-shared/routers/organizations/utils';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { getDoltHubOAuthUrl } from '@/lib/integrations/dolthub-service';
import { handlePlatformOAuthConnect } from '@/lib/integrations/oauth/routes';
import { assertOrganizationSso } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import { captureException } from '@sentry/nextjs';

jest.mock('@kilocode/web-shared/lib/user/server');
jest.mock('@kilocode/web-shared/lib/organizations/organization-sso-policy', () => ({
  assertOrganizationSso: jest.fn(),
}));
jest.mock('@sentry/nextjs', () => ({
  ...jest.requireActual<object>('@sentry/nextjs'),
  captureException: jest.fn(),
}));
jest.mock('@kilocode/web-shared/routers/organizations/utils', () => ({
  ...jest.requireActual<object>('@kilocode/web-shared/routers/organizations/utils'),
  ensureMemberOrganizationAccess: jest.fn(),
}));
jest.mock('@/lib/integrations/dolthub-service', () => ({
  getDoltHubOAuthUrl: jest.fn(),
}));

const mockedGetUserFromAuth = jest.mocked(getUserFromAuth);
const mockedEnsureMemberOrganizationAccess = jest.mocked(ensureMemberOrganizationAccess);
const mockedGetDoltHubOAuthUrl = jest.mocked(getDoltHubOAuthUrl);
const mockedAssertOrganizationSso = jest.mocked(assertOrganizationSso);
const mockedCaptureException = jest.mocked(captureException);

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
    expect(response.headers.get('location')).toContain(AUTHORIZE_URL);
  });

  test('refuses an organization-scoped bearer token targeting another organization', async () => {
    mockedGetUserFromAuth.mockResolvedValue({
      user: { id: USER_ID },
      authFailedResponse: null,
      signedOrganizationId: 'other-organization-id',
    } as never);

    const response = await handlePlatformOAuthConnect(
      connectRequest(`?organizationId=${ORGANIZATION_ID}`),
      'dolthub'
    );

    expect(response.status).toBe(403);
    expect(response.headers.get('cache-control')).toBe('no-store');
    await expect(response.json()).resolves.toEqual({ error: 'org_mismatch' });
    expect(mockedEnsureMemberOrganizationAccess).not.toHaveBeenCalled();
    expect(mockedGetDoltHubOAuthUrl).not.toHaveBeenCalled();
  });

  test('admits an organization-scoped bearer token targeting its own organization case-insensitively', async () => {
    mockedGetUserFromAuth.mockResolvedValue({
      user: { id: USER_ID },
      authFailedResponse: null,
      signedOrganizationId: ORGANIZATION_ID.toLowerCase(),
    } as never);

    const response = await handlePlatformOAuthConnect(
      connectRequest(`?organizationId=${ORGANIZATION_ID.toUpperCase()}`),
      'dolthub'
    );

    expect(response.headers.get('location')).toContain(AUTHORIZE_URL);
    expect(mockedEnsureMemberOrganizationAccess).toHaveBeenCalled();
  });

  test('enforces organization SSO after the role check and rejects a non-SSO session with sso_required', async () => {
    const order: string[] = [];
    mockedEnsureMemberOrganizationAccess.mockImplementationOnce(async () => {
      order.push('role');
      return 'owner';
    });
    mockedAssertOrganizationSso.mockImplementationOnce(async () => {
      order.push('sso');
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: 'This organization requires SSO sign-in',
      });
    });

    const response = await handlePlatformOAuthConnect(
      connectRequest(`?organizationId=${ORGANIZATION_ID.toUpperCase()}`),
      'dolthub'
    );

    expect(order).toEqual(['role', 'sso']);
    expect(mockedAssertOrganizationSso).toHaveBeenCalledWith(
      { browserSso: {} },
      ORGANIZATION_ID.toLowerCase()
    );
    expect(redirectPath(response)).toBe(
      `/organizations/${ORGANIZATION_ID.toUpperCase()}/integrations/dolthub?error=sso_required`
    );
    expect(mockedGetDoltHubOAuthUrl).not.toHaveBeenCalled();
    expect(mockedCaptureException).not.toHaveBeenCalled();
  });

  test('fails closed with oauth_init_failed when the organization SSO policy lookup is unavailable', async () => {
    mockedAssertOrganizationSso.mockRejectedValueOnce(
      new TRPCError({
        code: 'SERVICE_UNAVAILABLE',
        message: 'Organization SSO policy is unavailable',
      })
    );

    const response = await handlePlatformOAuthConnect(
      connectRequest(`?organizationId=${ORGANIZATION_ID}`),
      'dolthub'
    );

    expect(redirectPath(response)).toBe(
      `/organizations/${ORGANIZATION_ID}/integrations/dolthub?error=oauth_init_failed`
    );
    expect(mockedGetDoltHubOAuthUrl).not.toHaveBeenCalled();
    expect(mockedCaptureException).toHaveBeenCalled();
  });

  test('a personal connect never consults organization SSO policy', async () => {
    await handlePlatformOAuthConnect(connectRequest(), 'dolthub');

    expect(mockedAssertOrganizationSso).not.toHaveBeenCalled();
  });

  test('refuses a personal-scope-only bearer token targeting an organization', async () => {
    mockedGetUserFromAuth.mockResolvedValue({
      user: { id: USER_ID },
      authFailedResponse: null,
      utsPersonalScopeOnly: true,
    } as never);

    const response = await handlePlatformOAuthConnect(
      connectRequest(`?organizationId=${ORGANIZATION_ID}`),
      'dolthub'
    );

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({ error: 'org_mismatch' });
    expect(mockedEnsureMemberOrganizationAccess).not.toHaveBeenCalled();
  });
});
