import * as SecureStore from 'expo-secure-store';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  getRecentPrs,
  getRecentPrsForIndex,
  markRecentPrFailed,
  type RecentPr,
  removeRecentPr,
  resetRecentPrsCacheForTests,
  upsertRecentPr,
} from './recent-prs';

const SCOPE = 'pr-review-recents';
const ENTRY_KEY = 'entries';

const store = new Map<string, string>();
const kvStore = new Map<string, string>();

function kvKey(scope: string, key: string): string {
  return `${scope}\u0000${key}`;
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
  kvMock.clearScope.mockImplementation(async scope => {
    await Promise.resolve();
    for (const key of kvStore.keys()) {
      if (key.startsWith(`${scope}\u0000`)) {
        kvStore.delete(key);
      }
    }
  });
  kvMock.listEntries.mockImplementation(async scope => {
    await Promise.resolve();
    const prefix = `${scope}\u0000`;
    return [...kvStore.keys()]
      .filter(key => key.startsWith(prefix))
      .map(key => ({ k: key.slice(prefix.length), updatedAt: 0 }));
  });
});

function rejectNextRecentsKvRead(): void {
  let rejected = false;
  kvMock.getItem.mockImplementation(async (scope, k) => {
    if (scope === SCOPE && k === ENTRY_KEY && !rejected) {
      rejected = true;
      throw new Error('database locked');
    }
    await Promise.resolve();
    return kvStore.get(kvKey(scope, k)) ?? null;
  });
}

function rejectLegacySecureStoreRead(): void {
  vi.mocked(SecureStore.getItemAsync).mockImplementation(async key => {
    if (key === SCOPE) {
      throw new Error('keychain locked');
    }
    await Promise.resolve();
    return store.get(key) ?? null;
  });
}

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

function storedKvRecents(): string | undefined {
  return kvStore.get(kvKey(SCOPE, ENTRY_KEY));
}

// A read that feeds a read-modify-write must tell "unreadable" apart from
// "no recents". Treating a failed read as an empty list would persist a list
// derived from one and destroy the stored recents. The mutations stay total
// (their callers fire them without awaiting), so they abort and resolve.
describe('recent-prs with an unreadable store', () => {
  it('leaves the stored recents intact when the read for an upsert fails', async () => {
    await upsertRecentPr(makeRecent({ owner: 'octocat', repo: 'hello', number: 1, title: 'One' }));
    // The bytes a mutation that always writes would replace. An upsert that
    // read the failed read as "no recents" would persist `[Two]` here, so this
    // assertion pins the abort that `getRecentPrs()` alone reads past.
    const storedBefore = storedKvRecents();

    rejectNextRecentsKvRead();
    await expect(
      upsertRecentPr(makeRecent({ owner: 'octocat', repo: 'hello', number: 2, title: 'Two' }))
    ).resolves.toBeUndefined();

    expect(storedKvRecents()).toBe(storedBefore);
    await expect(getRecentPrs()).resolves.toMatchObject([{ number: 1, title: 'One' }]);
  });

  it('leaves the stored recents intact when the read for a remove fails', async () => {
    await upsertRecentPr(makeRecent({ owner: 'octocat', repo: 'hello', number: 1, title: 'One' }));
    await upsertRecentPr(makeRecent({ owner: 'octocat', repo: 'hello', number: 2, title: 'Two' }));
    // A remove that read the failed read as "no recents" would persist `[]`.
    const storedBefore = storedKvRecents();

    rejectNextRecentsKvRead();
    await expect(
      removeRecentPr({ owner: 'octocat', repo: 'hello', number: 1 })
    ).resolves.toBeUndefined();

    expect(storedKvRecents()).toBe(storedBefore);
    await expect(getRecentPrs()).resolves.toMatchObject([
      { number: 2, title: 'Two' },
      { number: 1, title: 'One' },
    ]);
  });

  it('stays total when the read for a failed-mark fails', async () => {
    await upsertRecentPr(makeRecent({ owner: 'octocat', repo: 'hello', number: 1, title: 'One' }));
    const storedBefore = storedKvRecents();

    rejectNextRecentsKvRead();
    await expect(
      markRecentPrFailed({ owner: 'octocat', repo: 'hello', number: 1 })
    ).resolves.toBeUndefined();

    expect(storedKvRecents()).toBe(storedBefore);
  });

  it('treats a failed legacy SecureStore read as unreadable and does not touch KV state', async () => {
    store.set(SCOPE, JSON.stringify([makeRecent({ number: 1, title: 'Legacy' })]));
    kvStore.set(kvKey(SCOPE, ENTRY_KEY), JSON.stringify([makeRecent({ number: 2, title: 'KV' })]));
    const storedBefore = storedKvRecents();
    rejectLegacySecureStoreRead();

    await expect(
      upsertRecentPr(makeRecent({ owner: 'octocat', repo: 'hello', number: 3, title: 'Three' }))
    ).resolves.toBeUndefined();

    expect(storedKvRecents()).toBe(storedBefore);
    expect(store.has(SCOPE)).toBe(true);
  });

  it('never falls back to SecureStore when the encrypted KV read fails', async () => {
    store.set(SCOPE, JSON.stringify([makeRecent({ number: 1, title: 'Legacy' })]));
    let legacyReads = 0;
    vi.mocked(SecureStore.getItemAsync).mockImplementation(async key => {
      await Promise.resolve();
      if (key === SCOPE && legacyReads === 0) {
        legacyReads += 1;
        return null;
      }
      return store.get(key) ?? null;
    });
    rejectNextRecentsKvRead();

    await expect(getRecentPrs()).resolves.toEqual([]);
    // Only the migration probe read the legacy key; a fallback read after the
    // KV failure would surface the seeded legacy list.
    expect(legacyReads).toBe(1);
    expect(kvMock.setItem).not.toHaveBeenCalled();
    expect(store.has(SCOPE)).toBe(true);
  });
});

// The OS search index reads the recents to decide whether a recents scope may
// remove an indexed entry, so it must tell a failed read from an empty list:
// `undefined` aborts the scope claim, `[]` authorises removal.
describe('getRecentPrsForIndex with an unreadable store', () => {
  it('resolves undefined when the KV read fails, so no recents scope is claimed', async () => {
    kvStore.set(kvKey(SCOPE, ENTRY_KEY), JSON.stringify([makeRecent()]));
    rejectNextRecentsKvRead();

    await expect(getRecentPrsForIndex()).resolves.toBeUndefined();
  });

  it('resolves undefined when the legacy SecureStore read fails', async () => {
    store.set(SCOPE, JSON.stringify([makeRecent()]));
    rejectLegacySecureStoreRead();

    await expect(getRecentPrsForIndex()).resolves.toBeUndefined();
  });

  it('resolves the stored list when the read succeeds', async () => {
    await upsertRecentPr(makeRecent({ owner: 'octocat', repo: 'hello', number: 1, title: 'One' }));

    await expect(getRecentPrsForIndex()).resolves.toMatchObject([{ number: 1, title: 'One' }]);
  });
});
