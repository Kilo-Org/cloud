import type * as CouncilEntitlementRule from './council-entitlement-rule';
import { TRPCError } from '@trpc/server';
import { eq } from 'drizzle-orm';
import { organization_seats_purchases, organizations } from '@kilocode/db/schema';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';

const mockIsLocalCodeReviewDevelopmentEnabled = jest.fn();

jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  isLocalCodeReviewDevelopmentEnabled: () => mockIsLocalCodeReviewDevelopmentEnabled(),
}));

jest.mock('./council-entitlement-rule', () => {
  const actual = jest.requireActual<typeof CouncilEntitlementRule>('./council-entitlement-rule');
  return {
    ...actual,
    isCouncilEntitledByClassification: jest.fn(actual.isCouncilEntitledByClassification),
  };
});

import {
  readOrganizationEntitlementClassification,
  requireActiveSubscriptionOrTrial,
} from '@kilocode/web-shared/lib/organizations/trial-middleware';
import { clearOrganizationEntitlementCache } from '@kilocode/web-shared/lib/organizations/organization-entitlement-cache';
import {
  isCouncilEntitledForOrganization,
  isCouncilEntitledForOwner,
  assertCouncilCreationAllowed,
} from './council-entitlement';
import { isCouncilEntitledByClassification } from './council-entitlement-rule';

const mockIsCouncilEntitledByClassification = jest.mocked(isCouncilEntitledByClassification);

const DAY_MS = 24 * 60 * 60 * 1000;
const hardExpiredTrialEnd = new Date(Date.now() - 5 * DAY_MS).toISOString();
const activeTrialEnd = new Date(Date.now() + 5 * DAY_MS).toISOString();
const oldCreatedAt = new Date(Date.now() - 60 * DAY_MS).toISOString();

async function createOrganization(
  values: Partial<typeof organizations.$inferInsert> = {}
): Promise<string> {
  const user = await insertTestUser({
    google_user_email: `council-entitlement-${crypto.randomUUID()}@example.com`,
  });
  const organization = await createTestOrganization('Council Org', user.id, 0);
  await db
    .update(organizations)
    .set({
      plan: 'enterprise',
      require_seats: true,
      created_at: oldCreatedAt,
      free_trial_end_at: hardExpiredTrialEnd,
      ...values,
    })
    .where(eq(organizations.id, organization.id));
  return organization.id;
}

async function insertSeatPurchase(
  organizationId: string,
  subscriptionStatus: 'active' | 'ended',
  createdAt = new Date().toISOString()
) {
  await db.insert(organization_seats_purchases).values({
    organization_id: organizationId,
    subscription_stripe_id: `sub_${crypto.randomUUID()}`,
    seat_count: 1,
    amount_usd: 72,
    starts_at: '2026-10-01T00:00:00.000Z',
    expires_at: '2026-11-01T00:00:00.000Z',
    subscription_status: subscriptionStatus,
    created_at: createdAt,
  });
}

function createCountingDb() {
  let selectCount = 0;
  const wrapped = new Proxy(db, {
    get(target, property) {
      const value: unknown = Reflect.get(target, property, target);
      if (property === 'select' && typeof value === 'function') {
        return (...args: unknown[]) => {
          selectCount += 1;
          return (value as (...a: unknown[]) => unknown).apply(target, args);
        };
      }
      return value;
    },
  });
  return { db: wrapped as typeof db, getSelectCount: () => selectCount };
}

beforeEach(async () => {
  await cleanupDbForTest();
  clearOrganizationEntitlementCache();
  jest.clearAllMocks();
  mockIsLocalCodeReviewDevelopmentEnabled.mockReturnValue(false);
});

