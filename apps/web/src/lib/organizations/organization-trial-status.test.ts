import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { TRPCError } from '@trpc/server';
import type { Organization } from '@kilocode/db/schema';
import type { OrganizationAccess } from '@kilocode/web-shared/lib/admin/support-access';
import type { TRPCContext } from '@kilocode/web-shared/lib/trpc/init';

jest.mock('@kilocode/web-shared/lib/organizations/trial-middleware', () => ({
  classifyOrganizationWithBillingParent: jest.fn(),
}));
jest.mock('@kilocode/web-shared/routers/organizations/utils', () => ({
  getOrganizationsAccessRoles: jest.fn(),
  assertOrganizationSso: jest.fn(),
}));

import type * as TrialMiddleware from '@kilocode/web-shared/lib/organizations/trial-middleware';
import type * as OrganizationUtils from '@kilocode/web-shared/routers/organizations/utils';
import type { resolveOrganizationTrialStatus as ResolveOrganizationTrialStatus } from './organization-trial-status';

const { classifyOrganizationWithBillingParent: mockClassify } = jest.requireMock<
  typeof TrialMiddleware
>('@kilocode/web-shared/lib/organizations/trial-middleware');
const { getOrganizationsAccessRoles: mockGetRoles, assertOrganizationSso: mockAssertSso } =
  jest.requireMock<typeof OrganizationUtils>('@kilocode/web-shared/routers/organizations/utils');
const mockClassifyFn = jest.mocked(mockClassify);
const mockGetRolesFn = jest.mocked(mockGetRoles);
const mockAssertSsoFn = jest.mocked(mockAssertSso);

let resolveOrganizationTrialStatus: typeof ResolveOrganizationTrialStatus;

const created = '2026-01-01T00:00:00.000Z';
const trialEnd = '2026-01-11T00:00:00.000Z';

function makeOrganization(overrides: Partial<Organization> = {}): Organization {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    name: 'Acme',
    created_at: created,
    free_trial_end_at: trialEnd,
    plan: 'teams',
    ...overrides,
  } as Organization;
}

function member(role: 'owner' | 'admin' | 'billing_manager' | 'member'): OrganizationAccess {
  return { kind: 'member', role };
}

function entitlementFor(
  organization: Organization,
  overrides: Record<string, unknown> = {}
): Awaited<ReturnType<typeof mockClassify>> {
  return {
    hasEntitlement: true,
    isTrialExpiredForEnforcement: false,
    bypassReason: null,
    displayStatus: 'trial_active',
    daysRemaining: 6,
    billingOrganization: organization,
    ...overrides,
  } as Awaited<ReturnType<typeof mockClassify>>;
}

const ctx = { user: { id: 'user-1' } } as TRPCContext;

beforeEach(async () => {
  jest.resetAllMocks();
  ({ resolveOrganizationTrialStatus } = await import('./organization-trial-status'));
});

