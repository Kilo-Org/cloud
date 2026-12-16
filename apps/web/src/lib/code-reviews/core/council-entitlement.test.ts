import { TRPCError } from '@trpc/server';

const mockGetOrganizationById = jest.fn();
const mockGetMostRecentSeatPurchase = jest.fn();
const mockIsLocalCodeReviewDevelopmentEnabled = jest.fn();

jest.mock('@kilocode/web-shared/lib/organizations/organizations', () => ({
  getOrganizationById: (...args: unknown[]) => mockGetOrganizationById(...args),
}));
jest.mock('@kilocode/web-shared/lib/organizations/organization-seat-purchases', () => ({
  getMostRecentSeatPurchase: (...args: unknown[]) => mockGetMostRecentSeatPurchase(...args),
}));
jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  isLocalCodeReviewDevelopmentEnabled: () => mockIsLocalCodeReviewDevelopmentEnabled(),
}));

import {
  readOrganizationEntitlementClassification,
  requireActiveSubscriptionOrTrial,
} from '@kilocode/web-shared/lib/organizations/trial-middleware';
import {
  isCouncilEntitledForOrganization,
  isCouncilEntitledForOwner,
  assertCouncilCreationAllowed,
} from './council-entitlement';

const DAY_MS = 24 * 60 * 60 * 1000;
const hardExpiredTrialEnd = new Date(Date.now() - 5 * DAY_MS).toISOString();

function enterpriseOrg(overrides: Record<string, unknown> = {}) {
  return {
    id: 'org-1',
    plan: 'enterprise',
    parent_organization_id: null,
    created_at: new Date(Date.now() - 60 * DAY_MS).toISOString(),
    free_trial_end_at: hardExpiredTrialEnd,
    require_seats: true,
    settings: {},
    ...overrides,
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  mockIsLocalCodeReviewDevelopmentEnabled.mockReturnValue(false);
  mockGetMostRecentSeatPurchase.mockResolvedValue(null);
});

describe('isCouncilEntitledForOrganization', () => {
  it('returns true for an enterprise org with an active paid subscription', async () => {
    mockGetOrganizationById.mockResolvedValue(enterpriseOrg());
    mockGetMostRecentSeatPurchase.mockResolvedValue({ subscription_status: 'active' });

    await expect(isCouncilEntitledForOrganization('org-1')).resolves.toBe(true);
  });

  it('returns false for a lapsed enterprise org (plan still enterprise, subscription ended, trial hard-expired)', async () => {
    // Regression: plan is NOT downgraded on cancellation, so plan alone must not grant council.
    mockGetOrganizationById.mockResolvedValue(enterpriseOrg());
    mockGetMostRecentSeatPurchase.mockResolvedValue({ subscription_status: 'ended' });

    await expect(isCouncilEntitledForOrganization('org-1')).resolves.toBe(false);
  });

  it('returns false for a non-enterprise plan without checking subscription status', async () => {
    mockGetOrganizationById.mockResolvedValue(enterpriseOrg({ plan: 'teams' }));

    await expect(isCouncilEntitledForOrganization('org-1')).resolves.toBe(false);
    expect(mockGetMostRecentSeatPurchase).not.toHaveBeenCalled();
  });

  it('returns false when the organization does not exist or id is missing', async () => {
    mockGetOrganizationById.mockResolvedValue(null);
    await expect(isCouncilEntitledForOrganization('org-1')).resolves.toBe(false);
    await expect(isCouncilEntitledForOrganization(null)).resolves.toBe(false);
    expect(mockGetOrganizationById).toHaveBeenCalledTimes(1);
  });
});

