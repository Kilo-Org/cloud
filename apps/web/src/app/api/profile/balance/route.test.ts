import { beforeEach, describe, expect, it } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import type { User } from '@kilocode/db/schema';
import type { EffectiveOrganizationSsoPolicy } from '@kilocode/app-shared/organizations/sso-policy';
import { getBalanceAndOrgSettings } from '@kilocode/web-shared/lib/organizations/organization-usage';
import { resolveEffectiveOrganizationSsoPolicy } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { KILO_API_UTS_SCOPES } from '@kilocode/web-shared/lib/user/kilo-api-bearer';
import { GET } from './route';

jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/user/server'),
  getUserFromAuth: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/organizations/organization-usage', () => ({
  getBalanceAndOrgSettings: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/organizations/organization-sso-policy', () => ({
  resolveEffectiveOrganizationSsoPolicy: jest.fn(),
}));

const mockedGetUserFromAuth = jest.mocked(getUserFromAuth);
const mockedGetBalanceAndOrgSettings = jest.mocked(getBalanceAndOrgSettings);
const mockedResolveEffectiveOrganizationSsoPolicy = jest.mocked(
  resolveEffectiveOrganizationSsoPolicy
);

describe('GET /api/profile/balance', () => {
  const user = { id: randomUUID() } as User;

  beforeEach(() => {
    jest.resetAllMocks();
  });

  it('reads personal balance when no organizationId query parameter is given', async () => {
    mockedGetUserFromAuth.mockResolvedValue({
      user,
      authFailedResponse: null,
      organizationId: undefined,
    });
    mockedGetBalanceAndOrgSettings.mockResolvedValue({
      balance: 12.5,
      balanceLimitedByUserAllowance: false,
    });

    const response = await GET(new NextRequest('https://example.test/api/profile/balance'));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ balance: 12.5, isDepleted: false });
    expect(mockedGetUserFromAuth).toHaveBeenCalledWith({
      adminOnly: false,
      uts: { scope: KILO_API_UTS_SCOPES.profileRead },
    });
    expect(mockedGetBalanceAndOrgSettings).toHaveBeenCalledWith(undefined, user);
  });

  it('passes a canonical organizationId to UTS auth and reads the organization balance', async () => {
    const orgId = randomUUID();
    mockedGetUserFromAuth.mockResolvedValue({
      user,
      authFailedResponse: null,
      organizationId: orgId,
      userBearerFamily: 'uts',
    });
    mockedGetBalanceAndOrgSettings.mockResolvedValue({
      balance: 42,
      balanceLimitedByUserAllowance: false,
    });

    const response = await GET(
      new NextRequest(
        `http://localhost:3000/api/profile/balance?organizationId=${orgId.toUpperCase()}`
      )
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ balance: 42, isDepleted: false });
    expect(mockedGetUserFromAuth).toHaveBeenCalledWith({
      adminOnly: false,
      uts: { scope: KILO_API_UTS_SCOPES.profileRead, organizationId: orgId },
    });
    expect(mockedGetBalanceAndOrgSettings).toHaveBeenCalledWith(orgId, user);
    expect(mockedResolveEffectiveOrganizationSsoPolicy).not.toHaveBeenCalled();
  });

  it('admits a legacy bearer token when the organization does not require SSO', async () => {
    const orgId = randomUUID();
    mockedGetUserFromAuth.mockResolvedValue({
      user,
      authFailedResponse: null,
      organizationId: orgId.toUpperCase(),
    });
    mockedResolveEffectiveOrganizationSsoPolicy.mockResolvedValue({
      status: 'not_required',
      organizationId: orgId,
    });
    mockedGetBalanceAndOrgSettings.mockResolvedValue({
      balance: 42,
      balanceLimitedByUserAllowance: false,
    });

    const response = await GET(new NextRequest('https://example.test/api/profile/balance'));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ balance: 42, isDepleted: false });
    expect(mockedResolveEffectiveOrganizationSsoPolicy).toHaveBeenCalledWith(orgId);
    expect(mockedGetBalanceAndOrgSettings).toHaveBeenCalledWith(orgId.toUpperCase(), user);
  });

  it.each([
    {
      status: 'required',
      policy: (organizationId: string): EffectiveOrganizationSsoPolicy => ({
        status: 'required',
        organizationId,
        source: 'self',
        sourceOrganizationId: organizationId,
        domains: ['example.com'],
        workosOrganizationId: 'org_workos_sso',
      }),
    },
    {
      status: 'misconfigured',
      policy: (organizationId: string): EffectiveOrganizationSsoPolicy => ({
        status: 'misconfigured',
        organizationId,
        reason: 'organization_not_found',
      }),
    },
  ])(
    'rejects a legacy bearer token with 403 when the organization SSO policy is $status',
    async ({ policy }) => {
      const orgId = randomUUID();
      mockedGetUserFromAuth.mockResolvedValue({
        user,
        authFailedResponse: null,
        organizationId: orgId,
      });
      mockedResolveEffectiveOrganizationSsoPolicy.mockResolvedValue(policy(orgId));

      const response = await GET(new NextRequest('https://example.test/api/profile/balance'));

      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: 'sso_required' });
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(mockedGetBalanceAndOrgSettings).not.toHaveBeenCalled();
    }
  );

  it('fails closed with 503 when the organization SSO policy cannot be resolved', async () => {
    const orgId = randomUUID();
    mockedGetUserFromAuth.mockResolvedValue({
      user,
      authFailedResponse: null,
      organizationId: orgId,
    });
    mockedResolveEffectiveOrganizationSsoPolicy.mockRejectedValue(new Error('policy unavailable'));

    const response = await GET(new NextRequest('https://example.test/api/profile/balance'));

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'Organization SSO policy is unavailable' });
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(mockedGetBalanceAndOrgSettings).not.toHaveBeenCalled();
  });

  it('admits bot credentials without reading the organization SSO policy', async () => {
    const orgId = randomUUID();
    const botUser = { ...user, is_bot: true };
    mockedGetUserFromAuth.mockResolvedValue({
      user: botUser,
      authFailedResponse: null,
      organizationId: orgId,
    });
    mockedGetBalanceAndOrgSettings.mockResolvedValue({
      balance: 5,
      balanceLimitedByUserAllowance: false,
    });

    const response = await GET(new NextRequest('https://example.test/api/profile/balance'));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ balance: 5, isDepleted: false });
    expect(mockedResolveEffectiveOrganizationSsoPolicy).not.toHaveBeenCalled();
    expect(mockedGetBalanceAndOrgSettings).toHaveBeenCalledWith(orgId, botUser);
  });

  it('admits a browser session whose SSO provenance matches the required organization', async () => {
    const orgId = randomUUID();
    const workosOrganizationId = 'org_workos_sso';
    mockedGetUserFromAuth.mockResolvedValue({
      user,
      authFailedResponse: null,
      organizationId: orgId,
      webSessionId: randomUUID(),
      browserSessionSsoOrganization: workosOrganizationId,
    });
    mockedResolveEffectiveOrganizationSsoPolicy.mockResolvedValue({
      status: 'required',
      organizationId: orgId,
      source: 'self',
      sourceOrganizationId: orgId,
      domains: ['example.com'],
      workosOrganizationId,
    });
    mockedGetBalanceAndOrgSettings.mockResolvedValue({
      balance: 9,
      balanceLimitedByUserAllowance: false,
    });

    const response = await GET(new NextRequest('https://example.test/api/profile/balance'));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ balance: 9, isDepleted: false });
    expect(mockedGetBalanceAndOrgSettings).toHaveBeenCalledWith(orgId, user);
  });

  it('rejects a malformed organizationId with 400 before calling auth', async () => {
    const response = await GET(
      new NextRequest('http://localhost:3000/api/profile/balance?organizationId=not-a-uuid')
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'Invalid organization ID' });
    expect(mockedGetUserFromAuth).not.toHaveBeenCalled();
  });

  it('fails closed with 403 when auth returns a different or missing organization than the query parameter', async () => {
    const requestedOrgId = randomUUID();
    mockedGetUserFromAuth.mockResolvedValue({
      user,
      authFailedResponse: null,
      organizationId: undefined,
    });

    const response = await GET(
      new NextRequest(`https://example.test/api/profile/balance?organizationId=${requestedOrgId}`)
    );

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'org_mismatch' });
    expect(mockedGetBalanceAndOrgSettings).not.toHaveBeenCalled();
  });

  it('forwards auth failures verbatim without reading balance', async () => {
    const orgId = randomUUID();
    mockedGetUserFromAuth.mockResolvedValue({
      user: null,
      authFailedResponse: NextResponse.json(
        { success: false, error: 'org_mismatch' },
        { status: 403 }
      ),
    });

    const response = await GET(
      new NextRequest(`https://example.test/api/profile/balance?organizationId=${orgId}`)
    );

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ success: false, error: 'org_mismatch' });
    expect(mockedGetBalanceAndOrgSettings).not.toHaveBeenCalled();
  });
});
