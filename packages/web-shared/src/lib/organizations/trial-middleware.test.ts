import { describe, test, expect, afterEach, jest } from '@jest/globals';
import {
  organization_invitations,
  organization_membership_removals,
  organization_memberships,
  organization_seats_purchases,
  organization_user_limits,
  organizations,
} from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { eq } from 'drizzle-orm';
import {
  createOrganization,
  getProfileOrganizations,
  getUserOrganizationsWithSeats,
} from './organizations';
import {
  isOrganizationAccessBlocked,
  readCachedOrganizationEntitlementClassification,
  readOrganizationEntitlementClassification,
  requireActiveSubscriptionOrTrial,
  requireOrganizationKiloClawComputeEntitlement,
} from './trial-middleware';
import {
  clearOrganizationEntitlementCache,
  invalidateOrganizationEntitlementCache,
  ORGANIZATION_ENTITLEMENT_CACHE_MAX_ENTRIES,
  ORGANIZATION_ENTITLEMENT_CACHE_TTL_MS,
} from './organization-entitlement-cache';

const HARD_EXPIRED_TRIAL_END = '2020-01-01T00:00:00.000Z';

describe('isOrganizationAccessBlocked', () => {
  afterEach(async () => {
    clearOrganizationEntitlementCache();
    // eslint-disable-next-line drizzle/enforce-delete-with-where
    await db.delete(organization_user_limits);
    // eslint-disable-next-line drizzle/enforce-delete-with-where
    await db.delete(organization_invitations);
    // eslint-disable-next-line drizzle/enforce-delete-with-where
    await db.delete(organization_memberships);
    // eslint-disable-next-line drizzle/enforce-delete-with-where
    await db.delete(organization_membership_removals);
    // eslint-disable-next-line drizzle/enforce-delete-with-where
    await db.delete(organization_seats_purchases);
    // eslint-disable-next-line drizzle/enforce-delete-with-where
    await db.delete(organizations);
  });

  test('an active trial is not blocked', async () => {
    const user = await insertTestUser();
    const organization = await createOrganization('Active Trial', user.id);

    await expect(isOrganizationAccessBlocked(organization.id)).resolves.toBe(false);
  });

  test('a hard-expired trial with no replacing entitlement is blocked', async () => {
    const user = await insertTestUser();
    const organization = await createOrganization('Expired Trial', user.id);
    await db
      .update(organizations)
      .set({ free_trial_end_at: HARD_EXPIRED_TRIAL_END })
      .where(eq(organizations.id, organization.id));

    await expect(isOrganizationAccessBlocked(organization.id)).resolves.toBe(true);
  });

  test('a hard-expired trial with an active seat purchase is not blocked', async () => {
    const user = await insertTestUser();
    const organization = await createOrganization('Renewed Trial', user.id);
    await db
      .update(organizations)
      .set({ free_trial_end_at: HARD_EXPIRED_TRIAL_END })
      .where(eq(organizations.id, organization.id));

    await expect(isOrganizationAccessBlocked(organization.id)).resolves.toBe(true);

    await db.insert(organization_seats_purchases).values({
      subscription_stripe_id: 'sub_admission_renewed',
      organization_id: organization.id,
      seat_count: 5,
      amount_usd: 50.0,
      starts_at: new Date().toISOString(),
      expires_at: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
      subscription_status: 'active',
    });

    await expect(isOrganizationAccessBlocked(organization.id)).resolves.toBe(false);
  });

  test('a child follows its parent through trial expiry and paid renewal', async () => {
    const parentOwner = await insertTestUser();
    const childOwner = await insertTestUser();
    const parent = await createOrganization(
      'Billing Parent',
      parentOwner.id,
      true,
      undefined,
      'enterprise'
    );
    const child = await createOrganization('Child', childOwner.id, true, undefined, 'teams');
    await db
      .update(organizations)
      .set({
        parent_organization_id: parent.id,
        require_seats: false,
        free_trial_end_at: HARD_EXPIRED_TRIAL_END,
        settings: { ...child.settings, suppress_trial_messaging: true },
      })
      .where(eq(organizations.id, child.id));

    await expect(readOrganizationEntitlementClassification(child.id)).resolves.toMatchObject({
      hasEntitlement: true,
      bypassReason: null,
    });

    await db
      .update(organizations)
      .set({ free_trial_end_at: HARD_EXPIRED_TRIAL_END })
      .where(eq(organizations.id, parent.id));

    await expect(readOrganizationEntitlementClassification(child.id)).resolves.toMatchObject({
      hasEntitlement: false,
      isTrialExpiredForEnforcement: true,
    });
    await expect(requireActiveSubscriptionOrTrial(child.id)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await expect(
      getProfileOrganizations(childOwner.id, { excludeAccessBlocked: true })
    ).resolves.toEqual([]);
    await expect(getUserOrganizationsWithSeats(childOwner.id)).resolves.toMatchObject([
      {
        organizationId: child.id,
        plan: 'enterprise',
        requireSeats: true,
        isTrialExpiredForEnforcement: true,
      },
    ]);

    await db.insert(organization_seats_purchases).values({
      subscription_stripe_id: 'sub_admission_child_parent_renewed',
      organization_id: parent.id,
      seat_count: 5,
      amount_usd: 50,
      starts_at: new Date().toISOString(),
      expires_at: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
      subscription_status: 'active',
    });

    await expect(readOrganizationEntitlementClassification(child.id)).resolves.toMatchObject({
      hasEntitlement: true,
      bypassReason: 'paid_seat_purchase',
    });
    await expect(
      getProfileOrganizations(childOwner.id, { excludeAccessBlocked: true })
    ).resolves.toMatchObject([{ id: child.id }]);
  });

  test('a live child is blocked when its billing parent is soft-deleted', async () => {
    const childOwner = await insertTestUser();
    const parent = await createOrganization('Deleted Billing Parent');
    const child = await createOrganization('Live Child', childOwner.id);
    await db
      .update(organizations)
      .set({ require_seats: false, parent_organization_id: parent.id })
      .where(eq(organizations.id, child.id));
    await db
      .update(organizations)
      .set({ deleted_at: new Date().toISOString() })
      .where(eq(organizations.id, parent.id));

    await expect(readOrganizationEntitlementClassification(child.id)).resolves.toMatchObject({
      hasEntitlement: false,
      isTrialExpiredForEnforcement: true,
    });
    await expect(isOrganizationAccessBlocked(child.id)).resolves.toBe(true);
    await expect(requireActiveSubscriptionOrTrial(child.id)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await expect(requireOrganizationKiloClawComputeEntitlement(child.id)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
  });

  test('a missing organization is not reported as access-blocked', async () => {
    await expect(isOrganizationAccessBlocked(crypto.randomUUID())).resolves.toBe(false);
  });

  test('a disabled seat requirement bypasses the trial gate', async () => {
    const user = await insertTestUser();
    const organization = await createOrganization('No Seat Gate', user.id);
    await db
      .update(organizations)
      .set({ free_trial_end_at: HARD_EXPIRED_TRIAL_END, require_seats: false })
      .where(eq(organizations.id, organization.id));

    await expect(isOrganizationAccessBlocked(organization.id)).resolves.toBe(false);
  });

  test('a repeated cached entitlement read executes a single SELECT', async () => {
    const user = await insertTestUser();
    const organization = await createOrganization('Cached Trial', user.id);

    const selectSpy = jest.spyOn(db, 'select');
    try {
      await expect(
        readCachedOrganizationEntitlementClassification(organization.id)
      ).resolves.toMatchObject({ hasEntitlement: true });
      await expect(
        readCachedOrganizationEntitlementClassification(organization.id)
      ).resolves.toMatchObject({ hasEntitlement: true });
      expect(selectSpy).toHaveBeenCalledTimes(1);
    } finally {
      selectSpy.mockRestore();
    }
  });

  test('invalidates a cached parent and its children by billing organization', async () => {
    const parentOwner = await insertTestUser();
    const childOwner = await insertTestUser();
    const parent = await createOrganization('Cached Parent', parentOwner.id);
    const child = await createOrganization('Cached Child', childOwner.id, false);
    await db
      .update(organizations)
      .set({ parent_organization_id: parent.id, require_seats: false })
      .where(eq(organizations.id, child.id));

    await expect(readCachedOrganizationEntitlementClassification(parent.id)).resolves.toMatchObject(
      { hasEntitlement: true }
    );
    await expect(readCachedOrganizationEntitlementClassification(child.id)).resolves.toMatchObject({
      hasEntitlement: true,
    });

    await db
      .update(organizations)
      .set({ free_trial_end_at: HARD_EXPIRED_TRIAL_END })
      .where(eq(organizations.id, parent.id));
    await expect(readCachedOrganizationEntitlementClassification(child.id)).resolves.toMatchObject({
      hasEntitlement: true,
    });

    invalidateOrganizationEntitlementCache(parent.id);

    await expect(readCachedOrganizationEntitlementClassification(child.id)).resolves.toMatchObject({
      hasEntitlement: false,
      isTrialExpiredForEnforcement: true,
    });
    await expect(readCachedOrganizationEntitlementClassification(parent.id)).resolves.toMatchObject(
      { hasEntitlement: false, isTrialExpiredForEnforcement: true }
    );
  });

  test('does not cache rejected entitlement lookups', async () => {
    const user = await insertTestUser();
    const organization = await createOrganization('Rejected Lookup', user.id);

    const selectSpy = jest.spyOn(db, 'select');
    selectSpy.mockImplementationOnce(() => {
      throw new Error('transient entitlement lookup failure');
    });
    try {
      await expect(
        readCachedOrganizationEntitlementClassification(organization.id)
      ).rejects.toThrow('transient entitlement lookup failure');
      await expect(
        readCachedOrganizationEntitlementClassification(organization.id)
      ).resolves.toMatchObject({ hasEntitlement: true });
      expect(selectSpy).toHaveBeenCalledTimes(2);
    } finally {
      selectSpy.mockRestore();
    }
  });

  test('bypasses the process-global cache for a custom connection', async () => {
    const user = await insertTestUser();
    const organization = await createOrganization('Custom Connection', user.id);
    const customSelect = jest.fn(db.select.bind(db));
    const customDb = new Proxy(db, {
      get(target, property) {
        if (property === 'select') return customSelect;
        const value: unknown = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as typeof db;

    const selectSpy = jest.spyOn(db, 'select');
    try {
      await readCachedOrganizationEntitlementClassification(organization.id);
      await readCachedOrganizationEntitlementClassification(organization.id, customDb);
      await readCachedOrganizationEntitlementClassification(organization.id, customDb);
      expect(customSelect).toHaveBeenCalledTimes(2);
      expect(selectSpy).toHaveBeenCalledTimes(1);
    } finally {
      selectSpy.mockRestore();
    }
  });

  test('expires cached entitlement entries after the TTL', async () => {
    const user = await insertTestUser();
    const organization = await createOrganization('Expiring Cache', user.id);
    let now = 1_000_000;
    const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => now);
    const selectSpy = jest.spyOn(db, 'select');
    try {
      await readCachedOrganizationEntitlementClassification(organization.id);
      now += ORGANIZATION_ENTITLEMENT_CACHE_TTL_MS - 1;
      await readCachedOrganizationEntitlementClassification(organization.id);
      expect(selectSpy).toHaveBeenCalledTimes(1);
      now += 2;
      await readCachedOrganizationEntitlementClassification(organization.id);
      expect(selectSpy).toHaveBeenCalledTimes(2);
    } finally {
      selectSpy.mockRestore();
      nowSpy.mockRestore();
    }
  });

  test('coalesces concurrent in-flight entitlement lookups', async () => {
    const user = await insertTestUser();
    const organization = await createOrganization('In Flight Lookup', user.id);
    const selectSpy = jest.spyOn(db, 'select');
    try {
      const [first, second] = await Promise.all([
        readCachedOrganizationEntitlementClassification(organization.id),
        readCachedOrganizationEntitlementClassification(organization.id),
      ]);
      expect(first).toMatchObject({ hasEntitlement: true });
      expect(second).toMatchObject({ hasEntitlement: true });
      expect(selectSpy).toHaveBeenCalledTimes(1);
    } finally {
      selectSpy.mockRestore();
    }
  });

  test('does not let an in-flight lookup repopulate the cache after invalidation', async () => {
    const user = await insertTestUser();
    const organization = await createOrganization('Invalidated In Flight', user.id);
    let resolveRows: (rows: unknown[]) => void = () => {};
    const deferred = new Promise<unknown[]>(resolve => {
      resolveRows = resolve;
    });
    const selectSpy = jest.spyOn(db, 'select').mockImplementationOnce(() => {
      const fakeQuery = {
        from: () => fakeQuery,
        leftJoin: () => fakeQuery,
        where: () => fakeQuery,
        limit: () => deferred,
      };
      return fakeQuery as never;
    });
    try {
      const pendingRead = readCachedOrganizationEntitlementClassification(organization.id);
      invalidateOrganizationEntitlementCache(organization.id);
      resolveRows([]);
      await expect(pendingRead).resolves.toBeNull();
      await expect(
        readCachedOrganizationEntitlementClassification(organization.id)
      ).resolves.toMatchObject({ hasEntitlement: true });
      expect(selectSpy).toHaveBeenCalledTimes(2);
    } finally {
      selectSpy.mockRestore();
    }
  });

  test('evicts the least recently used entry at the cache bound', async () => {
    clearOrganizationEntitlementCache();
    const ids = Array.from(
      { length: ORGANIZATION_ENTITLEMENT_CACHE_MAX_ENTRIES + 1 },
      (_, index) => `org-${index}`
    );
    const row = (id: string) => ({
      organizationId: id,
      parentOrganizationId: null,
      billingOrganization: {
        id,
        created_at: '2020-01-01T00:00:00.000Z',
        free_trial_end_at: '2099-01-01T00:00:00.000Z',
        require_seats: true,
        settings: {},
        plan: 'teams',
      },
      latestSeatPurchaseStatus: null,
    });
    let call = 0;
    const selectSpy = jest.spyOn(db, 'select').mockImplementation(() => {
      const id = ids[call] ?? 'org-0';
      call += 1;
      const fakeQuery = {
        from: () => fakeQuery,
        leftJoin: () => fakeQuery,
        where: () => fakeQuery,
        limit: () => Promise.resolve([row(id)]),
      };
      return fakeQuery as never;
    });
    try {
      for (const id of ids) {
        await readCachedOrganizationEntitlementClassification(id);
      }
      expect(selectSpy).toHaveBeenCalledTimes(ids.length);
      const retainedId = ids[1] ?? 'org-1';
      const evictedId = ids[0] ?? 'org-0';
      await readCachedOrganizationEntitlementClassification(retainedId);
      expect(selectSpy).toHaveBeenCalledTimes(ids.length);
      await readCachedOrganizationEntitlementClassification(evictedId);
      expect(selectSpy).toHaveBeenCalledTimes(ids.length + 1);
    } finally {
      selectSpy.mockRestore();
    }
  });
});
