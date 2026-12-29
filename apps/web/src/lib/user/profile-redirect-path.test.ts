import { beforeAll, beforeEach, describe, test, expect, jest } from '@jest/globals';
import { getProfileRedirectPath } from '@/lib/user/profile-redirect-path';
import { addUserToOrganization } from '@kilocode/web-shared/lib/organizations/organizations';
import {
  clearProfileRedirectPathCache,
  invalidateProfileRedirectPathCache,
  invalidateProfileRedirectPathCacheForOrganization,
  PROFILE_REDIRECT_PATH_CACHE_MAX_ENTRIES,
  PROFILE_REDIRECT_PATH_CACHE_TTL_MS,
  resolveCachedProfileRedirectPath,
} from '@kilocode/web-shared/lib/user/profile-redirect-path-cache';
import { invalidateOrganizationEntitlementCache } from '@kilocode/web-shared/lib/organizations/organization-entitlement-cache';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { organization_seats_purchases, organizations } from '@kilocode/db/schema';
import type { Organization, User } from '@kilocode/db/schema';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { eq } from 'drizzle-orm';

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
  beforeEach(() => {
    clearProfileRedirectPathCache();
  });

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

  test('serves repeated redirect lookups from cache without querying the database', async () => {
    const first = await getRedirectAndSelectCount(hardExpiredUser);
    expect(first).toEqual({ path: '/profile', selectCalls: 1 });

    const second = await getRedirectAndSelectCount(hardExpiredUser);
    expect(second).toEqual({ path: '/profile', selectCalls: 0 });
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

describe('profile redirect path cache', () => {
  beforeEach(() => {
    clearProfileRedirectPathCache();
  });

  test('separates cache keys by personal_account_disabled', async () => {
    let loads = 0;
    const load = (disabled: boolean) => async () => {
      loads += 1;
      return disabled ? '/connected-accounts' : '/profile';
    };

    expect(
      await resolveCachedProfileRedirectPath(
        { id: 'user-1', personal_account_disabled: false },
        load(false)
      )
    ).toBe('/profile');
    expect(
      await resolveCachedProfileRedirectPath(
        { id: 'user-1', personal_account_disabled: true },
        load(true)
      )
    ).toBe('/connected-accounts');
    expect(
      await resolveCachedProfileRedirectPath(
        { id: 'user-1', personal_account_disabled: false },
        load(false)
      )
    ).toBe('/profile');
    expect(loads).toBe(2);
  });

  test('invalidateProfileRedirectPathCache clears both account modes for a user', async () => {
    let loads = 0;
    const load = async () => {
      loads += 1;
      return '/profile';
    };
    const enabled = { id: 'user-1', personal_account_disabled: false };
    const disabled = { id: 'user-1', personal_account_disabled: true };

    await resolveCachedProfileRedirectPath(enabled, load);
    await resolveCachedProfileRedirectPath(disabled, load);
    expect(loads).toBe(2);

    invalidateProfileRedirectPathCache('USER-1');

    await resolveCachedProfileRedirectPath(enabled, load);
    await resolveCachedProfileRedirectPath(disabled, load);
    expect(loads).toBe(4);
  });

  test('organization invalidation clears targeted organization and fallback entries', async () => {
    let loads = 0;
    const load = (path: string) => async () => {
      loads += 1;
      return path;
    };
    const orgOne = { id: 'org-1-user', personal_account_disabled: false };
    const fallback = { id: 'fallback-user', personal_account_disabled: false };
    const orgTwo = { id: 'org-2-user', personal_account_disabled: false };

    await resolveCachedProfileRedirectPath(orgOne, load('/organizations/org-1'));
    await resolveCachedProfileRedirectPath(fallback, load('/profile'));
    await resolveCachedProfileRedirectPath(orgTwo, load('/organizations/org-2'));
    expect(loads).toBe(3);

    invalidateProfileRedirectPathCacheForOrganization('ORG-1');

    await resolveCachedProfileRedirectPath(orgOne, load('/organizations/org-1'));
    await resolveCachedProfileRedirectPath(fallback, load('/profile'));
    await resolveCachedProfileRedirectPath(orgTwo, load('/organizations/org-2'));
    expect(loads).toBe(5);
  });

  test('organization entitlement invalidation also clears profile redirect entries', async () => {
    let loads = 0;
    const load = (path: string) => async () => {
      loads += 1;
      return path;
    };
    const orgOne = { id: 'org-1-user', personal_account_disabled: false };
    const fallback = { id: 'fallback-user', personal_account_disabled: false };
    const orgTwo = { id: 'org-2-user', personal_account_disabled: false };

    await resolveCachedProfileRedirectPath(orgOne, load('/organizations/org-1'));
    await resolveCachedProfileRedirectPath(fallback, load('/profile'));
    await resolveCachedProfileRedirectPath(orgTwo, load('/organizations/org-2'));

    invalidateOrganizationEntitlementCache('org-1');

    await resolveCachedProfileRedirectPath(orgOne, load('/organizations/org-1'));
    await resolveCachedProfileRedirectPath(fallback, load('/profile'));
    await resolveCachedProfileRedirectPath(orgTwo, load('/organizations/org-2'));
    expect(loads).toBe(5);
  });

  test('does not invalidate a cached landing path before a caller-owned transaction commits', async () => {
    const owner = await insertTestUser({
      google_user_name: 'Caller Tx Owner',
    });
    const user = await insertTestUser({
      google_user_name: 'Caller Tx Member',
    });
    const organization = await createTestOrganization('Caller Tx Org', owner.id, 100_000);
    let loads = 0;
    const load = async () => {
      loads += 1;
      return '/profile';
    };
    const cachedUser = { id: user.id, personal_account_disabled: false };

    await expect(resolveCachedProfileRedirectPath(cachedUser, load)).resolves.toBe('/profile');
    expect(loads).toBe(1);

    await expect(
      db.transaction(async tx => {
        await addUserToOrganization(organization.id, user.id, 'member', tx);
        await expect(resolveCachedProfileRedirectPath(cachedUser, load)).resolves.toBe('/profile');
        expect(loads).toBe(1);
        throw new Error('rollback caller transaction');
      })
    ).rejects.toThrow('rollback caller transaction');

    await expect(resolveCachedProfileRedirectPath(cachedUser, load)).resolves.toBe('/profile');
    expect(loads).toBe(1);
  });

  test('invalidates a cached landing path after a direct membership insert commits', async () => {
    const owner = await insertTestUser({
      google_user_name: 'Direct Insert Owner',
    });
    const user = await insertTestUser({
      google_user_name: 'Direct Insert Member',
    });
    const organization = await createTestOrganization('Direct Insert Org', owner.id, 100_000);
    let loads = 0;
    const cachedUser = { id: user.id, personal_account_disabled: false };

    await resolveCachedProfileRedirectPath(cachedUser, async () => {
      loads += 1;
      return '/profile';
    });
    expect(loads).toBe(1);

    await expect(addUserToOrganization(organization.id, user.id, 'member')).resolves.toBe(true);

    await expect(
      resolveCachedProfileRedirectPath(cachedUser, async () => {
        loads += 1;
        return `/organizations/${organization.id}`;
      })
    ).resolves.toBe(`/organizations/${organization.id}`);
    expect(loads).toBe(2);
  });

  test('never caches a rejected load', async () => {
    let loads = 0;
    const user = { id: 'user-1', personal_account_disabled: false };

    await expect(
      resolveCachedProfileRedirectPath(user, async () => {
        loads += 1;
        throw new Error('load failed');
      })
    ).rejects.toThrow('load failed');

    const result = await resolveCachedProfileRedirectPath(user, async () => {
      loads += 1;
      return '/profile';
    });
    expect(result).toBe('/profile');
    expect(loads).toBe(2);
  });

  test('deduplicates concurrent in-flight loads', async () => {
    let loads = 0;
    let resolveLoad: (path: string) => void = () => {};
    const user = { id: 'user-1', personal_account_disabled: false };
    const load = () => {
      loads += 1;
      return new Promise<string>(resolve => {
        resolveLoad = resolve;
      });
    };

    const first = resolveCachedProfileRedirectPath(user, load);
    const second = resolveCachedProfileRedirectPath(user, load);
    expect(loads).toBe(1);

    resolveLoad('/profile');
    await expect(Promise.all([first, second])).resolves.toEqual(['/profile', '/profile']);
  });

  test('does not let a pre-invalidation in-flight load repopulate the cache', async () => {
    let loads = 0;
    let resolveFirst: (path: string) => void = () => {};
    const user = { id: 'user-1', personal_account_disabled: false };

    const first = resolveCachedProfileRedirectPath(user, () => {
      loads += 1;
      return new Promise<string>(resolve => {
        resolveFirst = resolve;
      });
    });
    invalidateProfileRedirectPathCache(user.id);
    resolveFirst('/profile');
    await expect(first).resolves.toBe('/profile');

    const second = await resolveCachedProfileRedirectPath(user, async () => {
      loads += 1;
      return '/organizations/org-1';
    });
    expect(second).toBe('/organizations/org-1');
    expect(loads).toBe(2);
  });

  test('expires entries after the TTL', async () => {
    let loads = 0;
    const load = async () => {
      loads += 1;
      return '/profile';
    };
    const user = { id: 'user-1', personal_account_disabled: false };
    let now = 1_000_000;
    const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      await resolveCachedProfileRedirectPath(user, load);
      await resolveCachedProfileRedirectPath(user, load);
      expect(loads).toBe(1);

      now += PROFILE_REDIRECT_PATH_CACHE_TTL_MS;

      await resolveCachedProfileRedirectPath(user, load);
      expect(loads).toBe(2);
    } finally {
      nowSpy.mockRestore();
    }
  });

  test('evicts the least-recently-used entry when the cache is full', async () => {
    let loads = 0;
    const load = async () => {
      loads += 1;
      return '/profile';
    };

    for (let i = 0; i <= PROFILE_REDIRECT_PATH_CACHE_MAX_ENTRIES; i++) {
      await resolveCachedProfileRedirectPath(
        { id: `user-${i}`, personal_account_disabled: false },
        load
      );
    }
    expect(loads).toBe(PROFILE_REDIRECT_PATH_CACHE_MAX_ENTRIES + 1);

    await resolveCachedProfileRedirectPath(
      { id: `user-${PROFILE_REDIRECT_PATH_CACHE_MAX_ENTRIES}`, personal_account_disabled: false },
      load
    );
    expect(loads).toBe(PROFILE_REDIRECT_PATH_CACHE_MAX_ENTRIES + 1);

    await resolveCachedProfileRedirectPath(
      { id: 'user-0', personal_account_disabled: false },
      load
    );
    expect(loads).toBe(PROFILE_REDIRECT_PATH_CACHE_MAX_ENTRIES + 2);
  });
});
