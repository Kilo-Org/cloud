import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  clearRecentPrs,
  getRecentPrs,
  markRecentPrFailed,
  providerRefFromRecentPr,
  type RecentPr,
  recentPrKey,
  removeRecentPr,
  upsertRecentPr,
} from './recent-prs';

const store = new Map<string, string>();

vi.mock('expo-secure-store', () => ({
  getItemAsync: vi.fn(async (key: string) => {
    await Promise.resolve();
    return store.get(key) ?? null;
  }),
  setItemAsync: vi.fn(async (key: string, value: string) => {
    await Promise.resolve();
    store.set(key, value);
  }),
  deleteItemAsync: vi.fn(async (key: string) => {
    await Promise.resolve();
    store.delete(key);
  }),
}));

vi.mock('@/lib/storage-keys', () => ({
  ACTIVE_USER_ID_KEY: 'active-user-id',
  LIVE_ACTIVITY_KEY: 'live-activity-enabled',
  ORGANIZATION_STORAGE_KEY: 'organization',
  PR_REVIEW_RECENTS_KEY: 'pr-review-recents',
}));

beforeEach(() => {
  // Clear the disk mock between tests. The module's write-queue is a
  // module-level variable that survives across tests; since every test
  // awaits its own upsert/clear chain before returning, the queue is
  // always drained before the next test starts.
  store.clear();
});

function makeRecent(overrides: Partial<RecentPr> = {}): RecentPr {
  return {
    owner: 'octocat',
    repo: 'hello-world',
    number: 42,
    title: 'Hello PR',
    lastOpenedAt: 1_700_000_000_000,
    ...overrides,
  };
}

