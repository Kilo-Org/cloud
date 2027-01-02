import { beforeEach, describe, expect, test } from '@jest/globals';
import { TRPCError } from '@trpc/server';
import { NextRequest } from 'next/server';
import { captureException } from '@sentry/nextjs';
import { ORGANIZATION_MANAGE_ROLES } from '@kilocode/app-shared/organizations';
import { ensureMemberOrganizationAccess } from '@kilocode/web-shared/routers/organizations/utils';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { getDoltHubOAuthUrl } from '@/lib/integrations/dolthub-service';
import { OrganizationSsoRequiredError } from '@/lib/integrations/oauth/common';
import {
  handlePlatformOAuthConnect,
  handlePlatformOAuthConnectForAppShell,
} from '@/lib/integrations/oauth/routes';

const mockAssertOrganizationSso = jest.fn(
  async (_context: unknown, _organizationId: unknown) => undefined
);
jest.mock('@kilocode/web-shared/lib/user/server');
jest.mock('@kilocode/web-shared/lib/organizations/organization-sso-policy', () => ({
  ...jest.requireActual<object>('@kilocode/web-shared/lib/organizations/organization-sso-policy'),
  assertOrganizationSso: (context: unknown, organizationId: unknown) =>
    mockAssertOrganizationSso(context, organizationId),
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
const mockedCaptureException = jest.mocked(captureException);

const USER_ID = 'e0c2bd2a-4d1e-4c33-9a2f-6f0f2f3a5b11';
const ORGANIZATION_ID = 'de96a4cb-f8ee-4597-9b27-c8acdf818b14';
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

  test('an organization connect checks the management role that governs integrations', async () => {
    const response = await handlePlatformOAuthConnect(
      connectRequest(`?organizationId=${ORGANIZATION_ID}`),
      'dolthub'
    );

    expect(mockedEnsureMemberOrganizationAccess).toHaveBeenCalledWith(
      expect.objectContaining({ id: USER_ID }),
      ORGANIZATION_ID,
      ORGANIZATION_MANAGE_ROLES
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

  test('refuses an organization connect when the live SSO policy denies a non-SSO session', async () => {
    mockAssertOrganizationSso.mockRejectedValueOnce(
      new TRPCError({ code: 'FORBIDDEN', message: 'This organization requires SSO sign-in' })
    );

    const response = await handlePlatformOAuthConnect(
      connectRequest(`?organizationId=${ORGANIZATION_ID.toUpperCase()}`),
      'dolthub'
    );

    expect(redirectPath(response)).toBe(
      `/organizations/${ORGANIZATION_ID.toUpperCase()}/integrations/dolthub?error=sso_required`
    );
    expect(mockedEnsureMemberOrganizationAccess).toHaveBeenCalledWith(
      expect.objectContaining({ id: USER_ID }),
      ORGANIZATION_ID.toUpperCase(),
      ORGANIZATION_MANAGE_ROLES
    );
    expect(mockAssertOrganizationSso).toHaveBeenCalledWith(
      expect.objectContaining({ browserSso: {} }),
      ORGANIZATION_ID.toLowerCase()
    );
    expect(mockedGetDoltHubOAuthUrl).not.toHaveBeenCalled();
    expect(mockedCaptureException).not.toHaveBeenCalled();
  });

  test('membership denial wins over a concurrent SSO failure', async () => {
    mockedEnsureMemberOrganizationAccess.mockRejectedValueOnce(
      new TRPCError({
        code: 'UNAUTHORIZED',
        message: 'You do not have access to this organization',
      })
    );
    mockAssertOrganizationSso.mockRejectedValueOnce(
      new TRPCError({ code: 'FORBIDDEN', message: 'This organization requires SSO sign-in' })
    );

    const response = await handlePlatformOAuthConnect(
      connectRequest(`?organizationId=${ORGANIZATION_ID}`),
      'dolthub'
    );

    expect(redirectPath(response)).toBe(
      `/organizations/${ORGANIZATION_ID}/integrations/dolthub?error=organization_access_required`
    );
    expect(mockAssertOrganizationSso).toHaveBeenCalledWith(
      expect.objectContaining({ browserSso: {} }),
      ORGANIZATION_ID.toLowerCase()
    );
    expect(mockedGetDoltHubOAuthUrl).not.toHaveBeenCalled();
  });

  test('fails closed when the organization SSO policy is unavailable', async () => {
    mockAssertOrganizationSso.mockRejectedValueOnce(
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

  test('a personal connect never consults organization roles', async () => {
    const response = await handlePlatformOAuthConnect(connectRequest(), 'dolthub');

    expect(mockedEnsureMemberOrganizationAccess).not.toHaveBeenCalled();
    expect(mockAssertOrganizationSso).not.toHaveBeenCalled();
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

  test('enforces live organization SSO policy for legacy pepper-only app-shell sessions', async () => {
    mockAssertOrganizationSso.mockRejectedValueOnce(
      new TRPCError({ code: 'FORBIDDEN', message: 'This organization requires SSO sign-in' })
    );

    await expect(
      handlePlatformOAuthConnectForAppShell(
        connectRequest(`?organizationId=${ORGANIZATION_ID}`),
        'dolthub',
        {
          user: { id: USER_ID } as never,
          session: { userId: USER_ID, webSessionBinding: null, utsSessionId: null },
        }
      )
    ).rejects.toBeInstanceOf(OrganizationSsoRequiredError);

    expect(mockAssertOrganizationSso).toHaveBeenCalledWith(
      { browserSso: {} },
      ORGANIZATION_ID.toLowerCase()
    );
    expect(mockedGetDoltHubOAuthUrl).not.toHaveBeenCalled();
  });
});
