/* eslint-disable require-await, @typescript-eslint/require-await -- the SecureStore mock settles without await because it resolves immediately */
import { QueryClient } from '@tanstack/react-query';
import * as SecureStore from 'expo-secure-store';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { bumpAuthEpoch } from '@/lib/auth/auth-epoch';
import { upsertRecentPr } from '@/lib/pr-review/recent-prs';
import { PR_REVIEW_RECENTS_KEY } from '@/lib/storage-keys';

import { collectSystemSearchDocuments, RECENT_PRS_CACHE_TTL_MS } from './system-search-collect';
import {
  planSystemSearchUpdate,
  recentPrSearchDocument,
  recentsSourceScope,
} from './system-search-entries';

// The real recents read (no module mock) over a SecureStore that can fail:
// this is the collector's own path, so the assertion covers the read that
// decides whether a recents scope may remove an indexed entry.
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

const storedRecent = {
  owner: 'group/sub',
  repo: 'repo',
  number: 12,
  title: 'Nested MR',
  lastOpenedAt: 1,
};

// The source scope the collector's own read of the list enumerates for the
// stored entry's provider (GitHub).
const RECENTS_SCOPE = recentsSourceScope('github');

beforeEach(() => {
  store.clear();
  vi.mocked(SecureStore.getItemAsync).mockReset();
});

describe('collectSystemSearchDocuments over the stored PR recents', () => {
  it('indexes and observes a recents entry it can read', async () => {
    store.set(PR_REVIEW_RECENTS_KEY, JSON.stringify([storedRecent]));

    const { documents, observedSources } = await collectSystemSearchDocuments(new QueryClient());

    expect(documents.map(document => document.id)).toEqual([
      recentPrSearchDocument(storedRecent).id,
    ]);
    expect(observedSources.has(RECENTS_SCOPE)).toBe(true);
  });

  it('keeps an indexed recents entry when the stored list cannot be read', async () => {
    store.set(PR_REVIEW_RECENTS_KEY, JSON.stringify([storedRecent]));
    const indexed = recentPrSearchDocument(storedRecent);

    vi.mocked(SecureStore.getItemAsync).mockRejectedValueOnce(new Error('keychain locked'));
    const { documents, observedSources } = await collectSystemSearchDocuments(new QueryClient());

    // A read that did not happen is not evidence that the entry is gone: the
    // recents scope is not claimed and the plan removes nothing on its strength.
    expect(observedSources.has(RECENTS_SCOPE)).toBe(false);
    const plan = planSystemSearchUpdate({ indexed: [indexed], documents, observedSources });
    expect(plan.remove).toEqual([]);
  });

  it('removes an indexed recents entry once the stored list is read and no longer holds it', async () => {
    store.set(PR_REVIEW_RECENTS_KEY, JSON.stringify([]));
    const indexed = recentPrSearchDocument(storedRecent);

    const { documents, observedSources } = await collectSystemSearchDocuments(new QueryClient());
    const plan = planSystemSearchUpdate({ indexed: [indexed], documents, observedSources });

    expect(plan.remove).toEqual([indexed.id]);
  });

  it('reads the stored recents once across repeated collections for one client', async () => {
    store.set(PR_REVIEW_RECENTS_KEY, JSON.stringify([storedRecent]));
    const client = new QueryClient();

    const first = await collectSystemSearchDocuments(client);
    const second = await collectSystemSearchDocuments(client);

    expect(SecureStore.getItemAsync).toHaveBeenCalledTimes(1);
    expect(second.documents.map(document => document.id)).toEqual(
      first.documents.map(document => document.id)
    );
    expect(second.observedSources.has(RECENTS_SCOPE)).toBe(true);
  });

  it('re-reads the stored recents after a recents write', async () => {
    store.set(PR_REVIEW_RECENTS_KEY, JSON.stringify([storedRecent]));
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
    store.set(PR_REVIEW_RECENTS_KEY, JSON.stringify([storedRecent]));
    const client = new QueryClient();
    await collectSystemSearchDocuments(client);

    bumpAuthEpoch();
    store.set(PR_REVIEW_RECENTS_KEY, JSON.stringify([]));
    const next = await collectSystemSearchDocuments(client);

    expect(next.documents).toEqual([]);
  });

  it('re-reads the stored recents after the cache TTL expires', async () => {
    const dateNow = vi.spyOn(Date, 'now');
    try {
      dateNow.mockReturnValue(1_000_000);
      store.set(PR_REVIEW_RECENTS_KEY, JSON.stringify([storedRecent]));
      const client = new QueryClient();
      await collectSystemSearchDocuments(client);
      await collectSystemSearchDocuments(client);
      expect(SecureStore.getItemAsync).toHaveBeenCalledTimes(1);

      dateNow.mockReturnValue(1_000_000 + RECENT_PRS_CACHE_TTL_MS);
      await collectSystemSearchDocuments(client);
      expect(SecureStore.getItemAsync).toHaveBeenCalledTimes(2);
    } finally {
      dateNow.mockRestore();
    }
  });

  it('does not cache an unreadable recents read', async () => {
    store.set(PR_REVIEW_RECENTS_KEY, JSON.stringify([storedRecent]));
    const client = new QueryClient();

    vi.mocked(SecureStore.getItemAsync).mockRejectedValueOnce(new Error('keychain locked'));
    const failed = await collectSystemSearchDocuments(client);
    expect(failed.observedSources.has(RECENTS_SCOPE)).toBe(false);

    const retried = await collectSystemSearchDocuments(client);
    expect(retried.observedSources.has(RECENTS_SCOPE)).toBe(true);
    expect(retried.documents.map(document => document.id)).toEqual([
      recentPrSearchDocument(storedRecent).id,
    ]);
  });
});
