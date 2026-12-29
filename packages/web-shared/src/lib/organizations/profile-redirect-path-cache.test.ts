import { beforeEach, describe, expect, test } from '@jest/globals';
import {
  clearOrganizationEntitlementCache,
  invalidateOrganizationEntitlementCache,
} from './organization-entitlement-cache';
import {
  PROFILE_REDIRECT_PATH_CACHE_MAX_ENTRIES,
  PROFILE_REDIRECT_PATH_CACHE_TTL_MS,
  clearProfileRedirectPathCache,
  invalidateProfileRedirectPathCache,
  invalidateProfileRedirectPathCacheForOrganization,
  readCachedProfileRedirectPath,
  type ProfileRedirectPathLoadResult,
} from './profile-redirect-path-cache';

function redirectResult(
  path: string,
  relatedOrganizationIds: readonly string[] = []
): ProfileRedirectPathLoadResult {
  return { path, relatedOrganizationIds };
}

describe('profile redirect path cache', () => {
  beforeEach(() => {
    clearProfileRedirectPathCache();
  });

  test('serves repeated reads from cache until the TTL expires', async () => {
    let now = 1_000;
    const clock = () => now;
    let loads = 0;
    const load = async () => {
      loads += 1;
      return redirectResult('/profile', ['org-1']);
    };

    await expect(
      readCachedProfileRedirectPath('user-1', false, load, { now: clock })
    ).resolves.toBe('/profile');
    await expect(
      readCachedProfileRedirectPath('user-1', false, load, { now: clock })
    ).resolves.toBe('/profile');
    expect(loads).toBe(1);

    now += PROFILE_REDIRECT_PATH_CACHE_TTL_MS - 1;
    await readCachedProfileRedirectPath('user-1', false, load, { now: clock });
    expect(loads).toBe(1);

    now += 1;
    await readCachedProfileRedirectPath('user-1', false, load, { now: clock });
    expect(loads).toBe(2);
  });

  test('keys entries by exact user ID and personal-account state', async () => {
    let enabledLoads = 0;
    let disabledLoads = 0;
    const enabledLoad = async () => {
      enabledLoads += 1;
      return redirectResult('/profile', ['org-1']);
    };
    const disabledLoad = async () => {
      disabledLoads += 1;
      return redirectResult('/organizations/org-1', ['org-1']);
    };

    await expect(readCachedProfileRedirectPath('user-1', false, enabledLoad)).resolves.toBe(
      '/profile'
    );
    await expect(readCachedProfileRedirectPath('user-1', true, disabledLoad)).resolves.toBe(
      '/organizations/org-1'
    );
    await expect(readCachedProfileRedirectPath('user-1', false, enabledLoad)).resolves.toBe(
      '/profile'
    );
    await expect(readCachedProfileRedirectPath('user-1', true, disabledLoad)).resolves.toBe(
      '/organizations/org-1'
    );
    expect(enabledLoads).toBe(1);
    expect(disabledLoads).toBe(1);
  });

  test('keeps case- and whitespace-distinct user IDs isolated', async () => {
    const loadsByUser = new Map<string, number>();
    const loadFor = (userId: string) => async () => {
      loadsByUser.set(userId, (loadsByUser.get(userId) ?? 0) + 1);
      return redirectResult(`/organizations/${userId}`, [userId]);
    };

    const mixedCase = 'oauth/provider:AbC';
    const lowerCase = 'oauth/provider:abc';
    const padded = ` ${lowerCase} `;

    await expect(readCachedProfileRedirectPath(mixedCase, false, loadFor(mixedCase))).resolves.toBe(
      `/organizations/${mixedCase}`
    );
    await expect(readCachedProfileRedirectPath(lowerCase, false, loadFor(lowerCase))).resolves.toBe(
      `/organizations/${lowerCase}`
    );
    await expect(readCachedProfileRedirectPath(padded, false, loadFor(padded))).resolves.toBe(
      `/organizations/${padded}`
    );

    await readCachedProfileRedirectPath(mixedCase, false, loadFor(mixedCase));
    await readCachedProfileRedirectPath(lowerCase, false, loadFor(lowerCase));
    await readCachedProfileRedirectPath(padded, false, loadFor(padded));
    expect(loadsByUser.get(mixedCase)).toBe(1);
    expect(loadsByUser.get(lowerCase)).toBe(1);
    expect(loadsByUser.get(padded)).toBe(1);

    invalidateProfileRedirectPathCache(lowerCase);
    await readCachedProfileRedirectPath(lowerCase, false, loadFor(lowerCase));
    await readCachedProfileRedirectPath(mixedCase, false, loadFor(mixedCase));
    expect(loadsByUser.get(lowerCase)).toBe(2);
    expect(loadsByUser.get(mixedCase)).toBe(1);
  });

  test('invalidates exact user keys without evicting IDs that share a colon prefix', async () => {
    const loadsByKey = new Map<string, number>();
    const loadFor = (userId: string, personalAccountDisabled: boolean) => async () => {
      const key = `${userId}:${personalAccountDisabled ? '1' : '0'}`;
      loadsByKey.set(key, (loadsByKey.get(key) ?? 0) + 1);
      return redirectResult(`/organizations/${userId}`, [userId]);
    };
    const target = 'oauth/provider:abc';
    const longer = 'oauth/provider:abc:extra';

    await readCachedProfileRedirectPath(target, false, loadFor(target, false));
    await readCachedProfileRedirectPath(target, true, loadFor(target, true));
    await readCachedProfileRedirectPath(longer, false, loadFor(longer, false));

    invalidateProfileRedirectPathCache(target);

    await readCachedProfileRedirectPath(target, false, loadFor(target, false));
    await readCachedProfileRedirectPath(target, true, loadFor(target, true));
    await readCachedProfileRedirectPath(longer, false, loadFor(longer, false));

    expect(loadsByKey.get(`${target}:0`)).toBe(2);
    expect(loadsByKey.get(`${target}:1`)).toBe(2);
    expect(loadsByKey.get(`${longer}:0`)).toBe(1);
  });

  test('evicts the least-recently-used entry when the bounded cache is full', async () => {
    const now = () => 1_000;
    const loadsByUser = new Map<string, number>();
    const load = (userId: string) => async () => {
      loadsByUser.set(userId, (loadsByUser.get(userId) ?? 0) + 1);
      return redirectResult(`/organizations/${userId}`, [`org-${userId}`]);
    };

    for (let index = 0; index < PROFILE_REDIRECT_PATH_CACHE_MAX_ENTRIES; index += 1) {
      const userId = `user-${index}`;
      await readCachedProfileRedirectPath(userId, false, load(userId), { now });
    }

    // Refresh the oldest entry so the next insertion evicts `user-1` instead.
    await readCachedProfileRedirectPath('user-0', false, load('user-0'), { now });
    expect(loadsByUser.get('user-0')).toBe(1);

    const overflowUserId = `user-${PROFILE_REDIRECT_PATH_CACHE_MAX_ENTRIES}`;
    await readCachedProfileRedirectPath(overflowUserId, false, load(overflowUserId), { now });

    await readCachedProfileRedirectPath('user-0', false, load('user-0'), { now });
    expect(loadsByUser.get('user-0')).toBe(1);
    await readCachedProfileRedirectPath(overflowUserId, false, load(overflowUserId), { now });
    expect(loadsByUser.get(overflowUserId)).toBe(1);
    await readCachedProfileRedirectPath('user-1', false, load('user-1'), { now });
    expect(loadsByUser.get('user-1')).toBe(2);
  });

  test('coalesces concurrent reads for the same key onto one in-flight load', async () => {
    let settle!: (value: ProfileRedirectPathLoadResult) => void;
    let loads = 0;
    const load = () => {
      loads += 1;
      return new Promise<ProfileRedirectPathLoadResult>(resolve => {
        settle = resolve;
      });
    };

    const first = readCachedProfileRedirectPath('user-concurrent', false, load);
    const second = readCachedProfileRedirectPath('user-concurrent', false, load);
    expect(loads).toBe(1);

    settle(redirectResult('/organizations/org-1', ['org-1']));
    await expect(Promise.all([first, second])).resolves.toEqual([
      '/organizations/org-1',
      '/organizations/org-1',
    ]);

    await readCachedProfileRedirectPath('user-concurrent', false, load);
    expect(loads).toBe(1);
  });

  test('never caches a rejected load and retries on the next read', async () => {
    let rejectLoad!: (error: Error) => void;
    let failingLoads = 0;
    const failingLoad = () => {
      failingLoads += 1;
      return new Promise<ProfileRedirectPathLoadResult>((_resolve, reject) => {
        rejectLoad = reject;
      });
    };

    const first = readCachedProfileRedirectPath('user-reject', false, failingLoad);
    const second = readCachedProfileRedirectPath('user-reject', false, failingLoad);
    expect(failingLoads).toBe(1);
    rejectLoad(new Error('database unavailable'));
    await expect(first).rejects.toThrow('database unavailable');
    await expect(second).rejects.toThrow('database unavailable');

    let retryLoads = 0;
    await expect(
      readCachedProfileRedirectPath('user-reject', false, async () => {
        retryLoads += 1;
        return redirectResult('/profile');
      })
    ).resolves.toBe('/profile');
    expect(retryLoads).toBe(1);
  });

  test('fences an in-flight load whose user was invalidated before it resolved', async () => {
    let settleOld!: (value: ProfileRedirectPathLoadResult) => void;
    let oldLoads = 0;
    const oldLoad = () => {
      oldLoads += 1;
      return new Promise<ProfileRedirectPathLoadResult>(resolve => {
        settleOld = resolve;
      });
    };

    const pendingOld = readCachedProfileRedirectPath('user-fenced', false, oldLoad);
    expect(oldLoads).toBe(1);
    invalidateProfileRedirectPathCache('user-fenced');

    let freshLoads = 0;
    const fresh = await readCachedProfileRedirectPath('user-fenced', false, async () => {
      freshLoads += 1;
      return redirectResult('/organizations/org-new', ['org-new']);
    });
    expect(fresh).toBe('/organizations/org-new');
    expect(freshLoads).toBe(1);

    settleOld(redirectResult('/profile', ['org-old']));
    await expect(pendingOld).resolves.toBe('/profile');

    const after = await readCachedProfileRedirectPath('user-fenced', false, async () => {
      freshLoads += 1;
      return redirectResult('/organizations/org-other', ['org-other']);
    });
    expect(after).toBe('/organizations/org-new');
    expect(freshLoads).toBe(1);
  });

  test('cleans up an old in-flight record without deleting a newer active one', async () => {
    let settleOld!: (value: ProfileRedirectPathLoadResult) => void;
    const pendingOld = readCachedProfileRedirectPath('user-record', false, () => {
      return new Promise<ProfileRedirectPathLoadResult>(resolve => {
        settleOld = resolve;
      });
    });
    invalidateProfileRedirectPathCache('user-record');

    let settleFresh!: (value: ProfileRedirectPathLoadResult) => void;
    let freshLoads = 0;
    const freshLoad = () => {
      freshLoads += 1;
      return new Promise<ProfileRedirectPathLoadResult>(resolve => {
        settleFresh = resolve;
      });
    };
    const pendingFresh = readCachedProfileRedirectPath('user-record', false, freshLoad);
    expect(freshLoads).toBe(1);

    settleOld(redirectResult('/profile', ['org-old']));
    await expect(pendingOld).resolves.toBe('/profile');

    // The newer load must still be the active in-flight record, so a concurrent
    // read joins it instead of starting a third lookup.
    const joined = readCachedProfileRedirectPath('user-record', false, freshLoad);
    expect(freshLoads).toBe(1);

    settleFresh(redirectResult('/organizations/org-fresh', ['org-fresh']));
    await expect(Promise.all([pendingFresh, joined])).resolves.toEqual([
      '/organizations/org-fresh',
      '/organizations/org-fresh',
    ]);
  });

  test('invalidates entries for a user and both personal-account states', async () => {
    let enabledLoads = 0;
    let disabledLoads = 0;
    const enabledLoad = async () => {
      enabledLoads += 1;
      return redirectResult('/profile', ['org-1']);
    };
    const disabledLoad = async () => {
      disabledLoads += 1;
      return redirectResult('/organizations/org-1', ['org-1']);
    };

    await readCachedProfileRedirectPath('user-invalidated', false, enabledLoad);
    await readCachedProfileRedirectPath('user-invalidated', true, disabledLoad);
    invalidateProfileRedirectPathCache('user-invalidated');

    await readCachedProfileRedirectPath('user-invalidated', false, enabledLoad);
    await readCachedProfileRedirectPath('user-invalidated', true, disabledLoad);
    expect(enabledLoads).toBe(2);
    expect(disabledLoads).toBe(2);
  });

  test('evicts only users related to an invalidated organization', async () => {
    const loads = new Map<string, number>();
    const loadFor = (userId: string, relatedOrganizationIds: string[]) => async () => {
      loads.set(userId, (loads.get(userId) ?? 0) + 1);
      return redirectResult(`/organizations/${relatedOrganizationIds[0]}`, relatedOrganizationIds);
    };

    await readCachedProfileRedirectPath(
      'user-child',
      false,
      loadFor('user-child', ['org-child', 'org-parent'])
    );
    await readCachedProfileRedirectPath(
      'user-parent-billing',
      false,
      loadFor('user-parent-billing', ['org-child-2', 'org-parent'])
    );
    await readCachedProfileRedirectPath(
      'user-unrelated',
      false,
      loadFor('user-unrelated', ['org-other'])
    );
    await readCachedProfileRedirectPath(
      'user-disabled',
      true,
      loadFor('user-disabled', ['org-parent'])
    );

    invalidateProfileRedirectPathCacheForOrganization(' ORG-PARENT ');

    await readCachedProfileRedirectPath(
      'user-child',
      false,
      loadFor('user-child', ['org-child', 'org-parent'])
    );
    await readCachedProfileRedirectPath(
      'user-parent-billing',
      false,
      loadFor('user-parent-billing', ['org-child-2', 'org-parent'])
    );
    await readCachedProfileRedirectPath(
      'user-unrelated',
      false,
      loadFor('user-unrelated', ['org-other'])
    );
    await readCachedProfileRedirectPath(
      'user-disabled',
      true,
      loadFor('user-disabled', ['org-parent'])
    );

    expect(loads.get('user-child')).toBe(2);
    expect(loads.get('user-parent-billing')).toBe(2);
    expect(loads.get('user-unrelated')).toBe(1);
    expect(loads.get('user-disabled')).toBe(2);
  });

  test('entitlement cache invalidation and clear transitively evict redirect paths', async () => {
    let loads = 0;
    const load = async () => {
      loads += 1;
      return redirectResult('/organizations/org-entitlement', ['org-entitlement']);
    };

    await readCachedProfileRedirectPath('user-entitlement', false, load);
    await readCachedProfileRedirectPath('user-entitlement', false, load);
    expect(loads).toBe(1);

    invalidateOrganizationEntitlementCache('org-entitlement');
    await readCachedProfileRedirectPath('user-entitlement', false, load);
    expect(loads).toBe(2);

    clearOrganizationEntitlementCache();
    await readCachedProfileRedirectPath('user-entitlement', false, load);
    expect(loads).toBe(3);
  });
});
