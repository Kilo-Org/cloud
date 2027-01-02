import * as SecureStore from 'expo-secure-store';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { setProtectedDataAvailable } from '@/lib/protected-data';
import { setTelemetrySink, type TelemetryEvent } from '@/lib/telemetry/error-sink';

import {
  clearRecentPrs,
  getRecentPrs,
  getRecentPrsForIndex,
  markRecentPrFailed,
  providerRefFromRecentPr,
  type RecentPr,
  recentPrKey,
  removeRecentPr,
  resetRecentPrsCacheForTests,
  subscribeRecentPrsChanges,
  upsertRecentPr,
} from './recent-prs';

const SCOPE = 'pr-review-recents';
const ENTRY_KEY = 'entries';

const store = new Map<string, string>();
const kvStore = new Map<string, string>();

function kvKey(scope: string, key: string): string {
  return `${scope}\u0000${key}`;
}

async function clearKvScope(scope: string): Promise<void> {
  await Promise.resolve();
  for (const key of kvStore.keys()) {
    if (key.startsWith(`${scope}\u0000`)) {
      kvStore.delete(key);
    }
  }
}

const kvMock = vi.hoisted(() => ({
  getItem: vi.fn<(scope: string, k: string) => Promise<string | null>>(() => Promise.resolve(null)),
  setItem: vi.fn<(scope: string, k: string, v: string) => Promise<void>>(() =>
    Promise.resolve(undefined)
  ),
  clearScope: vi.fn<(scope: string) => Promise<void>>(() => Promise.resolve(undefined)),
  listEntries: vi.fn<(scope: string) => Promise<{ k: string; updatedAt: number }[]>>(() =>
    Promise.resolve([])
  ),
}));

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

vi.mock('@/lib/persist/encrypted-kv', () => kvMock);

vi.mock('@/lib/storage-keys', () => ({
  ACTIVE_USER_ID_KEY: 'active-user-id',
  APP_UNLOCK_ENABLED_KEY: 'app-unlock-enabled',
  LIVE_ACTIVITY_KEY: 'live-activity-enabled',
  ORGANIZATION_STORAGE_KEY: 'organization',
  PR_REVIEW_RECENTS_KEY: 'pr-review-recents',
}));

