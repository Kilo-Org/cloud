/* eslint-disable require-await, @typescript-eslint/require-await -- the store mocks settle without await because they resolve immediately */
import { QueryClient } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { bumpAuthEpoch } from '@/lib/auth/auth-epoch';
import { resetRecentPrsCacheForTests, upsertRecentPr } from '@/lib/pr-review/recent-prs';

import { collectSystemSearchDocuments, RECENT_PRS_CACHE_TTL_MS } from './system-search-collect';
import {
  planSystemSearchUpdate,
  recentPrSearchDocument,
  recentsSourceScope,
} from './system-search-entries';

const SCOPE = 'pr-review-recents';
const ENTRY_KEY = 'entries';

const legacyStore = new Map<string, string>();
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
    return legacyStore.get(key) ?? null;
  }),
  setItemAsync: vi.fn(async (key: string, value: string) => {
    await Promise.resolve();
    legacyStore.set(key, value);
  }),
  deleteItemAsync: vi.fn(async (key: string) => {
    await Promise.resolve();
    legacyStore.delete(key);
  }),
}));

vi.mock('@/lib/persist/encrypted-kv', () => kvMock);

const storedRecent = {
  owner: 'group/sub',
  repo: 'repo',
  number: 12,
  title: 'Nested MR',
  lastOpenedAt: 1,
};

function seedStoredRecents(entries: unknown[]): void {
  kvStore.set(kvKey(SCOPE, ENTRY_KEY), JSON.stringify(entries));
}

function rejectNextRecentsKvRead(): void {
  let failed = false;
  kvMock.getItem.mockImplementation(async (scope, k) => {
    if (!failed && scope === SCOPE && k === ENTRY_KEY) {
      failed = true;
      throw new Error('database locked');
    }
    await Promise.resolve();
    return kvStore.get(kvKey(scope, k)) ?? null;
  });
}

function recentsReadCalls(): number {
  return kvMock.getItem.mock.calls.filter(([scope, key]) => scope === SCOPE && key === ENTRY_KEY)
    .length;
}

// The source scope the collector's own read of the list enumerates for the
// stored entry's provider (GitHub).
const RECENTS_SCOPE = recentsSourceScope('github');

beforeEach(() => {
  vi.resetAllMocks();
  legacyStore.clear();
  kvStore.clear();
  resetRecentPrsCacheForTests();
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

describe('collectSystemSearchDocuments over the stored PR recents', () => {
  it('indexes and observes a recents entry it can read', async () => {
    seedStoredRecents([storedRecent]);

    const { documents, observedSources } = await collectSystemSearchDocuments(new QueryClient());

    expect(documents.map(document => document.id)).toEqual([
      recentPrSearchDocument(storedRecent).id,
    ]);
    expect(observedSources.has(RECENTS_SCOPE)).toBe(true);
  });

  it('keeps an indexed recents entry when the stored list cannot be read', async () => {
    seedStoredRecents([storedRecent]);
    const indexed = recentPrSearchDocument(storedRecent);

    rejectNextRecentsKvRead();
    const { documents, observedSources } = await collectSystemSearchDocuments(new QueryClient());

    // A read that did not happen is not evidence that the entry is gone: the
    // recents scope is not claimed and the plan removes nothing on its strength.
    expect(observedSources.has(RECENTS_SCOPE)).toBe(false);
    const plan = planSystemSearchUpdate({ indexed: [indexed], documents, observedSources });
    expect(plan.remove).toEqual([]);
  });

  it('removes an indexed recents entry once the stored list is read and no longer holds it', async () => {
    seedStoredRecents([]);
    const indexed = recentPrSearchDocument(storedRecent);

    const { documents, observedSources } = await collectSystemSearchDocuments(new QueryClient());
    const plan = planSystemSearchUpdate({ indexed: [indexed], documents, observedSources });

    expect(plan.remove).toEqual([indexed.id]);
  });

  it('reads the stored recents once across repeated collections for one client', async () => {
    seedStoredRecents([storedRecent]);
    const client = new QueryClient();

    const first = await collectSystemSearchDocuments(client);
    const second = await collectSystemSearchDocuments(client);

    expect(recentsReadCalls()).toBe(1);
    expect(second.documents.map(document => document.id)).toEqual(
      first.documents.map(document => document.id)
    );
    expect(second.observedSources.has(RECENTS_SCOPE)).toBe(true);
  });

  it('re-reads the stored recents after a recents write', async () => {
    seedStoredRecents([storedRecent]);
    const client = new QueryClient();
    await collectSystemSearchDocuments(client);

    const written = {
      owner: 'acme',
      repo: 'api',
      number: 7,
      title: 'Newer PR',
      lastOpenedAt: 2,
    };
    await upsertRecentPr(written);

    const next = await collectSystemSearchDocuments(client);
    expect(next.documents.map(document => document.id)).toContain(
      recentPrSearchDocument(written).id
    );
  });

  it('re-reads the stored recents after an auth epoch bump', async () => {
    seedStoredRecents([storedRecent]);
    const client = new QueryClient();
    await collectSystemSearchDocuments(client);

    bumpAuthEpoch();
    seedStoredRecents([]);
    const next = await collectSystemSearchDocuments(client);

    expect(next.documents).toEqual([]);
  });

  it('re-reads the stored recents after the cache TTL expires', async () => {
    const dateNow = vi.spyOn(Date, 'now');
    try {
      dateNow.mockReturnValue(1_000_000);
      seedStoredRecents([storedRecent]);
      const client = new QueryClient();
      await collectSystemSearchDocuments(client);
      await collectSystemSearchDocuments(client);
      expect(recentsReadCalls()).toBe(1);

      dateNow.mockReturnValue(1_000_000 + RECENT_PRS_CACHE_TTL_MS);
      await collectSystemSearchDocuments(client);
      expect(recentsReadCalls()).toBe(2);
    } finally {
      dateNow.mockRestore();
    }
  });

  it('does not cache an unreadable recents read', async () => {
    seedStoredRecents([storedRecent]);
    const client = new QueryClient();

    rejectNextRecentsKvRead();
    const failed = await collectSystemSearchDocuments(client);
    expect(failed.observedSources.has(RECENTS_SCOPE)).toBe(false);

    const retried = await collectSystemSearchDocuments(client);
    expect(retried.observedSources.has(RECENTS_SCOPE)).toBe(true);
    expect(retried.documents.map(document => document.id)).toEqual([
      recentPrSearchDocument(storedRecent).id,
    ]);
  });
});
