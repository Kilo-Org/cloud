import { beforeEach, describe, expect, test } from '@jest/globals';
import { ORGANIZATION_BILLING_ROLES } from '@kilocode/app-shared/organizations';
import { NextRequest } from 'next/server';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { verifyOAuthState } from '@/lib/integrations/oauth-state';
import { ensureMemberOrganizationAccess } from '@kilocode/web-shared/routers/organizations/utils';

jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  BITBUCKET_CLIENT_ID: 'bitbucket-client-id',
}));
jest.mock('@kilocode/web-shared/lib/user/server');
jest.mock('@kilocode/web-shared/routers/organizations/utils', () => ({
  ensureMemberOrganizationAccess: jest.fn(),
}));
jest.mock('@sentry/nextjs', () => ({
  captureException: jest.fn(),
}));

const mockedGetUserFromAuth = jest.mocked(getUserFromAuth);
const mockedEnsureMemberOrganizationAccess = jest.mocked(ensureMemberOrganizationAccess);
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

async function callPublicBitbucketConnectWithQuery(query: string) {
  const { GET } = await import('../../[platform]/connect/route');
  return GET(new NextRequest(`https://example.com/api/integrations/bitbucket/connect?${query}`), {
    params: Promise.resolve({ platform: 'bitbucket' }),
  });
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

  test.each([
    { target: 'a personal account', query: '' },
    {
      target: 'another organization',
      query: 'organizationId=9a1f56f0-6a52-4c1f-9f5d-0b0f7f2e6ad4',
    },
  ])('refuses an organization-scoped token targeting $target', async ({ query }) => {
    mockedGetUserFromAuth.mockResolvedValue({
      user: { id: USER_ID },
      authFailedResponse: null,
      signedOrganizationId: ORGANIZATION_ID,
    } as never);

    const response = await callPublicBitbucketConnectWithQuery(query);

    expect(response.status).toBe(403);
    expect(response.headers.get('cache-control')).toBe('no-store');
    await expect(response.json()).resolves.toEqual({ error: 'org_mismatch' });
    expect(response.headers.get('location')).toBeNull();
    expect(mockedEnsureMemberOrganizationAccess).not.toHaveBeenCalled();
  });

  test('allows an organization-scoped token matching its organization case-insensitively', async () => {
    mockedGetUserFromAuth.mockResolvedValue({
      user: { id: USER_ID },
      authFailedResponse: null,
      signedOrganizationId: ORGANIZATION_ID.toLowerCase(),
    } as never);

    const response = await callPublicBitbucketConnectWithQuery(
      `organizationId=${ORGANIZATION_ID.toUpperCase()}`
    );

    expect(response.status).toBe(307);
    expect(mockedEnsureMemberOrganizationAccess).toHaveBeenCalledWith(
      expect.objectContaining({ id: USER_ID }),
      ORGANIZATION_ID.toUpperCase(),
      ORGANIZATION_BILLING_ROLES
    );
  });
});
