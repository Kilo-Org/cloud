jest.mock('@kilocode/web-shared/lib/organizations/organization-seat-purchases', () => ({
  getMostRecentSeatPurchase: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/organizations/trial-middleware', () => ({
  readOrganizationEntitlementClassification: jest.fn(),
}));

import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import type { Organization } from '@kilocode/db/schema';
import type { OrganizationAccess } from '@kilocode/web-shared/lib/admin/support-access';
import type { EffectiveOrganizationEntitlement } from '@kilocode/web-shared/lib/organizations/organization-entitlement-cache';
import { getMostRecentSeatPurchase } from '@kilocode/web-shared/lib/organizations/organization-seat-purchases';
import { readOrganizationEntitlementClassification } from '@kilocode/web-shared/lib/organizations/trial-middleware';
import { getOrganizationTrialStatusForAuthorizedOrg } from './organization-trial-status';

const mockGetMostRecentSeatPurchase = jest.mocked(getMostRecentSeatPurchase);
const mockReadEntitlement = jest.mocked(readOrganizationEntitlementClassification);

const NOW = new Date('2026-06-01T00:00:00.000Z');
const CREATED_AT = '2026-05-25T00:00:00.000Z';
const FREE_TRIAL_END_AT = '2026-06-08T00:00:00.000Z';
const TRIAL_ENDS_AT = '2026-06-08T00:00:00.000Z';

function makeOrganization(overrides: Partial<Organization> = {}): Organization {
  return {
    id: '00000000-0000-4000-8000-000000000001',
    name: 'Root Org',
    created_at: CREATED_AT,
    free_trial_end_at: FREE_TRIAL_END_AT,
    require_seats: true,
    settings: {},
    parent_organization_id: null,
    plan: 'teams',
    ...overrides,
  } as unknown as Organization;
}

function makeEntitlement(
  billingOrganization: Organization | null,
  overrides: Partial<
    Extract<EffectiveOrganizationEntitlement, { billingOrganization: Organization }>
  > = {}
): EffectiveOrganizationEntitlement {
  if (billingOrganization === null) {
    return {
      billingOrganization: null,
      hasEntitlement: false,
      isTrialExpiredForEnforcement: true,
    };
  }
  return {
    billingOrganization,
    bypassReason: null,
    daysRemaining: 7,
    displayStatus: 'trial_ending_soon',
    hasEntitlement: true,
    hasPaidSeatEntitlement: false,
    isTrialExpiredForEnforcement: false,
    trialStatus: 'trial_ending_soon',
    ...overrides,
  };
}

const memberOwner: OrganizationAccess = { kind: 'member', role: 'owner' };
const memberMember: OrganizationAccess = { kind: 'member', role: 'member' };
const supportAccess: OrganizationAccess = {
  kind: 'support',
  grantId: 'grant-1',
  organizationId: '00000000-0000-4000-8000-000000000001',
  actionClass: 'support_read',
  expiresAt: '2030-01-01T00:00:00.000Z',
  supportActionId: 'action-1',
  inventoryId: null,
  inheritedFromOrganizationId: null,
  inheritedFromOrganizationName: null,
};
const legacyAdminAccess: OrganizationAccess = { kind: 'legacy_admin', role: 'owner' };

beforeEach(() => {
  jest.resetAllMocks();
  jest.useFakeTimers();
  jest.setSystemTime(NOW);
});

afterEach(() => {
  jest.useRealTimers();
});

