// Use the global `jest` (not the `@jest/globals` binding) so SWC hoists these mocks above imports.
jest.mock('@kilocode/web-shared/lib/organizations/organizations', () => ({
  getOrganizationById: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/organizations/organization-seat-purchases', () => ({
  getMostRecentSeatPurchase: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/organizations/organization-entitlement-cache', () => ({
  readCachedOrganizationEntitlement: jest.fn(),
}));
jest.mock('@kilocode/web-shared/routers/organizations/utils', () => ({
  getOrganizationsAccessRoles: jest.fn(),
  assertOrganizationSso: jest.fn(),
  organizationRestAccessContext: jest.fn(),
}));

import { beforeEach, describe, expect, it } from '@jest/globals';
import type { Organization } from '@kilocode/db/schema';
import type { OrganizationRole } from '@kilocode/web-shared/lib/organizations/organization-types';
import type { GetAuthResponse } from '@kilocode/web-shared/lib/user/server';
import type * as OrganizationEntitlementCache from '@kilocode/web-shared/lib/organizations/organization-entitlement-cache';
import type * as Organizations from '@kilocode/web-shared/lib/organizations/organizations';
import type * as OrganizationSeatPurchases from '@kilocode/web-shared/lib/organizations/organization-seat-purchases';
import { classifyOrganizationEntitlement } from '@kilocode/web-shared/lib/organizations/trial-utils';
import type * as OrganizationUtils from '@kilocode/web-shared/routers/organizations/utils';
import { TRPCError } from '@trpc/server';
import type { AuthorizedOrgData } from './organization-auth';
import {
  canCheckoutOrganizationTrial,
  organizationTrialStatusQueryKey,
  resolveOrganizationTrialStatus,
} from './organization-trial-status';
const mockGetOrganizationById = jest.mocked(
  jest.requireMock<typeof Organizations>('@kilocode/web-shared/lib/organizations/organizations')
    .getOrganizationById
);
const mockGetMostRecentSeatPurchase = jest.mocked(
  jest.requireMock<typeof OrganizationSeatPurchases>(
    '@kilocode/web-shared/lib/organizations/organization-seat-purchases'
  ).getMostRecentSeatPurchase
);
const mockReadCachedOrganizationEntitlement = jest.mocked(
  jest.requireMock<typeof OrganizationEntitlementCache>(
    '@kilocode/web-shared/lib/organizations/organization-entitlement-cache'
  ).readCachedOrganizationEntitlement
);
const rawOrganizationUtils = jest.requireMock<typeof OrganizationUtils>(
  '@kilocode/web-shared/routers/organizations/utils'
);
const mockGetOrganizationsAccessRoles = jest.mocked(
  rawOrganizationUtils.getOrganizationsAccessRoles
);
const mockAssertOrganizationSso = jest.mocked(rawOrganizationUtils.assertOrganizationSso);
const mockOrganizationRestAccessContext = jest.mocked(
  rawOrganizationUtils.organizationRestAccessContext
);

const PARENT_ID = '00000000-0000-4000-8000-000000000001';
const CHILD_ID = '00000000-0000-4000-8000-000000000002';
const USER_ID = '00000000-0000-4000-8000-000000000003';
const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const accessContext = {
  mockedAccessContext: true,
} as unknown as ReturnType<typeof OrganizationUtils.organizationRestAccessContext>;
const requestAuth = {
  user: { id: USER_ID },
  authFailedResponse: null,
} as unknown as GetAuthResponse;
const memberAccess = {
  kind: 'member',
  role: 'owner',
} as AuthorizedOrgData['access'];
const supportAccess = {
  kind: 'support',
  grantId: 'grant-12345678',
  organizationId: PARENT_ID,
  actionClass: 'support_read',
  expiresAt: '2030-01-01T00:00:00.000Z',
  supportActionId: 'action-1',
  inventoryId: null,
  inheritedFromOrganizationId: null,
  inheritedFromOrganizationName: null,
} as AuthorizedOrgData['access'];

function makeOrganization(overrides: Partial<Organization> = {}): Organization {
  return {
    id: PARENT_ID,
    name: 'Parent Org',
    plan: 'teams',
    created_at: new Date(Date.now() - DAY_MS).toISOString(),
    free_trial_end_at: new Date(Date.now() + 5 * DAY_MS + 12 * HOUR_MS).toISOString(),
    require_seats: true,
    settings: {},
    parent_organization_id: null,
    deleted_at: null,
    ...overrides,
  } as unknown as Organization;
}

function makeCachedEntitlement(
  billingOrganization: Organization,
  latestSeatPurchaseStatus: string | null = null
) {
  const classification = classifyOrganizationEntitlement({
    organization: billingOrganization,
    latestSeatPurchaseStatus,
    now: new Date(),
  });
  return { ...classification, billingOrganization };
}