describe('isCouncilEntitledForOrganization', () => {
  it('returns false with zero database queries when the organization id is empty', async () => {
    const counting = createCountingDb();

    await expect(isCouncilEntitledForOrganization(null, counting.db)).resolves.toBe(false);
    await expect(isCouncilEntitledForOrganization(undefined, counting.db)).resolves.toBe(false);
    await expect(isCouncilEntitledForOrganization('', counting.db)).resolves.toBe(false);
    expect(counting.getSelectCount()).toBe(0);
  });

  it('returns true for an enterprise org with an active paid subscription', async () => {
    const organizationId = await createOrganization();
    await insertSeatPurchase(organizationId, 'active');

    await expect(isCouncilEntitledForOrganization(organizationId)).resolves.toBe(true);
  });

  it('delegates the council enterprise decision to the shared predicate', async () => {
    const organizationId = await createOrganization();
    await insertSeatPurchase(organizationId, 'active');

    await expect(isCouncilEntitledForOrganization(organizationId)).resolves.toBe(true);
    expect(mockIsCouncilEntitledByClassification).toHaveBeenCalledTimes(1);
    expect(mockIsCouncilEntitledByClassification).toHaveBeenCalledWith(
      expect.objectContaining({
        hasEntitlement: true,
        billingOrganization: expect.objectContaining({ plan: 'enterprise' }),
      })
    );
  });

  it('returns false for a lapsed enterprise org (plan still enterprise, subscription ended, trial hard-expired)', async () => {
    const organizationId = await createOrganization();
    await insertSeatPurchase(organizationId, 'ended');

    await expect(isCouncilEntitledForOrganization(organizationId)).resolves.toBe(false);
  });

  it('returns false for a non-enterprise plan even with an active paid subscription', async () => {
    const organizationId = await createOrganization({ plan: 'teams' });
    await insertSeatPurchase(organizationId, 'active');

    await expect(isCouncilEntitledForOrganization(organizationId)).resolves.toBe(false);
  });

  it('returns false when the organization does not exist or is soft-deleted', async () => {
    await expect(isCouncilEntitledForOrganization(crypto.randomUUID())).resolves.toBe(false);

    const deletedId = await createOrganization({
      require_seats: false,
      deleted_at: new Date().toISOString(),
    });
    await expect(isCouncilEntitledForOrganization(deletedId)).resolves.toBe(false);
  });

  const entitlementCases: Array<{
    name: string;
    values: Partial<typeof organizations.$inferInsert>;
    subscriptionStatus?: 'active' | 'ended';
  }> = [
    { name: 'active trial', values: { free_trial_end_at: activeTrialEnd } },
    { name: 'paid seats', values: {}, subscriptionStatus: 'active' },
    {
      name: 'OSS sponsorship',
      values: { settings: { oss_sponsorship_tier: 1 } },
    },
    {
      name: 'suppressed trial messaging',
      values: { settings: { suppress_trial_messaging: true } },
    },
    { name: 'disabled seat requirements', values: { require_seats: false } },
  ];

  it.each(entitlementCases)(
    'entitles an enterprise org with $name',
    async ({ values, subscriptionStatus }) => {
      const organizationId = await createOrganization(values);
      if (subscriptionStatus) await insertSeatPurchase(organizationId, subscriptionStatus);

      await expect(isCouncilEntitledForOrganization(organizationId)).resolves.toBe(true);
    }
  );
});