describe('getOrganizationTrialStatusForAuthorizedOrg', () => {
  describe('root organizations', () => {
    it.each([
      ['require_seats disabled', { require_seats: false, settings: {} }],
      ['OSS sponsorship', { require_seats: true, settings: { oss_sponsorship_tier: 2 } }],
      [
        'suppressed trial messaging',
        { require_seats: true, settings: { suppress_trial_messaging: true } },
      ],
    ] as const)('skips the seat lookup for a static bypass (%s)', async (_label, overrides) => {
      const organization = makeOrganization(overrides);

      const result = await getOrganizationTrialStatusForAuthorizedOrg({
        organization,
        access: memberOwner,
      });

      expect(mockGetMostRecentSeatPurchase).not.toHaveBeenCalled();
      expect(mockReadEntitlement).not.toHaveBeenCalled();
      expect(result).toEqual({
        status: 'subscribed',
        daysRemaining: 7,
        trialEndsAt: TRIAL_ENDS_AT,
        plan: 'teams',
        isParentManaged: false,
        checkoutOrganization: { id: organization.id, name: 'Root Org', plan: 'teams' },
      });
    });

    it('reads the latest seat purchase for a seat-checked root organization', async () => {
      const organization = makeOrganization();
      mockGetMostRecentSeatPurchase.mockResolvedValue({
        subscription_status: 'active',
      } as unknown as Awaited<ReturnType<typeof getMostRecentSeatPurchase>>);

      const result = await getOrganizationTrialStatusForAuthorizedOrg({
        organization,
        access: memberOwner,
      });

      expect(mockGetMostRecentSeatPurchase).toHaveBeenCalledTimes(1);
      expect(mockGetMostRecentSeatPurchase).toHaveBeenCalledWith(organization.id);
      expect(mockReadEntitlement).not.toHaveBeenCalled();
      expect(result).toMatchObject({
        status: 'subscribed',
        daysRemaining: 7,
        trialEndsAt: TRIAL_ENDS_AT,
        plan: 'teams',
        isParentManaged: false,
        checkoutOrganization: { id: organization.id, name: 'Root Org', plan: 'teams' },
      });
    });

    it.each([
      ['owner', { kind: 'member', role: 'owner' } as OrganizationAccess],
      ['admin', { kind: 'member', role: 'admin' } as OrganizationAccess],
      ['billing_manager', { kind: 'member', role: 'billing_manager' } as OrganizationAccess],
    ])('offers root checkout to a %s member', async (_role, access) => {
      const organization = makeOrganization();
      mockGetMostRecentSeatPurchase.mockResolvedValue(null);

      const result = await getOrganizationTrialStatusForAuthorizedOrg({
        organization,
        access,
      });

      expect(result).toMatchObject({
        status: 'trial_ending_soon',
        checkoutOrganization: { id: organization.id, name: 'Root Org', plan: 'teams' },
      });
    });

    it.each([
      ['plain member', memberMember],
      ['support', supportAccess],
      ['legacy admin', legacyAdminAccess],
    ])('withholds root checkout from %s access', async (_label, access) => {
      const organization = makeOrganization();
      mockGetMostRecentSeatPurchase.mockResolvedValue(null);

      const result = await getOrganizationTrialStatusForAuthorizedOrg({
        organization,
        access,
      });

      expect(result).toMatchObject({
        status: 'trial_ending_soon',
        daysRemaining: 7,
        trialEndsAt: TRIAL_ENDS_AT,
        isParentManaged: false,
        checkoutOrganization: null,
      });
    });
  });

  describe('child organizations', () => {
    const parent = makeOrganization({
      id: '00000000-0000-4000-8000-000000000002',
      name: 'Parent Org',
      plan: 'enterprise',
    });
    const child = makeOrganization({
      id: '00000000-0000-4000-8000-000000000003',
      name: 'Child Org',
      parent_organization_id: parent.id,
      require_seats: false,
      free_trial_end_at: '2099-01-01T00:00:00.000Z',
      plan: 'teams',
    });

    it('hydrates a subscribed child with no checkout target and parent plan', async () => {
      mockReadEntitlement.mockResolvedValue(
        makeEntitlement(parent, {
          displayStatus: 'subscribed',
          bypassReason: 'paid_seat_purchase',
          hasPaidSeatEntitlement: true,
        })
      );

      const result = await getOrganizationTrialStatusForAuthorizedOrg({
        organization: child,
        access: memberOwner,
      });

      expect(mockReadEntitlement).toHaveBeenCalledWith(child.id);
      expect(mockGetMostRecentSeatPurchase).not.toHaveBeenCalled();
      expect(result).toEqual({
        status: 'subscribed',
        daysRemaining: 7,
        trialEndsAt: TRIAL_ENDS_AT,
        plan: 'enterprise',
        isParentManaged: true,
        checkoutOrganization: null,
      });
    });

    it('defers a non-subscribed child viewed by a member to the client query', async () => {
      mockReadEntitlement.mockResolvedValue(makeEntitlement(parent));

      await expect(
        getOrganizationTrialStatusForAuthorizedOrg({
          organization: child,
          access: memberOwner,
        })
      ).resolves.toBeNull();
    });

    it.each([
      ['support', supportAccess],
      ['legacy admin', legacyAdminAccess],
    ])('hydrates a non-subscribed child for %s access without checkout', async (_label, access) => {
      mockReadEntitlement.mockResolvedValue(makeEntitlement(parent));

      const result = await getOrganizationTrialStatusForAuthorizedOrg({
        organization: child,
        access,
      });

      expect(result).toEqual({
        status: 'trial_ending_soon',
        daysRemaining: 7,
        trialEndsAt: TRIAL_ENDS_AT,
        plan: 'enterprise',
        isParentManaged: true,
        checkoutOrganization: null,
      });
    });

    it.each([
      ['missing billing organization', makeEntitlement(null)],
      ['missing entitlement', null],
    ])('skips hydration when the child has a %s', async (_label, entitlement) => {
      mockReadEntitlement.mockResolvedValue(entitlement);

      await expect(
        getOrganizationTrialStatusForAuthorizedOrg({
          organization: child,
          access: memberOwner,
        })
      ).resolves.toBeNull();
    });
  });
});