describe('resolveOrganizationTrialStatus', () => {
  it.each(['owner', 'admin', 'billing_manager'] as const)(
    'offers checkout on a standalone organization to a %s',
    async role => {
      const organization = makeOrganization();
      mockClassifyFn.mockResolvedValueOnce(entitlementFor(organization));

      const result = await resolveOrganizationTrialStatus({
        organization,
        organizationAccess: member(role),
        includeCheckoutTarget: true,
        ctx,
      });

      expect(result).toEqual({
        status: 'trial_active',
        daysRemaining: 6,
        trialEndsAt: trialEnd,
        plan: 'teams',
        isParentManaged: false,
        checkoutOrganization: { id: organization.id, name: 'Acme', plan: 'teams' },
      });
      expect(mockGetRolesFn).not.toHaveBeenCalled();
      expect(mockAssertSsoFn).not.toHaveBeenCalled();
    }
  );

  it('does not offer checkout to a standalone organization member', async () => {
    const organization = makeOrganization();
    mockClassifyFn.mockResolvedValueOnce(entitlementFor(organization));

    const result = await resolveOrganizationTrialStatus({
      organization,
      organizationAccess: member('member'),
      includeCheckoutTarget: true,
      ctx,
    });

    expect(result.checkoutOrganization).toBeNull();
  });

  it('does not offer checkout to a standalone owner when checkout is disabled', async () => {
    const organization = makeOrganization();
    mockClassifyFn.mockResolvedValueOnce(entitlementFor(organization));

    const result = await resolveOrganizationTrialStatus({
      organization,
      organizationAccess: member('owner'),
      includeCheckoutTarget: false,
      ctx,
    });

    expect(result.checkoutOrganization).toBeNull();
  });

  it('offers parent-managed checkout after checking the parent billing role and SSO', async () => {
    const parent = makeOrganization({
      id: '22222222-2222-4222-8222-222222222222',
      name: 'Parent',
      plan: 'enterprise',
    });
    const child = makeOrganization({
      id: '11111111-1111-4111-8111-111111111111',
      parent_organization_id: parent.id,
      plan: 'teams',
    });
    mockClassifyFn.mockResolvedValueOnce(entitlementFor(child, { billingOrganization: parent }));
    mockGetRolesFn.mockResolvedValueOnce(new Map([[parent.id, 'billing_manager']]));
    mockAssertSsoFn.mockResolvedValueOnce(undefined);

    const result = await resolveOrganizationTrialStatus({
      organization: child,
      organizationAccess: member('owner'),
      includeCheckoutTarget: true,
      ctx,
    });

    expect(mockGetRolesFn.mock.calls).toHaveLength(1);
    expect(mockGetRolesFn.mock.calls[0]?.[0]).toBe(ctx);
    expect(mockGetRolesFn.mock.calls[0]?.[1]).toEqual([parent.id]);
    expect(mockAssertSsoFn.mock.calls).toHaveLength(1);
    expect(mockAssertSsoFn.mock.calls[0]?.[0]).toBe(ctx);
    expect(mockAssertSsoFn.mock.calls[0]?.[1]).toBe(parent.id);
    expect(result).toMatchObject({
      isParentManaged: true,
      plan: 'enterprise',
      checkoutOrganization: { id: parent.id, name: 'Parent', plan: 'enterprise' },
    });
  });

  it('withholds parent-managed checkout when the parent SSO check refuses', async () => {
    const parent = makeOrganization({ id: '22222222-2222-4222-8222-222222222222' });
    const child = makeOrganization({ parent_organization_id: parent.id });
    mockClassifyFn.mockResolvedValueOnce(entitlementFor(child, { billingOrganization: parent }));
    mockGetRolesFn.mockResolvedValueOnce(new Map([[parent.id, 'owner']]));
    mockAssertSsoFn.mockRejectedValueOnce(
      new TRPCError({ code: 'FORBIDDEN', message: 'This organization requires SSO sign-in' })
    );

    const result = await resolveOrganizationTrialStatus({
      organization: child,
      organizationAccess: member('owner'),
      includeCheckoutTarget: true,
      ctx,
    });

    expect(result.checkoutOrganization).toBeNull();
  });

  it('rethrows unexpected errors from the parent SSO check', async () => {
    const parent = makeOrganization({ id: '22222222-2222-4222-8222-222222222222' });
    const child = makeOrganization({ parent_organization_id: parent.id });
    mockClassifyFn.mockResolvedValueOnce(entitlementFor(child, { billingOrganization: parent }));
    mockGetRolesFn.mockResolvedValueOnce(new Map([[parent.id, 'owner']]));
    mockAssertSsoFn.mockRejectedValueOnce(
      new TRPCError({ code: 'SERVICE_UNAVAILABLE', message: 'unavailable' })
    );

    await expect(
      resolveOrganizationTrialStatus({
        organization: child,
        organizationAccess: member('owner'),
        includeCheckoutTarget: true,
        ctx,
      })
    ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
  });

  it('skips parent role and SSO checks for a subscribed parent', async () => {
    const parent = makeOrganization({ id: '22222222-2222-4222-8222-222222222222' });
    const child = makeOrganization({ parent_organization_id: parent.id });
    mockClassifyFn.mockResolvedValueOnce(
      entitlementFor(child, { billingOrganization: parent, displayStatus: 'subscribed' })
    );

    const result = await resolveOrganizationTrialStatus({
      organization: child,
      organizationAccess: member('owner'),
      includeCheckoutTarget: true,
      ctx,
    });

    expect(result.status).toBe('subscribed');
    expect(result.checkoutOrganization).toBeNull();
    expect(mockGetRolesFn).not.toHaveBeenCalled();
    expect(mockAssertSsoFn).not.toHaveBeenCalled();
  });

  it.each([
    {
      kind: 'support' as const,
      grantId: 'grant-12345678',
      organizationId: '11111111-1111-4111-8111-111111111111',
      actionClass: 'support_read' as const,
      expiresAt: '2030-01-01T00:00:00.000Z',
      supportActionId: 'action-1',
      inventoryId: null,
      inheritedFromOrganizationId: null,
      inheritedFromOrganizationName: null,
    },
    { kind: 'legacy_admin' as const, role: 'owner' as const },
  ])(
    'never offers checkout to $kind access even when it stands in for a billing role',
    async access => {
      const parent = makeOrganization({ id: '22222222-2222-4222-8222-222222222222' });
      const child = makeOrganization({ parent_organization_id: parent.id });
      mockClassifyFn.mockResolvedValueOnce(entitlementFor(child, { billingOrganization: parent }));

      const result = await resolveOrganizationTrialStatus({
        organization: child,
        organizationAccess: access as OrganizationAccess,
        includeCheckoutTarget: true,
        ctx,
      });

      expect(result.checkoutOrganization).toBeNull();
      expect(mockGetRolesFn).not.toHaveBeenCalled();
      expect(mockAssertSsoFn).not.toHaveBeenCalled();
    }
  );

  it('refuses when the billing organization is unavailable', async () => {
    const organization = makeOrganization();
    mockClassifyFn.mockResolvedValueOnce({
      billingOrganization: null,
      hasEntitlement: false,
      isTrialExpiredForEnforcement: true,
    } as Awaited<ReturnType<typeof mockClassify>>);

    await expect(
      resolveOrganizationTrialStatus({
        organization,
        organizationAccess: member('owner'),
        includeCheckoutTarget: true,
        ctx,
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });
});
