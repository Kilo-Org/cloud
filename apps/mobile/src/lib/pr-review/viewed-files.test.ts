/* eslint-disable max-lines -- one owned suite pins sharding, legacy migration, cache invalidation, eviction, and concurrency fencing */
import * as SecureStore from 'expo-secure-store';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { setProtectedDataAvailable } from '@/lib/protected-data';

import {
  clearViewedFiles,
  getViewedFiles,
  resetViewedFilesCacheForTests,
  toggleViewedFile,
} from './viewed-files';

const store = new Map<string, string>();

async function readSecureStore(key: string): Promise<string | null> {
  await Promise.resolve();
  return store.get(key) ?? null;
}

async function writeSecureStore(key: string, value: string): Promise<void> {
  await Promise.resolve();
  store.set(key, value);
}

async function deleteSecureStore(key: string): Promise<void> {
  await Promise.resolve();
  store.delete(key);
}

vi.mock('expo-secure-store', () => ({
  getItemAsync: vi.fn(readSecureStore),
  setItemAsync: vi.fn(writeSecureStore),
  deleteItemAsync: vi.fn(deleteSecureStore),
}));

vi.mock('@/lib/storage-keys', () => ({
  ACTIVE_USER_ID_KEY: 'active-user-id',
  APP_UNLOCK_ENABLED_KEY: 'app-unlock-enabled',
  LIVE_ACTIVITY_KEY: 'live-activity-enabled',
  ORGANIZATION_STORAGE_KEY: 'organization',
  PR_REVIEW_VIEWED_KEY: 'pr-review-viewed',
}));

// One in-test encrypted-KV disk behind the lazy module boundary. The fake
// mirrors the real upsert/clear/eviction semantics so shard isolation, LRU
// eviction, and cache invalidation behave as they do on SQLCipher.
type KvRow = { scope: string; k: string; v: string; updatedAt: number };

const kvStore = new Map<string, KvRow>();
let nextUpdatedAt = 1;

function kvStorageKey(scope: string, k: string): string {
  return `${scope}\u0000${k}`;
}

async function readKvItem(scope: string, k: string): Promise<string | null> {
  await Promise.resolve();
  return kvStore.get(kvStorageKey(scope, k))?.v ?? null;
}

async function writeKvItem(scope: string, k: string, v: string): Promise<void> {
  await Promise.resolve();
  kvStore.set(kvStorageKey(scope, k), { scope, k, v, updatedAt: nextUpdatedAt });
  nextUpdatedAt += 1;
}

async function writeKvItems(
  scope: string,
  items: readonly { readonly k: string; readonly value: string }[]
): Promise<void> {
  await Promise.resolve();
  for (const item of items) {
    kvStore.set(kvStorageKey(scope, item.k), {
      scope,
      k: item.k,
      v: item.value,
      updatedAt: nextUpdatedAt,
    });
    nextUpdatedAt += 1;
  }
}

async function removeKvItem(scope: string, k: string): Promise<void> {
  await Promise.resolve();
  kvStore.delete(kvStorageKey(scope, k));
}

async function removeKvItems(scope: string, keys: readonly string[]): Promise<void> {
  await Promise.resolve();
  for (const key of keys) {
    kvStore.delete(kvStorageKey(scope, key));
  }
}

async function removeKvKeyPrefix(scope: string, prefix: string): Promise<void> {
  await Promise.resolve();
  for (const [storageKey, row] of kvStore) {
    if (row.scope === scope && row.k.startsWith(prefix)) {
      kvStore.delete(storageKey);
    }
  }
}

async function listKvKeysByPrefix(scope: string, prefix: string): Promise<string[]> {
  await Promise.resolve();
  return [...kvStore.values()]
    .filter(row => row.scope === scope && row.k.startsWith(prefix))
    .map(row => row.k)
    .sort();
}

async function clearKvScope(scope: string): Promise<void> {
  await Promise.resolve();
  for (const [storageKey, row] of kvStore) {
    if (row.scope === scope) {
      kvStore.delete(storageKey);
    }
  }
}

async function listKvEntries(scope: string): Promise<{ k: string; updatedAt: number }[]> {
  await Promise.resolve();
  return [...kvStore.values()]
    .filter(row => row.scope === scope)
    .sort((a, b) => a.updatedAt - b.updatedAt)
    .map(row => ({ k: row.k, updatedAt: row.updatedAt }));
}

function setKvShard(key: string, entry: { headSha: string; viewedPaths: string[] }): void {
  const scope = 'pr-review-viewed';
  kvStore.set(kvStorageKey(scope, key), {
    scope,
    k: key,
    v: JSON.stringify(entry),
    updatedAt: nextUpdatedAt,
  });
  nextUpdatedAt += 1;
}

function getKvShard(key: string): { headSha: string; viewedPaths: string[] } | undefined {
  const row = kvStore.get(kvStorageKey('pr-review-viewed', key));
  if (!row) {
    return undefined;
  }
  const parsed = JSON.parse(row.v) as { headSha: string; viewedPaths?: string[] };
  return { headSha: parsed.headSha, viewedPaths: parsed.viewedPaths ?? [] };
}

const SCOPE = 'pr-review-viewed';
const PATHS_SCOPE = `${SCOPE}:paths`;

function viewedPrefix(prKey: string): string {
  return `${prKey.length}:${prKey}:`;
}

function viewedRowKey(prKey: string, path: string): string {
  return `${viewedPrefix(prKey)}${path}`;
}

function viewedGeneratedRowKey(prKey: string, generation: string, path: string): string {
  return `${viewedPrefix(prKey)}\u0000${generation}:${path}`;
}

function expectCompactMetadata(prKey: string, headSha: string): void {
  const metadata = getKvMetadata(prKey);
  expect(metadata?.headSha).toBe(headSha);
  expect(Object.keys(metadata ?? {}).every(key => key === 'headSha' || key === 'generation')).toBe(
    true
  );
}

function setKvMetadata(prKey: string, headSha: string, updatedAt?: number): void {
  kvStore.set(kvStorageKey(SCOPE, prKey), {
    scope: SCOPE,
    k: prKey,
    v: JSON.stringify({ headSha }),
    updatedAt: updatedAt ?? nextUpdatedAt,
  });
  if (updatedAt === undefined) {
    nextUpdatedAt += 1;
  }
}

function setKvPaths(prKey: string, paths: readonly string[]): void {
  for (const path of paths) {
    kvStore.set(kvStorageKey(PATHS_SCOPE, viewedRowKey(prKey, path)), {
      scope: PATHS_SCOPE,
      k: viewedRowKey(prKey, path),
      v: '1',
      updatedAt: nextUpdatedAt,
    });
    nextUpdatedAt += 1;
  }
}

function getKvMetadata(prKey: string): Record<string, unknown> | undefined {
  const row = kvStore.get(kvStorageKey(SCOPE, prKey));
  return row ? (JSON.parse(row.v) as Record<string, unknown>) : undefined;
}

function getKvPaths(prKey: string): string[] {
  const prefix = viewedPrefix(prKey);
  return [...kvStore.values()]
    .filter(row => row.scope === PATHS_SCOPE && row.k.startsWith(prefix))
    .map(row => {
      const suffix = row.k.slice(prefix.length);
      if (!suffix.startsWith('\u0000')) {
        return suffix;
      }
      const rest = suffix.slice(1);
      return rest.slice(rest.indexOf(':') + 1);
    })
    .sort();
}

function kvScopeRows(scope: string): KvRow[] {
  return [...kvStore.values()].filter(row => row.scope === scope);
}

const kvMock = vi.hoisted(() => ({
  getItem: vi.fn<(scope: string, k: string) => Promise<string | null>>(() => Promise.resolve(null)),
  setItem: vi.fn<(scope: string, k: string, v: string) => Promise<void>>(() =>
    Promise.resolve(undefined)
  ),
  setItems: vi.fn<
    (
      scope: string,
      items: readonly { readonly k: string; readonly value: string }[]
    ) => Promise<void>
  >(() => Promise.resolve(undefined)),
  removeItem: vi.fn<(scope: string, k: string) => Promise<void>>(() => Promise.resolve(undefined)),
  removeItems: vi.fn<(scope: string, keys: readonly string[]) => Promise<void>>(() =>
    Promise.resolve(undefined)
  ),
  removeKeyPrefix: vi.fn<(scope: string, prefix: string) => Promise<void>>(() =>
    Promise.resolve(undefined)
  ),
  listKeysByPrefix: vi.fn<(scope: string, prefix: string) => Promise<string[]>>(() =>
    Promise.resolve([])
  ),
  clearScope: vi.fn<(scope: string) => Promise<void>>(() => Promise.resolve(undefined)),
  listEntries: vi.fn<(scope: string) => Promise<{ k: string; updatedAt: number }[]>>(() =>
    Promise.resolve([])
  ),
}));

