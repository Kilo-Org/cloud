import { beforeEach, describe, expect, it } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import type { User } from '@kilocode/db/schema';
import { getBalanceAndOrgSettings } from '@kilocode/web-shared/lib/organizations/organization-usage';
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

const mockedGetUserFromAuth = jest.mocked(getUserFromAuth);
const mockedGetBalanceAndOrgSettings = jest.mocked(getBalanceAndOrgSettings);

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

    const response = await GET(new NextRequest('http://localhost:3000/api/profile/balance'));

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
      new NextRequest(`http://localhost:3000/api/profile/balance?organizationId=${requestedOrgId}`)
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
      new NextRequest(`http://localhost:3000/api/profile/balance?organizationId=${orgId}`)
    );

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ success: false, error: 'org_mismatch' });
    expect(mockedGetBalanceAndOrgSettings).not.toHaveBeenCalled();
  });
});
