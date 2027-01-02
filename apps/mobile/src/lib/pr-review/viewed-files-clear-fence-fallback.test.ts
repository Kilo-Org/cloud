/* eslint-disable max-lines -- one owned suite pins the legacy fallback fence behavior when encrypted KV cannot load */
import * as SecureStore from 'expo-secure-store';
import { beforeEach, describe, expect, it, vi } from 'vitest';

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

// The native SQLCipher chain cannot load in this environment, so viewed-files
// takes its legacy SecureStore fallback path (`loadKv` resolves to null).
vi.mock('@/lib/persist/encrypted-kv', () => {
  throw new Error('native encrypted KV unavailable');
});

const OWNER = 'octocat';
const REPO = 'hello-world';
const NUMBER = 42;
const REF = { owner: OWNER, repo: REPO, number: NUMBER };
const SHA1 = '1111111111111111111111111111111111111111';
const LEGACY_KEY = 'octocat/hello-world#42';
const VIEWED_KEY = 'pr-review-viewed';
const CLEAR_PENDING_MARKER_KEY = 'pr-review-viewed-clear-pending';

beforeEach(() => {
  vi.clearAllMocks();
  store.clear();
  resetViewedFilesCacheForTests();
  vi.mocked(SecureStore.getItemAsync).mockImplementation(readSecureStore);
  vi.mocked(SecureStore.setItemAsync).mockImplementation(writeSecureStore);
  vi.mocked(SecureStore.deleteItemAsync).mockImplementation(deleteSecureStore);
});

describe('viewed-files clear fence without encrypted KV', () => {
  it('keeps a durable clear fence and blocks fallback reads and writes', async () => {
    const legacy = JSON.stringify({ [LEGACY_KEY]: { headSha: SHA1, viewedPaths: ['a.ts'] } });
    store.set(VIEWED_KEY, legacy);
    store.set(CLEAR_PENDING_MARKER_KEY, '1');

    await expect(getViewedFiles(REF, SHA1)).resolves.toEqual([]);
    await toggleViewedFile({ ...REF, headSha: SHA1, path: 'b.ts' });

    expect(store.has(CLEAR_PENDING_MARKER_KEY)).toBe(true);
    expect(store.get(VIEWED_KEY)).toBe(legacy);
  });

  it('clears legacy fallback data without leaving a permanent clear fence', async () => {
    store.set(
      VIEWED_KEY,
      JSON.stringify({ [LEGACY_KEY]: { headSha: SHA1, viewedPaths: ['a.ts'] } })
    );

    await clearViewedFiles();

    expect(store.has(CLEAR_PENDING_MARKER_KEY)).toBe(false);
    expect(store.has(VIEWED_KEY)).toBe(false);
    await expect(getViewedFiles(REF, SHA1)).resolves.toEqual([]);
    await toggleViewedFile({ ...REF, headSha: SHA1, path: 'b.ts' });
    await expect(getViewedFiles(REF, SHA1)).resolves.toEqual(['b.ts']);
  });

  it('keeps legacy fallback reads and writes working without a clear fence', async () => {
    store.set(
      VIEWED_KEY,
      JSON.stringify({ [LEGACY_KEY]: { headSha: SHA1, viewedPaths: ['a.ts'] } })
    );

    await expect(getViewedFiles(REF, SHA1)).resolves.toEqual(['a.ts']);
    await toggleViewedFile({ ...REF, headSha: SHA1, path: 'b.ts' });
    await expect(getViewedFiles(REF, SHA1)).resolves.toEqual(['a.ts', 'b.ts']);
  });
});