const blockedEntitlement = {
  billingOrganization: null,
  hasEntitlement: false,
  isTrialExpiredForEnforcement: true,
} as const;

describe('organization trial status SSR resolution', () => {
  beforeEach(() => {
    jest.resetAllMocks();
    mockOrganizationRestAccessContext.mockReturnValue(accessContext);
    mockAssertOrganizationSso.mockResolvedValue(undefined);
  });

  it('classifies a root row-level bypass from the loaded row without any entitlement read', async () => {
    const organization = makeOrganization({ require_seats: false });

    const result = await resolveOrganizationTrialStatus({
      organization,
      organizationId: organization.id,
      access: memberAccess,
      requestAuth,
    });

    expect(result).toEqual({
      status: 'subscribed',
      daysRemaining: 5,
      trialEndsAt: organization.free_trial_end_at,
      plan: 'teams',
      isParentManaged: false,
      checkoutOrganization: {
        id: organization.id,
        name: organization.name,
        plan: 'teams',
      },
    });
    expect(mockReadCachedOrganizationEntitlement).not.toHaveBeenCalled();
    expect(mockGetOrganizationById).not.toHaveBeenCalled();
    expect(mockGetMostRecentSeatPurchase).not.toHaveBeenCalled();
    expect(mockGetOrganizationsAccessRoles).not.toHaveBeenCalled();
  });

  it.each([
    { settings: { oss_sponsorship_tier: 1 } },
    { settings: { suppress_trial_messaging: true } },
  ] as Partial<Organization>[])(
    'classifies a root bypass from the loaded row for %o',
    async overrides => {
      const organization = makeOrganization(overrides);

      const result = await resolveOrganizationTrialStatus({
        organization,
        organizationId: organization.id,
        access: memberAccess,
        requestAuth,
      });

      expect(result.status).toBe('subscribed');
      expect(mockReadCachedOrganizationEntitlement).not.toHaveBeenCalled();
      expect(mockGetMostRecentSeatPurchase).not.toHaveBeenCalled();
    }
  );

  it('reuses the cached entitlement for a root organization without a row-level bypass', async () => {
    const organization = makeOrganization();
    mockReadCachedOrganizationEntitlement.mockResolvedValue(
      makeCachedEntitlement(organization, 'active')
    );

    const result = await resolveOrganizationTrialStatus({
      organization,
      organizationId: organization.id,
      access: memberAccess,
      requestAuth,
    });

    expect(mockReadCachedOrganizationEntitlement).toHaveBeenCalledWith(organization.id);
    expect(mockGetOrganizationById).not.toHaveBeenCalled();
    expect(mockGetMostRecentSeatPurchase).not.toHaveBeenCalled();
    expect(result.status).toBe('subscribed');
  });

  it('reports an untouched running trial when there is no seat purchase', async () => {
    const organization = makeOrganization({
      free_trial_end_at: new Date(Date.now() + 10 * DAY_MS + 12 * HOUR_MS).toISOString(),
    });
    mockReadCachedOrganizationEntitlement.mockResolvedValue(
      makeCachedEntitlement(organization, null)
    );

    const result = await resolveOrganizationTrialStatus({
      organization,
      organizationId: organization.id,
      access: memberAccess,
      requestAuth,
    });

    expect(result.status).toBe('trial_active');
    expect(result.daysRemaining).toBe(10);
  });

  it('resolves a child from its cached parent entitlement and offers parent checkout to a billing manager', async () => {
    const parent = makeOrganization({
      id: PARENT_ID,
      name: 'Billing Parent',
      plan: 'enterprise',
      free_trial_end_at: new Date(Date.now() - 10 * DAY_MS - 12 * HOUR_MS).toISOString(),
    });
    const child = makeOrganization({
      id: CHILD_ID,
      name: 'Child Org',
      parent_organization_id: PARENT_ID,
      require_seats: false,
    });
    mockReadCachedOrganizationEntitlement.mockResolvedValue(makeCachedEntitlement(parent, null));
    mockGetOrganizationsAccessRoles.mockResolvedValue(
      new Map<string, OrganizationRole>([[PARENT_ID, 'billing_manager']])
    );

    const result = await resolveOrganizationTrialStatus({
      organization: child,
      organizationId: child.id,
      access: memberAccess,
      requestAuth,
    });

    expect(mockReadCachedOrganizationEntitlement).toHaveBeenCalledWith(CHILD_ID);
    expect(mockGetOrganizationById).not.toHaveBeenCalled();
    expect(mockGetMostRecentSeatPurchase).not.toHaveBeenCalled();
    expect(mockGetOrganizationsAccessRoles).toHaveBeenCalledTimes(1);
    expect(mockGetOrganizationsAccessRoles.mock.calls[0]?.[0]).toBe(accessContext);
    expect(mockGetOrganizationsAccessRoles.mock.calls[0]?.[1]).toEqual([PARENT_ID]);
    expect(mockAssertOrganizationSso).toHaveBeenCalledWith(accessContext, PARENT_ID);
    expect(result).toEqual({
      status: 'trial_expired_hard',
      daysRemaining: -11,
      trialEndsAt: parent.free_trial_end_at,
      plan: 'enterprise',
      isParentManaged: true,
      checkoutOrganization: { id: PARENT_ID, name: 'Billing Parent', plan: 'enterprise' },
    });
  });

  it('skips parent checkout for a subscribed child', async () => {
    const parent = makeOrganization({
      id: PARENT_ID,
      settings: { suppress_trial_messaging: true },
    });
    const child = makeOrganization({
      id: CHILD_ID,
      parent_organization_id: PARENT_ID,
    });
    mockReadCachedOrganizationEntitlement.mockResolvedValue(makeCachedEntitlement(parent, null));

    const result = await resolveOrganizationTrialStatus({
      organization: child,
      organizationId: child.id,
      access: memberAccess,
      requestAuth,
    });

    expect(mockGetOrganizationsAccessRoles).not.toHaveBeenCalled();
    expect(mockAssertOrganizationSso).not.toHaveBeenCalled();
    expect(result.status).toBe('subscribed');
    expect(result.isParentManaged).toBe(true);
    expect(result.checkoutOrganization).toBeNull();
  });

  it('keeps checkout unavailable when the parent SSO check forbids it', async () => {
    const parent = makeOrganization({
      id: PARENT_ID,
      free_trial_end_at: new Date(Date.now() - 10 * DAY_MS - 12 * HOUR_MS).toISOString(),
    });
    const child = makeOrganization({
      id: CHILD_ID,
      parent_organization_id: PARENT_ID,
    });
    mockReadCachedOrganizationEntitlement.mockResolvedValue(makeCachedEntitlement(parent, null));
    mockGetOrganizationsAccessRoles.mockResolvedValue(
      new Map<string, OrganizationRole>([[PARENT_ID, 'owner']])
    );
    mockAssertOrganizationSso.mockRejectedValue(
      new TRPCError({ code: 'FORBIDDEN', message: 'This organization requires SSO sign-in' })
    );

    const result = await resolveOrganizationTrialStatus({
      organization: child,
      organizationId: child.id,
      access: memberAccess,
      requestAuth,
    });

    expect(mockAssertOrganizationSso).toHaveBeenCalledWith(accessContext, PARENT_ID);
    expect(result.status).toBe('trial_expired_hard');
    expect(result.checkoutOrganization).toBeNull();
  });

  it('does not offer checkout to support access', async () => {
    const organization = makeOrganization();
    mockReadCachedOrganizationEntitlement.mockResolvedValue(
      makeCachedEntitlement(organization, null)
    );

    const result = await resolveOrganizationTrialStatus({
      organization,
      organizationId: organization.id,
      access: supportAccess,
      requestAuth,
    });

    expect(mockGetOrganizationsAccessRoles).not.toHaveBeenCalled();
    expect(result.checkoutOrganization).toBeNull();
  });

  it('throws NOT_FOUND when the cached entitlement lookup finds no organization', async () => {
    const organization = makeOrganization();
    mockReadCachedOrganizationEntitlement.mockResolvedValue(null);

    await expect(
      resolveOrganizationTrialStatus({
        organization,
        organizationId: organization.id,
        access: memberAccess,
        requestAuth,
      })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });

    expect(mockGetOrganizationById).not.toHaveBeenCalled();
    expect(mockGetMostRecentSeatPurchase).not.toHaveBeenCalled();
  });

  it('throws FORBIDDEN when the billing parent is missing or deleted', async () => {
    const child = makeOrganization({ id: CHILD_ID, parent_organization_id: PARENT_ID });
    mockReadCachedOrganizationEntitlement.mockResolvedValue(blockedEntitlement);

    await expect(
      resolveOrganizationTrialStatus({
        organization: child,
        organizationId: child.id,
        access: memberAccess,
        requestAuth,
      })
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'Billing organization unavailable',
    });

    expect(mockGetOrganizationsAccessRoles).not.toHaveBeenCalled();
  });

  it('rejects unauthenticated requests before reading any entitlement', async () => {
    const organization = makeOrganization();

    await expect(
      resolveOrganizationTrialStatus({
        organization,
        organizationId: organization.id,
        access: memberAccess,
        requestAuth: { user: null, authFailedResponse: null } as unknown as GetAuthResponse,
      })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

    expect(mockReadCachedOrganizationEntitlement).not.toHaveBeenCalled();
  });

  it('does not start an entitlement lookup when the signal is already aborted', async () => {
    const organization = makeOrganization();
    const controller = new AbortController();
    controller.abort();

    await expect(
      resolveOrganizationTrialStatus({
        organization,
        organizationId: organization.id,
        access: memberAccess,
        requestAuth,
        signal: controller.signal,
      })
    ).rejects.toMatchObject({ name: 'AbortError' });

    expect(mockReadCachedOrganizationEntitlement).not.toHaveBeenCalled();
    expect(mockGetOrganizationsAccessRoles).not.toHaveBeenCalled();
  });

  it('stops issuing reads when the signal aborts during the entitlement lookup', async () => {
    const parent = makeOrganization({
      id: PARENT_ID,
      free_trial_end_at: new Date(Date.now() - 10 * DAY_MS - 12 * HOUR_MS).toISOString(),
    });
    const child = makeOrganization({ id: CHILD_ID, parent_organization_id: PARENT_ID });
    const controller = new AbortController();
    mockReadCachedOrganizationEntitlement.mockImplementation(async () => {
      controller.abort();
      return makeCachedEntitlement(parent, null);
    });

    await expect(
      resolveOrganizationTrialStatus({
        organization: child,
        organizationId: child.id,
        access: memberAccess,
        requestAuth,
        signal: controller.signal,
      })
    ).rejects.toMatchObject({ name: 'AbortError' });

    expect(mockReadCachedOrganizationEntitlement).toHaveBeenCalledTimes(1);
    expect(mockGetOrganizationsAccessRoles).not.toHaveBeenCalled();
    expect(mockAssertOrganizationSso).not.toHaveBeenCalled();
  });

  it('stops issuing reads when the signal aborts during the access-role lookup', async () => {
    const parent = makeOrganization({
      id: PARENT_ID,
      free_trial_end_at: new Date(Date.now() - 10 * DAY_MS - 12 * HOUR_MS).toISOString(),
    });
    const child = makeOrganization({ id: CHILD_ID, parent_organization_id: PARENT_ID });
    const controller = new AbortController();
    mockReadCachedOrganizationEntitlement.mockResolvedValue(makeCachedEntitlement(parent, null));
    mockGetOrganizationsAccessRoles.mockImplementation(async () => {
      controller.abort();
      return new Map<string, OrganizationRole>([[PARENT_ID, 'owner']]);
    });

    await expect(
      resolveOrganizationTrialStatus({
        organization: child,
        organizationId: child.id,
        access: memberAccess,
        requestAuth,
        signal: controller.signal,
      })
    ).rejects.toMatchObject({ name: 'AbortError' });

    expect(mockGetOrganizationsAccessRoles).toHaveBeenCalledTimes(1);
    expect(mockAssertOrganizationSso).not.toHaveBeenCalled();
  });

  it('builds the query key shape used by the organizations.trialStatus query', () => {
    expect(organizationTrialStatusQueryKey(PARENT_ID)).toEqual([
      ['organizations', 'trialStatus'],
      { input: { organizationId: PARENT_ID }, type: 'query' },
    ]);
  });
});

