import { TRPCError } from '@trpc/server';
import {
  ORGANIZATION_BILLING_ROLES,
  ORGANIZATION_MANAGE_ROLES,
} from '@kilocode/app-shared/organizations';
import type { TRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import type { OrganizationRole } from '@kilocode/web-shared/lib/organizations/organization-types';
import {
  assertSignedOrganizationScope,
  ensureOrganizationAccess,
} from '@kilocode/web-shared/routers/organizations/utils';
import { ensureIntegrationAccess, resolveAuthorizedOwner } from './resolve-owner';

jest.mock('@kilocode/web-shared/routers/organizations/utils', () => ({
  assertSignedOrganizationScope: jest.fn(),
  ensureOrganizationAccess: jest.fn(),
}));

const ensureOrganizationAccessMock = jest.mocked(ensureOrganizationAccess);
const assertSignedOrganizationScopeMock = jest.mocked(assertSignedOrganizationScope);

const ctx = { user: { id: 'user-1' } } as unknown as TRPCContext;
const organizationId = '00000000-0000-4000-8000-000000000001';

function mockRole(role: OrganizationRole) {
  ensureOrganizationAccessMock.mockImplementation(async (_ctx, _organizationId, roles) => {
    if (roles && !roles.includes(role)) {
      throw new TRPCError({
        code: 'UNAUTHORIZED',
        message: 'You do not have the required organizational role to access this feature',
      });
    }
    return role;
  });
}

describe('resolve-owner integration access', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    assertSignedOrganizationScopeMock.mockImplementation(() => {});
  });

  test('defaults organization integration access to owner and admin roles', async () => {
    mockRole('owner');

    await expect(resolveAuthorizedOwner(ctx, organizationId)).resolves.toEqual({
      type: 'org',
      id: organizationId,
    });
    expect(ensureOrganizationAccessMock).toHaveBeenCalledWith(
      ctx,
      organizationId,
      ORGANIZATION_MANAGE_ROLES
    );
  });

  test('allows admins and denies billing managers by default', async () => {
    mockRole('admin');
    await expect(resolveAuthorizedOwner(ctx, organizationId)).resolves.toEqual({
      type: 'org',
      id: organizationId,
    });

    mockRole('billing_manager');
    await expect(resolveAuthorizedOwner(ctx, organizationId)).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
    });
  });

  test('forwards explicit roles unchanged to ensureOrganizationAccess', async () => {
    ensureOrganizationAccessMock.mockResolvedValue('billing_manager');

    await ensureIntegrationAccess(ctx, organizationId, ORGANIZATION_BILLING_ROLES);
    expect(ensureOrganizationAccessMock).toHaveBeenCalledWith(
      ctx,
      organizationId,
      ORGANIZATION_BILLING_ROLES
    );

    await resolveAuthorizedOwner(ctx, organizationId, ['member']);
    expect(ensureOrganizationAccessMock).toHaveBeenLastCalledWith(ctx, organizationId, ['member']);
  });

  test('does not require organization access for personal owners', async () => {
    await expect(ensureIntegrationAccess(ctx)).resolves.toBeUndefined();
    await expect(resolveAuthorizedOwner(ctx)).resolves.toEqual({ type: 'user', id: 'user-1' });
    expect(ensureOrganizationAccessMock).not.toHaveBeenCalled();
  });
});