describe('recent-prs', () => {
  it('returns an empty list when nothing has been stored', async () => {
    await expect(getRecentPrs()).resolves.toEqual([]);
  });

  it('upsert puts a new entry at the front of the list', async () => {
    await upsertRecentPr(makeRecent({ owner: 'octocat', repo: 'hello', number: 1, title: 'One' }));
    await upsertRecentPr(makeRecent({ owner: 'octocat', repo: 'hello', number: 2, title: 'Two' }));

    await expect(getRecentPrs()).resolves.toMatchObject([
      { number: 2, title: 'Two' },
      { number: 1, title: 'One' },
    ]);
  });

  it('upsert moves an existing entry to the front and updates its title', async () => {
    await upsertRecentPr(makeRecent({ number: 1, title: 'Old title' }));
    await upsertRecentPr(makeRecent({ owner: 'octocat', repo: 'hello', number: 2, title: 'Two' }));
    await upsertRecentPr(makeRecent({ number: 1, title: 'New title' }));

    await expect(getRecentPrs()).resolves.toMatchObject([
      { number: 1, title: 'New title' },
      { number: 2, title: 'Two' },
    ]);
  });

  it('caps the list at 10 entries, keeping the most recent first', async () => {
    // Ten concurrent upserts: the per-key account-metadata write queue
    // serializes their read-modify-write pairs, so each one sees the previous
    // write's result even though every promise starts before any resolves.
    const writes: Promise<void>[] = [];
    for (let index = 0; index < 10; index += 1) {
      writes.push(upsertRecentPr(makeRecent({ number: index + 1, title: `T${index + 1}` })));
    }
    await Promise.all(writes);
    await upsertRecentPr(makeRecent({ number: 99, title: 'Newest' }));

    const recents = await getRecentPrs();
    expect(recents).toHaveLength(10);
    expect(recents[0]).toMatchObject({ number: 99, title: 'Newest' });
    // Most-recent-first: after the cap, the oldest original (T1) drops off
    // the tail, T10 sits at 1, and T2..T10 are all still in the list.
    expect(recents[1]).toMatchObject({ number: 10, title: 'T10' });
    expect(recents.at(-1)).toMatchObject({ number: 2, title: 'T2' });
    expect(recents).not.toContainEqual(expect.objectContaining({ number: 1, title: 'T1' }));
  });

  it('treats corrupt stored data as an empty list', async () => {
    store.set('pr-review-recents', '{not json');
    await expect(getRecentPrs()).resolves.toEqual([]);
  });

  it('treats malformed entries (missing fields) as not present', async () => {
    // Mixed bag: one valid entry + an entry missing required fields + a
    // string + null. Only the valid one should survive the parse filter.
    store.set(
      'pr-review-recents',
      JSON.stringify([
        {
          owner: 'octocat',
          repo: 'hello',
          number: 1,
          title: 'Good',
          lastOpenedAt: 1_700_000_000_000,
        },
        { owner: 'octocat', repo: 'hello' },
        'not-an-object',
        null,
      ])
    );
    await expect(getRecentPrs()).resolves.toMatchObject([{ number: 1, title: 'Good' }]);
  });

  it('clearRecentPrs deletes the storage key', async () => {
    store.set('pr-review-recents', 'placeholder');
    await clearRecentPrs();
    expect(store.has('pr-review-recents')).toBe(false);
  });

  it('parseRecents reads a legacy entry without lastResult as ok', async () => {
    store.set(
      'pr-review-recents',
      JSON.stringify([
        {
          owner: 'octocat',
          repo: 'hello',
          number: 1,
          title: 'Legacy',
          lastOpenedAt: 1_700_000_000_000,
        },
      ])
    );
    await expect(getRecentPrs()).resolves.toMatchObject([{ number: 1, lastResult: 'ok' }]);
  });

  it('markRecentPrFailed is a no-op for an unknown key', async () => {
    await upsertRecentPr(makeRecent({ repo: 'hello', number: 1, title: 'One' }));
    await markRecentPrFailed({ owner: 'octocat', repo: 'hello', number: 999 });

    await expect(getRecentPrs()).resolves.toMatchObject([{ number: 1, lastResult: 'ok' }]);
  });

  it('markRecentPrFailed flips an existing entry to failed', async () => {
    await upsertRecentPr(makeRecent({ repo: 'hello', number: 1, title: 'One' }));
    await markRecentPrFailed({ owner: 'octocat', repo: 'hello', number: 1 });

    await expect(getRecentPrs()).resolves.toMatchObject([{ number: 1, lastResult: 'failed' }]);
  });

  it('removeRecentPr deletes one entry and keeps the rest', async () => {
    await upsertRecentPr(makeRecent({ owner: 'octocat', repo: 'hello', number: 1, title: 'One' }));
    await upsertRecentPr(makeRecent({ owner: 'octocat', repo: 'hello', number: 2, title: 'Two' }));
    await removeRecentPr({ owner: 'octocat', repo: 'hello', number: 1 });

    await expect(getRecentPrs()).resolves.toMatchObject([{ number: 2, title: 'Two' }]);
  });

  it('a successful backfill writes lastResult ok over a previously failed entry', async () => {
    await upsertRecentPr(makeRecent({ repo: 'hello', number: 1, title: 'One' }));
    await markRecentPrFailed({ owner: 'octocat', repo: 'hello', number: 1 });
    await upsertRecentPr(makeRecent({ repo: 'hello', number: 1, title: 'One', lastResult: 'ok' }));

    await expect(getRecentPrs()).resolves.toMatchObject([{ number: 1, lastResult: 'ok' }]);
  });

  it('upsert keeps one row per provider for a same-named repo', async () => {
    await upsertRecentPr(makeRecent({ number: 1, title: 'GitHub one' }));
    await upsertRecentPr(
      makeRecent({
        number: 1,
        title: 'GitLab one',
        platform: 'gitlab',
        instanceHint: 'https://gitlab.example.com',
      })
    );
    await upsertRecentPr(makeRecent({ number: 1, title: 'Bitbucket one', platform: 'bitbucket' }));

    const recents = await getRecentPrs();
    expect(recents).toHaveLength(3);
    expect(recents.map(entry => entry.title)).toEqual([
      'Bitbucket one',
      'GitLab one',
      'GitHub one',
    ]);
  });

  it('upsert dedupes a re-opened provider entry by platform and instance', async () => {
    await upsertRecentPr(
      makeRecent({
        number: 1,
        title: 'Old',
        platform: 'gitlab',
        instanceHint: 'https://gitlab.example.com',
      })
    );
    await upsertRecentPr(
      makeRecent({
        number: 1,
        title: 'New',
        platform: 'gitlab',
        instanceHint: 'https://gitlab.example.com',
      })
    );
    await upsertRecentPr(
      makeRecent({
        number: 1,
        title: 'Other instance',
        platform: 'gitlab',
        instanceHint: 'https://gitlab.other',
      })
    );

    const recents = await getRecentPrs();
    expect(recents).toHaveLength(2);
    expect(recents[0]).toMatchObject({ title: 'Other instance' });
    expect(recents[1]).toMatchObject({ title: 'New' });
  });

  it('a legacy entry (no platform) dedupes with the GitHub identity', async () => {
    await upsertRecentPr(makeRecent({ number: 1, title: 'Legacy' }));
    await upsertRecentPr(makeRecent({ number: 1, title: 'Explicit GitHub', platform: 'github' }));

    await expect(getRecentPrs()).resolves.toMatchObject([
      { number: 1, title: 'Explicit GitHub', platform: 'github' },
    ]);
  });

  it('remove and mark-failed target one provider row, not its twins', async () => {
    await upsertRecentPr(makeRecent({ number: 1, title: 'GitHub one' }));
    await upsertRecentPr(
      makeRecent({
        number: 1,
        title: 'GitLab one',
        platform: 'gitlab',
        instanceHint: 'https://gl.acme.dev',
      })
    );

    await removeRecentPr({
      owner: 'octocat',
      repo: 'hello-world',
      number: 1,
      platform: 'gitlab',
      instanceHint: 'https://gl.acme.dev',
    });
    await expect(getRecentPrs()).resolves.toMatchObject([{ title: 'GitHub one' }]);

    await upsertRecentPr(
      makeRecent({
        number: 1,
        title: 'GitLab one',
        platform: 'gitlab',
        instanceHint: 'https://gl.acme.dev',
      })
    );
    await markRecentPrFailed({ owner: 'octocat', repo: 'hello-world', number: 1 });
    await expect(getRecentPrs()).resolves.toMatchObject([
      { title: 'GitLab one', lastResult: 'ok' },
      { title: 'GitHub one', lastResult: 'failed' },
    ]);
  });

  it('parseRecents keeps platform and instanceHint of stored provider entries', async () => {
    store.set(
      'pr-review-recents',
      JSON.stringify([
        {
          owner: 'group',
          repo: 'api',
          number: 7,
          title: 'MR',
          lastOpenedAt: 1_700_000_000_000,
          platform: 'gitlab',
          instanceHint: 'https://gitlab.acme.dev',
        },
      ])
    );
    await expect(getRecentPrs()).resolves.toEqual([
      {
        owner: 'group',
        repo: 'api',
        number: 7,
        title: 'MR',
        lastOpenedAt: 1_700_000_000_000,
        lastResult: 'ok',
        platform: 'gitlab',
        instanceHint: 'https://gitlab.acme.dev',
      },
    ]);
  });

  it('recentPrKey is collision-free across providers and folds case for GitHub', () => {
    const triple = { owner: 'Acme', repo: 'API', number: 1 };
    expect(recentPrKey(triple)).not.toBe(recentPrKey({ ...triple, platform: 'gitlab' }));
    expect(recentPrKey(triple)).toBe(recentPrKey({ ...triple, platform: 'github' }));
    expect(recentPrKey({ ...triple, owner: 'acme', repo: 'api' })).toBe(recentPrKey(triple));
    expect(
      recentPrKey({ ...triple, platform: 'gitlab', instanceHint: 'https://a.example' })
    ).not.toBe(recentPrKey({ ...triple, platform: 'gitlab', instanceHint: 'https://b.example' }));
    // The GitLab instance part is the normalized host only, so a scheme or
    // path on the hint cannot split one instance into two rows.
    expect(recentPrKey({ ...triple, platform: 'gitlab', instanceHint: 'https://A.example/' })).toBe(
      recentPrKey({ ...triple, platform: 'gitlab', instanceHint: 'http://a.example' })
    );
  });

  it('providerRefFromRecentPr restores each platform ref, legacy entries as GitHub', () => {
    expect(providerRefFromRecentPr({ owner: 'o', repo: 'r', number: 3 })).toEqual({
      platform: 'github',
      owner: 'o',
      repo: 'r',
      number: 3,
    });
    expect(
      providerRefFromRecentPr({
        owner: 'group/sub',
        repo: 'api',
        number: 7,
        platform: 'gitlab',
        instanceHint: 'https://gl.acme.dev',
      })
    ).toEqual({
      platform: 'gitlab',
      projectPath: 'group/sub/api',
      mrIid: 7,
      instanceHint: 'https://gl.acme.dev',
    });
    expect(
      providerRefFromRecentPr({ owner: 'ws', repo: 'slug', number: 9, platform: 'bitbucket' })
    ).toEqual({ platform: 'bitbucket', workspace: 'ws', repoSlug: 'slug', prId: 9 });
  });
});
