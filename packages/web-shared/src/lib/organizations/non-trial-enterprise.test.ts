import { beforeEach, describe, expect, it } from '@jest/globals';
import { eq } from 'drizzle-orm';
import { organization_seats_purchases, organizations } from '@kilocode/db/schema';
import { cleanupDbForTest, db, readDb } from '@kilocode/web-shared/lib/drizzle';

jest.mock('@kilocode/web-shared/lib/drizzle', () => {
  const actual = jest.requireActual('@kilocode/web-shared/lib/drizzle');
  const readDb = new Proxy(
    {},
    {
      get(target, prop, receiver) {
        if (Reflect.has(target, prop)) return Reflect.get(target, prop, receiver);
        const value = Reflect.get(actual.readDb, prop, actual.readDb);
        return typeof value === 'function' ? value.bind(actual.readDb) : value;
      },
    }
  );
  return { ...actual, readDb };
});
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import {
  clearOrganizationEntitlementCache,
  invalidateOrganizationEntitlementCache,
} from './organization-entitlement-cache';
import { isNonTrialEnterpriseOrganization } from './non-trial-enterprise';

async function check(organizationId: string) {
  return isNonTrialEnterpriseOrganization(organizationId);
}

async function createOrganization(values: Partial<typeof organizations.$inferInsert>) {
  const user = await insertTestUser({
    google_user_email: `non-trial-enterprise-${crypto.randomUUID()}@example.com`,
  });
  const organization = await createTestOrganization('Org', user.id, 0);
  await db
    .update(organizations)
    .set({ plan: 'enterprise', require_seats: true, ...values })
    .where(eq(organizations.id, organization.id));
  return organization.id;
}

async function insertSeatPurchase(
  organizationId: string,
  subscription_status: (typeof organization_seats_purchases.$inferInsert)['subscription_status']
) {
  await db.insert(organization_seats_purchases).values({
    organization_id: organizationId,
    subscription_stripe_id: `sub_${crypto.randomUUID()}`,
    seat_count: 1,
    amount_usd: 72,
    starts_at: '2026-10-01T00:00:00.000Z',
    expires_at: '2026-11-01T00:00:00.000Z',
    subscription_status,
  });
}

describe('isNonTrialEnterpriseOrganization', () => {
  beforeEach(async () => {
    await cleanupDbForTest();
    clearOrganizationEntitlementCache();
  });

  it('is false for a missing organization', async () => {
    expect(await check(crypto.randomUUID())).toBe(false);
  });

  it('is false for an enterprise organization in its trial', async () => {
    const organizationId = await createOrganization({});

    expect(await check(organizationId)).toBe(false);
  });

  it('is true for an enterprise organization with a paid seat purchase', async () => {
    const organizationId = await createOrganization({});
    await insertSeatPurchase(organizationId, 'active');

    expect(await check(organizationId)).toBe(true);
  });

  it('is false for an enterprise organization whose seat purchase ended', async () => {
    const organizationId = await createOrganization({});
    await insertSeatPurchase(organizationId, 'ended');

    expect(await check(organizationId)).toBe(false);
  });

  it('is true for an enterprise organization that does not require seats', async () => {
    const organizationId = await createOrganization({ require_seats: false });

    expect(await check(organizationId)).toBe(true);
  });

  it.each([
    { childPlan: 'enterprise', parentPlan: 'teams', entitled: false },
    { childPlan: 'teams', parentPlan: 'enterprise', entitled: true },
  ] as const)(
    'uses the paid parent $parentPlan plan for a child labeled $childPlan',
    async ({ childPlan, parentPlan, entitled }) => {
      const parentId = await createOrganization({ plan: parentPlan });
      const childId = await createOrganization({
        plan: childPlan,
        parent_organization_id: parentId,
        require_seats: false,
      });
      await insertSeatPurchase(parentId, 'active');

      expect(await check(childId)).toBe(entitled);
    }
  );

  it('is false for a paid teams organization', async () => {
    const organizationId = await createOrganization({ plan: 'teams' });
    await insertSeatPurchase(organizationId, 'active');

    expect(await check(organizationId)).toBe(false);
  });

  it('is false for a deleted organization', async () => {
    const organizationId = await createOrganization({
      require_seats: false,
      deleted_at: new Date().toISOString(),
    });

    expect(await check(organizationId)).toBe(false);
  });

  it('is false for a deleted billing parent', async () => {
    const parentId = await createOrganization({ require_seats: false });
    const childId = await createOrganization({
      plan: 'teams',
      parent_organization_id: parentId,
      require_seats: false,
    });
    await db
      .update(organizations)
      .set({ deleted_at: new Date().toISOString() })
      .where(eq(organizations.id, parentId));

    expect(await check(childId)).toBe(false);
  });

  it('reflects seat-purchase and plan changes after canonical invalidation', async () => {
    const organizationId = await createOrganization({});

    expect(await check(organizationId)).toBe(false);

    await insertSeatPurchase(organizationId, 'active');
    expect(await check(organizationId)).toBe(false);

    invalidateOrganizationEntitlementCache(organizationId);
    expect(await check(organizationId)).toBe(true);

    await db
      .update(organizations)
      .set({ plan: 'teams' })
      .where(eq(organizations.id, organizationId));
    invalidateOrganizationEntitlementCache(organizationId);
    expect(await check(organizationId)).toBe(false);
  });

  it('reflects parent plan changes after canonical parent invalidation evicts the child', async () => {
    const parentId = await createOrganization({ require_seats: false });
    const childId = await createOrganization({
      plan: 'teams',
      parent_organization_id: parentId,
      require_seats: false,
    });

    expect(await check(childId)).toBe(true);

    await db.update(organizations).set({ plan: 'teams' }).where(eq(organizations.id, parentId));
    expect(await check(childId)).toBe(true);

    invalidateOrganizationEntitlementCache(parentId);
    expect(await check(childId)).toBe(false);
  });

  it('serves repeated results from the canonical entitlement cache', async () => {
    const organizationId = await createOrganization({ require_seats: false });
    const selectSpy = jest.spyOn(db, 'select');
    try {
      expect(await check(organizationId)).toBe(true);
      expect(await check(organizationId)).toBe(true);
      expect(selectSpy).toHaveBeenCalledTimes(1);
    } finally {
      selectSpy.mockRestore();
    }
  });

  it('caches reads through the shared read replica connection without seeding the primary cache', async () => {
    const organizationId = await createOrganization({ require_seats: false });
    const originalReplicaSelect = readDb.select.bind(readDb);
    const replicaSelectSpy = jest.spyOn(readDb, 'select').mockImplementation(originalReplicaSelect);
    const primarySelectSpy = jest.spyOn(db, 'select');
    try {
      expect(await isNonTrialEnterpriseOrganization(organizationId, readDb)).toBe(true);
      expect(await isNonTrialEnterpriseOrganization(organizationId, readDb)).toBe(true);
      expect(replicaSelectSpy).toHaveBeenCalledTimes(1);
      expect(primarySelectSpy).not.toHaveBeenCalled();

      expect(await isNonTrialEnterpriseOrganization(organizationId)).toBe(true);
      expect(await isNonTrialEnterpriseOrganization(organizationId)).toBe(true);
      expect(primarySelectSpy).toHaveBeenCalledTimes(1);
      expect(replicaSelectSpy).toHaveBeenCalledTimes(1);
    } finally {
      primarySelectSpy.mockRestore();
      replicaSelectSpy.mockRestore();
    }
  });
});
