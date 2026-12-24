import { beforeEach, describe, expect, test } from '@jest/globals';
import { NextRequest } from 'next/server';
import { TRPCError } from '@trpc/server';
import { ORGANIZATION_MANAGE_ROLES } from '@kilocode/app-shared/organizations';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { ensureMemberOrganizationAccess } from '@kilocode/web-shared/routers/organizations/utils';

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

const mockedGetUserFromAuth = jest.mocked(getUserFromAuth);
const mockedEnsureMemberOrganizationAccess = jest.mocked(ensureMemberOrganizationAccess);

const USER_ID = '00000000-0000-4000-8000-000000000001';
const ORG_ID = 'org-slack-123';

async function callReinstall() {
  const { GET } = await import('./route');
  return GET(
    new NextRequest(`https://example.test/organizations/${ORG_ID}/integrations/slack/reinstall`),
    { params: Promise.resolve({ id: ORG_ID }) }
  );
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
  });

  test.each(['owner', 'admin'] as const)('lets an organization %s reinstall Slack', async role => {
    mockedEnsureMemberOrganizationAccess.mockResolvedValue(role);

    const response = await callReinstall();

    const url = new URL(response.headers.get('location') ?? '');
    expect(`${url.pathname}${url.search}`).toBe(
      `/api/integrations/slack/connect?organizationId=${ORG_ID}`
    );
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
    expect(url.pathname).not.toBe('/api/integrations/slack/connect');
  });
});
