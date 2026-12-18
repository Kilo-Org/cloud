import { beforeEach, describe, expect, test } from '@jest/globals';
import { ORGANIZATION_BILLING_ROLES } from '@kilocode/app-shared/organizations';
import { NextRequest } from 'next/server';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { verifyOAuthState } from '@/lib/integrations/oauth-state';
import { ensureMemberOrganizationAccess } from '@kilocode/web-shared/routers/organizations/utils';
import { assertOrganizationSso } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import { captureException } from '@sentry/nextjs';
import { TRPCError } from '@trpc/server';

jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  BITBUCKET_CLIENT_ID: 'bitbucket-client-id',
}));
jest.mock('@kilocode/web-shared/lib/user/server');
jest.mock('@kilocode/web-shared/lib/organizations/organization-sso-policy', () => ({
  assertOrganizationSso: jest.fn(),
}));
jest.mock('@kilocode/web-shared/routers/organizations/utils', () => ({
  ...jest.requireActual<object>('@kilocode/web-shared/routers/organizations/utils'),
  ensureMemberOrganizationAccess: jest.fn(),
}));
jest.mock('@sentry/nextjs', () => ({
  ...jest.requireActual<object>('@sentry/nextjs'),
  captureException: jest.fn(),
}));

const mockedGetUserFromAuth = jest.mocked(getUserFromAuth);
const mockedEnsureMemberOrganizationAccess = jest.mocked(ensureMemberOrganizationAccess);
const mockedAssertOrganizationSso = jest.mocked(assertOrganizationSso);
const mockedCaptureException = jest.mocked(captureException);
const USER_ID = '034489e8-19e0-4479-9d69-2edad719e847';
const ORGANIZATION_ID = '7e3011af-e99d-444f-8171-54c2225b87dc';

async function callPublicBitbucketConnect() {
  const { GET } = await import('../../[platform]/connect/route');
  return GET(
    new NextRequest(
      `http://localhost:3000/api/integrations/bitbucket/connect?organizationId=${ORGANIZATION_ID}&returnTo=%2Forganizations%2F${ORGANIZATION_ID}%2Fintegrations%2Fbitbucket`
    ),
    {
      params: Promise.resolve({ platform: 'bitbucket' }),
    }
  );
}

describe('GET /api/integrations/bitbucket/connect', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockedGetUserFromAuth.mockResolvedValue({
      user: { id: USER_ID },
      authFailedResponse: null,
    } as never);
    mockedEnsureMemberOrganizationAccess.mockResolvedValue('owner');
  });

  test('dispatches the public OAuth route with organization ownership and required scopes', async () => {
    const response = await callPublicBitbucketConnect();

    expect(response.status).toBe(307);
    const location = response.headers.get('location');
    expect(location).toBeTruthy();
    const url = new URL(location ?? '');
    expect(`${url.origin}${url.pathname}`).toBe('https://bitbucket.org/site/oauth2/authorize');
    expect(Object.fromEntries(url.searchParams)).toEqual(
      expect.objectContaining({
        client_id: 'bitbucket-client-id',
        response_type: 'code',
        scope: 'account repository:write pullrequest webhook',
      })
    );
    expect(await verifyOAuthState(url.searchParams.get('state'))).toEqual({
      provider: 'bitbucket',
      owner: `org_${ORGANIZATION_ID}`,
      userId: USER_ID,
      returnTo: `/organizations/${ORGANIZATION_ID}/integrations/bitbucket`,
      issuedAt: expect.any(Number),
    });
    expect(mockedEnsureMemberOrganizationAccess).toHaveBeenCalledWith(
      expect.objectContaining({ id: USER_ID }),
      ORGANIZATION_ID,
      ORGANIZATION_BILLING_ROLES
    );
  });

  test('enforces organization SSO after the role check and refuses a non-SSO session', async () => {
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

    const { GET } = await import('../../[platform]/connect/route');
    const response = await GET(
      new NextRequest(
        `https://example.test/api/integrations/bitbucket/connect?organizationId=${ORGANIZATION_ID.toUpperCase()}`
      ),
      { params: Promise.resolve({ platform: 'bitbucket' }) }
    );

    expect(order).toEqual(['role', 'sso']);
    expect(mockedAssertOrganizationSso).toHaveBeenCalledWith(
      { browserSso: {} },
      ORGANIZATION_ID.toLowerCase()
    );
    const location = new URL(response.headers.get('location') ?? '');
    expect(`${location.pathname}${location.search}`).toBe(
      `/organizations/${ORGANIZATION_ID.toUpperCase()}/integrations/bitbucket?error=sso_required`
    );
    expect(mockedCaptureException).not.toHaveBeenCalled();
  });

  test('fails closed with oauth_init_failed when the SSO policy lookup is unavailable', async () => {
    mockedAssertOrganizationSso.mockRejectedValueOnce(
      new TRPCError({
        code: 'SERVICE_UNAVAILABLE',
        message: 'Organization SSO policy is unavailable',
      })
    );

    const response = await callPublicBitbucketConnect();

    const location = new URL(response.headers.get('location') ?? '');
    expect(`${location.pathname}${location.search}`).toBe(
      `/organizations/${ORGANIZATION_ID}/integrations/bitbucket?error=oauth_init_failed`
    );
    expect(mockedCaptureException).toHaveBeenCalled();
  });

  test('refuses an organization-scoped bearer token for a different organization before role checks', async () => {
    mockedGetUserFromAuth.mockResolvedValue({
      user: { id: USER_ID },
      authFailedResponse: null,
      signedOrganizationId: 'other-organization-id',
    } as never);

    const response = await callPublicBitbucketConnect();

    expect(response.status).toBe(403);
    expect(response.headers.get('cache-control')).toBe('no-store');
    await expect(response.json()).resolves.toEqual({ error: 'org_mismatch' });
    expect(mockedEnsureMemberOrganizationAccess).not.toHaveBeenCalled();
  });
});
