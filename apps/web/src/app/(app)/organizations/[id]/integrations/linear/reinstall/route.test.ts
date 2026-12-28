import { beforeEach, describe, expect, test } from '@jest/globals';
import { NextRequest } from 'next/server';
import { TRPCError } from '@trpc/server';
import { ORGANIZATION_MANAGE_ROLES } from '@kilocode/app-shared/organizations';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { ensureMemberOrganizationAccess } from '@kilocode/web-shared/routers/organizations/utils';
import { requireActiveSubscriptionOrTrial } from '@kilocode/web-shared/lib/organizations/trial-middleware';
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
  ensureMemberOrganizationAccess: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/organizations/trial-middleware', () => ({
  requireActiveSubscriptionOrTrial: jest.fn(),
}));

const mockedGetUserFromAuth = jest.mocked(getUserFromAuth);
const mockedEnsureMemberOrganizationAccess = jest.mocked(ensureMemberOrganizationAccess);
const mockedRequireActiveSubscriptionOrTrial = jest.mocked(requireActiveSubscriptionOrTrial);

const USER_ID = '00000000-0000-4000-8000-000000000001';
const ORG_ID = '11111111-1111-4111-8111-111111111111';

async function callReinstall(id = ORG_ID) {
  const { GET } = await import('./route');
  const path = `/organizations/${encodeURIComponent(id)}/integrations/linear/reinstall`;
  return GET(new NextRequest(`https://example.test${path}`), { params: Promise.resolve({ id }) });
}

function enforceRole(role: OrganizationRole) {
  mockedEnsureMemberOrganizationAccess.mockImplementation(async (_user, _org, roles) => {
    if (!roles?.includes(role)) {
      throw new Error('You do not have the required organizational role');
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

  test('redirects signed-out users to sign in with the reinstall callback', async () => {
    mockedGetUserFromAuth.mockResolvedValueOnce({ user: null, authFailedResponse: null } as never);

    const response = await callReinstall();

    expect(response.status).toBe(307);
    const url = new URL(response.headers.get('location') ?? '');
    expect(url.pathname).toBe('/users/sign_in');
    expect(url.searchParams.get('callbackPath')).toBe(
      `/organizations/${ORG_ID}/integrations/linear/reinstall`
    );
    expect(mockedEnsureMemberOrganizationAccess).not.toHaveBeenCalled();
  });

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
    expect(mockedRequireActiveSubscriptionOrTrial).not.toHaveBeenCalled();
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
    expect(url.pathname).not.toBe('/api/integrations/linear/connect');
    expect(mockedRequireActiveSubscriptionOrTrial).not.toHaveBeenCalled();
  });

  test('rejects an organization billing manager from reinstalling Linear', async () => {
    enforceRole('billing_manager');

    const response = await callReinstall();

    const url = new URL(response.headers.get('location') ?? '');
    expect(`${url.pathname}${url.search}`).toBe('/integrations?error=unauthorized');
    expect(mockedEnsureMemberOrganizationAccess).toHaveBeenCalledWith(
      expect.objectContaining({ id: USER_ID }),
      ORG_ID,
      ORGANIZATION_MANAGE_ROLES
    );
    expect(mockedRequireActiveSubscriptionOrTrial).not.toHaveBeenCalled();
  });

  test('rejects a plain organization member from reinstalling Linear', async () => {
    enforceRole('member');

    const response = await callReinstall();

    const url = new URL(response.headers.get('location') ?? '');
    expect(`${url.pathname}${url.search}`).toBe('/integrations?error=unauthorized');
    expect(mockedEnsureMemberOrganizationAccess).toHaveBeenCalledWith(
      expect.objectContaining({ id: USER_ID }),
      ORG_ID,
      ORGANIZATION_MANAGE_ROLES
    );
    expect(mockedRequireActiveSubscriptionOrTrial).not.toHaveBeenCalled();
  });

  test.each(['owner', 'admin'] as const)('lets an organization %s reinstall Linear', async role => {
    mockedEnsureMemberOrganizationAccess.mockResolvedValue(role);

    const response = await callReinstall();

    const url = new URL(response.headers.get('location') ?? '');
    expect(`${url.pathname}${url.search}`).toBe(
      `/api/integrations/linear/connect?organizationId=${ORG_ID}`
    );
    expect(mockedRequireActiveSubscriptionOrTrial).toHaveBeenCalledWith(ORG_ID);
    expect(mockAssertOrganizationSso).toHaveBeenCalledWith(
      expect.objectContaining({ browserSso: {} }),
      ORG_ID
    );
  });
});
