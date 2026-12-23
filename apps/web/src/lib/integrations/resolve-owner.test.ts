import { beforeEach, describe, expect, test } from '@jest/globals';
import {
  ORGANIZATION_BILLING_ROLES,
  ORGANIZATION_MANAGE_ROLES,
} from '@kilocode/app-shared/organizations';
import {
  assertSignedOrganizationScope,
  ensureOrganizationAccess,
} from '@kilocode/web-shared/routers/organizations/utils';
import type { TRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import { ensureIntegrationAccess, resolveAuthorizedOwner } from '@/lib/integrations/resolve-owner';

jest.mock('@kilocode/web-shared/routers/organizations/utils', () => ({
  ...jest.requireActual<object>('@kilocode/web-shared/routers/organizations/utils'),
  assertSignedOrganizationScope: jest.fn(),
  ensureOrganizationAccess: jest.fn(async () => 'owner'),
}));

const ctx = { user: { id: 'user-1' } } as unknown as TRPCContext;
const organizationId = '00000000-0000-0000-0000-000000000000';
const mockEnsureOrganizationAccess = ensureOrganizationAccess as unknown as jest.Mock;
const mockAssertSignedOrganizationScope = assertSignedOrganizationScope as unknown as jest.Mock;

describe('integration access', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test('ensureIntegrationAccess requires organization management roles by default', async () => {
    await ensureIntegrationAccess(ctx, organizationId);

    expect(mockEnsureOrganizationAccess).toHaveBeenCalledWith(
      ctx,
      organizationId,
      ORGANIZATION_MANAGE_ROLES
    );
  });

  test('resolveAuthorizedOwner requires organization management roles by default', async () => {
    await expect(resolveAuthorizedOwner(ctx, organizationId)).resolves.toEqual({
      type: 'org',
      id: organizationId,
    });

    expect(mockAssertSignedOrganizationScope).toHaveBeenCalledWith(ctx, organizationId);
    expect(mockEnsureOrganizationAccess).toHaveBeenCalledWith(
      ctx,
      organizationId,
      ORGANIZATION_MANAGE_ROLES
    );
  });

  test('explicit roles are still honored', async () => {
    await ensureIntegrationAccess(ctx, organizationId, ORGANIZATION_BILLING_ROLES);

    expect(mockEnsureOrganizationAccess).toHaveBeenCalledWith(
      ctx,
      organizationId,
      ORGANIZATION_BILLING_ROLES
    );
  });

  test('personal requests do not check organization access', async () => {
    await expect(resolveAuthorizedOwner(ctx)).resolves.toEqual({
      type: 'user',
      id: 'user-1',
    });

    expect(mockEnsureOrganizationAccess).not.toHaveBeenCalled();
  });
});