vi.mock('@/lib/persist/encrypted-kv', () => kvMock);

beforeEach(() => {
  vi.resetAllMocks();
  store.clear();
  kvStore.clear();
  nextUpdatedAt = 1;
  resetViewedFilesCacheForTests();

  vi.mocked(SecureStore.getItemAsync).mockImplementation(readSecureStore);
  vi.mocked(SecureStore.setItemAsync).mockImplementation(writeSecureStore);
  vi.mocked(SecureStore.deleteItemAsync).mockImplementation(deleteSecureStore);
  kvMock.getItem.mockImplementation(readKvItem);
  kvMock.setItem.mockImplementation(writeKvItem);
  kvMock.setItems.mockImplementation(writeKvItems);
  kvMock.removeItem.mockImplementation(removeKvItem);
  kvMock.removeItems.mockImplementation(removeKvItems);
  kvMock.removeKeyPrefix.mockImplementation(removeKvKeyPrefix);
  kvMock.listKeysByPrefix.mockImplementation(listKvKeysByPrefix);
  kvMock.clearScope.mockImplementation(clearKvScope);
  kvMock.listEntries.mockImplementation(listKvEntries);
});

const OWNER = 'octocat';
const REPO = 'hello-world';
const NUMBER = 42;
const SHA1 = 'aaaaaaaaaaaaaaaa';
const SHA2 = 'bbbbbbbbbbbbbbbb';
const REF = { owner: OWNER, repo: REPO, number: NUMBER };

function setStored(map: object) {
  store.set('pr-review-viewed', JSON.stringify(map));
}

