import { beforeEach, describe, expect, test } from '@jest/globals';
import { NextRequest } from 'next/server';
import { ORGANIZATION_MANAGE_ROLES } from '@kilocode/app-shared/organizations';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { ensureMemberOrganizationAccess } from '@kilocode/web-shared/routers/organizations/utils';
import { requireActiveSubscriptionOrTrial } from '@kilocode/web-shared/lib/organizations/trial-middleware';
import type { OrganizationRole } from '@kilocode/web-shared/lib/organizations/organization-types';

jest.mock('@kilocode/web-shared/lib/user/server');
jest.mock('@kilocode/web-shared/routers/organizations/utils', () => ({
  ensureMemberOrganizationAccess: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/organizations/trial-middleware', () => ({
  requireActiveSubscriptionOrTrial: jest.fn(),
}));

const mockedGetUserFromAuth = jest.mocked(getUserFromAuth);
const mockedEnsureMemberOrganizationAccess = jest.mocked(ensureMemberOrganizationAccess);
const mockedRequireActiveSubscriptionOrTrial = jest.mocked(requireActiveSubscriptionOrTrial);

const USER_ID = '034489e8-19e0-4479-9d69-2edad719e847';
const ORG_ID = 'org-linear-123';

function makeRequest() {
  return new NextRequest(
    `https://example.test/organizations/${ORG_ID}/integrations/linear/reinstall`
  );
}

async function callReinstall() {
  const { GET } = await import('./route');
  return GET(makeRequest(), { params: Promise.resolve({ id: ORG_ID }) });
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
  });
});
