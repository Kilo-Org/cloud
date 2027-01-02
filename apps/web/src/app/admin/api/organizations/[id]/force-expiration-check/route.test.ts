import { NextRequest } from 'next/server';
import { getOrganizationById } from '@kilocode/web-shared/lib/organizations/organizations';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { processOrganizationExpirations } from '@kilocode/web-shared/lib/creditExpiration';
import { recomputeOrganizationBalances } from '@/lib/recomputeOrganizationBalances';
import { POST } from './route';

jest.mock('@kilocode/web-shared/lib/admin/admin-action-audit', () => ({
  auditedAdminRoute: (_spec: unknown, handler: (...args: unknown[]) => Promise<Response>) =>
    handler,
  inputFieldTarget: () => undefined,
  setAdminAuditActor: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getUserFromAuth: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/organizations/organizations', () => ({
  getOrganizationById: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/creditExpiration', () => ({
  processOrganizationExpirations: jest.fn(),
}));
jest.mock('@/lib/recomputeOrganizationBalances', () => ({
  recomputeOrganizationBalances: jest.fn(),
}));

const mockedGetUserFromAuth = jest.mocked(getUserFromAuth);
const mockedGetOrganizationById = jest.mocked(getOrganizationById);
const mockedRecomputeOrganizationBalances = jest.mocked(recomputeOrganizationBalances);
const mockedProcessOrganizationExpirations = jest.mocked(processOrganizationExpirations);

const organizationId = '00000000-0000-4000-8000-000000000001';
const admin = {
  id: '00000000-0000-4000-8000-000000000002',
  google_user_email: 'admin@example.com',
  google_user_name: 'Admin',
  is_super_admin: false,
  is_admin: true,
  can_manage_credits: true,
};
const organization = {
  id: organizationId,
  organization_numeric_id: 42,
  updated_at: '2026-01-01T00:00:00Z',
  microdollars_used: 100,
  total_microdollars_acquired: 1_000,
  microdollars_balance: 900,
} as unknown as NonNullable<Awaited<ReturnType<typeof getOrganizationById>>>;

function forceExpirationRequest() {
  return new NextRequest(
    `https://example.test/admin/api/organizations/${organizationId}/force-expiration-check`,
    { method: 'POST' }
  );
}

function routeContext() {
  return { params: Promise.resolve({ id: organizationId }) };
}

describe('POST /admin/api/organizations/[id]/force-expiration-check', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockedGetUserFromAuth.mockResolvedValue({
      user: admin,
      authFailedResponse: null,
    } as unknown as Awaited<ReturnType<typeof getUserFromAuth>>);
    mockedProcessOrganizationExpirations.mockResolvedValue(undefined as never);
  });

  it('returns the auth failure response without loading the organization', async () => {
    const authFailedResponse = Response.json({ error: 'Unauthorized' }, { status: 401 });
    mockedGetUserFromAuth.mockResolvedValue({
      user: null,
      authFailedResponse,
    } as unknown as Awaited<ReturnType<typeof getUserFromAuth>>);

    const response = await POST(forceExpirationRequest(), routeContext());

    expect(response.status).toBe(401);
    expect(mockedGetOrganizationById).not.toHaveBeenCalled();
    expect(mockedRecomputeOrganizationBalances).not.toHaveBeenCalled();
    expect(mockedProcessOrganizationExpirations).not.toHaveBeenCalled();
  });

  it('rejects an admin without credit management permission', async () => {
    mockedGetUserFromAuth.mockResolvedValue({
      user: { ...admin, can_manage_credits: false },
      authFailedResponse: null,
    } as unknown as Awaited<ReturnType<typeof getUserFromAuth>>);

    const response = await POST(forceExpirationRequest(), routeContext());

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({
      error: 'Credit management access required',
    });
    expect(mockedGetOrganizationById).not.toHaveBeenCalled();
    expect(mockedRecomputeOrganizationBalances).not.toHaveBeenCalled();
    expect(mockedProcessOrganizationExpirations).not.toHaveBeenCalled();
  });

  it('returns 404 for a missing or soft-deleted organization without recomputing', async () => {
    mockedGetOrganizationById.mockResolvedValue(null);

    const response = await POST(forceExpirationRequest(), routeContext());

    expect(response.status).toBe(404);
    expect(mockedRecomputeOrganizationBalances).not.toHaveBeenCalled();
    expect(mockedProcessOrganizationExpirations).not.toHaveBeenCalled();
  });

  it('passes the loaded organization into recomputation and expires on success', async () => {
    mockedGetOrganizationById.mockResolvedValue(organization);
    mockedRecomputeOrganizationBalances.mockResolvedValue({
      success: true,
    } as unknown as Awaited<ReturnType<typeof recomputeOrganizationBalances>>);

    const response = await POST(forceExpirationRequest(), routeContext());

    expect(response.status).toBe(200);
    expect(mockedGetOrganizationById).toHaveBeenCalledTimes(1);
    expect(mockedGetOrganizationById).toHaveBeenCalledWith(organizationId);
    expect(mockedRecomputeOrganizationBalances).toHaveBeenCalledWith({
      organizationId,
      organization,
    });
    expect(mockedProcessOrganizationExpirations).toHaveBeenCalledWith(
      organizationId,
      expect.any(Date),
      { force: true }
    );
  });

  it('returns 409 on a recomputation conflict without forcing expirations', async () => {
    mockedGetOrganizationById.mockResolvedValue(organization);
    mockedRecomputeOrganizationBalances.mockResolvedValue({
      success: false,
      error: 'Organization was modified during recomputation - retry later',
    } as unknown as Awaited<ReturnType<typeof recomputeOrganizationBalances>>);

    const response = await POST(forceExpirationRequest(), routeContext());

    expect(response.status).toBe(409);
    expect(mockedProcessOrganizationExpirations).not.toHaveBeenCalled();
  });
});