describe('viewed-files', () => {
  it('returns an empty list when nothing has been stored', async () => {
    await expect(getViewedFiles(REF, SHA1)).resolves.toEqual([]);
  });

  it('returns the stored viewed paths when headSha matches', async () => {
    setStored({ 'octocat/hello-world#42': { headSha: SHA1, viewedPaths: ['a.ts', 'b.ts'] } });
    await expect(getViewedFiles(REF, SHA1)).resolves.toEqual(['a.ts', 'b.ts']);
  });

  it('returns an empty list when headSha has changed (no leakage from previous SHA)', async () => {
    setStored({ 'octocat/hello-world#42': { headSha: SHA1, viewedPaths: ['a.ts'] } });
    await expect(getViewedFiles(REF, SHA2)).resolves.toEqual([]);
  });

  it('toggle adds a path when none was set for the current headSha', async () => {
    setStored({});
    await toggleViewedFile({ ...REF, headSha: SHA1, path: 'src/index.ts' });
    await expect(getViewedFiles(REF, SHA1)).resolves.toEqual(['src/index.ts']);
  });

  it('toggle removes a path when it is already viewed', async () => {
    setKvShard('octocat/hello-world#42', {
      headSha: SHA1,
      viewedPaths: ['src/index.ts', 'src/util.ts'],
    });
    await toggleViewedFile({ ...REF, headSha: SHA1, path: 'src/index.ts' });
    await expect(getViewedFiles(REF, SHA1)).resolves.toEqual(['src/util.ts']);
  });

  it('toggle resets viewedPaths when headSha changes', async () => {
    setKvShard('octocat/hello-world#42', {
      headSha: SHA1,
      viewedPaths: ['old.ts', 'stale.ts'],
    });
    await toggleViewedFile({ ...REF, headSha: SHA2, path: 'new.ts' });
    await expect(getViewedFiles(REF, SHA2)).resolves.toEqual(['new.ts']);
    // And the old SHA no longer leaks its viewed set.
    await expect(getViewedFiles(REF, SHA1)).resolves.toEqual([]);
  });

  it('writes each PR as an independent shard without rewriting other PRs', async () => {
    const other = { owner: OWNER, repo: 'other-repo', number: 7 };
    await toggleViewedFile({ ...REF, headSha: SHA1, path: 'src/a.ts' });
    kvMock.setItem.mockClear();
    kvMock.setItems.mockClear();

    await toggleViewedFile({ ...other, headSha: SHA1, path: 'src/b.ts' });

    const otherMetadata = getKvMetadata('octocat/other-repo#7');
    expect(otherMetadata?.headSha).toBe(SHA1);
    expect(typeof otherMetadata?.generation).toBe('string');
    expect(kvMock.setItem).toHaveBeenCalledWith(
      SCOPE,
      'octocat/other-repo#7',
      JSON.stringify(otherMetadata)
    );
    expectCompactMetadata('octocat/hello-world#42', SHA1);
    expect(getKvPaths('octocat/hello-world#42')).toEqual(['src/a.ts']);
    expect(SecureStore.setItemAsync).not.toHaveBeenCalled();
  });

  it('caps the durable scope at 20 PR shards, evicting the least-recently-touched', async () => {
    for (let index = 0; index < 20; index += 1) {
      const prKey = `octocat/repo-${index}#1`;
      setKvMetadata(prKey, SHA1);
      setKvPaths(prKey, [`kept-${index}.ts`]);
    }
    await toggleViewedFile({
      owner: 'octocat',
      repo: 'brand-new-repo',
      number: 1,
      headSha: SHA1,
      path: 'a.ts',
    });

    // The newest entry exists with its single viewed file.
    await expect(
      getViewedFiles({ owner: 'octocat', repo: 'brand-new-repo', number: 1 }, SHA1)
    ).resolves.toEqual(['a.ts']);
    // The oldest (repo-0) was evicted; its set is gone, not just emptied.
    await expect(
      getViewedFiles({ owner: 'octocat', repo: 'repo-0', number: 1 }, SHA1)
    ).resolves.toEqual([]);
    // The most-recently-touched original survives WITH its own set — an
    // empty-seed eviction would make this assertion pass vacuously.
    await expect(
      getViewedFiles({ owner: 'octocat', repo: 'repo-19', number: 1 }, SHA1)
    ).resolves.toEqual(['kept-19.ts']);
    // The durable metadata scope holds exactly the cap: 20 entries after the
    // 21st toggle, not 19 survivors plus the newcomer.
    expect(kvScopeRows(SCOPE)).toHaveLength(20);
    expect(getKvMetadata('octocat/repo-0#1')).toBeUndefined();
    expect(getKvPaths('octocat/repo-0#1')).toEqual([]);
    expect(getKvMetadata('octocat/repo-19#1')).toEqual({ headSha: SHA1 });
    expect(getKvPaths('octocat/repo-19#1')).toEqual(['kept-19.ts']);
    expect(getKvPaths('octocat/brand-new-repo#1')).toEqual(['a.ts']);
  });

  it('treats corrupt stored data as an empty map', async () => {
    store.set('pr-review-viewed', '{not json');
    await expect(getViewedFiles(REF, SHA1)).resolves.toEqual([]);
  });

  it('drops structurally invalid entries (non-string headSha / non-array viewedPaths)', async () => {
    setStored({
      'octocat/hello-world#42': { headSha: SHA1, viewedPaths: ['keep.ts'] },
      'octocat/bad-sha#1': { headSha: 123, viewedPaths: ['x'] },
      'octocat/bad-paths#2': { headSha: SHA1, viewedPaths: null },
      'octocat/bad-nested#3': { headSha: SHA1, viewedPaths: ['ok', 5] },
    });
    // The valid entry is preserved.
    await expect(getViewedFiles(REF, SHA1)).resolves.toEqual(['keep.ts']);
    // The malformed entries are discarded, not returned as non-arrays.
    await expect(
      getViewedFiles({ owner: 'octocat', repo: 'bad-paths', number: 2 }, SHA1)
    ).resolves.toEqual([]);
    // And toggling on top of malformed data does not throw.
    await expect(
      toggleViewedFile({
        owner: 'octocat',
        repo: 'bad-nested',
        number: 3,
        headSha: SHA1,
        path: 'z.ts',
      })
    ).resolves.toBeUndefined();
  });

  it('lazily migrates the legacy SecureStore map into shards and deletes the legacy key', async () => {
    setStored({
      'octocat/hello-world#42': { headSha: SHA1, viewedPaths: ['a.ts'] },
      'octocat/other-repo#7': { headSha: SHA1, viewedPaths: ['b.ts'] },
    });

    await expect(getViewedFiles(REF, SHA1)).resolves.toEqual(['a.ts']);

    expectCompactMetadata('octocat/hello-world#42', SHA1);
    expect(getKvPaths('octocat/hello-world#42')).toEqual(['a.ts']);
    expectCompactMetadata('octocat/other-repo#7', SHA1);
    expect(getKvPaths('octocat/other-repo#7')).toEqual(['b.ts']);
    expect(store.has('pr-review-viewed')).toBe(false);
  });

  it('keeps the legacy map when a migration shard write fails, then retries', async () => {
    setStored({ 'octocat/hello-world#42': { headSha: SHA1, viewedPaths: ['a.ts'] } });
    kvMock.setItem.mockRejectedValueOnce(new Error('disk full'));

    await expect(getViewedFiles(REF, SHA1)).resolves.toEqual([]);
    expect(store.has('pr-review-viewed')).toBe(true);
    expect(getKvMetadata('octocat/hello-world#42')).toBeUndefined();

    // A failed migration is not memoized: the next read retries and succeeds.
    await expect(getViewedFiles(REF, SHA1)).resolves.toEqual(['a.ts']);
    expect(store.has('pr-review-viewed')).toBe(false);
    expectCompactMetadata('octocat/hello-world#42', SHA1);
    expect(getKvPaths('octocat/hello-world#42')).toEqual(['a.ts']);
  });

  it('clearViewedFiles clears the encrypted-KV scope and the legacy key', async () => {
    store.set('pr-review-viewed', 'placeholder');
    setKvShard('octocat/hello-world#42', { headSha: SHA1, viewedPaths: ['a.ts'] });

    await clearViewedFiles();

    expect(kvMock.clearScope).toHaveBeenCalledWith(SCOPE);
    expect(kvMock.clearScope).toHaveBeenCalledWith(PATHS_SCOPE);
    expect(kvStore.size).toBe(0);
    expect(store.has('pr-review-viewed')).toBe(false);
  });

  it('persists the clear fence before deletion so a restart mid-clear stays blocked', async () => {
    setKvShard('octocat/hello-world#42', { headSha: SHA1, viewedPaths: ['a.ts'] });
    const deleteEntered = Promise.withResolvers<undefined>();
    const releaseDelete = Promise.withResolvers<undefined>();
    kvMock.clearScope.mockImplementationOnce(async scope => {
      deleteEntered.resolve(undefined);
      await releaseDelete.promise;
      await clearKvScope(scope);
    });

    const clearing = clearViewedFiles();
    try {
      await deleteEntered.promise;
      expect(store.get('pr-review-viewed-clear-pending')).toBe('1');

      // Simulate a relaunch while deletion is still in flight and before any
      // failure handler has run.
      vi.resetModules();
      const fresh = await import('./viewed-files');
      await expect(fresh.getViewedFiles(REF, SHA1)).resolves.toEqual([]);
      await fresh.toggleViewedFile({ ...REF, headSha: SHA1, path: 'b.ts' });
      expect(getKvShard('octocat/hello-world#42')).toEqual({
        headSha: SHA1,
        viewedPaths: ['a.ts'],
      });
    } finally {
      releaseDelete.resolve(undefined);
      await clearing;
    }
    expect(store.has('pr-review-viewed-clear-pending')).toBe(false);
  });

  it('drops a toggle that was still in flight when the account boundary cleared the set', async () => {
    setKvShard('octocat/hello-world#42', { headSha: SHA1, viewedPaths: ['a.ts'] });
    const writing = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    kvMock.setItem.mockImplementationOnce(async (scope, k, v) => {
      writing.resolve(undefined);
      await release.promise;
      kvStore.set(kvStorageKey(scope, k), { scope, k, v, updatedAt: nextUpdatedAt });
      nextUpdatedAt += 1;
    });

    const toggling = toggleViewedFile({ ...REF, headSha: SHA1, path: 'b.ts' });
    await writing.promise;
    release.resolve(undefined);
    await Promise.all([toggling, clearViewedFiles()]);

    await expect(getViewedFiles(REF, SHA1)).resolves.toEqual([]);
    expect(store.has('pr-review-viewed')).toBe(false);
    expect(kvStore.size).toBe(0);
  });

  it('retries a delete the keychain refused', async () => {
    vi.useFakeTimers();
    try {
      store.set('pr-review-viewed', 'placeholder');
      vi.mocked(SecureStore.deleteItemAsync).mockRejectedValueOnce(new Error('keychain locked'));

      await Promise.all([clearViewedFiles(), vi.runAllTimersAsync()]);

      expect(store.has('pr-review-viewed')).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('leaves the stored legacy viewed set intact when the read for a toggle fails', async () => {
    setStored({ 'octocat/hello-world#42': { headSha: SHA1, viewedPaths: ['a.ts'] } });

    vi.mocked(SecureStore.getItemAsync).mockRejectedValueOnce(new Error('keychain locked'));
    // The toggle stays total and aborts: persisting a map derived from the
    // unreadable record would have wiped the stored set.
    await expect(
      toggleViewedFile({ ...REF, headSha: SHA1, path: 'b.ts' })
    ).resolves.toBeUndefined();

    expect(JSON.parse(store.get('pr-review-viewed') ?? '{}')).toEqual({
      'octocat/hello-world#42': { headSha: SHA1, viewedPaths: ['a.ts'] },
    });
  });

  it('leaves the stored shard intact when the KV read for a toggle fails', async () => {
    setKvShard('octocat/hello-world#42', { headSha: SHA1, viewedPaths: ['a.ts'] });
    let failed = false;
    kvMock.getItem.mockImplementation((scope, k) => {
      if (!failed && scope === SCOPE) {
        failed = true;
        return Promise.reject(new Error('database locked'));
      }
      return readKvItem(scope, k);
    });

    await expect(
      toggleViewedFile({ ...REF, headSha: SHA1, path: 'b.ts' })
    ).resolves.toBeUndefined();

    expect(getKvShard('octocat/hello-world#42')).toEqual({
      headSha: SHA1,
      viewedPaths: ['a.ts'],
    });
  });

  it('retries a failed read on the next toggle instead of caching an empty set', async () => {
    setStored({ 'octocat/hello-world#42': { headSha: SHA1, viewedPaths: ['a.ts'] } });

    vi.mocked(SecureStore.getItemAsync).mockRejectedValueOnce(new Error('keychain locked'));
    await toggleViewedFile({ ...REF, headSha: SHA1, path: 'b.ts' });

    // The failed read left the cache empty, so the next toggle re-reads and
    // builds on the stored set rather than on an empty one.
    await toggleViewedFile({ ...REF, headSha: SHA1, path: 'b.ts' });
    await expect(getViewedFiles(REF, SHA1)).resolves.toEqual(['a.ts', 'b.ts']);
  });

  it('caches a shard so a second read after a toggle does not re-read the KV store', async () => {
    setStored({});
    await toggleViewedFile({ ...REF, headSha: SHA1, path: 'src/index.ts' });

    const getItemMock = kvMock.getItem;
    const callsBefore = getItemMock.mock.calls.length;

    await expect(getViewedFiles(REF, SHA1)).resolves.toEqual(['src/index.ts']);
    expect(getItemMock.mock.calls.length).toBe(callsBefore);
  });

  it('re-reads a shard after the cache TTL expires', async () => {
    vi.useFakeTimers();
    try {
      setKvShard('octocat/hello-world#42', { headSha: SHA1, viewedPaths: ['a.ts'] });
      await expect(getViewedFiles(REF, SHA1)).resolves.toEqual(['a.ts']);

      // Another writer (e.g. a second process) updates the durable shard.
      setKvShard('octocat/hello-world#42', { headSha: SHA1, viewedPaths: ['a.ts', 'b.ts'] });
      vi.advanceTimersByTime(120_000);

      await expect(getViewedFiles(REF, SHA1)).resolves.toEqual(['a.ts', 'b.ts']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('clearViewedFiles makes subsequent reads return empty without the prior paths', async () => {
    setKvShard('octocat/hello-world#42', { headSha: SHA1, viewedPaths: ['a.ts'] });
    await expect(getViewedFiles(REF, SHA1)).resolves.toEqual(['a.ts']);

    await clearViewedFiles();

    const getItemMock = kvMock.getItem;
    const callsBefore = getItemMock.mock.calls.length;
    await expect(getViewedFiles(REF, SHA1)).resolves.toEqual([]);
    expect(store.has('pr-review-viewed')).toBe(false);
    // The clear dropped the cached shard, so this read goes back to the
    // store and finds the deleted key instead of serving the old cache.
    expect(getItemMock.mock.calls.length).toBe(callsBefore + 1);
  });

  describe('provider refs', () => {
    const GITLAB_A = {
      platform: 'gitlab' as const,
      projectPath: 'group/app',
      mrIid: 7,
      instanceHint: 'https://gitlab.example.com',
    };
    const GITLAB_B = {
      platform: 'gitlab' as const,
      projectPath: 'group/app',
      mrIid: 7,
      instanceHint: 'https://gitlab.com',
    };

    it('keeps a github ProviderPrRef byte-identical to the legacy triple (migration)', async () => {
      setStored({ 'octocat/hello-world#42': { headSha: SHA1, viewedPaths: ['a.ts'] } });
      await expect(
        getViewedFiles(
          { platform: 'github', owner: 'octocat', repo: 'hello-world', number: 42 },
          SHA1
        )
      ).resolves.toEqual(['a.ts']);

      await toggleViewedFile({
        platform: 'github',
        owner: 'octocat',
        repo: 'hello-world',
        number: 42,
        headSha: SHA1,
        path: 'b.ts',
      });
      // The write landed on the SAME legacy key, not a suffixed one.
      expect(kvScopeRows(SCOPE).map(row => row.k)).toEqual(['octocat/hello-world#42']);
      expectCompactMetadata('octocat/hello-world#42', SHA1);
      expect(getKvPaths('octocat/hello-world#42')).toEqual(['a.ts', 'b.ts']);
    });

    it('separates one GitLab project on two instances', async () => {
      await toggleViewedFile({ ...GITLAB_A, headSha: SHA1, path: 'a.ts' });
      await expect(getViewedFiles(GITLAB_A, SHA1)).resolves.toEqual(['a.ts']);
      await expect(getViewedFiles(GITLAB_B, SHA1)).resolves.toEqual([]);
    });

    it('separates a GitLab MR from a same-triple GitHub PR', async () => {
      await toggleViewedFile({ ...GITLAB_A, headSha: SHA1, path: 'a.ts' });
      await expect(
        getViewedFiles({ owner: 'group', repo: 'app', number: 7 }, SHA1)
      ).resolves.toEqual([]);
    });

    it('separates same-numbered Bitbucket PRs across workspaces', async () => {
      const one = { platform: 'bitbucket' as const, workspace: 'acme', repoSlug: 'app', prId: 7 };
      const other = {
        platform: 'bitbucket' as const,
        workspace: 'other',
        repoSlug: 'app',
        prId: 7,
      };
      await toggleViewedFile({ ...one, headSha: SHA1, path: 'a.ts' });
      await expect(getViewedFiles(one, SHA1)).resolves.toEqual(['a.ts']);
      await expect(getViewedFiles(other, SHA1)).resolves.toEqual([]);
    });
  });

  it('a concurrent read during clear never returns the prior paths', async () => {
    setKvShard('octocat/hello-world#42', { headSha: SHA1, viewedPaths: ['a.ts'] });
    await expect(getViewedFiles(REF, SHA1)).resolves.toEqual(['a.ts']);

    let releaseDelete: () => void = undefined as unknown as () => void;
    const deleteGate = new Promise<void>(resolve => {
      releaseDelete = resolve;
    });
    vi.mocked(SecureStore.deleteItemAsync).mockImplementationOnce(async () => {
      await deleteGate;
      store.delete('pr-review-viewed');
    });

    const clearPromise = clearViewedFiles();
    await expect(getViewedFiles(REF, SHA1)).resolves.toEqual([]);

    releaseDelete();
    await clearPromise;
    await expect(getViewedFiles(REF, SHA1)).resolves.toEqual([]);
  });

  it('a late first read does not overwrite a write', async () => {
    // Gate the first legacy read so it finishes after the write, while
    // delegating marker-key lookups to the store implementation.
    const readEntered = Promise.withResolvers<undefined>();
    const releaseRead = Promise.withResolvers<string | null>();
    let gated = false;
    vi.mocked(SecureStore.getItemAsync).mockImplementation(key => {
      if (!gated && key === 'pr-review-viewed') {
        gated = true;
        readEntered.resolve(undefined);
        return releaseRead.promise;
      }
      return readSecureStore(key);
    });

    // Start a first read while the cache and migration state are empty.
    const firstRead = getViewedFiles(REF, SHA1);
    await readEntered.promise;

    // Write before the first read resolves.
    await toggleViewedFile({ ...REF, headSha: SHA1, path: 'src/index.ts' });

    // Release the stale first read (the store was empty when it started).
    releaseRead.resolve(null);
    await expect(firstRead).resolves.toEqual(['src/index.ts']);

    // The write must not be overwritten by the late read.
    await expect(getViewedFiles(REF, SHA1)).resolves.toEqual(['src/index.ts']);
  });

  it('a late first read does not fill the cache after a clear', async () => {
    setStored({ 'octocat/hello-world#42': { headSha: SHA1, viewedPaths: ['a.ts'] } });

    // Gate the first legacy read so it finishes after the clear, while
    // delegating marker-key lookups to the store implementation.
    const readEntered = Promise.withResolvers<undefined>();
    const releaseRead = Promise.withResolvers<string | null>();
    let gated = false;
    vi.mocked(SecureStore.getItemAsync).mockImplementation(key => {
      if (!gated && key === 'pr-review-viewed') {
        gated = true;
        readEntered.resolve(undefined);
        return releaseRead.promise;
      }
      return readSecureStore(key);
    });

    // Start a first read while the cache is empty but the store has content.
    const firstRead = getViewedFiles(REF, SHA1);
    await readEntered.promise;

    // Sign-out clears the store and the cache.
    await clearViewedFiles();

    // Release the stale read with the pre-clear content.
    releaseRead.resolve(
      JSON.stringify({ 'octocat/hello-world#42': { headSha: SHA1, viewedPaths: ['a.ts'] } })
    );
    await expect(firstRead).resolves.toEqual([]);
    expect(kvStore.size).toBe(0);

    // The fence published an empty cache; the next read must not return
    // the prior paths.
    await expect(getViewedFiles(REF, SHA1)).resolves.toEqual([]);
  });

  it('keeps a cold-cache read of one PR when another PR toggles while it is in flight', async () => {
    const other = { owner: OWNER, repo: 'other-repo', number: 7 };
    await toggleViewedFile({ ...other, headSha: SHA1, path: 'src/b.ts' });
    setKvShard('octocat/hello-world#42', { headSha: SHA1, viewedPaths: ['a.ts'] });

    const readEntered = Promise.withResolvers<undefined>();
    const releaseRead = Promise.withResolvers<undefined>();
    const originalGetItem = readKvItem;
    let gated = false;
    kvMock.getItem.mockImplementation(async (scope, k) => {
      const value = await originalGetItem(scope, k);
      if (!gated && scope === SCOPE && k === 'octocat/hello-world#42') {
        gated = true;
        readEntered.resolve(undefined);
        await releaseRead.promise;
      }
      return value;
    });

    const reading = getViewedFiles(REF, SHA1);
    await readEntered.promise;
    await toggleViewedFile({ ...other, headSha: SHA1, path: 'src/c.ts' });
    releaseRead.resolve(undefined);

    await expect(reading).resolves.toEqual(['a.ts']);
    expect(getKvShard('octocat/hello-world#42')).toEqual({
      headSha: SHA1,
      viewedPaths: ['a.ts'],
    });
  });

  it('keeps a cold-cache read of a PR when an evicting toggle of that PR lands during it', async () => {
    for (let index = 0; index < 20; index += 1) {
      setKvShard(`octocat/repo-${index}#1`, {
        headSha: SHA1,
        viewedPaths: [`kept-${index}.ts`],
      });
    }
    // Warm migration state with an unrelated read.
    await getViewedFiles({ owner: 'octocat', repo: 'repo-0', number: 1 }, SHA1);

    const readEntered = Promise.withResolvers<undefined>();
    const releaseRead = Promise.withResolvers<undefined>();
    const originalGetItem = readKvItem;
    let gated = false;
    kvMock.getItem.mockImplementation(async (scope, k) => {
      const value = await originalGetItem(scope, k);
      if (!gated && scope === SCOPE && k === 'octocat/hello-world#42') {
        gated = true;
        readEntered.resolve(undefined);
        await releaseRead.promise;
      }
      return value;
    });

    const reading = getViewedFiles(REF, SHA1);
    await readEntered.promise;
    await toggleViewedFile({ ...REF, headSha: SHA1, path: 'a.ts' });
    releaseRead.resolve(undefined);

    await expect(reading).resolves.toEqual(['a.ts']);
    expectCompactMetadata('octocat/hello-world#42', SHA1);
    expect(getKvPaths('octocat/hello-world#42')).toEqual(['a.ts']);
    // The toggle added a 21st PR, so the oldest shard was evicted.
    expect(getKvMetadata('octocat/repo-0#1')).toBeUndefined();
  });

  it('drops a toggle queued ahead of a clear so it cannot repopulate the cache', async () => {
    setKvShard('octocat/hello-world#42', { headSha: SHA1, viewedPaths: ['a.ts'] });
    await expect(getViewedFiles(REF, SHA1)).resolves.toEqual(['a.ts']);

    const writeEntered = Promise.withResolvers<undefined>();
    const releaseWrite = Promise.withResolvers<undefined>();
    const originalSetItem = writeKvItem;
    let gated = false;
    kvMock.setItem.mockImplementation(async (scope, k, v) => {
      if (!gated) {
        gated = true;
        writeEntered.resolve(undefined);
        await releaseWrite.promise;
      }
      await originalSetItem(scope, k, v);
    });

    const inFlight = toggleViewedFile({ ...REF, headSha: SHA1, path: 'b.ts' });
    await writeEntered.promise;
    const queued = toggleViewedFile({ ...REF, headSha: SHA1, path: 'c.ts' });
    const clearing = clearViewedFiles();
    releaseWrite.resolve(undefined);
    await Promise.all([inFlight, queued, clearing]);

    await expect(getViewedFiles(REF, SHA1)).resolves.toEqual([]);
    expect(getKvShard('octocat/hello-world#42')).toBeUndefined();

    // The next account's toggle starts from a clean slate, not the dropped
    // queued write.
    await toggleViewedFile({ ...REF, headSha: SHA1, path: 'next.ts' });
    await expect(getViewedFiles(REF, SHA1)).resolves.toEqual(['next.ts']);
  });

  it('retries a refused clearScope and clears once it lands', async () => {
    vi.useFakeTimers();
    try {
      setKvShard('octocat/hello-world#42', { headSha: SHA1, viewedPaths: ['a.ts'] });
      kvMock.clearScope.mockRejectedValueOnce(new Error('database locked'));

      await Promise.all([clearViewedFiles(), vi.runAllTimersAsync()]);

      expect(kvMock.clearScope).toHaveBeenCalledTimes(3);
      expect(kvMock.clearScope).toHaveBeenCalledWith(SCOPE);
      expect(kvMock.clearScope).toHaveBeenCalledWith(PATHS_SCOPE);
      expect(getKvShard('octocat/hello-world#42')).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejects when clearScope keeps failing so the clear cannot be silently lost', async () => {
    vi.useFakeTimers();
    try {
      setKvShard('octocat/hello-world#42', { headSha: SHA1, viewedPaths: ['a.ts'] });
      kvMock.clearScope.mockRejectedValue(new Error('database locked'));

      const [outcome] = await Promise.all([
        clearViewedFiles().then(
          () => null,
          (error: unknown) => error
        ),
        vi.runAllTimersAsync(),
      ]);

      expect(outcome).toBeInstanceOf(Error);
      expect(kvMock.clearScope).toHaveBeenCalledTimes(4);
      expect(getKvShard('octocat/hello-world#42')).toEqual({
        headSha: SHA1,
        viewedPaths: ['a.ts'],
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('never replays a legacy map over newer shards after a refused legacy delete', async () => {
    vi.useFakeTimers();
    try {
      setStored({ 'octocat/hello-world#42': { headSha: SHA1, viewedPaths: ['old.ts'] } });
      vi.mocked(SecureStore.deleteItemAsync).mockRejectedValue(new Error('keychain locked'));

      const [readResult] = await Promise.all([getViewedFiles(REF, SHA1), vi.runAllTimersAsync()]);
      expect(readResult).toEqual(['old.ts']);
      expect(store.has('pr-review-viewed')).toBe(true);
      expectCompactMetadata('octocat/hello-world#42', SHA1);
      expect(getKvPaths('octocat/hello-world#42')).toEqual(['old.ts']);

      await toggleViewedFile({ ...REF, headSha: SHA2, path: 'new.ts' });
      expectCompactMetadata('octocat/hello-world#42', SHA2);
      expect(getKvPaths('octocat/hello-world#42')).toEqual(['new.ts']);

      // Simulate the next launch with the stale legacy blob still present.
      resetViewedFilesCacheForTests();
      await expect(getViewedFiles(REF, SHA2)).resolves.toEqual(['new.ts']);
      expectCompactMetadata('octocat/hello-world#42', SHA2);
      expect(getKvPaths('octocat/hello-world#42')).toEqual(['new.ts']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('stays fail-closed after a clear fails until a later clear lands', async () => {
    vi.useFakeTimers();
    try {
      setKvShard('octocat/hello-world#42', { headSha: SHA1, viewedPaths: ['a.ts'] });
      const clearScopeImpl = clearKvScope;
      kvMock.clearScope.mockRejectedValue(new Error('database locked'));

      const [outcome] = await Promise.all([
        clearViewedFiles().then(
          () => null,
          (error: unknown) => error
        ),
        vi.runAllTimersAsync(),
      ]);
      expect(outcome).toBeInstanceOf(Error);
      expect(getKvShard('octocat/hello-world#42')).toEqual({
        headSha: SHA1,
        viewedPaths: ['a.ts'],
      });

      // The surviving shard must not be served or merged onto until a clear
      // actually lands.
      await expect(getViewedFiles(REF, SHA1)).resolves.toEqual([]);
      await toggleViewedFile({ ...REF, headSha: SHA1, path: 'b.ts' });
      expect(getKvShard('octocat/hello-world#42')).toEqual({
        headSha: SHA1,
        viewedPaths: ['a.ts'],
      });

      // The durable marker keeps a fresh process fail-closed too.
      resetViewedFilesCacheForTests();
      await expect(getViewedFiles(REF, SHA1)).resolves.toEqual([]);

      // A later clear that succeeds releases the fence and clears the marker.
      kvMock.clearScope.mockImplementation(clearScopeImpl);
      await clearViewedFiles();
      await expect(getViewedFiles(REF, SHA1)).resolves.toEqual([]);
      await toggleViewedFile({ ...REF, headSha: SHA1, path: 'next.ts' });
      await expect(getViewedFiles(REF, SHA1)).resolves.toEqual(['next.ts']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not replay a surviving legacy map after a failed clear on relaunch', async () => {
    vi.useFakeTimers();
    try {
      setStored({ 'octocat/hello-world#42': { headSha: SHA1, viewedPaths: ['old.ts'] } });
      vi.mocked(SecureStore.deleteItemAsync).mockRejectedValue(new Error('keychain locked'));

      const [outcome] = await Promise.all([
        clearViewedFiles().then(
          () => null,
          (error: unknown) => error
        ),
        vi.runAllTimersAsync(),
      ]);
      expect(outcome).toBeInstanceOf(Error);
      expect(store.has('pr-review-viewed')).toBe(true);

      resetViewedFilesCacheForTests();
      await expect(getViewedFiles(REF, SHA1)).resolves.toEqual([]);
      expect(getKvShard('octocat/hello-world#42')).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('fails closed when a refused legacy delete cannot record its consumed marker', async () => {
    vi.useFakeTimers();
    try {
      setStored({ 'octocat/hello-world#42': { headSha: SHA1, viewedPaths: ['old.ts'] } });
      const setItemImpl = writeKvItem;
      kvMock.setItem.mockImplementation((scope, k, v) => {
        if (scope === 'pr-review-viewed:legacy-migration') {
          throw new Error('marker unavailable');
        }
        return setItemImpl(scope, k, v);
      });
      vi.mocked(SecureStore.deleteItemAsync).mockRejectedValue(new Error('keychain locked'));
      vi.mocked(SecureStore.setItemAsync).mockRejectedValue(new Error('keychain locked'));

      const [result] = await Promise.all([getViewedFiles(REF, SHA1), vi.runAllTimersAsync()]);
      expect(result).toEqual([]);
      expect(store.has('pr-review-viewed')).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('fences surviving shards through the KV fence when the durable marker fails', async () => {
    vi.useFakeTimers();
    try {
      const clearScopeImpl = clearKvScope;
      setKvShard('octocat/hello-world#42', { headSha: SHA1, viewedPaths: ['a.ts'] });
      kvMock.clearScope.mockRejectedValue(new Error('database locked'));
      // The device is locked, so both durable SecureStore markers refuse the
      // write without retrying past the protected-data guard.
      vi.mocked(SecureStore.setItemAsync).mockRejectedValue(new Error('keychain locked'));
      setProtectedDataAvailable(false);

      const [outcome] = await Promise.all([
        clearViewedFiles().then(
          () => null,
          (error: unknown) => error
        ),
        vi.runAllTimersAsync(),
      ]);
      expect(outcome).toBeInstanceOf(Error);
      expect(getKvShard('octocat/hello-world#42')).toEqual({
        headSha: SHA1,
        viewedPaths: ['a.ts'],
      });
      expect(store.has('pr-review-viewed-clear-pending')).toBe(false);
      expect(kvStore.get(kvStorageKey('pr-review-viewed:clear-fence', 'pending'))).toBeDefined();

      // A fresh process with a readable SecureStore but no durable marker still
      // consults the KV fence and blocks the surviving shard.
      setProtectedDataAvailable(true);
      resetViewedFilesCacheForTests();
      await expect(getViewedFiles(REF, SHA1)).resolves.toEqual([]);

      // A clear that lands releases the fence and removes the KV marker.
      kvMock.clearScope.mockImplementation(clearScopeImpl);
      vi.mocked(SecureStore.setItemAsync).mockImplementation(writeSecureStore);
      await clearViewedFiles();
      expect(kvStore.get(kvStorageKey('pr-review-viewed:clear-fence', 'pending'))).toBeUndefined();
      await toggleViewedFile({ ...REF, headSha: SHA1, path: 'next.ts' });
      await expect(getViewedFiles(REF, SHA1)).resolves.toEqual(['next.ts']);
    } finally {
      setProtectedDataAvailable(true);
      vi.useRealTimers();
    }
  });

  it('reconciles a stale clear fence after a refused marker delete', async () => {
    vi.useFakeTimers();
    try {
      setKvShard('octocat/hello-world#42', { headSha: SHA1, viewedPaths: ['a.ts'] });
      // A pending-clear fence is already installed from an earlier failed
      // clear; this clear removes the data but the keychain refuses to remove
      // the marker.
      store.set('pr-review-viewed-clear-pending', '1');
      vi.mocked(SecureStore.deleteItemAsync).mockImplementation(key => {
        if (key === 'pr-review-viewed-clear-pending') {
          return Promise.reject(new Error('keychain locked'));
        }
        return deleteSecureStore(key);
      });

      await Promise.all([clearViewedFiles(), vi.runAllTimersAsync()]);
      expect(getKvShard('octocat/hello-world#42')).toBeUndefined();
      expect(store.has('pr-review-viewed-clear-pending')).toBe(true);

      // The fence survived, so writes must stay blocked until it is removed:
      // writing under it would make the next launch read the new shard while
      // reconciling the stale fence. A locked keychain makes the fence
      // reconciliation fail closed without spending retry timers.
      setProtectedDataAvailable(false);
      await toggleViewedFile({ ...REF, headSha: SHA1, path: 'blocked.ts' });
      expect(getKvShard('octocat/hello-world#42')).toBeUndefined();
      await expect(getViewedFiles(REF, SHA1)).resolves.toEqual([]);
      expect(store.has('pr-review-viewed-clear-pending')).toBe(true);
      setProtectedDataAvailable(true);

      // On relaunch the marker is present, but the cleared scope proves the
      // clear landed, so the stale fence is removed instead of blocking reads
      // and toggles forever.
      vi.mocked(SecureStore.deleteItemAsync).mockImplementation(deleteSecureStore);
      resetViewedFilesCacheForTests();
      await expect(getViewedFiles(REF, SHA1)).resolves.toEqual([]);
      expect(store.has('pr-review-viewed-clear-pending')).toBe(false);

      await toggleViewedFile({ ...REF, headSha: SHA1, path: 'next.ts' });
      await expect(getViewedFiles(REF, SHA1)).resolves.toEqual(['next.ts']);
    } finally {
      setProtectedDataAvailable(true);
      vi.useRealTimers();
    }
  });

  it('retries a transient fence reconciliation failure instead of latching blocked', async () => {
    store.set('pr-review-viewed-clear-pending', '1');
    kvMock.listEntries
      .mockRejectedValueOnce(new Error('database busy'))
      .mockRejectedValueOnce(new Error('database busy'));

    await expect(getViewedFiles(REF, SHA1)).resolves.toEqual([]);
    expect(store.has('pr-review-viewed-clear-pending')).toBe(true);
    await toggleViewedFile({ ...REF, headSha: SHA1, path: 'blocked.ts' });
    expect(getKvShard('octocat/hello-world#42')).toBeUndefined();
    expect(store.has('pr-review-viewed-clear-pending')).toBe(true);

    // The read errors were transient: the next call proves the scope is
    // empty, removes the fence, and resumes reads and toggles.
    await expect(getViewedFiles(REF, SHA1)).resolves.toEqual([]);
    expect(store.has('pr-review-viewed-clear-pending')).toBe(false);
    await toggleViewedFile({ ...REF, headSha: SHA1, path: 'next.ts' });
    await expect(getViewedFiles(REF, SHA1)).resolves.toEqual(['next.ts']);
  });

  it('keeps a newer failed clear fence when a stale reconciliation removal is in flight', async () => {
    vi.useFakeTimers();
    try {
      store.set('pr-review-viewed-clear-pending', '1');
      const clearScopeEntered = Promise.withResolvers<undefined>();
      kvMock.clearScope.mockImplementation(scope => {
        if (scope === SCOPE) {
          clearScopeEntered.resolve(undefined);
          return Promise.reject(new Error('database locked'));
        }
        return clearKvScope(scope);
      });
      const deleteEntered = Promise.withResolvers<undefined>();
      const releaseDelete = Promise.withResolvers<undefined>();
      vi.mocked(SecureStore.deleteItemAsync).mockImplementation(async key => {
        if (key === 'pr-review-viewed-clear-pending') {
          deleteEntered.resolve(undefined);
          await releaseDelete.promise;
        }
        store.delete(key);
      });

      // A read starts stale-fence reconciliation and pauses while deleting the
      // old fence.
      const reading = getViewedFiles(REF, SHA1);
      await deleteEntered.promise;

      // A new account-boundary clear starts while that removal is in flight;
      // its scope clear fails, so it must install a fresh fence that the stale
      // removal must not delete.
      const clearing = (async (): Promise<unknown> => {
        try {
          await clearViewedFiles();
          return null;
        } catch (error) {
          return error;
        }
      })();
      releaseDelete.resolve(undefined);
      await clearScopeEntered.promise;
      await vi.runAllTimersAsync();

      const outcome = await clearing;
      await reading;

      expect(outcome).toBeInstanceOf(Error);
      expect(store.has('pr-review-viewed-clear-pending')).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not latch blocked when a toggle reconciles a stale fence during a concurrent read', async () => {
    store.set('pr-review-viewed-clear-pending', '1');
    const listEntered = Promise.withResolvers<undefined>();
    const releaseList = Promise.withResolvers<undefined>();
    let gated = false;
    kvMock.listEntries.mockImplementation(async scope => {
      if (!gated) {
        gated = true;
        listEntered.resolve(undefined);
        await releaseList.promise;
      }
      return listKvEntries(scope);
    });

    // The read starts stale-fence reconciliation and pauses while inspecting
    // the shard scope.
    const reading = getViewedFiles(REF, SHA1);
    await listEntered.promise;

    // A toggle arrives while that reconciliation is still in flight. It must
    // share the in-flight check instead of clearing the fence and publishing
    // a shard that the stale read would then mistake for surviving data.
    let togglingSettled = false;
    const toggling = (async () => {
      await toggleViewedFile({ ...REF, headSha: SHA1, path: 'a.ts' });
      togglingSettled = true;
    })();
    await new Promise<void>(resolve => {
      setTimeout(() => {
        resolve();
      }, 0);
    });
    expect(togglingSettled).toBe(false);

    releaseList.resolve(undefined);
    await Promise.all([reading, toggling]);

    expect(kvMock.listEntries).toHaveBeenCalledTimes(3);
    expect(store.has('pr-review-viewed-clear-pending')).toBe(false);
    await toggleViewedFile({ ...REF, headSha: SHA1, path: 'b.ts' });
    await expect(getViewedFiles(REF, SHA1)).resolves.toEqual(['a.ts', 'b.ts']);
  });

  it('toggles from the in-memory cache after a failed write instead of reverting to disk', async () => {
    setKvShard('octocat/hello-world#42', { headSha: SHA1, viewedPaths: ['keep.ts'] });
    await expect(getViewedFiles(REF, SHA1)).resolves.toEqual(['keep.ts']);

    const getItemMock = kvMock.getItem;
    const callsBefore = getItemMock.mock.calls.length;
    kvMock.setItem.mockRejectedValueOnce(new Error('disk full'));

    await toggleViewedFile({ ...REF, headSha: SHA1, path: 'a.ts' });
    await toggleViewedFile({ ...REF, headSha: SHA1, path: 'b.ts' });

    await expect(getViewedFiles(REF, SHA1)).resolves.toEqual(['keep.ts', 'a.ts', 'b.ts']);
    expect(getItemMock.mock.calls.length).toBe(callsBefore);
  });

  it('toggles a single path row incrementally without rewriting the full set', async () => {
    const prKey = 'octocat/hello-world#42';
    await toggleViewedFile({ ...REF, headSha: SHA1, path: 'a.ts' });
    await toggleViewedFile({ ...REF, headSha: SHA1, path: 'b.ts' });

    kvMock.setItem.mockClear();
    kvMock.setItems.mockClear();
    kvMock.removeItem.mockClear();
    kvMock.listEntries.mockClear();

    await toggleViewedFile({ ...REF, headSha: SHA1, path: 'c.ts' });

    const generation = getKvMetadata(prKey)?.generation;
    if (typeof generation !== 'string') {
      throw new Error('expected a persisted generation');
    }
    const generatedKey = (path: string): string => viewedGeneratedRowKey(prKey, generation, path);
    expect(kvMock.setItem).toHaveBeenCalledTimes(1);
    expect(kvMock.setItem).toHaveBeenCalledWith(PATHS_SCOPE, generatedKey('c.ts'), '1');
    expect(kvMock.setItems).not.toHaveBeenCalled();
    expect(kvMock.listEntries).not.toHaveBeenCalled();
    await expect(getViewedFiles(REF, SHA1)).resolves.toEqual(['a.ts', 'b.ts', 'c.ts']);

    kvMock.setItem.mockClear();
    kvMock.removeItem.mockClear();
    await toggleViewedFile({ ...REF, headSha: SHA1, path: 'b.ts' });

    expect(kvMock.removeItem).toHaveBeenCalledTimes(1);
    expect(kvMock.removeItem).toHaveBeenCalledWith(PATHS_SCOPE, generatedKey('b.ts'));
    expect(kvMock.setItem).not.toHaveBeenCalled();
    await expect(getViewedFiles(REF, SHA1)).resolves.toEqual(['a.ts', 'c.ts']);

    // Insertion order survives removal and re-adding without rewriting arrays.
    await toggleViewedFile({ ...REF, headSha: SHA1, path: 'b.ts' });
    await expect(getViewedFiles(REF, SHA1)).resolves.toEqual(['a.ts', 'c.ts', 'b.ts']);
  });

  it('cold-cache toggle on a matching migrated PR checks only metadata and the single path row', async () => {
    const prKey = 'octocat/hello-world#42';
    setKvMetadata(prKey, SHA1);
    setKvPaths(prKey, ['a.ts']);
    resetViewedFilesCacheForTests();
    kvMock.setItem.mockClear();
    kvMock.setItems.mockClear();
    kvMock.listKeysByPrefix.mockClear();

    await toggleViewedFile({ ...REF, headSha: SHA1, path: 'b.ts' });

    expect(kvMock.listKeysByPrefix).not.toHaveBeenCalled();
    expect(kvMock.setItems).not.toHaveBeenCalled();
    expect(kvMock.getItem).toHaveBeenCalledWith(SCOPE, prKey);
    expect(kvMock.getItem).toHaveBeenCalledWith(PATHS_SCOPE, viewedRowKey(prKey, 'b.ts'));
    expect(kvMock.setItem).toHaveBeenCalledWith(PATHS_SCOPE, viewedRowKey(prKey, 'b.ts'), '1');
    expect(kvMock.setItem).toHaveBeenCalledWith(SCOPE, prKey, JSON.stringify({ headSha: SHA1 }));

    // No partial cache entry was inserted: the next read still loads the rows.
    await expect(getViewedFiles(REF, SHA1)).resolves.toEqual(['a.ts', 'b.ts']);
    expect(kvMock.listKeysByPrefix).toHaveBeenCalledTimes(1);
  });

  it('reads legacy shards without writing and upgrades them lazily on first toggle', async () => {
    const prKey = 'octocat/hello-world#42';
    setKvShard(prKey, { headSha: SHA1, viewedPaths: ['a.ts', 'b.ts'] });
    kvMock.setItem.mockClear();
    kvMock.setItems.mockClear();
    kvMock.removeKeyPrefix.mockClear();

    await expect(getViewedFiles(REF, SHA1)).resolves.toEqual(['a.ts', 'b.ts']);
    expect(kvMock.setItem).not.toHaveBeenCalled();
    expect(kvMock.setItems).not.toHaveBeenCalled();
    expect(kvMock.removeKeyPrefix).not.toHaveBeenCalled();

    const order: string[] = [];
    kvMock.setItems.mockImplementation(async (scope, items) => {
      order.push('paths');
      await writeKvItems(scope, items);
    });
    const originalSetItem = writeKvItem;
    kvMock.setItem.mockImplementation(async (scope, k, v) => {
      if (scope === SCOPE) {
        order.push('metadata');
      }
      await originalSetItem(scope, k, v);
    });

    await toggleViewedFile({ ...REF, headSha: SHA1, path: 'c.ts' });

    // Both generations are written before the metadata swap commits the new
    // one, so a failure can never truncate the previously readable shard.
    expect(order).toEqual(['paths', 'metadata']);
    expectCompactMetadata(prKey, SHA1);
    expect(getKvPaths(prKey)).toEqual(['a.ts', 'b.ts', 'c.ts']);
  });

  it('retries a legacy upgrade after a failed metadata write without losing paths', async () => {
    const prKey = 'octocat/hello-world#42';
    setKvShard(prKey, { headSha: SHA1, viewedPaths: ['a.ts'] });
    const originalSetItem = writeKvItem;
    let failed = false;
    kvMock.setItem.mockImplementation(async (scope, k, v) => {
      if (!failed && scope === SCOPE) {
        failed = true;
        throw new Error('disk full');
      }
      await originalSetItem(scope, k, v);
    });

    await toggleViewedFile({ ...REF, headSha: SHA1, path: 'b.ts' });
    expect(getKvMetadata(prKey)).toEqual({ headSha: SHA1, viewedPaths: ['a.ts'] });

    await toggleViewedFile({ ...REF, headSha: SHA1, path: 'c.ts' });
    expectCompactMetadata(prKey, SHA1);
    expect(getKvPaths(prKey)).toEqual(['a.ts', 'b.ts', 'c.ts']);
    resetViewedFilesCacheForTests();
    await expect(getViewedFiles(REF, SHA1)).resolves.toEqual(['a.ts', 'b.ts', 'c.ts']);
  });

  it('rejects a stored shard with an invalid viewedPaths property', async () => {
    const prKey = 'octocat/hello-world#42';
    setKvPaths(prKey, ['hidden.ts']);
    kvStore.set(kvStorageKey(SCOPE, prKey), {
      scope: SCOPE,
      k: prKey,
      v: JSON.stringify({ headSha: SHA1, viewedPaths: 'not-an-array' }),
      updatedAt: nextUpdatedAt,
    });
    nextUpdatedAt += 1;

    await expect(getViewedFiles(REF, SHA1)).resolves.toEqual([]);

    await toggleViewedFile({ ...REF, headSha: SHA1, path: 'new.ts' });
    expectCompactMetadata(prKey, SHA1);
    expect(getKvPaths(prKey)).toEqual(['new.ts']);
  });

  it('does not cache an empty shard when reading compact metadata for a different headSha', async () => {
    const prKey = 'octocat/hello-world#42';
    setKvMetadata(prKey, SHA1);
    setKvPaths(prKey, ['a.ts', 'b.ts']);

    await expect(getViewedFiles(REF, SHA2)).resolves.toEqual([]);

    await toggleViewedFile({ ...REF, headSha: SHA1, path: 'a.ts' });
    expect(getKvPaths(prKey)).toEqual(['b.ts']);

    resetViewedFilesCacheForTests();
    await expect(getViewedFiles(REF, SHA1)).resolves.toEqual(['b.ts']);
  });

  it('clears orphaned path rows before writing a brand-new PR', async () => {
    const prKey = 'octocat/hello-world#42';
    setKvPaths(prKey, ['orphan.ts']);

    await toggleViewedFile({ ...REF, headSha: SHA1, path: 'new.ts' });

    expect(getKvPaths(prKey)).toEqual(['new.ts']);
  });

  it('drops a stale cached shard when a cold compact toggle races a read', async () => {
    const prKey = 'octocat/hello-world#42';
    setKvMetadata(prKey, SHA1);
    setKvPaths(prKey, ['a.ts']);
    resetViewedFilesCacheForTests();

    const togglePathReadEntered = Promise.withResolvers<undefined>();
    const releaseTogglePathRead = Promise.withResolvers<undefined>();
    const originalGetItem = readKvItem;
    let gated = false;
    kvMock.getItem.mockImplementation(async (scope, k) => {
      const value = await originalGetItem(scope, k);
      if (!gated && scope === PATHS_SCOPE && k === viewedRowKey(prKey, 'b.ts')) {
        gated = true;
        togglePathReadEntered.resolve(undefined);
        await releaseTogglePathRead.promise;
      }
      return value;
    });

    const toggling = toggleViewedFile({ ...REF, headSha: SHA1, path: 'b.ts' });
    await togglePathReadEntered.promise;
    // A cold read caches the pre-toggle set while the toggle is paused.
    await expect(getViewedFiles(REF, SHA1)).resolves.toEqual(['a.ts']);

    releaseTogglePathRead.resolve(undefined);
    await toggling;

    await expect(getViewedFiles(REF, SHA1)).resolves.toEqual(['a.ts', 'b.ts']);
  });

  it('preserves the prior compact shard when a full rewrite metadata write fails', async () => {
    const prKey = 'octocat/hello-world#42';
    setKvMetadata(prKey, SHA1);
    setKvPaths(prKey, ['a.ts']);
    resetViewedFilesCacheForTests();
    const originalSetItem = writeKvItem;
    let failed = false;
    kvMock.setItem.mockImplementation(async (scope, k, v) => {
      if (!failed && scope === SCOPE) {
        failed = true;
        throw new Error('disk full');
      }
      await originalSetItem(scope, k, v);
    });

    await toggleViewedFile({ ...REF, headSha: SHA2, path: 'new.ts' });

    expect(getKvMetadata(prKey)).toMatchObject({ headSha: SHA1 });
    expect(getKvPaths(prKey)).toEqual(['a.ts']);
    resetViewedFilesCacheForTests();
    await expect(getViewedFiles(REF, SHA1)).resolves.toEqual(['a.ts']);
    await expect(getViewedFiles(REF, SHA2)).resolves.toEqual([]);
  });

  it('preserves the prior SHA rows when a fresh rewrite metadata write fails', async () => {
    const prKey = 'octocat/hello-world#42';
    setKvMetadata(prKey, SHA1);
    setKvPaths(prKey, ['a.ts']);
    await expect(getViewedFiles(REF, SHA1)).resolves.toEqual(['a.ts']);
    const originalSetItem = writeKvItem;
    let failed = false;
    kvMock.setItem.mockImplementation(async (scope, k, v) => {
      if (!failed && scope === SCOPE) {
        failed = true;
        throw new Error('disk full');
      }
      await originalSetItem(scope, k, v);
    });

    await toggleViewedFile({ ...REF, headSha: SHA2, path: 'new.ts' });

    expect(getKvMetadata(prKey)).toMatchObject({ headSha: SHA1 });
    expect(getKvPaths(prKey)).toEqual(['a.ts']);
    resetViewedFilesCacheForTests();
    await expect(getViewedFiles(REF, SHA1)).resolves.toEqual(['a.ts']);
    await expect(getViewedFiles(REF, SHA2)).resolves.toEqual([]);
  });

  it('deletes evicted path rows before metadata and clears the cache on failure', async () => {
    for (let index = 0; index < 20; index += 1) {
      const prKey = `octocat/repo-${index}#1`;
      setKvMetadata(prKey, SHA1);
      setKvPaths(prKey, [`kept-${index}.ts`]);
    }
    await expect(
      getViewedFiles({ owner: 'octocat', repo: 'repo-0', number: 1 }, SHA1)
    ).resolves.toEqual(['kept-0.ts']);
    const originalRemoveKeyPrefix = removeKvKeyPrefix;
    let failed = false;
    kvMock.removeKeyPrefix.mockImplementation(async (scope, prefix) => {
      if (!failed && scope === PATHS_SCOPE && prefix === viewedPrefix('octocat/repo-0#1')) {
        failed = true;
        await originalRemoveKeyPrefix(scope, prefix);
        throw new Error('database locked');
      }
      await originalRemoveKeyPrefix(scope, prefix);
    });

    await toggleViewedFile({
      owner: 'octocat',
      repo: 'brand-new-repo',
      number: 1,
      headSha: SHA1,
      path: 'a.ts',
    });

    // The failed prefix delete left the metadata row for the next eviction
    // pass, and the cached copy must not be served after the failure.
    expect(getKvMetadata('octocat/repo-0#1')).toBeDefined();
    await expect(
      getViewedFiles({ owner: 'octocat', repo: 'repo-0', number: 1 }, SHA1)
    ).resolves.toEqual([]);
  });

  it('never evicts the currently toggled PR on same-millisecond updatedAt ties', async () => {
    const keys = Array.from({ length: 21 }, (_, index) => `octocat/repo-${index}#1`);
    for (const [index, prKey] of keys.entries()) {
      setKvMetadata(prKey, SHA1, 100);
      setKvPaths(prKey, [`kept-${index}.ts`]);
    }
    resetViewedFilesCacheForTests();
    // The path-row write consumes 99 so the metadata touch itself lands on
    // 100, tying every other PR's metadata row.
    nextUpdatedAt = 99;
    kvMock.removeItem.mockClear();
    kvMock.removeKeyPrefix.mockClear();

    await toggleViewedFile({
      owner: 'octocat',
      repo: 'repo-0',
      number: 1,
      headSha: SHA1,
      path: 'new.ts',
    });

    const currentKey = keys[0] ?? '';
    expectCompactMetadata(currentKey, SHA1);
    expect(getKvPaths(currentKey)).toEqual(['kept-0.ts', 'new.ts']);
    const remaining = keys.filter(prKey => getKvMetadata(prKey) !== undefined);
    expect(remaining).toContain(currentKey);
    expect(remaining).toHaveLength(20);
    const evicted = keys.filter(prKey => getKvMetadata(prKey) === undefined);
    expect(evicted).toHaveLength(1);
    const evictedKey = evicted[0] ?? '';
    expect(getKvPaths(evictedKey)).toEqual([]);
    expect(kvMock.removeKeyPrefix).toHaveBeenCalledWith(PATHS_SCOPE, viewedPrefix(evictedKey));
    expect(kvMock.removeItem).toHaveBeenCalledWith(SCOPE, evictedKey);
  });

  it('keeps path rows isolated when one PR key is a prefix of another', async () => {
    const first = { owner: 'octocat', repo: 'a', number: 1 };
    const second = { owner: 'octocat', repo: 'a', number: 11 };
    await toggleViewedFile({ ...first, headSha: SHA1, path: 'one.ts' });
    await toggleViewedFile({ ...second, headSha: SHA1, path: 'two.ts' });

    await toggleViewedFile({ ...first, headSha: SHA1, path: 'one.ts' });

    await expect(getViewedFiles(first, SHA1)).resolves.toEqual([]);
    await expect(getViewedFiles(second, SHA1)).resolves.toEqual(['two.ts']);
  });

  it('treats surviving path rows as not cleared during fence reconciliation', async () => {
    store.set('pr-review-viewed-clear-pending', '1');
    setKvPaths('octocat/hello-world#42', ['a.ts']);

    await expect(getViewedFiles(REF, SHA1)).resolves.toEqual([]);

    expect(store.has('pr-review-viewed-clear-pending')).toBe(true);
  });

  it('fails closed when the path scope cannot be read during fence reconciliation', async () => {
    store.set('pr-review-viewed-clear-pending', '1');
    kvMock.listEntries.mockImplementation(scope => {
      if (scope === PATHS_SCOPE) {
        return Promise.reject(new Error('database busy'));
      }
      return listKvEntries(scope);
    });

    await expect(getViewedFiles(REF, SHA1)).resolves.toEqual([]);
    expect(store.has('pr-review-viewed-clear-pending')).toBe(true);

    kvMock.listEntries.mockImplementation(listKvEntries);
    await expect(getViewedFiles(REF, SHA1)).resolves.toEqual([]);
    expect(store.has('pr-review-viewed-clear-pending')).toBe(false);
  });

  it('clears both metadata and path scopes when only path rows survived', async () => {
    setKvPaths('octocat/hello-world#42', ['a.ts']);

    await clearViewedFiles();

    expect(kvMock.clearScope).toHaveBeenCalledWith(SCOPE);
    expect(kvMock.clearScope).toHaveBeenCalledWith(PATHS_SCOPE);
    expect(kvStore.size).toBe(0);
  });
});
