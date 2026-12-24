import { beforeAll, describe, test, expect } from '@jest/globals';
import { getProfileRedirectPath } from '@/lib/user/profile-redirect-path';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { organization_seats_purchases, organizations } from '@kilocode/db/schema';
import type { Organization, User } from '@kilocode/db/schema';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { eq, sql } from 'drizzle-orm';

async function getRedirectAndSelectCount(user: User) {
  const selectSpy = jest.spyOn(db, 'select');
  try {
    const path = await getProfileRedirectPath(user);
    return { path, selectCalls: selectSpy.mock.calls.length };
  } finally {
    selectSpy.mockRestore();
  }
}

const hardExpiredAt = () => new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();

describe('getProfileRedirectPath', () => {
  let hardExpiredUser: User;
  let hardExpiredOrganization: Organization;
  let pastDueUser: User;
  let pastDueOrganization: Organization;

  beforeAll(async () => {
    hardExpiredUser = await insertTestUser({
      google_user_name: 'Hard Expired Redirect User',
    });
    hardExpiredOrganization = await createTestOrganization(
      'Hard Expired Redirect Org',
      hardExpiredUser.id,
      100_000,
      undefined,
      true
    );
    await db
      .update(organizations)
      .set({ free_trial_end_at: hardExpiredAt() })
      .where(eq(organizations.id, hardExpiredOrganization.id));

    pastDueUser = await insertTestUser({
      google_user_name: 'Past Due Redirect User',
    });
    pastDueOrganization = await createTestOrganization(
      'Past Due Redirect Org',
      pastDueUser.id,
      100_000,
      undefined,
      true
    );
    await db
      .update(organizations)
      .set({ free_trial_end_at: hardExpiredAt() })
      .where(eq(organizations.id, pastDueOrganization.id));
    await db.insert(organization_seats_purchases).values({
      organization_id: pastDueOrganization.id,
      subscription_stripe_id: 'sub_profile_redirect_past_due',
      subscription_status: 'past_due',
      seat_count: 2,
      amount_usd: 42,
      starts_at: '2026-04-01T00:00:00.000Z',
      expires_at: '2027-04-01T00:00:00.000Z',
      billing_cycle: 'yearly',
    });
  });

  test('redirects hard-expired single-organization users to profile without entitlement', async () => {
    const { path, selectCalls } = await getRedirectAndSelectCount(hardExpiredUser);
    expect(path).toBe('/profile');
    expect(selectCalls).toBe(1);
  });

  test('keeps past-due seat purchase organizations on their organization page', async () => {
    const { path, selectCalls } = await getRedirectAndSelectCount(pastDueUser);
    expect(path).toBe(`/organizations/${pastDueOrganization.id}`);
    expect(selectCalls).toBe(1);
  });

  test('redirects multi-organization users without a sales demo org to profile', async () => {
    const user = await insertTestUser({
      google_user_name: 'Multi Org Redirect User',
    });
    await createTestOrganization('Multi Org A', user.id, 100_000, undefined, false);
    await createTestOrganization('Multi Org B', user.id, 100_000, undefined, false);

    const { path, selectCalls } = await getRedirectAndSelectCount(user);
    expect(path).toBe('/profile');
    expect(selectCalls).toBe(1);
  });

  test('redirects to the sales demo org when the user also has an older non-demo org', async () => {
    const user = await insertTestUser({
      google_user_name: 'Sales Demo Redirect User',
    });
    const olderOrg = await createTestOrganization('Older Non-Demo Org', user.id, 100_000);
    await db
      .update(organizations)
      .set({ created_at: '2020-01-01T00:00:00.000Z' })
      .where(eq(organizations.id, olderOrg.id));

    const demoOrg = await createTestOrganization('Sales Demo Redirect Org', user.id, 0, {
      is_sales_demo: true,
    });

    const { path, selectCalls } = await getRedirectAndSelectCount(user);
    expect(path).toBe(`/organizations/${demoOrg.id}`);
    expect(selectCalls).toBe(1);
  });

  test('does not treat a non-boolean sales demo setting as a sales demo', async () => {
    const user = await insertTestUser({
      google_user_name: 'Non-Boolean Sales Demo Redirect User',
    });
    const olderOrg = await createTestOrganization('Older Plain Org', user.id, 100_000);
    await db
      .update(organizations)
      .set({ created_at: '2020-01-01T00:00:00.000Z' })
      .where(eq(organizations.id, olderOrg.id));
    const newerOrg = await createTestOrganization('Newer Yes Org', user.id, 100_000);
    await db
      .update(organizations)
      .set({
        created_at: '2021-01-01T00:00:00.000Z',
        settings: sql`jsonb_set(COALESCE(${organizations.settings}, '{}'::jsonb), '{is_sales_demo}', '"yes"'::jsonb, true)`,
      })
      .where(eq(organizations.id, newerOrg.id));

    const { path } = await getRedirectAndSelectCount(user);
    expect(path).toBe('/profile');
  });

  describe('child organizations billed through a parent', () => {
    test('evaluates entitlement against the live billing parent', async () => {
      const parentOwner = await insertTestUser({
        google_user_name: 'Child Billing Parent Owner',
      });
      const parent = await createTestOrganization(
        'Child Billing Parent Org',
        parentOwner.id,
        100_000,
        undefined,
        false
      );
      const user = await insertTestUser({
        google_user_name: 'Child Billing Redirect User',
      });
      const child = await createTestOrganization(
        'Child Billing Redirect Org',
        user.id,
        100_000,
        undefined,
        true
      );
      await db
        .update(organizations)
        .set({
          parent_organization_id: parent.id,
          free_trial_end_at: hardExpiredAt(),
        })
        .where(eq(organizations.id, child.id));

      const { path, selectCalls } = await getRedirectAndSelectCount(user);
      expect(path).toBe(`/organizations/${child.id}`);
      expect(selectCalls).toBe(1);
    });

    test('does not use a soft-deleted billing parent', async () => {
      const parentOwner = await insertTestUser({
        google_user_name: 'Deleted Billing Parent Owner',
      });
      const parent = await createTestOrganization(
        'Deleted Billing Parent Org',
        parentOwner.id,
        100_000,
        undefined,
        false
      );
      const user = await insertTestUser({
        google_user_name: 'Deleted Billing Parent Redirect User',
      });
      const child = await createTestOrganization(
        'Deleted Parent Child Org',
        user.id,
        100_000,
        undefined,
        true
      );
      await db
        .update(organizations)
        .set({
          parent_organization_id: parent.id,
          free_trial_end_at: hardExpiredAt(),
        })
        .where(eq(organizations.id, child.id));
      await db
        .update(organizations)
        .set({ deleted_at: new Date().toISOString() })
        .where(eq(organizations.id, parent.id));

      const { path, selectCalls } = await getRedirectAndSelectCount(user);
      expect(path).toBe('/profile');
      expect(selectCalls).toBe(1);
    });
  });

  describe('users with personal account disabled', () => {
    test('redirects multi-organization users to their oldest organization', async () => {
      const invitedUser = await insertTestUser({
        google_user_name: 'Invited Multi Org User',
        personal_account_disabled: true,
      });
      const olderOrg = await createTestOrganization('Invited Org Older', invitedUser.id, 100_000);
      await db
        .update(organizations)
        .set({ created_at: '2020-01-01T00:00:00.000Z' })
        .where(eq(organizations.id, olderOrg.id));
      const newerOrg = await createTestOrganization('Invited Org Newer', invitedUser.id, 100_000);
      await db
        .update(organizations)
        .set({ created_at: '2021-01-01T00:00:00.000Z' })
        .where(eq(organizations.id, newerOrg.id));

      const { path, selectCalls } = await getRedirectAndSelectCount(invitedUser);
      expect(path).toBe(`/organizations/${olderOrg.id}`);
      expect(selectCalls).toBe(1);
    });

    test('prefers a sales demo organization over an older non-demo organization', async () => {
      const invitedUser = await insertTestUser({
        google_user_name: 'Invited Sales Demo User',
        personal_account_disabled: true,
      });
      const olderOrg = await createTestOrganization(
        'Invited Older Non-Demo Org',
        invitedUser.id,
        100_000
      );
      await db
        .update(organizations)
        .set({ created_at: '2020-01-01T00:00:00.000Z' })
        .where(eq(organizations.id, olderOrg.id));
      const demoOrg = await createTestOrganization('Invited Sales Demo Org', invitedUser.id, 0, {
        is_sales_demo: true,
      });

      const { path, selectCalls } = await getRedirectAndSelectCount(invitedUser);
      expect(path).toBe(`/organizations/${demoOrg.id}`);
      expect(selectCalls).toBe(1);
    });

    test('does not treat a non-boolean sales demo setting as a sales demo', async () => {
      const invitedUser = await insertTestUser({
        google_user_name: 'Invited Non-Boolean Sales Demo User',
        personal_account_disabled: true,
      });
      const olderOrg = await createTestOrganization(
        'Invited Older Plain Org',
        invitedUser.id,
        100_000
      );
      await db
        .update(organizations)
        .set({ created_at: '2020-01-01T00:00:00.000Z' })
        .where(eq(organizations.id, olderOrg.id));
      const newerOrg = await createTestOrganization(
        'Invited Newer Yes Org',
        invitedUser.id,
        100_000
      );
      await db
        .update(organizations)
        .set({
          created_at: '2021-01-01T00:00:00.000Z',
          settings: sql`jsonb_set(COALESCE(${organizations.settings}, '{}'::jsonb), '{is_sales_demo}', '"yes"'::jsonb, true)`,
        })
        .where(eq(organizations.id, newerOrg.id));

      const { path } = await getRedirectAndSelectCount(invitedUser);
      expect(path).toBe(`/organizations/${olderOrg.id}`);
    });

    test('falls back to connected accounts when the user has no organizations', async () => {
      const orphanUser = await insertTestUser({
        google_user_name: 'Invited Orphan User',
        personal_account_disabled: true,
      });

      const { path, selectCalls } = await getRedirectAndSelectCount(orphanUser);
      expect(path).toBe('/connected-accounts');
      expect(selectCalls).toBe(1);
    });
  });
});
