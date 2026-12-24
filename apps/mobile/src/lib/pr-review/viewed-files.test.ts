import * as SecureStore from 'expo-secure-store';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  clearViewedFiles,
  getViewedFiles,
  resetViewedFilesCacheForTests,
  toggleViewedFile,
} from './viewed-files';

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
  ORGANIZATION_STORAGE_KEY: 'organization',
  PR_REVIEW_VIEWED_KEY: 'pr-review-viewed',
}));

beforeEach(() => {
  store.clear();
  resetViewedFilesCacheForTests();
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
    setStored({
      'octocat/hello-world#42': { headSha: SHA1, viewedPaths: ['src/index.ts', 'src/util.ts'] },
    });
    await toggleViewedFile({ ...REF, headSha: SHA1, path: 'src/index.ts' });
    await expect(getViewedFiles(REF, SHA1)).resolves.toEqual(['src/util.ts']);
  });

  it('toggle resets viewedPaths when headSha changes', async () => {
    setStored({
      'octocat/hello-world#42': { headSha: SHA1, viewedPaths: ['old.ts', 'stale.ts'] },
    });
    await toggleViewedFile({ ...REF, headSha: SHA2, path: 'new.ts' });
    await expect(getViewedFiles(REF, SHA2)).resolves.toEqual(['new.ts']);
    // And the old SHA no longer leaks its viewed set.
    await expect(getViewedFiles(REF, SHA1)).resolves.toEqual([]);
  });

  it('caps the map at 20 PRs, evicting the least-recently-touched', async () => {
    const seed: Record<string, { headSha: string; viewedPaths: string[] }> = {};
    for (let index = 0; index < 20; index += 1) {
      seed[`octocat/repo-${index}#1`] = { headSha: SHA1, viewedPaths: [`kept-${index}.ts`] };
    }
    setStored(seed);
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
    // The stored map itself holds exactly the cap: 20 entries after the
    // 21st toggle, not 19 survivors plus the newcomer.
    const stored = JSON.parse(store.get('pr-review-viewed') ?? '{}') as Record<string, unknown>;
    expect(Object.keys(stored)).toHaveLength(20);
    expect(stored['octocat/repo-0#1']).toBeUndefined();
    expect(stored['octocat/repo-19#1']).toEqual({ headSha: SHA1, viewedPaths: ['kept-19.ts'] });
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

  it('clearViewedFiles deletes the storage key', async () => {
    store.set('pr-review-viewed', 'placeholder');
    await clearViewedFiles();
    expect(store.has('pr-review-viewed')).toBe(false);
  });

  it('drops a toggle that was still in flight when the account boundary cleared the set', async () => {
    setStored({ 'octocat/hello-world#42': { headSha: SHA1, viewedPaths: ['a.ts'] } });
    const writing = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    vi.mocked(SecureStore.setItemAsync).mockImplementationOnce(async (key, value) => {
      writing.resolve(undefined);
      await release.promise;
      store.set(key, value);
    });

    const toggling = toggleViewedFile({ ...REF, headSha: SHA1, path: 'b.ts' });
    await writing.promise;
    const clearing = clearViewedFiles();
    release.resolve(undefined);
    await Promise.all([toggling, clearing]);

    await expect(getViewedFiles(REF, SHA1)).resolves.toEqual([]);
    expect(store.has('pr-review-viewed')).toBe(false);
  });

  it('retries a delete the keychain refused', async () => {
    vi.useFakeTimers();
    try {
      store.set('pr-review-viewed', 'placeholder');
      vi.mocked(SecureStore.deleteItemAsync).mockRejectedValueOnce(new Error('keychain locked'));

      const clearing = clearViewedFiles();
      await vi.runAllTimersAsync();
      await clearing;

      expect(store.has('pr-review-viewed')).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('leaves the stored viewed set intact when the read for a toggle fails', async () => {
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

  it('retries a failed read on the next toggle instead of caching an empty map', async () => {
    setStored({ 'octocat/hello-world#42': { headSha: SHA1, viewedPaths: ['a.ts'] } });

    vi.mocked(SecureStore.getItemAsync).mockRejectedValueOnce(new Error('keychain locked'));
    await toggleViewedFile({ ...REF, headSha: SHA1, path: 'b.ts' });

    // The failed read left the cache empty, so the next toggle re-reads and
    // builds on the stored set rather than on an empty one.
    await toggleViewedFile({ ...REF, headSha: SHA1, path: 'b.ts' });
    await expect(getViewedFiles(REF, SHA1)).resolves.toEqual(['a.ts', 'b.ts']);
  });

  it('caches the map so a second read after a toggle does not re-read the store', async () => {
    setStored({});
    await toggleViewedFile({ ...REF, headSha: SHA1, path: 'src/index.ts' });

    const getItemMock = vi.mocked(SecureStore.getItemAsync);
    const callsBefore = getItemMock.mock.calls.length;

    await expect(getViewedFiles(REF, SHA1)).resolves.toEqual(['src/index.ts']);
    expect(getItemMock.mock.calls.length).toBe(callsBefore);
  });

  it('clearViewedFiles makes subsequent reads return empty without the prior paths', async () => {
    setStored({ 'octocat/hello-world#42': { headSha: SHA1, viewedPaths: ['a.ts'] } });
    await expect(getViewedFiles(REF, SHA1)).resolves.toEqual(['a.ts']);

    await clearViewedFiles();

    const getItemMock = vi.mocked(SecureStore.getItemAsync);
    const callsBefore = getItemMock.mock.calls.length;
    await expect(getViewedFiles(REF, SHA1)).resolves.toEqual([]);
    expect(getItemMock.mock.calls.length).toBe(callsBefore);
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
      const written: Record<string, unknown> = JSON.parse(store.get('pr-review-viewed') ?? '{}');
      expect(Object.keys(written)).toEqual(['octocat/hello-world#42']);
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
    setStored({ 'octocat/hello-world#42': { headSha: SHA1, viewedPaths: ['a.ts'] } });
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
    // Gate the first SecureStore read so it finishes after the write.
    let releaseRead: (value: string | null) => void = undefined as unknown as (
      value: string | null
    ) => void;
    const readGate = new Promise<string | null>(resolve => {
      releaseRead = resolve;
    });
    vi.mocked(SecureStore.getItemAsync).mockReturnValueOnce(readGate);

    // Start a first read while the cache is empty.
    const firstRead = getViewedFiles(REF, SHA1);

    // Write before the first read resolves.
    await toggleViewedFile({ ...REF, headSha: SHA1, path: 'src/index.ts' });

    // Release the stale first read (the store was empty when it started).
    releaseRead(null);
    await expect(firstRead).resolves.toEqual(['src/index.ts']);

    // The write must not be overwritten by the late read.
    await expect(getViewedFiles(REF, SHA1)).resolves.toEqual(['src/index.ts']);
  });

  it('a late first read does not fill the cache after a clear', async () => {
    setStored({ 'octocat/hello-world#42': { headSha: SHA1, viewedPaths: ['a.ts'] } });

    // Gate the first SecureStore read so it finishes after the clear.
    let releaseRead: (value: string | null) => void = undefined as unknown as (
      value: string | null
    ) => void;
    const readGate = new Promise<string | null>(resolve => {
      releaseRead = resolve;
    });
    vi.mocked(SecureStore.getItemAsync).mockReturnValueOnce(readGate);

    // Start a first read while the cache is empty but the store has content.
    const firstRead = getViewedFiles(REF, SHA1);

    // Sign-out clears the store and the cache.
    await clearViewedFiles();

    // Release the stale read with the pre-clear content.
    releaseRead(
      JSON.stringify({ 'octocat/hello-world#42': { headSha: SHA1, viewedPaths: ['a.ts'] } })
    );
    await expect(firstRead).resolves.toEqual([]);

    // The fence published an empty map; the next read must not return
    // the prior paths and must not re-read the store.
    const getItemMock = vi.mocked(SecureStore.getItemAsync);
    const callsBefore = getItemMock.mock.calls.length;
    await expect(getViewedFiles(REF, SHA1)).resolves.toEqual([]);
    expect(getItemMock.mock.calls.length).toBe(callsBefore);
  });
});