describe('canCheckoutOrganizationTrial', () => {
  const parent = makeOrganization({ id: PARENT_ID, name: 'Billing Parent' });

  beforeEach(() => {
    jest.resetAllMocks();
    mockAssertOrganizationSso.mockResolvedValue(undefined);
  });

  it('swallows a FORBIDDEN error from the parent SSO check', async () => {
    mockGetOrganizationsAccessRoles.mockResolvedValue(
      new Map<string, OrganizationRole>([[PARENT_ID, 'owner']])
    );
    mockAssertOrganizationSso.mockRejectedValue(
      new TRPCError({ code: 'FORBIDDEN', message: 'This organization requires SSO sign-in' })
    );

    await expect(
      canCheckoutOrganizationTrial({
        organizationId: CHILD_ID,
        billingOrganization: parent,
        classification: { displayStatus: 'trial_expired_hard' },
        access: memberAccess,
        context: accessContext,
      })
    ).resolves.toBe(false);
  });

  it('rethrows non-FORBIDDEN errors from the parent checks', async () => {
    mockGetOrganizationsAccessRoles.mockResolvedValue(
      new Map<string, OrganizationRole>([[PARENT_ID, 'owner']])
    );
    mockAssertOrganizationSso.mockRejectedValue(
      new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'SSO lookup failed' })
    );

    await expect(
      canCheckoutOrganizationTrial({
        organizationId: CHILD_ID,
        billingOrganization: parent,
        classification: { displayStatus: 'trial_expired_hard' },
        access: memberAccess,
        context: accessContext,
      })
    ).rejects.toMatchObject({ code: 'INTERNAL_SERVER_ERROR' });
  });
});