beforeEach(() => {
  vi.resetAllMocks();
  store.clear();
  kvStore.clear();
  resetRecentPrsCacheForTests();
  vi.mocked(SecureStore.getItemAsync).mockImplementation(async (key: string) => {
    await Promise.resolve();
    return store.get(key) ?? null;
  });
  vi.mocked(SecureStore.setItemAsync).mockImplementation(async (key: string, value: string) => {
    await Promise.resolve();
    store.set(key, value);
  });
  vi.mocked(SecureStore.deleteItemAsync).mockImplementation(async (key: string) => {
    await Promise.resolve();
    store.delete(key);
  });
  kvMock.getItem.mockImplementation(async (scope, k) => {
    await Promise.resolve();
    return kvStore.get(kvKey(scope, k)) ?? null;
  });
  kvMock.setItem.mockImplementation(async (scope, k, v) => {
    await Promise.resolve();
    kvStore.set(kvKey(scope, k), v);
  });
  kvMock.clearScope.mockImplementation(clearKvScope);
  kvMock.listEntries.mockImplementation(async scope => {
    await Promise.resolve();
    const prefix = `${scope}\u0000`;
    return [...kvStore.keys()]
      .filter(key => key.startsWith(prefix))
      .map(key => ({ k: key.slice(prefix.length), updatedAt: 0 }));
  });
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

function storedKvRecents(): RecentPr[] {
  return JSON.parse(kvStore.get(kvKey(SCOPE, ENTRY_KEY)) ?? '[]') as RecentPr[];
}

function seedLegacyRecents(entries: RecentPr[]): void {
  store.set(SCOPE, JSON.stringify(entries));
}

describe('recent-prs', () => {
  it('returns an empty list when nothing has been stored', async () => {
    await expect(getRecentPrs()).resolves.toEqual([]);
    expect(kvMock.getItem).toHaveBeenCalledWith(SCOPE, ENTRY_KEY);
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

  it('writes recents only to encrypted KV and persists lists larger than 2048 bytes', async () => {
    const entries = Array.from({ length: 10 }, (_, index) =>
      makeRecent({
        owner: `org/very-long-nested-group-path-segment-${index}`,
        repo: `repository-with-a-long-realistic-name-${index}`,
        number: index + 1,
        title: `A realistically long pull request title that deliberately exceeds a small keychain value ceiling ${index}`,
        lastOpenedAt: 1_700_000_000_000 + index,
      })
    );
    const writes: Promise<void>[] = [];
    for (const entry of entries) {
      writes.push(upsertRecentPr(entry));
    }
    await Promise.all(writes);

    const serialized = kvStore.get(kvKey(SCOPE, ENTRY_KEY)) ?? '';
    expect(serialized.length).toBeGreaterThan(2048);
    expect(SecureStore.setItemAsync).not.toHaveBeenCalled();
    expect(storedKvRecents()).toHaveLength(10);
    await expect(getRecentPrs()).resolves.toHaveLength(10);
  });

  it('treats corrupt stored data as an empty list', async () => {
    kvStore.set(kvKey(SCOPE, ENTRY_KEY), '{not json');
    await expect(getRecentPrs()).resolves.toEqual([]);
  });

  it('treats malformed entries (missing fields) as not present', async () => {
    // Mixed bag: one valid entry + an entry missing required fields + a
    // string + null. Only the valid one should survive the parse filter.
    kvStore.set(
      kvKey(SCOPE, ENTRY_KEY),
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

  it('clearRecentPrs clears the encrypted KV scope and the legacy key', async () => {
    store.set(SCOPE, 'placeholder');
    kvStore.set(kvKey(SCOPE, ENTRY_KEY), JSON.stringify([makeRecent()]));

    await clearRecentPrs();

    expect(kvMock.clearScope).toHaveBeenCalledWith(SCOPE);
    expect(kvStore.has(kvKey(SCOPE, ENTRY_KEY))).toBe(false);
    expect(store.has(SCOPE)).toBe(false);
  });

  it('persists the clear fence before deletion so a restart mid-clear stays blocked', async () => {
    const prior = makeRecent({ number: 1, title: 'Prior account' });
    kvStore.set(kvKey(SCOPE, ENTRY_KEY), JSON.stringify([prior]));
    const deleteEntered = Promise.withResolvers<undefined>();
    const releaseDelete = Promise.withResolvers<undefined>();
    kvMock.clearScope.mockImplementationOnce(async scope => {
      deleteEntered.resolve(undefined);
      await releaseDelete.promise;
      await clearKvScope(scope);
    });

    const clearing = clearRecentPrs();
    try {
      await deleteEntered.promise;
      expect(store.get(`${SCOPE}-clear-pending`)).toBe('1');

      // Simulate a relaunch while deletion is still in flight and before any
      // failure handler has run.
      vi.resetModules();
      const fresh = await import('./recent-prs');
      await expect(fresh.getRecentPrs()).resolves.toEqual([]);
      await fresh.upsertRecentPr(makeRecent({ number: 2, title: 'Next account' }));
      expect(storedKvRecents()).toEqual([prior]);
    } finally {
      releaseDelete.resolve(undefined);
      await clearing;
    }
    expect(store.has(`${SCOPE}-clear-pending`)).toBe(false);
  });

  it('migrates legacy SecureStore recents once into KV in order and deletes the legacy key', async () => {
    const third = makeRecent({ number: 3, title: 'Third' });
    const second = makeRecent({ number: 2, title: 'Second' });
    const first = makeRecent({ number: 1, title: 'First', lastResult: 'failed' });
    seedLegacyRecents([third, second, first]);

    await expect(getRecentPrs()).resolves.toEqual([
      { ...third, lastResult: 'ok' },
      { ...second, lastResult: 'ok' },
      { ...first, lastResult: 'failed' },
    ]);
    expect(storedKvRecents()).toEqual([
      { ...third, lastResult: 'ok' },
      { ...second, lastResult: 'ok' },
      { ...first, lastResult: 'failed' },
    ]);
    expect(store.has(SCOPE)).toBe(false);
    expect(SecureStore.setItemAsync).not.toHaveBeenCalled();
  });

  it('never replays a lingering legacy blob over newer KV state after a refused delete', async () => {
    vi.useFakeTimers();
    try {
      const legacy = [makeRecent({ number: 1, title: 'Legacy' })];
      seedLegacyRecents(legacy);
      vi.mocked(SecureStore.deleteItemAsync).mockRejectedValue(new Error('keychain locked'));

      const reading = getRecentPrs();
      await vi.runAllTimersAsync();
      await expect(reading).resolves.toMatchObject([{ number: 1, title: 'Legacy' }]);
      expect(store.get(`${SCOPE}-legacy-migration-done`)).toBe('1');

      // Even if the whole KV store is reset, a relaunch must not replay the
      // stale legacy blob still sitting in the keychain: the durable SecureStore
      // marker survives the KV database reset and fences it.
      kvStore.clear();
      resetRecentPrsCacheForTests();
      await expect(getRecentPrs()).resolves.toEqual([]);

      // A new write after the marker is allowed and is not overwritten by the
      // lingering legacy copy on the next launch.
      await upsertRecentPr(makeRecent({ number: 2, title: 'Newer' }));
      resetRecentPrsCacheForTests();
      await expect(getRecentPrs()).resolves.toMatchObject([{ number: 2, title: 'Newer' }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('parseRecents reads a legacy entry without lastResult as ok', async () => {
    seedLegacyRecents([
      {
        owner: 'octocat',
        repo: 'hello',
        number: 1,
        title: 'Legacy',
        lastOpenedAt: 1_700_000_000_000,
      },
    ]);
    await expect(getRecentPrs()).resolves.toMatchObject([{ number: 1, lastResult: 'ok' }]);
  });

  it('markRecentPrFailed is a no-op for an unknown key', async () => {
    await upsertRecentPr(makeRecent({ repo: 'hello', number: 1, title: 'One' }));
    await markRecentPrFailed({ owner: 'octocat', repo: 'hello', number: 999 });

    await expect(getRecentPrs()).resolves.toMatchObject([{ number: 1, lastResult: 'ok' }]);
  });

  it('markRecentPrFailed flips an existing entry to failed without reordering', async () => {
    const timestamp = 1_700_000_000_000;
    await upsertRecentPr(
      makeRecent({ repo: 'hello', number: 1, title: 'One', lastOpenedAt: timestamp })
    );
    await upsertRecentPr(
      makeRecent({ repo: 'hello', number: 2, title: 'Two', lastOpenedAt: timestamp })
    );
    // Mark the head entry: removing and re-appending it on failure would move
    // it to the tail, so the order assertion pins the no-reorder contract.
    await markRecentPrFailed({ owner: 'octocat', repo: 'hello', number: 2 });

    await expect(getRecentPrs()).resolves.toMatchObject([
      { number: 2, lastResult: 'failed' },
      { number: 1, lastResult: 'ok' },
    ]);
  });

  it('preserves exact ordering across identical-timestamp upserts', async () => {
    const timestamp = 1_700_000_000_000;
    await upsertRecentPr(makeRecent({ number: 1, title: 'One', lastOpenedAt: timestamp }));
    await upsertRecentPr(makeRecent({ number: 2, title: 'Two', lastOpenedAt: timestamp }));
    await upsertRecentPr(makeRecent({ number: 3, title: 'Three', lastOpenedAt: timestamp }));

    const recents = await getRecentPrs();
    expect(recents.map(entry => entry.number)).toEqual([3, 2, 1]);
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
      SCOPE,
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

  it('drops an upsert still in flight when a clear starts', async () => {
    const writing = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    kvMock.setItem.mockImplementationOnce(async (scope, k, v) => {
      writing.resolve(undefined);
      await release.promise;
      kvStore.set(kvKey(scope, k), v);
    });

    const upserting = upsertRecentPr(makeRecent({ number: 1, title: 'One' }));
    await writing.promise;
    const clearing = clearRecentPrs();
    release.resolve(undefined);
    await Promise.all([upserting, clearing]);

    expect(storedKvRecents()).toEqual([]);
    expect(store.has(SCOPE)).toBe(false);
  });

  it('notifies listeners only when a clear lands', async () => {
    vi.useFakeTimers();
    try {
      kvStore.set(
        kvKey(SCOPE, ENTRY_KEY),
        JSON.stringify([makeRecent({ number: 1, title: 'One' })])
      );
      const listener = vi.fn<() => void>();
      const unsubscribe = subscribeRecentPrsChanges(listener);
      kvMock.clearScope.mockRejectedValue(new Error('database locked'));

      const clearing = (async () => {
        try {
          await clearRecentPrs();
          return undefined;
        } catch (error: unknown) {
          return error;
        }
      })();
      await vi.runAllTimersAsync();
      expect(await clearing).toBeInstanceOf(Error);
      expect(listener).not.toHaveBeenCalled();

      // The failed clear latched mutations off, so queued pre-clear work
      // cannot repopulate or overwrite the surviving entries.
      await upsertRecentPr(makeRecent({ number: 2, title: 'Two' }));
      expect(storedKvRecents()).toMatchObject([{ number: 1 }]);

      // A later clear that lands releases the latch and notifies.
      kvMock.clearScope.mockImplementation(async scope => {
        await Promise.resolve();
        for (const key of kvStore.keys()) {
          if (key.startsWith(`${scope}\u0000`)) {
            kvStore.delete(key);
          }
        }
      });
      await clearRecentPrs();
      expect(listener).toHaveBeenCalledTimes(1);
      unsubscribe();
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports KV write failures without private recents bound parameters', async () => {
    const events: TelemetryEvent[] = [];
    setTelemetrySink(event => {
      events.push(event);
    });
    try {
      const leaky = new Error(
        'Failed query: insert into kv ... params: "Secret PR title","private-owner"'
      ) as Error & { params?: unknown };
      leaky.name = 'DrizzleQueryError';
      leaky.params = [{ owner: 'private-owner', title: 'Secret PR title' }];
      kvMock.setItem.mockRejectedValueOnce(leaky);

      await upsertRecentPr(makeRecent({ title: 'Secret PR title' }));

      const event = events.find(
        item =>
          item.tags?.['error.subsystem'] === 'recent-prs' &&
          item.tags['error.operation'] === 'write'
      );
      expect(event).toBeDefined();
      const reported = event?.error as (Error & { params?: unknown }) | undefined;
      expect(reported).not.toBe(leaky);
      expect(reported?.params).toBeUndefined();
      expect(reported?.message ?? '').not.toContain('Secret PR title');
      expect(reported?.message ?? '').not.toContain('private-owner');
      expect(reported?.stack ?? '').not.toContain('Secret PR title');
      expect(reported?.stack ?? '').not.toContain('private-owner');
    } finally {
      setTelemetrySink(null);
    }
  });

  it('persists a clear fence so surviving recents stay blocked after relaunch', async () => {
    vi.useFakeTimers();
    try {
      kvStore.set(
        kvKey(SCOPE, ENTRY_KEY),
        JSON.stringify([makeRecent({ number: 1, title: 'Prior account' })])
      );
      kvMock.clearScope.mockRejectedValue(new Error('database locked'));

      const clearing = (async (): Promise<unknown> => {
        try {
          await clearRecentPrs();
          return null;
        } catch (error) {
          return error;
        }
      })();
      await vi.runAllTimersAsync();
      expect(await clearing).toBeInstanceOf(Error);
      expect(store.get(`${SCOPE}-clear-pending`)).toBe('1');

      // A fresh process must not expose or merge onto the prior account's
      // entries while the durable fence is present.
      resetRecentPrsCacheForTests();
      await expect(getRecentPrs()).resolves.toEqual([]);
      await upsertRecentPr(makeRecent({ number: 2, title: 'Next account' }));
      expect(storedKvRecents()).toMatchObject([{ number: 1, title: 'Prior account' }]);

      kvMock.clearScope.mockImplementation(clearKvScope);
      await clearRecentPrs();
      expect(store.has(`${SCOPE}-clear-pending`)).toBe(false);

      await upsertRecentPr(makeRecent({ number: 2, title: 'Next account' }));
      await expect(getRecentPrs()).resolves.toMatchObject([{ number: 2, title: 'Next account' }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('falls back to a KV clear fence when the durable marker cannot be written', async () => {
    vi.useFakeTimers();
    try {
      kvStore.set(
        kvKey(SCOPE, ENTRY_KEY),
        JSON.stringify([makeRecent({ number: 1, title: 'Prior account' })])
      );
      kvMock.clearScope.mockRejectedValue(new Error('database locked'));
      vi.mocked(SecureStore.setItemAsync).mockRejectedValue(new Error('keychain locked'));
      setProtectedDataAvailable(false);

      const clearing = (async (): Promise<unknown> => {
        try {
          await clearRecentPrs();
          return null;
        } catch (error) {
          return error;
        }
      })();
      await vi.runAllTimersAsync();
      expect(await clearing).toBeInstanceOf(Error);
      expect(store.has(`${SCOPE}-clear-pending`)).toBe(false);
      expect(kvStore.get(kvKey(`${SCOPE}:clear-fence`, 'pending'))).toBe('1');

      setProtectedDataAvailable(true);
      vi.mocked(SecureStore.setItemAsync).mockImplementation(async (key, value) => {
        await Promise.resolve();
        store.set(key, value);
      });
      resetRecentPrsCacheForTests();
      await expect(getRecentPrs()).resolves.toEqual([]);
      expect(kvStore.get(kvKey(`${SCOPE}:clear-fence`, 'pending'))).toBe('1');

      kvMock.clearScope.mockImplementation(clearKvScope);
      await clearRecentPrs();
      expect(kvStore.get(kvKey(`${SCOPE}:clear-fence`, 'pending'))).toBeUndefined();
      await upsertRecentPr(makeRecent({ number: 2, title: 'Next account' }));
      await expect(getRecentPrs()).resolves.toMatchObject([{ number: 2, title: 'Next account' }]);
    } finally {
      setProtectedDataAvailable(true);
      vi.useRealTimers();
    }
  });

  it('lets listeners read the cleared list when a clear notifies', async () => {
    kvStore.set(kvKey(SCOPE, ENTRY_KEY), JSON.stringify([makeRecent({ number: 1, title: 'One' })]));
    const observed: Promise<RecentPr[] | undefined>[] = [];
    const unsubscribe = subscribeRecentPrsChanges(() => {
      observed.push(getRecentPrsForIndex());
    });
    try {
      await clearRecentPrs();
      expect(observed).toHaveLength(1);
      await expect(observed[0]).resolves.toEqual([]);
    } finally {
      unsubscribe();
    }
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