describe('child organization entitlement', () => {
  function setBillingParent(
    overrides: Record<string, unknown>,
    subscriptionStatus?: string,
    childPlan = 'enterprise'
  ) {
    const child = enterpriseOrg({
      id: 'child',
      plan: childPlan,
      parent_organization_id: 'parent',
      require_seats: false,
      settings: { suppress_trial_messaging: true },
    });
    const parent = enterpriseOrg({ id: 'parent', ...overrides });
    mockGetOrganizationById.mockImplementation(async (id: string) =>
      id === child.id ? child : id === parent.id ? parent : null
    );
    mockGetMostRecentSeatPurchase.mockImplementation(async (id: string) =>
      id === parent.id && subscriptionStatus ? { subscription_status: subscriptionStatus } : null
    );
  }

  it.each([
    { childPlan: 'enterprise', parentPlan: 'teams', entitled: false },
    { childPlan: 'teams', parentPlan: 'enterprise', entitled: true },
  ])(
    'uses the parent $parentPlan plan for a child labeled $childPlan',
    async ({ childPlan, parentPlan, entitled }) => {
      setBillingParent({ plan: parentPlan }, 'active', childPlan);

      await expect(isCouncilEntitledForOrganization('child')).resolves.toBe(entitled);
    }
  );

  it('blocks a child when its unpaid parent is hard-expired despite legacy child bypasses', async () => {
    setBillingParent({});

    await expect(readOrganizationEntitlementClassification('child')).resolves.toMatchObject({
      isTrialExpiredForEnforcement: true,
      hasEntitlement: false,
    });
    await expect(requireActiveSubscriptionOrTrial('child')).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await expect(
      assertCouncilCreationAllowed({
        owner: { type: 'org', id: 'child', userId: 'u1' },
        reviewType: 'council',
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it.each([
    {
      name: 'active trial',
      parent: { free_trial_end_at: new Date(Date.now() + 5 * DAY_MS).toISOString() },
      status: undefined,
      bypassReason: null,
    },
    { name: 'paid seats', parent: {}, status: 'active', bypassReason: 'paid_seat_purchase' },
    {
      name: 'OSS sponsorship',
      parent: { settings: { oss_sponsorship_tier: 1 } },
      status: undefined,
      bypassReason: 'oss_sponsorship',
    },
    {
      name: 'suppressed trial messaging',
      parent: { settings: { suppress_trial_messaging: true } },
      status: undefined,
      bypassReason: 'trial_messaging_suppressed',
    },
    {
      name: 'disabled seat requirements',
      parent: { require_seats: false },
      status: undefined,
      bypassReason: 'require_seats_disabled',
    },
  ])('entitles a child when its parent has $name', async ({ parent, status, bypassReason }) => {
    setBillingParent(parent, status);

    await expect(readOrganizationEntitlementClassification('child')).resolves.toMatchObject({
      hasEntitlement: true,
      bypassReason,
    });
    await expect(requireActiveSubscriptionOrTrial('child')).resolves.toMatchObject({
      isReadOnly: false,
    });
    await expect(isCouncilEntitledForOrganization('child')).resolves.toBe(true);
  });
});

describe('isCouncilEntitledForOwner', () => {
  it('is never entitled for personal (user) owners', async () => {
    await expect(isCouncilEntitledForOwner({ type: 'user', id: 'u1', userId: 'u1' })).resolves.toBe(
      false
    );
    expect(mockGetOrganizationById).not.toHaveBeenCalled();
  });
});

describe('assertCouncilCreationAllowed', () => {
  const orgOwner = { type: 'org', id: 'org-1', userId: 'u1' } as const;

  it('is a no-op for non-council reviews', async () => {
    await expect(
      assertCouncilCreationAllowed({ owner: orgOwner, reviewType: 'standard' })
    ).resolves.toBeUndefined();
    expect(mockGetOrganizationById).not.toHaveBeenCalled();
  });

  it('throws FORBIDDEN when a council review is requested without entitlement', async () => {
    mockGetOrganizationById.mockResolvedValue(enterpriseOrg());
    mockGetMostRecentSeatPurchase.mockResolvedValue({ subscription_status: 'ended' });

    await expect(
      assertCouncilCreationAllowed({ owner: orgOwner, reviewType: 'council' })
    ).rejects.toThrow(TRPCError);
  });

  it('allows a council review for an entitled enterprise org', async () => {
    mockGetOrganizationById.mockResolvedValue(enterpriseOrg());
    mockGetMostRecentSeatPurchase.mockResolvedValue({ subscription_status: 'active' });

    await expect(
      assertCouncilCreationAllowed({ owner: orgOwner, reviewType: 'council' })
    ).resolves.toBeUndefined();
  });

  it('bypasses entitlement in local development', async () => {
    mockIsLocalCodeReviewDevelopmentEnabled.mockReturnValue(true);

    await expect(
      assertCouncilCreationAllowed({ owner: orgOwner, reviewType: 'council' })
    ).resolves.toBeUndefined();
    expect(mockGetOrganizationById).not.toHaveBeenCalled();
  });
});