describe('child organization entitlement', () => {
  it.each([
    { childPlan: 'enterprise', parentPlan: 'teams', entitled: false },
    { childPlan: 'teams', parentPlan: 'enterprise', entitled: true },
  ] as const)(
    'uses the parent $parentPlan plan for a child labeled $childPlan',
    async ({ childPlan, parentPlan, entitled }) => {
      const parentId = await createOrganization({ plan: parentPlan });
      await insertSeatPurchase(parentId, 'active');
      const childId = await createOrganization({
        plan: childPlan,
        parent_organization_id: parentId,
        require_seats: false,
        settings: { suppress_trial_messaging: true },
      });

      await expect(isCouncilEntitledForOrganization(childId)).resolves.toBe(entitled);
    }
  );

  it('returns false when the child billing parent is soft-deleted', async () => {
    const parentId = await createOrganization();
    await insertSeatPurchase(parentId, 'active');
    const childId = await createOrganization({
      parent_organization_id: parentId,
      require_seats: false,
    });
    await db
      .update(organizations)
      .set({ deleted_at: new Date().toISOString() })
      .where(eq(organizations.id, parentId));

    await expect(isCouncilEntitledForOrganization(childId)).resolves.toBe(false);
  });

  it('blocks a child when its unpaid parent is hard-expired despite legacy child bypasses', async () => {
    const parentId = await createOrganization();
    const childId = await createOrganization({
      parent_organization_id: parentId,
      require_seats: false,
      settings: { suppress_trial_messaging: true },
    });

    await expect(readOrganizationEntitlementClassification(childId)).resolves.toMatchObject({
      isTrialExpiredForEnforcement: true,
      hasEntitlement: false,
    });
    await expect(requireActiveSubscriptionOrTrial(childId)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await expect(
      assertCouncilCreationAllowed({
        owner: { type: 'org', id: childId, userId: 'u1' },
        reviewType: 'council',
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  const parentEntitlementCases: Array<{
    name: string;
    parent: Partial<typeof organizations.$inferInsert>;
    subscriptionStatus?: 'active' | 'ended';
    bypassReason: string | null;
  }> = [
    {
      name: 'active trial',
      parent: { free_trial_end_at: activeTrialEnd },
      bypassReason: null,
    },
    {
      name: 'paid seats',
      parent: {},
      subscriptionStatus: 'active',
      bypassReason: 'paid_seat_purchase',
    },
    {
      name: 'OSS sponsorship',
      parent: { settings: { oss_sponsorship_tier: 1 } },
      bypassReason: 'oss_sponsorship',
    },
    {
      name: 'suppressed trial messaging',
      parent: { settings: { suppress_trial_messaging: true } },
      bypassReason: 'trial_messaging_suppressed',
    },
    {
      name: 'disabled seat requirements',
      parent: { require_seats: false },
      bypassReason: 'require_seats_disabled',
    },
  ];

  it.each(parentEntitlementCases)(
    'entitles a child when its parent has $name',
    async ({ parent, subscriptionStatus, bypassReason }) => {
      const parentId = await createOrganization(parent);
      if (subscriptionStatus) await insertSeatPurchase(parentId, subscriptionStatus);
      const childId = await createOrganization({
        parent_organization_id: parentId,
        require_seats: false,
      });

      await expect(readOrganizationEntitlementClassification(childId)).resolves.toMatchObject({
        hasEntitlement: true,
        bypassReason,
      });
      await expect(requireActiveSubscriptionOrTrial(childId)).resolves.toMatchObject({
        isReadOnly: false,
      });
      await expect(isCouncilEntitledForOrganization(childId)).resolves.toBe(true);
    }
  );
});

describe('single-query lookup', () => {
  it('uses at most one SELECT for standalone and child organizations', async () => {
    const standaloneId = await createOrganization();
    await insertSeatPurchase(standaloneId, 'active');

    const parentId = await createOrganization();
    await insertSeatPurchase(parentId, 'active');
    const childId = await createOrganization({
      parent_organization_id: parentId,
      require_seats: false,
    });

    for (const organizationId of [standaloneId, childId]) {
      const counting = createCountingDb();
      await expect(isCouncilEntitledForOrganization(organizationId, counting.db)).resolves.toBe(
        true
      );
      expect(counting.getSelectCount()).toBe(1);
    }
  });

  it('caches repeated council entitlement lookups in one SELECT', async () => {
    const organizationId = await createOrganization();
    await insertSeatPurchase(organizationId, 'active');

    const selectSpy = jest.spyOn(db, 'select');
    try {
      await expect(isCouncilEntitledForOrganization(organizationId)).resolves.toBe(true);
      await expect(isCouncilEntitledForOrganization(organizationId)).resolves.toBe(true);
      expect(selectSpy).toHaveBeenCalledTimes(1);
    } finally {
      selectSpy.mockRestore();
    }
  });
});

describe('isCouncilEntitledByClassification', () => {
  it('requires both the enterprise plan and active entitlement', () => {
    expect(
      isCouncilEntitledByClassification({
        billingOrganization: { plan: 'enterprise' },
        hasEntitlement: true,
      })
    ).toBe(true);
    expect(
      isCouncilEntitledByClassification({
        billingOrganization: { plan: 'enterprise' },
        hasEntitlement: false,
      })
    ).toBe(false);
    expect(
      isCouncilEntitledByClassification({
        billingOrganization: { plan: 'teams' },
        hasEntitlement: true,
      })
    ).toBe(false);
    expect(
      isCouncilEntitledByClassification({
        billingOrganization: null,
        hasEntitlement: true,
      })
    ).toBe(false);
    expect(isCouncilEntitledByClassification(null)).toBe(false);
    expect(isCouncilEntitledByClassification(undefined)).toBe(false);
  });
});

describe('isCouncilEntitledForOwner', () => {
  it('is never entitled for personal (user) owners', async () => {
    await expect(isCouncilEntitledForOwner({ type: 'user', id: 'u1', userId: 'u1' })).resolves.toBe(
      false
    );
  });
});

describe('assertCouncilCreationAllowed', () => {
  it('is a no-op for non-council reviews', async () => {
    const organizationId = await createOrganization();
    const orgOwner = { type: 'org', id: organizationId, userId: 'u1' } as const;

    await expect(
      assertCouncilCreationAllowed({ owner: orgOwner, reviewType: 'standard' })
    ).resolves.toBeUndefined();
  });

  it('throws FORBIDDEN when a council review is requested without entitlement', async () => {
    const organizationId = await createOrganization();
    await insertSeatPurchase(organizationId, 'ended');
    const orgOwner = { type: 'org', id: organizationId, userId: 'u1' } as const;

    await expect(
      assertCouncilCreationAllowed({ owner: orgOwner, reviewType: 'council' })
    ).rejects.toThrow(TRPCError);
  });

  it('allows a council review for an entitled enterprise org', async () => {
    const organizationId = await createOrganization();
    await insertSeatPurchase(organizationId, 'active');
    const orgOwner = { type: 'org', id: organizationId, userId: 'u1' } as const;

    await expect(
      assertCouncilCreationAllowed({ owner: orgOwner, reviewType: 'council' })
    ).resolves.toBeUndefined();
  });

  it('bypasses entitlement in local development', async () => {
    mockIsLocalCodeReviewDevelopmentEnabled.mockReturnValue(true);
    const orgOwner = { type: 'org', id: crypto.randomUUID(), userId: 'u1' } as const;

    await expect(
      assertCouncilCreationAllowed({ owner: orgOwner, reviewType: 'council' })
    ).resolves.toBeUndefined();
  });
});
