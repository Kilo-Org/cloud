import { beforeEach, describe, expect, test } from '@jest/globals';
import { NextRequest } from 'next/server';
import { TRPCError } from '@trpc/server';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { ensureMemberOrganizationAccess } from '@kilocode/web-shared/routers/organizations/utils';
import { requireActiveSubscriptionOrTrial } from '@kilocode/web-shared/lib/organizations/trial-middleware';
import { assertOrganizationSso } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';

jest.mock('@kilocode/web-shared/lib/user/server');
jest.mock('@kilocode/web-shared/routers/organizations/utils', () => ({
  ...jest.requireActual<object>('@kilocode/web-shared/routers/organizations/utils'),
  ensureMemberOrganizationAccess: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/organizations/trial-middleware', () => ({
  requireActiveSubscriptionOrTrial: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/organizations/organization-sso-policy', () => ({
  assertOrganizationSso: jest.fn(),
}));

const mockedGetUserFromAuth = jest.mocked(getUserFromAuth);
const mockedEnsureMemberOrganizationAccess = jest.mocked(ensureMemberOrganizationAccess);
const mockedRequireActiveSubscriptionOrTrial = jest.mocked(requireActiveSubscriptionOrTrial);
const mockedAssertOrganizationSso = jest.mocked(assertOrganizationSso);

const USER_ID = '034489e8-19e0-4479-9d69-2edad719e847';
const ORGANIZATION_ID = '9a1f56f0-6a52-4c1f-9f5d-0b0f7f2e6ad4';

function makeRequest() {
  return new NextRequest(
    `https://example.test/organizations/${ORGANIZATION_ID}/integrations/linear/reinstall`
  );
}

async function callReinstall() {
  const { GET } = await import('./route');
  return GET(makeRequest(), { params: Promise.resolve({ id: ORGANIZATION_ID }) });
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
  });

  test('enforces organization SSO after membership and before redirecting to connect', async () => {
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

    const response = await callReinstall();

    expect(order).toEqual(['role', 'sso']);
    expect(mockedAssertOrganizationSso).toHaveBeenCalledWith(
      { browserSso: {} },
      ORGANIZATION_ID.toLowerCase()
    );
    const location = new URL(response.headers.get('location') ?? '');
    expect(`${location.pathname}${location.search}`).toBe('/integrations?error=sso_required');
    expect(mockedRequireActiveSubscriptionOrTrial).not.toHaveBeenCalled();
  });

  test('fails closed when the organization SSO policy lookup is unavailable', async () => {
    mockedAssertOrganizationSso.mockRejectedValueOnce(
      new TRPCError({
        code: 'SERVICE_UNAVAILABLE',
        message: 'Organization SSO policy is unavailable',
      })
    );

    const response = await callReinstall();

    const location = new URL(response.headers.get('location') ?? '');
    expect(`${location.pathname}${location.search}`).toBe('/integrations?error=unauthorized');
    expect(mockedRequireActiveSubscriptionOrTrial).not.toHaveBeenCalled();
  });

  test('refuses a signed organization credential for another organization', async () => {
    mockedGetUserFromAuth.mockResolvedValue({
      user: { id: USER_ID },
      authFailedResponse: null,
      signedOrganizationId: 'other-organization-id',
    } as never);

    const response = await callReinstall();

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({ error: 'org_mismatch' });
    expect(mockedEnsureMemberOrganizationAccess).not.toHaveBeenCalled();
    expect(mockedAssertOrganizationSso).not.toHaveBeenCalled();
  });

  test('redirects to connect when SSO policy admits the session', async () => {
    const response = await callReinstall();

    expect(mockedAssertOrganizationSso).toHaveBeenCalledWith(
      { browserSso: {} },
      ORGANIZATION_ID.toLowerCase()
    );
    const location = new URL(response.headers.get('location') ?? '');
    expect(`${location.pathname}${location.search}`).toBe(
      `/api/integrations/linear/connect?organizationId=${ORGANIZATION_ID}`
    );
  });
});
