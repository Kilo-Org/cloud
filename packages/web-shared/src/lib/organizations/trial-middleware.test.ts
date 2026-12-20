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
  readOrganizationEntitlementClassification,
  requireActiveSubscriptionOrTrial,
  requireOrganizationKiloClawComputeEntitlement,
} from './trial-middleware';

const HARD_EXPIRED_TRIAL_END = '2020-01-01T00:00:00.000Z';

describe('isOrganizationAccessBlocked', () => {
  afterEach(async () => {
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

  test('reads and classifies a standalone or child organization in one query', async () => {
    const standaloneOwner = await insertTestUser();
    const standalone = await createOrganization('Standalone Entitlement', standaloneOwner.id);
    await db.insert(organization_seats_purchases).values({
      subscription_stripe_id: `sub_entitlement_${crypto.randomUUID()}`,
      organization_id: standalone.id,
      seat_count: 1,
      amount_usd: 72,
      starts_at: new Date().toISOString(),
      expires_at: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
      subscription_status: 'active',
    });
    const parent = await createOrganization('Billing Parent');
    const childOwner = await insertTestUser();
    const child = await createOrganization('Child Entitlement', childOwner.id);
    await db
      .update(organizations)
      .set({ require_seats: false, parent_organization_id: parent.id })
      .where(eq(organizations.id, child.id));

    const cases = [
      { organizationId: standalone.id, billingOrganizationId: standalone.id },
      { organizationId: child.id, billingOrganizationId: parent.id },
    ];
    for (const { organizationId, billingOrganizationId } of cases) {
      const select = jest.spyOn(db, 'select');
      const findOrganization = jest.spyOn(db.query.organizations, 'findFirst');
      try {
        await expect(
          readOrganizationEntitlementClassification(organizationId)
        ).resolves.toMatchObject({
          billingOrganization: { id: billingOrganizationId },
          hasEntitlement: true,
        });
        expect(select.mock.calls.length + findOrganization.mock.calls.length).toBe(1);
      } finally {
        select.mockRestore();
        findOrganization.mockRestore();
      }
    }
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
});
