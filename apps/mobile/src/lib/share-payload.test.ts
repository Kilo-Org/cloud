/* eslint-disable require-await, @typescript-eslint/require-await -- the fake KV factories settle without await because they resolve immediately */
/* eslint-disable max-lines -- the compose, payload-store, eviction, and normalize suites share one module. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  __awaitSharePayloadBoundaryRewritesForTests,
  __resetSharePayloadStoreForTests,
  __setCheckFileExistsForTests,
  __setDeleteCachedFileForTests,
  clearAccountStagedSharePayloads,
  clearPendingShareIdDraft,
  clearSharePayload,
  composeShareText,
  discardUnstoredSharePayload,
  loadPendingShareIdDraft,
  normalizeShareIntent,
  peekSharePayload,
  PENDING_SHARE_ID_CLEAR_TTL_MS,
  persistPendingShareIdDraft,
  persistSharePayloadsNow,
  putSharePayload,
  restoreSharePayload,
  restoreSharePayloads,
  selectBoundedRestoreEntries,
  setSharePersistUserId,
  SHARE_PAYLOAD_MAX_ENTRIES,
  SHARE_TEXT_MAX_CHARS,
  SHARE_TEXT_PREVIEW_MAX_CHARS,
  type ShareId,
  sharePreviewText,
  subscribeAccountStagedShareClear,
  takeSharePayload,
} from './share-payload';
import {
  draftScope,
  flushDraft,
  isSharePayloadsDraft,
  isStringDraft,
  loadDraft,
  PENDING_SHARE_ID_DRAFT_KEY,
  saveDraft,
  SHARE_PAYLOADS_DRAFT_KEY,
} from '@/lib/persist/drafts';

vi.mock('expo-crypto', () => {
  let n = 0;
  return {
    randomUUID: () => {
      n += 1;
      return `id-${n}`;
    },
  };
});

// The drafts module (lazy-required by share-payload) imports the native
// encrypted-kv chain; the fake below mirrors the real upsert/list semantics
// (same harness as drafts.test.ts).
const kvStore = vi.hoisted(
  () => new Map<string, { scope: string; k: string; v: string; updatedAt: number }>()
);
const kvMock = vi.hoisted(() => ({
  isStorageEnvironmentError: vi.fn(() => false),
  getItem: vi.fn(async (_scope: string, _k: string): Promise<string | null> => null),
  getItems: vi.fn(
    async (_scope: string, _keys: readonly string[]): Promise<Map<string, string>> => new Map()
  ),
  setItem: vi.fn(async (_scope: string, _k: string, _v: string): Promise<void> => undefined),
  removeItem: vi.fn(async (_scope: string, _k: string): Promise<void> => undefined),
  removeItemIfValue: vi.fn(
    async (_scope: string, _k: string, _v: string): Promise<boolean> => false
  ),
  removeItems: vi.fn(async (_scope: string, _keys: readonly string[]): Promise<void> => undefined),
  listEntries: vi.fn(async (_scope: string): Promise<{ k: string; updatedAt: number }[]> => []),
  countEntries: vi.fn(async (_scope: string): Promise<number> => 0),
  listOldestKeys: vi.fn(
    async (_scope: string, _limit: number): Promise<{ k: string; updatedAt: number }[]> => []
  ),
  listBlankStringCandidates: vi.fn(
    async (
      _scope: string,
      _after: { k: string; updatedAt: number } | null,
      _limit: number
    ): Promise<{ k: string; v: string; updatedAt: number }[]> => []
  ),
}));

vi.mock('@/lib/persist/encrypted-kv', () => kvMock);

vi.mock('@sentry/react-native', () => ({
  captureException: vi.fn(),
}));

const expoFileSystemMock = vi.hoisted(() => {
  const files = new Map<string, string>();
  const File = vi.fn(function FileMock(_base: unknown, ...rest: unknown[]) {
    const uri =
      rest.length > 0 ? `${(_base as { uri: string }).uri}/${String(rest[0])}` : String(_base);
    return {
      uri,
      get exists() {
        return files.has(uri);
      },
      write(content: string) {
        files.set(uri, content);
      },
      textSync() {
        return files.get(uri) ?? '';
      },
      delete() {
        files.delete(uri);
      },
    };
  });
  return {
    File,
    Paths: { cache: { uri: 'file:///cache' } },
  };
});

vi.mock('expo-file-system', () => ({
  File: expoFileSystemMock.File,
  Paths: expoFileSystemMock.Paths,
}));

function storageKey(scope: string, k: string): string {
  return `${scope}\u0000${k}`;
}

let nextUpdatedAt = 1;

/** Drains pending microtasks and macrotasks so fire-and-forget async clears settle. */
async function drainAsync(): Promise<void> {
  await new Promise<void>(resolve => {
    setTimeout(resolve, 0);
  });
  await new Promise<void>(resolve => {
    setTimeout(resolve, 0);
  });
}

async function withDeleteTracking(run: (deleted: string[]) => Promise<void>): Promise<void> {
  const deleted: string[] = [];
  __setDeleteCachedFileForTests(async uri => {
    deleted.push(uri);
    await Promise.resolve();
  });
  try {
    await run(deleted);
  } finally {
    __resetSharePayloadStoreForTests();
  }
}

/**
 * Points the encrypted-KV mock at the in-memory store, so `saveDraft`,
 * `flushDraft` and `loadDraft` round-trip like the real storage layer.
 */
function armDraftStorage(): void {
  kvStore.clear();
  nextUpdatedAt = 1;
  kvMock.getItem.mockImplementation(
    async (scope, k) => kvStore.get(storageKey(scope, k))?.v ?? null
  );
  kvMock.getItems.mockImplementation(async (scope, keys) => {
    const found = new Map<string, string>();
    for (const key of keys) {
      const entry = kvStore.get(storageKey(scope, key));
      if (entry) {
        found.set(key, entry.v);
      }
    }
    return found;
  });
  kvMock.setItem.mockImplementation(async (scope, k, v) => {
    kvStore.set(storageKey(scope, k), { scope, k, v, updatedAt: nextUpdatedAt });
    nextUpdatedAt += 1;
  });
  kvMock.removeItem.mockImplementation(async (scope, k) => {
    kvStore.delete(storageKey(scope, k));
  });
  kvMock.getItems.mockImplementation(async (scope, keys) => {
    const found = new Map<string, string>();
    for (const key of keys) {
      const entry = kvStore.get(storageKey(scope, key));
      if (entry) {
        found.set(key, entry.v);
      }
    }
    return found;
  });
  kvMock.removeItemIfValue.mockImplementation(async (scope, k, v) => {
    const key = storageKey(scope, k);
    const entry = kvStore.get(key);
    if (entry?.v === v) {
      kvStore.delete(key);
      return true;
    }
    return false;
  });
  kvMock.removeItems.mockImplementation(async (scope, keys) => {
    for (const key of keys) {
      kvStore.delete(storageKey(scope, key));
    }
  });
  const rowsForScope = (scope: string) =>
    [...kvStore.values()]
      .filter(entry => entry.scope === scope)
      .toSorted((a, b) => a.updatedAt - b.updatedAt || (a.k < b.k ? -1 : Number(a.k > b.k)));
  kvMock.listEntries.mockImplementation(async scope =>
    rowsForScope(scope).map(entry => ({ k: entry.k, updatedAt: entry.updatedAt }))
  );
  kvMock.countEntries.mockImplementation(async scope => rowsForScope(scope).length);
  kvMock.listOldestKeys.mockImplementation(async (scope, limit) =>
    rowsForScope(scope)
      .slice(0, limit)
      .map(entry => ({ k: entry.k, updatedAt: entry.updatedAt }))
  );
  kvMock.listBlankStringCandidates.mockImplementation(async (scope, after, limit) =>
    rowsForScope(scope)
      .filter(entry => {
        try {
          const parsed: unknown = JSON.parse(entry.v);
          return typeof parsed === 'string' && !/[!-~]/.test(parsed);
        } catch {
          return false;
        }
      })
      .filter(
        entry =>
          after === null ||
          entry.updatedAt > after.updatedAt ||
          (entry.updatedAt === after.updatedAt && entry.k > after.k)
      )
      .slice(0, limit)
      .map(entry => ({ k: entry.k, v: entry.v, updatedAt: entry.updatedAt }))
  );
}

describe('composeShareText', () => {
  it('returns trimmed text', () => {
    expect(composeShareText({ text: '  hello  ', webUrl: null, meta: null, files: null })).toBe(
      'hello'
    );
  });

  it('returns empty string when text is blank and no webUrl', () => {
    expect(composeShareText({ text: '   ', webUrl: null, meta: null, files: null })).toBe('');
  });

  it('falls back to webUrl when text is empty', () => {
    expect(
      composeShareText({
        text: '  ',
        webUrl: 'https://example.com',
        meta: null,
        files: null,
      })
    ).toBe('https://example.com');
  });

  it('prefers non-empty text over webUrl', () => {
    expect(
      composeShareText({
        text: 'body',
        webUrl: 'https://example.com',
        meta: null,
        files: null,
      })
    ).toBe('body');
  });

  it('prefixes title when base is non-empty and does not already contain it', () => {
    expect(
      composeShareText({
        text: 'https://example.com',
        webUrl: null,
        meta: { title: 'Example' },
        files: null,
      })
    ).toBe('Example\nhttps://example.com');
  });

  it('does not re-prefix title when base already contains it', () => {
    expect(
      composeShareText({
        text: 'Example page https://example.com',
        webUrl: null,
        meta: { title: 'Example' },
        files: null,
      })
    ).toBe('Example page https://example.com');
  });

  it('does not add title when base is empty', () => {
    expect(
      composeShareText({
        text: '',
        webUrl: null,
        meta: { title: 'Example' },
        files: null,
      })
    ).toBe('');
  });

  it('clamps to SHARE_TEXT_MAX_CHARS last', () => {
    const long = 'a'.repeat(SHARE_TEXT_MAX_CHARS + 50);
    const composed = composeShareText({
      text: long,
      webUrl: null,
      meta: { title: 'T' },
      files: null,
    });
    expect(composed.length).toBe(SHARE_TEXT_MAX_CHARS);
    expect(composed.startsWith('T\n')).toBe(true);
  });
});

describe('sharePreviewText', () => {
  it('returns trimmed short text unchanged', () => {
    expect(sharePreviewText('  hello  ')).toBe('hello');
    expect(sharePreviewText('h'.repeat(SHARE_TEXT_PREVIEW_MAX_CHARS))).toBe(
      'h'.repeat(SHARE_TEXT_PREVIEW_MAX_CHARS)
    );
  });

  it('returns empty string for blank text', () => {
    expect(sharePreviewText(' \n\t ')).toBe('');
  });

  it('caps long text at the preview limit', () => {
    const long = 'a'.repeat(SHARE_TEXT_PREVIEW_MAX_CHARS + 50);
    const preview = sharePreviewText(long);
    expect(preview.length).toBe(SHARE_TEXT_PREVIEW_MAX_CHARS);
    expect(preview).toBe(long.slice(0, SHARE_TEXT_PREVIEW_MAX_CHARS));
  });

  it('trims before applying the preview cap', () => {
    const text = `  ${'b'.repeat(SHARE_TEXT_PREVIEW_MAX_CHARS)}\n`;
    const preview = sharePreviewText(text);
    expect(preview.length).toBe(SHARE_TEXT_PREVIEW_MAX_CHARS);
    expect(preview.startsWith('b')).toBe(true);
    expect(preview.endsWith('b')).toBe(true);
  });

  it('does not split a surrogate pair at the preview limit', () => {
    const emoji = '😀';
    const text = `${'a'.repeat(SHARE_TEXT_PREVIEW_MAX_CHARS - 1)}${emoji}`;
    const preview = sharePreviewText(text);
    expect(preview).toBe('a'.repeat(SHARE_TEXT_PREVIEW_MAX_CHARS - 1));
  });

  it('trims once and slices long text once at the preview bound', () => {
    const shared = 'c'.repeat(SHARE_TEXT_MAX_CHARS);
    const calls = { trim: 0, slices: [] as [number, number][] };
    const trimmed = {
      get length() {
        return shared.length;
      },
      slice(start: number, end: number) {
        calls.slices.push([start, end]);
        return shared.slice(start, end);
      },
      codePointAt(index: number) {
        return shared.codePointAt(index);
      },
    };
    const input = {
      trim() {
        calls.trim += 1;
        return trimmed;
      },
    } as unknown as string;

    const preview = sharePreviewText(input);
    expect(calls.trim).toBe(1);
    expect(calls.slices).toEqual([[0, SHARE_TEXT_PREVIEW_MAX_CHARS]]);
    expect(preview).toBe(shared.slice(0, SHARE_TEXT_PREVIEW_MAX_CHARS));
  });
});

describe('share payload store', () => {
  beforeEach(() => {
    __resetSharePayloadStoreForTests();
    vi.clearAllMocks();
  });

  it('put returns unique ids', () => {
    const a = putSharePayload({ text: 'a', files: [], failedFiles: [] });
    const b = putSharePayload({ text: 'b', files: [], failedFiles: [] });
    expect(a).not.toBe(b);
    expect(peekSharePayload(a)?.text).toBe('a');
    expect(peekSharePayload(b)?.text).toBe('b');
  });

  it('take is read-and-clear and returns null on second read or unknown id', () => {
    const id = putSharePayload({ text: 'once', files: [], failedFiles: [] });
    expect(takeSharePayload(id)).toEqual({
      payload: { text: 'once', files: [], failedFiles: [] },
      stagedUserId: null,
    });
    expect(takeSharePayload(id)).toBeNull();
    expect(takeSharePayload('missing')).toBeNull();
  });

  it('peek does not consume', () => {
    const id = putSharePayload({ text: 'peek', files: [], failedFiles: [] });
    expect(peekSharePayload(id)?.text).toBe('peek');
    expect(peekSharePayload(id)?.text).toBe('peek');
    expect(takeSharePayload(id)?.payload.text).toBe('peek');
  });

  it('clear is id-scoped', () => {
    const a = putSharePayload({ text: 'a', files: [], failedFiles: [] });
    const b = putSharePayload({ text: 'b', files: [], failedFiles: [] });
    clearSharePayload(a);
    expect(peekSharePayload(a)).toBeNull();
    expect(peekSharePayload(b)?.text).toBe('b');
  });

  it('restore puts a taken payload back under the same id, and a live id is never replaced', () => {
    const id = putSharePayload({
      text: 'restored',
      files: [{ name: 'photo.jpg', uri: 'file:///cache/photo.jpg' }],
      failedFiles: [],
    });
    const taken = takeSharePayload(id);
    expect(taken).not.toBeNull();
    expect(peekSharePayload(id)).toBeNull();

    if (taken !== null) {
      restoreSharePayload(id, taken.payload, taken.stagedUserId);
    }
    expect(peekSharePayload(id)?.text).toBe('restored');
    expect(peekSharePayload(id)?.files).toEqual([
      { name: 'photo.jpg', uri: 'file:///cache/photo.jpg' },
    ]);
    // The retry takes it exactly as staged, and the second take empties it.
    expect(takeSharePayload(id)?.payload.text).toBe('restored');
    expect(takeSharePayload(id)).toBeNull();

    const live = putSharePayload({ text: 'live', files: [], failedFiles: [] });
    restoreSharePayload(live, { text: 'stale', files: [], failedFiles: [] }, null);
    expect(peekSharePayload(live)?.text).toBe('live');
  });

  it('a restored payload obeys the entry cap like a fresh put', () => {
    const id = putSharePayload({ text: 'restored', files: [], failedFiles: [] });
    const taken = takeSharePayload(id);
    const others: string[] = [];
    for (let i = 0; i < SHARE_PAYLOAD_MAX_ENTRIES; i += 1) {
      others.push(putSharePayload({ text: `t-${i}`, files: [], failedFiles: [] }));
    }
    if (taken !== null) {
      restoreSharePayload(id, taken.payload, taken.stagedUserId);
    }
    expect(peekSharePayload(id)?.text).toBe('restored');
    const oldest = others[0];
    const newest = others.at(-1);
    expect(oldest).toBeDefined();
    expect(newest).toBeDefined();
    expect(peekSharePayload(oldest ?? '')).toBeNull();
    expect(peekSharePayload(newest ?? '')?.text).toBe(`t-${SHARE_PAYLOAD_MAX_ENTRIES - 1}`);
  });

  it('keeps a failed delivery inside the account that staged it', async () => {
    armDraftStorage();
    const deleted: string[] = [];
    __setDeleteCachedFileForTests(uri => {
      deleted.push(uri);
    });
    setSharePersistUserId('userA');
    const id = putSharePayload({
      text: 'staged-by-a',
      files: [{ name: 'a.jpg', uri: 'file:///cache/a.jpg' }],
      failedFiles: [],
    });
    const taken = takeSharePayload(id);

    // The account boundary runs while the upload is still in flight, so the
    // taken entry is not in the store when the boundary sweeps it.
    clearAccountStagedSharePayloads();
    setSharePersistUserId('userB');
    if (taken !== null) {
      restoreSharePayload(id, taken.payload, taken.stagedUserId);
    }

    expect(peekSharePayload(id)).toBeNull();
    // Nothing delivers the cache copy now, so the restore drops it.
    expect(deleted).toEqual(['file:///cache/a.jpg']);
    await persistSharePayloadsNow();
    const draftB = await loadDraft('userB', SHARE_PAYLOADS_DRAFT_KEY, isSharePayloadsDraft);
    expect(draftB?.entries[id]).toBeUndefined();
  });

  it('evicts oldest first beyond the cap', () => {
    const ids: string[] = [];
    for (let i = 0; i < SHARE_PAYLOAD_MAX_ENTRIES + 2; i += 1) {
      ids.push(putSharePayload({ text: `t-${i}`, files: [], failedFiles: [] }));
    }
    const first = ids[0];
    const second = ids[1];
    const third = ids[2];
    const last = ids.at(-1);
    expect(first).toBeDefined();
    expect(second).toBeDefined();
    expect(third).toBeDefined();
    expect(last).toBeDefined();
    expect(peekSharePayload(first ?? '')).toBeNull();
    expect(peekSharePayload(second ?? '')).toBeNull();
    expect(peekSharePayload(third ?? '')?.text).toBe('t-2');
    expect(peekSharePayload(last ?? '')?.text).toBe(`t-${SHARE_PAYLOAD_MAX_ENTRIES + 1}`);
  });

  it('clear deletes the payload file uris', async () => {
    await withDeleteTracking(async deleted => {
      const id = putSharePayload({
        text: 'with-files',
        files: [
          { name: 'a.jpg', uri: 'file:///cache/share-a.jpg' },
          { name: 'b.png', uri: 'file:///cache/share-b.png' },
        ],
        failedFiles: [],
      });
      clearSharePayload(id);
      await vi.waitFor(() => {
        expect(deleted).toEqual(['file:///cache/share-a.jpg', 'file:///cache/share-b.png']);
      });
    });
  });

  it('eviction of the oldest entry deletes that entry file uris', async () => {
    await withDeleteTracking(async deleted => {
      putSharePayload({
        text: 'oldest',
        files: [{ name: 'old.txt', uri: 'file:///cache/share-old.txt' }],
        failedFiles: [],
      });
      for (let i = 0; i < SHARE_PAYLOAD_MAX_ENTRIES; i += 1) {
        putSharePayload({ text: `keep-${i}`, files: [], failedFiles: [] });
      }
      await vi.waitFor(() => {
        expect(deleted).toEqual(['file:///cache/share-old.txt']);
      });
    });
  });

  it('take does not delete cache file uris', async () => {
    await withDeleteTracking(async deleted => {
      const id = putSharePayload({
        text: 'take-me',
        files: [{ name: 'kept.bin', uri: 'file:///cache/share-kept.bin' }],
        failedFiles: [],
      });
      expect(takeSharePayload(id)?.payload.files[0]?.uri).toBe('file:///cache/share-kept.bin');
      await Promise.resolve();
      expect(deleted).toEqual([]);
    });
  });

  it('clear after take is a no-op and does not delete cache uris', async () => {
    await withDeleteTracking(async deleted => {
      const id = putSharePayload({
        text: 'taken-then-cleared',
        files: [{ name: 'upload-me.bin', uri: 'file:///cache/share-upload-me.bin' }],
        failedFiles: [],
      });
      expect(takeSharePayload(id)?.payload.files[0]?.uri).toBe('file:///cache/share-upload-me.bin');
      expect(peekSharePayload(id)).toBeNull();
      // Composer may still be uploading; clear after take must not delete uris.
      clearSharePayload(id);
      await Promise.resolve();
      expect(deleted).toEqual([]);
    });
  });

  it('discardUnstoredSharePayload deletes copied file uris', async () => {
    await withDeleteTracking(async deleted => {
      discardUnstoredSharePayload({
        text: 'never-stored',
        files: [
          { name: 'a.jpg', uri: 'file:///cache/share-a.jpg' },
          { name: 'b.png', uri: 'file:///cache/share-b.png' },
        ],
        failedFiles: ['lost.pdf'],
      });
      await vi.waitFor(() => {
        expect(deleted).toEqual(['file:///cache/share-a.jpg', 'file:///cache/share-b.png']);
      });
    });
  });

  it('discardUnstoredSharePayload is a no-op for empty files', async () => {
    await withDeleteTracking(async deleted => {
      discardUnstoredSharePayload({
        text: 'text-only',
        files: [],
        failedFiles: ['lost.pdf'],
      });
      await Promise.resolve();
      expect(deleted).toEqual([]);
    });
  });
});

describe('share payload durable persistence', () => {
  beforeEach(() => {
    __resetSharePayloadStoreForTests();
    vi.clearAllMocks();
    armDraftStorage();
  });

  it('put persists a single draft write and scope count', async () => {
    setSharePersistUserId('u1');
    putSharePayload({ text: 'once', files: [], failedFiles: [] });
    await drainAsync();
    expect(kvMock.setItem).toHaveBeenCalledTimes(1);
    expect(kvMock.countEntries).toHaveBeenCalledTimes(1);
  });

  it('coalesces a same-account mutation burst into one latest snapshot write', async () => {
    setSharePersistUserId('u1');
    const ids: ShareId[] = [];
    for (let i = 0; i < SHARE_PAYLOAD_MAX_ENTRIES; i += 1) {
      ids.push(putSharePayload({ text: `burst-${i}`, files: [], failedFiles: [] }));
    }

    await persistSharePayloadsNow();

    expect(kvMock.setItem).toHaveBeenCalledTimes(1);
    const draft = await loadDraft('u1', SHARE_PAYLOADS_DRAFT_KEY, isSharePayloadsDraft);
    expect(draft?.order).toEqual(ids);
  });

  it('keeps an explicit persist barrier durable while an older write is in flight', async () => {
    setSharePersistUserId('u1');
    const baseSetItem = kvMock.setItem.getMockImplementation();
    const release = Promise.withResolvers<undefined>();
    let writes = 0;
    kvMock.setItem.mockImplementation(async (scope, k, v) => {
      writes += 1;
      if (writes === 1) {
        await release.promise;
      }
      await baseSetItem?.(scope, k, v);
    });

    const first = putSharePayload({ text: 'first', files: [], failedFiles: [] });
    await vi.waitFor(() => {
      expect(writes).toBe(1);
    });
    const second = putSharePayload({ text: 'second', files: [], failedFiles: [] });
    takeSharePayload(first);
    const barrier = persistSharePayloadsNow();
    release.resolve(undefined);
    await barrier;

    expect(writes).toBe(2);
    const draft = await loadDraft('u1', SHARE_PAYLOADS_DRAFT_KEY, isSharePayloadsDraft);
    expect(draft?.order).toEqual([second]);
  });

  it('does not resurrect a taken share when an account boundary crosses before its persist barrier', async () => {
    setSharePersistUserId('u1');
    const id = putSharePayload({ text: 'consumed', files: [], failedFiles: [] });
    await persistSharePayloadsNow();
    expect(takeSharePayload(id)?.payload.text).toBe('consumed');

    const barrier = persistSharePayloadsNow();
    clearAccountStagedSharePayloads();
    await barrier;
    await __awaitSharePayloadBoundaryRewritesForTests();

    __resetSharePayloadStoreForTests();
    setSharePersistUserId('u1');
    await restoreSharePayloads('u1');
    expect(peekSharePayload(id)).toBeNull();
  });

  it('keeps a pending removal durable when the boundary also rewrites retained shares', async () => {
    setSharePersistUserId('u1');
    const taken = putSharePayload({ text: 'consumed', files: [], failedFiles: [] });
    const retained = putSharePayload({ text: 'retained', files: [], failedFiles: [] });
    await persistSharePayloadsNow();
    expect(takeSharePayload(taken)?.payload.text).toBe('consumed');

    const barrier = persistSharePayloadsNow();
    clearAccountStagedSharePayloads();
    await barrier;
    // Wait for the boundary rewrite itself, not just the persist barrier, so
    // the assertions below cover the boundary path before resetting storage.
    await __awaitSharePayloadBoundaryRewritesForTests();

    const draft = await loadDraft('u1', SHARE_PAYLOADS_DRAFT_KEY, isSharePayloadsDraft);
    expect(draft?.entries[taken]).toBeUndefined();
    expect(draft?.entries[retained]?.text).toBe('retained');

    __resetSharePayloadStoreForTests();
    setSharePersistUserId('u1');
    await restoreSharePayloads('u1');
    expect(peekSharePayload(taken)).toBeNull();
    expect(peekSharePayload(retained)?.text).toBe('retained');
  });

  it('revalidates the account scope after waiting behind an in-flight draft write', async () => {
    armDraftStorage();
    setSharePersistUserId('userA');
    const retained = putSharePayload({ text: 'retained', files: [], failedFiles: [] });
    await persistSharePayloadsNow();

    const baseGetItem = kvMock.getItem.getMockImplementation();
    const releaseRead = Promise.withResolvers<boolean>();
    let holdNextRead = true;
    kvMock.getItem.mockImplementation(async (scope, k) => {
      if (holdNextRead) {
        holdNextRead = false;
        await releaseRead.promise;
      }
      return baseGetItem?.(scope, k) ?? null;
    });

    clearAccountStagedSharePayloads();
    await vi.waitFor(() => {
      expect(holdNextRead).toBe(false);
    });

    // The new share's snapshot queues behind the parked boundary rewrite.
    const fresh = putSharePayload({ text: 'fresh', files: [], failedFiles: [] });
    await drainAsync();
    // A second boundary clears the new share and advances the revision while
    // the snapshot is still waiting for the account's write queue.
    clearAccountStagedSharePayloads();

    releaseRead.resolve(true);
    await __awaitSharePayloadBoundaryRewritesForTests();

    const draft = await loadDraft('userA', SHARE_PAYLOADS_DRAFT_KEY, isSharePayloadsDraft);
    expect(draft?.entries[retained]?.text).toBe('retained');
    expect(draft?.entries[fresh]).toBeUndefined();
  });

  it('keeps a pending removal until the snapshot write is confirmed', async () => {
    armDraftStorage();
    setSharePersistUserId('userA');
    const consumed = putSharePayload({ text: 'consumed', files: [], failedFiles: [] });
    await persistSharePayloadsNow();

    expect(takeSharePayload(consumed)?.payload.text).toBe('consumed');
    // The allowed share text can exceed the 64 KB draft cap, so this snapshot
    // is skipped by serializeDraft and never reaches storage.
    putSharePayload({ text: 'x'.repeat(70_000), files: [], failedFiles: [] });
    await persistSharePayloadsNow();

    // The removal-only reconciliation fits under the draft cap and strips the
    // consumed share from the stored draft before the barrier settles.
    const persisted = await loadDraft('userA', SHARE_PAYLOADS_DRAFT_KEY, isSharePayloadsDraft);
    expect(persisted?.entries[consumed]).toBeUndefined();

    clearAccountStagedSharePayloads();
    await __awaitSharePayloadBoundaryRewritesForTests();

    __resetSharePayloadStoreForTests();
    setSharePersistUserId('userA');
    await restoreSharePayloads('userA');
    expect(peekSharePayload(consumed)).toBeNull();
  });

  it('keeps the persist barrier owed until a failed removal reconciliation is retried', async () => {
    armDraftStorage();
    setSharePersistUserId('userA');
    const consumed = putSharePayload({ text: 'consumed', files: [], failedFiles: [] });
    await persistSharePayloadsNow();
    expect(takeSharePayload(consumed)?.payload.text).toBe('consumed');

    kvMock.setItem.mockRejectedValueOnce(new Error('kv down'));
    putSharePayload({ text: 'x'.repeat(70_000), files: [], failedFiles: [] });
    let settled = false;
    const barrier = (async () => {
      await persistSharePayloadsNow();
      settled = true;
    })();
    await vi.waitFor(() => {
      expect(kvMock.setItem).toHaveBeenCalledTimes(2);
    });
    expect(settled).toBe(false);

    await vi.waitFor(
      () => {
        expect(settled).toBe(true);
      },
      { timeout: 2000 }
    );
    await barrier;
    const draft = await loadDraft('userA', SHARE_PAYLOADS_DRAFT_KEY, isSharePayloadsDraft);
    expect(draft?.entries[consumed]).toBeUndefined();
  });

  it('preserves a newer snapshot queued while a failing pass awaits storage', async () => {
    armDraftStorage();
    setSharePersistUserId('userA');
    const consumed = putSharePayload({ text: 'consumed', files: [], failedFiles: [] });
    await persistSharePayloadsNow();
    expect(takeSharePayload(consumed)?.payload.text).toBe('consumed');

    const baseSetItem = kvMock.setItem.getMockImplementation();
    let releaseFailure: () => void = () => undefined;
    const failureGate = new Promise<void>(resolve => {
      releaseFailure = resolve;
    });
    let writes = 0;
    kvMock.setItem.mockImplementation(async (scope, k, v) => {
      writes += 1;
      if (writes === 1) {
        await failureGate;
        throw new Error('kv down');
      }
      await baseSetItem?.(scope, k, v);
    });

    const first = putSharePayload({ text: 'first', files: [], failedFiles: [] });
    await vi.waitFor(() => {
      expect(writes).toBe(1);
    });

    const newer = putSharePayload({ text: 'newer', files: [], failedFiles: [] });
    const barrier = persistSharePayloadsNow();
    releaseFailure();
    await barrier;

    const draft = await loadDraft('userA', SHARE_PAYLOADS_DRAFT_KEY, isSharePayloadsDraft);
    expect(draft?.entries[first]?.text).toBe('first');
    expect(draft?.entries[newer]?.text).toBe('newer');
    expect(draft?.entries[consumed]).toBeUndefined();
  });

  it('keeps the barrier owed and keeps retrying when a removal stays unreconcilable until storage recovers', async () => {
    vi.useFakeTimers();
    try {
      armDraftStorage();
      setSharePersistUserId('userA');
      const consumed = putSharePayload({ text: 'consumed', files: [], failedFiles: [] });
      await persistSharePayloadsNow();
      expect(takeSharePayload(consumed)?.payload.text).toBe('consumed');

      const scope = draftScope('userA');
      const stored = kvStore.get(storageKey(scope, SHARE_PAYLOADS_DRAFT_KEY));
      if (stored === undefined) {
        throw new Error('expected a stored share draft');
      }
      kvStore.set(storageKey(scope, SHARE_PAYLOADS_DRAFT_KEY), {
        scope,
        k: SHARE_PAYLOADS_DRAFT_KEY,
        v: '{"unexpected":true}',
        updatedAt: 99,
      });

      putSharePayload({ text: 'x'.repeat(70_000), files: [], failedFiles: [] });
      let settled = false;
      const barrier = (async () => {
        await persistSharePayloadsNow();
        settled = true;
      })();
      await vi.advanceTimersByTimeAsync(0);
      expect(settled).toBe(false);

      // Past the initial five bounded backoffs the barrier stays owed and the
      // removal retry remains scheduled rather than being dropped.
      await vi.advanceTimersByTimeAsync(16_000);
      expect(settled).toBe(false);
      const callsAfterBudget = kvMock.getItem.mock.calls.length;
      await vi.advanceTimersByTimeAsync(20_000);
      expect(kvMock.getItem.mock.calls.length).toBeGreaterThan(callsAfterBudget);
      expect(settled).toBe(false);

      // Once the stored draft is readable again the next retry clears the
      // removal and settles the barrier.
      kvStore.set(storageKey(scope, SHARE_PAYLOADS_DRAFT_KEY), stored);
      await vi.advanceTimersByTimeAsync(10_000);
      await barrier;
      expect(settled).toBe(true);
      const draft = await loadDraft('userA', SHARE_PAYLOADS_DRAFT_KEY, isSharePayloadsDraft);
      expect(draft?.entries[consumed]).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('settles an owed persist barrier when a boundary rewrite clears the pending removal out of band', async () => {
    armDraftStorage();
    setSharePersistUserId('userA');
    const consumed = putSharePayload({ text: 'consumed', files: [], failedFiles: [] });
    await persistSharePayloadsNow();
    expect(takeSharePayload(consumed)?.payload.text).toBe('consumed');

    const scope = draftScope('userA');
    const stored = kvStore.get(storageKey(scope, SHARE_PAYLOADS_DRAFT_KEY));
    if (stored === undefined) {
      throw new Error('expected a stored share draft');
    }
    kvStore.set(storageKey(scope, SHARE_PAYLOADS_DRAFT_KEY), {
      scope,
      k: SHARE_PAYLOADS_DRAFT_KEY,
      v: '{"unexpected":true}',
      updatedAt: 99,
    });
    const getCallsBefore = kvMock.getItem.mock.calls.length;

    putSharePayload({ text: 'x'.repeat(70_000), files: [], failedFiles: [] });
    let settled = false;
    const barrier = (async () => {
      await persistSharePayloadsNow();
      settled = true;
    })();
    await vi.waitFor(() => {
      expect(kvMock.getItem.mock.calls.length).toBeGreaterThan(getCallsBefore);
    });
    expect(settled).toBe(false);

    // The boundary rewrite reconciles the now-readable draft, clears the
    // pending removal, and must release the barrier still owed for it.
    kvStore.set(storageKey(scope, SHARE_PAYLOADS_DRAFT_KEY), stored);
    clearAccountStagedSharePayloads();
    await __awaitSharePayloadBoundaryRewritesForTests();
    await barrier;
    expect(settled).toBe(true);

    const draft = await loadDraft('userA', SHARE_PAYLOADS_DRAFT_KEY, isSharePayloadsDraft);
    expect(draft?.entries[consumed]).toBeUndefined();
  });

  it('settles a barrier when a re-queued account succeeds after a failed write', async () => {
    armDraftStorage();
    setSharePersistUserId('userA');
    const consumed = putSharePayload({ text: 'consumed', files: [], failedFiles: [] });
    await persistSharePayloadsNow();
    expect(takeSharePayload(consumed)?.payload.text).toBe('consumed');

    const baseSetItem = kvMock.setItem.getMockImplementation();
    let releaseFailure: () => void = () => undefined;
    const failureGate = new Promise<void>(resolve => {
      releaseFailure = resolve;
    });
    let writes = 0;
    kvMock.setItem.mockImplementation(async (scope, k, v) => {
      writes += 1;
      if (writes === 1) {
        await failureGate;
        throw new Error('kv down');
      }
      await baseSetItem?.(scope, k, v);
    });

    // The oversized snapshot is skipped, then its removal reconciliation fails.
    putSharePayload({ text: 'x'.repeat(70_000), files: [], failedFiles: [] });
    await vi.waitFor(() => {
      expect(writes).toBe(1);
    });

    // The barrier re-queues the same account while its failed write awaits;
    // the next inner-loop pass succeeds and must clear the stale retry entry.
    let settled = false;
    const barrier = (async () => {
      await persistSharePayloadsNow();
      settled = true;
    })();
    releaseFailure();
    await vi.waitFor(
      () => {
        expect(settled).toBe(true);
      },
      { timeout: 2000 }
    );
    await barrier;
    expect(writes).toBe(2);
    const draft = await loadDraft('userA', SHARE_PAYLOADS_DRAFT_KEY, isSharePayloadsDraft);
    expect(draft?.entries[consumed]).toBeUndefined();
  });

  it('keeps a pending removal when the stored draft cannot be decoded', async () => {
    armDraftStorage();
    setSharePersistUserId('userA');
    const consumed = putSharePayload({ text: 'consumed', files: [], failedFiles: [] });
    await persistSharePayloadsNow();
    const scope = draftScope('userA');
    const stored = kvStore.get(storageKey(scope, SHARE_PAYLOADS_DRAFT_KEY));
    if (stored === undefined) {
      throw new Error('expected a stored share draft');
    }
    expect(takeSharePayload(consumed)?.payload.text).toBe('consumed');
    // A shape this build cannot decode must not look like an absent draft.
    kvStore.set(storageKey(scope, SHARE_PAYLOADS_DRAFT_KEY), {
      scope,
      k: SHARE_PAYLOADS_DRAFT_KEY,
      v: '{"unexpected":true}',
      updatedAt: 99,
    });

    clearAccountStagedSharePayloads();
    await __awaitSharePayloadBoundaryRewritesForTests();
    await drainAsync();

    // Restore the valid stored draft and let the boundary retry the removal.
    kvStore.set(storageKey(scope, SHARE_PAYLOADS_DRAFT_KEY), stored);
    clearAccountStagedSharePayloads();
    await __awaitSharePayloadBoundaryRewritesForTests();

    __resetSharePayloadStoreForTests();
    setSharePersistUserId('userA');
    await restoreSharePayloads('userA');
    expect(peekSharePayload(consumed)).toBeNull();
  });

  it('settles pending persist waiters when the store resets', async () => {
    armDraftStorage();
    setSharePersistUserId('userA');
    const baseSetItem = kvMock.setItem.getMockImplementation();
    const release = Promise.withResolvers<undefined>();
    let writes = 0;
    kvMock.setItem.mockImplementation(async (scope, k, v) => {
      writes += 1;
      if (writes === 1) {
        await release.promise;
      }
      await baseSetItem?.(scope, k, v);
    });

    putSharePayload({ text: 'held', files: [], failedFiles: [] });
    await vi.waitFor(() => {
      expect(writes).toBe(1);
    });
    const waiter = persistSharePayloadsNow();
    __resetSharePayloadStoreForTests();
    await expect(waiter).resolves.toBeUndefined();
    release.resolve(undefined);
    await drainAsync();
  });

  it('keeps account snapshots separate during an in-flight write race', async () => {
    setSharePersistUserId('u1');
    const baseSetItem = kvMock.setItem.getMockImplementation();
    const release = Promise.withResolvers<undefined>();
    let writes = 0;
    kvMock.setItem.mockImplementation(async (scope, k, v) => {
      writes += 1;
      if (writes === 1) {
        await release.promise;
      }
      await baseSetItem?.(scope, k, v);
    });

    const a = putSharePayload({ text: 'by-u1', files: [], failedFiles: [] });
    await vi.waitFor(() => {
      expect(writes).toBe(1);
    });
    setSharePersistUserId('u2');
    const b = putSharePayload({ text: 'by-u2', files: [], failedFiles: [] });
    const barrier = persistSharePayloadsNow();
    release.resolve(undefined);
    await barrier;

    const [draftA, draftB] = await Promise.all([
      loadDraft('u1', SHARE_PAYLOADS_DRAFT_KEY, isSharePayloadsDraft),
      loadDraft('u2', SHARE_PAYLOADS_DRAFT_KEY, isSharePayloadsDraft),
    ]);
    expect(draftA?.order).toEqual([a]);
    expect(draftB?.order).toEqual([b]);
  });

  it('put with eviction persists a single draft write and scope count', async () => {
    for (let i = 0; i < SHARE_PAYLOAD_MAX_ENTRIES; i += 1) {
      putSharePayload({ text: `seed-${i}`, files: [], failedFiles: [] });
    }
    await drainAsync();
    vi.clearAllMocks();
    setSharePersistUserId('u1');
    putSharePayload({ text: 'overflow', files: [], failedFiles: [] });
    await drainAsync();
    expect(kvMock.setItem).toHaveBeenCalledTimes(1);
    expect(kvMock.countEntries).toHaveBeenCalledTimes(1);
  });

  it('restore persists a single draft write and scope count', async () => {
    setSharePersistUserId('u1');
    restoreSharePayload('restored-id', { text: 'restored', files: [], failedFiles: [] }, 'u1');
    await drainAsync();
    expect(kvMock.setItem).toHaveBeenCalledTimes(1);
    expect(kvMock.countEntries).toHaveBeenCalledTimes(1);
  });

  it('put then restore fills peek', async () => {
    setSharePersistUserId('u1');
    const id = putSharePayload({ text: 'hello', files: [], failedFiles: [] });
    await persistSharePayloadsNow();
    // simulate process death (clears memory)
    __resetSharePayloadStoreForTests();
    // the identity resolves again before the restore runs
    setSharePersistUserId('u1');
    await restoreSharePayloads('u1');
    expect(peekSharePayload(id)?.text).toBe('hello');
  });

  it('take then restore returns null', async () => {
    setSharePersistUserId('u1');
    const id = putSharePayload({ text: 'consumed', files: [], failedFiles: [] });
    await persistSharePayloadsNow();
    expect(takeSharePayload(id)?.payload.text).toBe('consumed');
    await persistSharePayloadsNow();
    __resetSharePayloadStoreForTests();
    setSharePersistUserId('u1');
    await restoreSharePayloads('u1');
    expect(peekSharePayload(id)).toBeNull();
  });

  it('clear then restore returns null', async () => {
    setSharePersistUserId('u1');
    const id = putSharePayload({ text: 'abandoned', files: [], failedFiles: [] });
    await persistSharePayloadsNow();
    clearSharePayload(id);
    await persistSharePayloadsNow();
    __resetSharePayloadStoreForTests();
    setSharePersistUserId('u1');
    await restoreSharePayloads('u1');
    expect(peekSharePayload(id)).toBeNull();
  });

  it('evict beyond cap then restore lacks the oldest id', async () => {
    setSharePersistUserId('u1');
    const ids: string[] = [];
    for (let i = 0; i < SHARE_PAYLOAD_MAX_ENTRIES + 2; i += 1) {
      ids.push(putSharePayload({ text: `t-${i}`, files: [], failedFiles: [] }));
    }
    await persistSharePayloadsNow();
    __resetSharePayloadStoreForTests();
    setSharePersistUserId('u1');
    await restoreSharePayloads('u1');
    expect(peekSharePayload(ids[0] ?? '')).toBeNull();
    expect(peekSharePayload(ids[1] ?? '')).toBeNull();
    expect(peekSharePayload(ids.at(-1) ?? '')?.text).toBe(`t-${SHARE_PAYLOAD_MAX_ENTRIES + 1}`);
  });

  it('moves a restored file whose uri is missing into failedFiles', async () => {
    setSharePersistUserId('u1');
    const id = putSharePayload({
      text: 'with-files',
      files: [
        { name: 'present.jpg', uri: 'file:///cache/present.jpg' },
        { name: 'gone.png', uri: 'file:///cache/gone.png' },
      ],
      failedFiles: [],
    });
    await persistSharePayloadsNow();
    __resetSharePayloadStoreForTests();
    setSharePersistUserId('u1');
    __setCheckFileExistsForTests(uri => uri.includes('present'));
    await restoreSharePayloads('u1');
    const restored = peekSharePayload(id);
    expect(restored?.files.map(file => file.name)).toEqual(['present.jpg']);
    expect(restored?.failedFiles).toEqual(['gone.png']);
  });

  it('skips persistence while userId is empty', async () => {
    const id = putSharePayload({ text: 'signed-out', files: [], failedFiles: [] });
    expect(peekSharePayload(id)?.text).toBe('signed-out');
    await persistSharePayloadsNow();
    expect(kvMock.setItem).not.toHaveBeenCalled();
    __resetSharePayloadStoreForTests();
    // A signed-in restore finds no draft for the share staged while signed out.
    setSharePersistUserId('u1');
    await restoreSharePayloads('u1');
    expect(peekSharePayload(id)).toBeNull();
  });

  it('writes no account draft for a capture staged before an account resolved', async () => {
    const stagedOut = putSharePayload({ text: 'captured-out', files: [], failedFiles: [] });

    // The identity resolves and the account's snapshot is written.
    setSharePersistUserId('u1');
    await persistSharePayloadsNow();

    __resetSharePayloadStoreForTests();
    setSharePersistUserId('u1');
    await restoreSharePayloads('u1');
    expect(peekSharePayload(stagedOut)).toBeNull();
  });

  it('persists only the account entries when a signed-out capture shares the store', async () => {
    const stagedOut = putSharePayload({ text: 'captured-out', files: [], failedFiles: [] });
    setSharePersistUserId('u1');
    const owned = putSharePayload({ text: 'by-u1', files: [], failedFiles: [] });
    await persistSharePayloadsNow();

    __resetSharePayloadStoreForTests();
    setSharePersistUserId('u1');
    await restoreSharePayloads('u1');

    expect(peekSharePayload(stagedOut)).toBeNull();
    expect(peekSharePayload(owned)?.text).toBe('by-u1');
  });

  it('resumes the account draft beside a capture staged before an account resolved', async () => {
    setSharePersistUserId('userA');
    const owned = putSharePayload({ text: 'staged-by-a', files: [], failedFiles: [] });
    await persistSharePayloadsNow();

    // Sign-out: the account boundary drops its staged payload, draft stays.
    clearAccountStagedSharePayloads();
    setSharePersistUserId(null);
    const stagedOut = putSharePayload({ text: 'captured-out', files: [], failedFiles: [] });

    // Same-process sign-in as A restores A's draft for the cold start.
    setSharePersistUserId('userA');
    await restoreSharePayloads('userA');

    expect(peekSharePayload(owned)?.text).toBe('staged-by-a');
    expect(peekSharePayload(stagedOut)?.text).toBe('captured-out');

    // Consuming the capture snapshots the store; A's own entry must survive it.
    takeSharePayload(stagedOut);
    await drainAsync();
    const draft = await loadDraft('userA', SHARE_PAYLOADS_DRAFT_KEY, isSharePayloadsDraft);
    expect(draft?.entries[owned]?.text).toBe('staged-by-a');
  });

  it('restores nothing when other owners already fill the store', async () => {
    // The store is full of captures no account staged, so this account owns no
    // entry yet and there is no room for its retained ones.
    const live: string[] = [];
    for (let i = 0; i < SHARE_PAYLOAD_MAX_ENTRIES; i += 1) {
      live.push(putSharePayload({ text: `capture-${i}`, files: [], failedFiles: [] }));
    }
    saveDraft('userA', SHARE_PAYLOADS_DRAFT_KEY, {
      order: ['retained-1', 'retained-2'],
      entries: {
        'retained-1': { text: 'retained-1', files: [], failedFiles: [] },
        'retained-2': { text: 'retained-2', files: [], failedFiles: [] },
      },
    });
    await flushDraft('userA', SHARE_PAYLOADS_DRAFT_KEY);

    setSharePersistUserId('userA');
    await restoreSharePayloads('userA');

    expect(peekSharePayload('retained-1')).toBeNull();
    expect(peekSharePayload('retained-2')).toBeNull();
    expect(live.every(id => peekSharePayload(id) !== null)).toBe(true);
  });

  it('restores the newest retained entries that fit beside a live capture', async () => {
    // The account's draft holds more entries than the store can take, left by
    // that account's previous session.
    const owned = Array.from({ length: SHARE_PAYLOAD_MAX_ENTRIES + 1 }, (_, i) => `a-${i}`);
    saveDraft('userA', SHARE_PAYLOADS_DRAFT_KEY, {
      order: owned,
      entries: Object.fromEntries(owned.map(id => [id, { text: id, files: [], failedFiles: [] }])),
    });
    await flushDraft('userA', SHARE_PAYLOADS_DRAFT_KEY);

    // A capture the person is about to deliver, staged before the account resolved.
    const captureUri = 'file:///cache/capture.jpg';
    const stagedOut = putSharePayload({
      text: 'captured-out',
      files: [{ name: 'capture.jpg', uri: captureUri }],
      failedFiles: [],
    });
    const deleted: string[] = [];
    __setDeleteCachedFileForTests(uri => {
      deleted.push(uri);
    });

    setSharePersistUserId('userA');
    await restoreSharePayloads('userA');

    // The capture stays readable with its cache copy intact, the store holds the
    // cap, and the newest retained entries are the ones that fit.
    expect(peekSharePayload(stagedOut)?.text).toBe('captured-out');
    expect(deleted).toEqual([]);
    expect(peekSharePayload(owned.at(-1) ?? '')?.text).toBe(owned.at(-1));
    expect(peekSharePayload(owned[0] ?? '')).toBeNull();
    const live = owned.filter(id => peekSharePayload(id) !== null);
    expect(live.length).toBe(SHARE_PAYLOAD_MAX_ENTRIES - 1);
  });

  it('restores the hinted share when a newer retained entry competes for the last slot', async () => {
    // A capture the person is about to deliver holds a slot while no account
    // has resolved yet.
    setSharePersistUserId(null);
    putSharePayload({ text: 'captured-out', files: [], failedFiles: [] });

    // The account staged the share the hint names first, then handed a newer
    // one to the composer.
    setSharePersistUserId('u1');
    const hinted = putSharePayload({ text: 'hinted', files: [], failedFiles: [] });
    const newer = putSharePayload({ text: 'newer', files: [], failedFiles: [] });
    await persistSharePayloadsNow();
    await persistPendingShareIdDraft('u1', hinted);

    // Process death. The captures no account staged come back first and leave a
    // single free slot, which only the newer retained entry would have taken.
    __resetSharePayloadStoreForTests();
    setSharePersistUserId(null);
    const live: string[] = [];
    for (let i = 0; i < SHARE_PAYLOAD_MAX_ENTRIES - 2; i += 1) {
      live.push(putSharePayload({ text: `capture-${i}`, files: [], failedFiles: [] }));
    }
    live.push(putSharePayload({ text: 'captured-out', files: [], failedFiles: [] }));

    setSharePersistUserId('u1');
    await restoreSharePayloads('u1', hinted);

    // The hint survives because the gate can only re-open on it, the newer
    // entry is the one that did not fit, and the cap still holds.
    expect(peekSharePayload(hinted)?.text).toBe('hinted');
    expect(peekSharePayload(newer)).toBeNull();
    const staged = [...live, hinted, newer];
    expect(staged.filter(id => peekSharePayload(id) !== null).length).toBeLessThanOrEqual(
      SHARE_PAYLOAD_MAX_ENTRIES
    );
  });

  it('selects the hinted candidate first and skips non-positive room', () => {
    const items = ['a', 'b', 'c'];
    const select = (free: number, hint: string | null) =>
      selectBoundedRestoreEntries(items, item => item === hint, free);
    expect([select(0, 'a'), select(-2, 'a')]).toEqual([[], []]);
    expect(select(2, null)).toEqual(['b', 'c']);
    expect(select(2, 'missing')).toEqual(['b', 'c']);
    expect(select(2, 'a')).toEqual(['a', 'c']);
    expect(select(1, 'a')).toEqual(['a']);
  });

  it('never restores one capture under a second account', async () => {
    const stagedOut = putSharePayload({ text: 'captured-out', files: [], failedFiles: [] });

    setSharePersistUserId('userA');
    await persistSharePayloadsNow();
    clearAccountStagedSharePayloads();
    setSharePersistUserId('userB');
    await persistSharePayloadsNow();

    __resetSharePayloadStoreForTests();
    setSharePersistUserId('userA');
    await restoreSharePayloads('userA');
    expect(peekSharePayload(stagedOut)).toBeNull();

    __resetSharePayloadStoreForTests();
    setSharePersistUserId('userB');
    await restoreSharePayloads('userB');
    expect(peekSharePayload(stagedOut)).toBeNull();
  });

  it('a put landing during the restore read wins over the draft', async () => {
    setSharePersistUserId('u1');
    saveDraft('u1', SHARE_PAYLOADS_DRAFT_KEY, {
      order: ['draft-id'],
      entries: { 'draft-id': { text: 'draft-text', files: [], failedFiles: [] } },
    });
    await flushDraft('u1', SHARE_PAYLOADS_DRAFT_KEY);

    // Simulate process death: wipe the in-memory store, keep the draft.
    __resetSharePayloadStoreForTests();
    setSharePersistUserId('u1');

    // Start the restore; it suspends on the async draft read, so a put made
    // synchronously here runs during the read and must survive the fill.
    const restore = restoreSharePayloads('u1');
    const liveId = putSharePayload({ text: 'live', files: [], failedFiles: [] });

    await restore;

    expect(peekSharePayload(liveId)?.text).toBe('live');
  });

  it('restore of a truthy empty post-take draft does not clobber a live in-process payload', async () => {
    // u1 took their only share; the take persisted a truthy empty draft.
    setSharePersistUserId('u1');
    saveDraft('u1', SHARE_PAYLOADS_DRAFT_KEY, { order: [], entries: {} });
    await flushDraft('u1', SHARE_PAYLOADS_DRAFT_KEY);

    // Sign out; a signed-out share lands in memory only (persist no-ops).
    setSharePersistUserId(null);
    const liveId = putSharePayload({ text: 'live', files: [], failedFiles: [] });

    // Same-process login restores u1's empty draft.
    setSharePersistUserId('u1');
    await restoreSharePayloads('u1');

    expect(peekSharePayload(liveId)?.text).toBe('live');
  });

  it('restore for a different user does not eject a live payload', async () => {
    setSharePersistUserId('userA');
    const liveId = putSharePayload({ text: 'live-a', files: [], failedFiles: [] });
    await persistSharePayloadsNow();

    saveDraft('userB', SHARE_PAYLOADS_DRAFT_KEY, {
      order: ['draft-b'],
      entries: { 'draft-b': { text: 'draft-b-text', files: [], failedFiles: [] } },
    });
    await flushDraft('userB', SHARE_PAYLOADS_DRAFT_KEY);

    // The identity resolves to B before B's restore runs.
    setSharePersistUserId('userB');
    await restoreSharePayloads('userB');

    expect(peekSharePayload(liveId)?.text).toBe('live-a');
  });

  it('clearing one share never drops a different share pending id', async () => {
    setSharePersistUserId('u1');
    const a = putSharePayload({ text: 'a', files: [], failedFiles: [] });
    const b = putSharePayload({ text: 'b', files: [], failedFiles: [] });
    await persistSharePayloadsNow();

    // Persist the still-live share B as the pending id.
    saveDraft('u1', PENDING_SHARE_ID_DRAFT_KEY, b);
    await flushDraft('u1', PENDING_SHARE_ID_DRAFT_KEY);

    clearSharePayload(a);
    await drainAsync();
    expect(await loadDraft('u1', PENDING_SHARE_ID_DRAFT_KEY, isStringDraft)).toBe(b);

    clearSharePayload(b);
    await vi.waitFor(async () => {
      expect(await loadDraft('u1', PENDING_SHARE_ID_DRAFT_KEY, isStringDraft)).toBeNull();
    });
  });

  it('taking one share never drops a different share pending id', async () => {
    setSharePersistUserId('u1');
    const a = putSharePayload({ text: 'a', files: [], failedFiles: [] });
    const b = putSharePayload({ text: 'b', files: [], failedFiles: [] });
    await persistSharePayloadsNow();

    saveDraft('u1', PENDING_SHARE_ID_DRAFT_KEY, b);
    await flushDraft('u1', PENDING_SHARE_ID_DRAFT_KEY);

    expect(takeSharePayload(a)?.payload.text).toBe('a');
    await drainAsync();
    expect(await loadDraft('u1', PENDING_SHARE_ID_DRAFT_KEY, isStringDraft)).toBe(b);

    expect(takeSharePayload(b)?.payload.text).toBe('b');
    await vi.waitFor(async () => {
      expect(await loadDraft('u1', PENDING_SHARE_ID_DRAFT_KEY, isStringDraft)).toBeNull();
    });
  });

  it('commit clears only the committed id pending hint and keeps the payload', async () => {
    setSharePersistUserId('u1');
    const committed = putSharePayload({ text: 'committed', files: [], failedFiles: [] });
    const other = putSharePayload({ text: 'other', files: [], failedFiles: [] });
    await persistSharePayloadsNow();

    // The durable hint currently names the newer `other` share.
    saveDraft('u1', PENDING_SHARE_ID_DRAFT_KEY, other);
    await flushDraft('u1', PENDING_SHARE_ID_DRAFT_KEY);

    // Committing the committed id is value-scoped: it must not drop `other`.
    await clearPendingShareIdDraft(committed);
    expect(await loadDraft('u1', PENDING_SHARE_ID_DRAFT_KEY, isStringDraft)).toBe(other);
    // The committed payload stays staged for the navigator to deliver.
    expect(peekSharePayload(committed)?.text).toBe('committed');

    // Now the hint names the committed id: commit clears it, and the payload
    // still survives for the navigator.
    await persistPendingShareIdDraft('u1', committed);
    await clearPendingShareIdDraft(committed);
    expect(await loadDraft('u1', PENDING_SHARE_ID_DRAFT_KEY, isStringDraft)).toBeNull();
    expect(peekSharePayload(committed)?.text).toBe('committed');
  });

  it('clearing a superseded id cannot delete a newer pending id that is not yet flushed', async () => {
    setSharePersistUserId('u1');
    const a = putSharePayload({ text: 'a', files: [], failedFiles: [] });
    const b = putSharePayload({ text: 'b', files: [], failedFiles: [] });

    // a is the durable pending id; b is then saved but left unflushed so the
    // clear and the newer write overlap (the ordering the prior fix missed).
    saveDraft('u1', PENDING_SHARE_ID_DRAFT_KEY, a);
    await flushDraft('u1', PENDING_SHARE_ID_DRAFT_KEY);
    saveDraft('u1', PENDING_SHARE_ID_DRAFT_KEY, b);

    // Clearing the superseded a while b's write is still in flight leaves b.
    clearSharePayload(a);
    void flushDraft('u1', PENDING_SHARE_ID_DRAFT_KEY);

    await vi.waitFor(async () => {
      expect(await loadDraft('u1', PENDING_SHARE_ID_DRAFT_KEY, isStringDraft)).toBe(b);
    });
  });
});

describe('share payload account boundary', () => {
  beforeEach(() => {
    __resetSharePayloadStoreForTests();
    vi.clearAllMocks();
  });

  afterEach(() => {
    __resetSharePayloadStoreForTests();
  });

  it('drops a payload staged under an account', () => {
    setSharePersistUserId('userA');
    const id = putSharePayload({ text: 'by-a', files: [], failedFiles: [] });

    clearAccountStagedSharePayloads();

    expect(peekSharePayload(id)).toBeNull();
    expect(takeSharePayload(id)).toBeNull();
  });

  it('deletes the cache copies of each dropped payload', async () => {
    await withDeleteTracking(async deleted => {
      setSharePersistUserId('userA');
      const id = putSharePayload({
        text: 'by-a',
        files: [
          { name: 'one.jpg', uri: 'file:///cache/one.jpg' },
          { name: 'two.png', uri: 'file:///cache/two.png' },
        ],
        failedFiles: [],
      });

      clearAccountStagedSharePayloads();
      await drainAsync();

      expect(deleted).toEqual(['file:///cache/one.jpg', 'file:///cache/two.png']);
      expect(peekSharePayload(id)).toBeNull();
    });
  });

  it('keeps a payload staged while signed out so a same-process sign-in still opens the gate', () => {
    const id = putSharePayload({ text: 'captured-out', files: [], failedFiles: [] });

    clearAccountStagedSharePayloads();

    expect(peekSharePayload(id)?.text).toBe('captured-out');
  });

  it('drops the account payload and keeps the signed-out one in the same store', () => {
    const signedOut = putSharePayload({ text: 'captured-out', files: [], failedFiles: [] });
    setSharePersistUserId('userA');
    const accountId = putSharePayload({ text: 'by-a', files: [], failedFiles: [] });

    clearAccountStagedSharePayloads();

    expect(peekSharePayload(accountId)).toBeNull();
    expect(peekSharePayload(signedOut)?.text).toBe('captured-out');
  });

  it('notifies subscribers only when it dropped a staged payload', () => {
    const listener = vi.fn<(droppedIds: readonly ShareId[]) => void>();
    const unsubscribe = subscribeAccountStagedShareClear(listener);
    try {
      // Nothing staged: the boundary stays silent, so a share staged before an
      // account resolves keeps its pending slot in the root layout.
      clearAccountStagedSharePayloads();
      expect(listener).not.toHaveBeenCalled();

      setSharePersistUserId('userA');
      const id = putSharePayload({ text: 'by-a', files: [], failedFiles: [] });
      clearAccountStagedSharePayloads();
      expect(listener).toHaveBeenCalledTimes(1);
      expect(listener).toHaveBeenCalledWith([id]);
    } finally {
      unsubscribe();
    }
  });

  it('stops notifying after the subscriber leaves', () => {
    setSharePersistUserId('userA');
    putSharePayload({ text: 'by-a', files: [], failedFiles: [] });
    const listener = vi.fn<(droppedIds: readonly ShareId[]) => void>();
    subscribeAccountStagedShareClear(listener)();

    clearAccountStagedSharePayloads();

    expect(listener).not.toHaveBeenCalled();
  });

  it('reports only the account entry it dropped, keeping a signed-out capture readable', () => {
    const captureId = putSharePayload({ text: 'captured-out', files: [], failedFiles: [] });
    setSharePersistUserId('userA');
    const accountId = putSharePayload({ text: 'by-a', files: [], failedFiles: [] });
    const listener = vi.fn<(droppedIds: readonly ShareId[]) => void>();
    const unsubscribe = subscribeAccountStagedShareClear(listener);

    try {
      clearAccountStagedSharePayloads();

      expect(listener).toHaveBeenCalledTimes(1);
      const droppedIds = listener.mock.calls[0]?.[0] ?? [];
      expect(droppedIds).toEqual([accountId]);
      expect(droppedIds).not.toContain(captureId);
      expect(peekSharePayload(captureId)?.text).toBe('captured-out');
    } finally {
      unsubscribe();
    }
  });

  it('stops filling the store when an account boundary crosses during the read', async () => {
    setSharePersistUserId('userA');
    saveDraft('userA', SHARE_PAYLOADS_DRAFT_KEY, {
      order: ['a-id'],
      entries: { 'a-id': { text: 'draft-a', files: [], failedFiles: [] } },
    });
    await flushDraft('userA', SHARE_PAYLOADS_DRAFT_KEY);
    __resetSharePayloadStoreForTests();
    setSharePersistUserId('userA');

    // The restore suspends on the draft read; the boundary runs before the
    // hook's account prop changes, so the persist scope still names userA.
    const restore = restoreSharePayloads('userA');
    clearAccountStagedSharePayloads();
    await restore;

    expect(peekSharePayload('a-id')).toBeNull();
  });

  it('stops filling the store when the account changes during the read', async () => {
    setSharePersistUserId('userA');
    saveDraft('userA', SHARE_PAYLOADS_DRAFT_KEY, {
      order: ['a-id'],
      entries: { 'a-id': { text: 'draft-a', files: [], failedFiles: [] } },
    });
    await flushDraft('userA', SHARE_PAYLOADS_DRAFT_KEY);
    __resetSharePayloadStoreForTests();
    setSharePersistUserId('userA');

    // The restore suspends on the draft read; the account changes before it
    // fills.
    const restore = restoreSharePayloads('userA');
    clearAccountStagedSharePayloads();
    setSharePersistUserId('userB');
    await restore;

    expect(peekSharePayload('a-id')).toBeNull();
  });

  it('rewrites the retained draft so a missing copy becomes a failed name', async () => {
    armDraftStorage();
    setSharePersistUserId('userA');
    const id = putSharePayload({
      text: 'retained text',
      files: [{ name: 'photo.jpg', uri: 'file:///cache/photo.jpg' }],
      failedFiles: [],
    });
    await persistSharePayloadsNow();
    // A share copy is reaped before the boundary runs, so its uri is gone.
    __setCheckFileExistsForTests(() => false);

    clearAccountStagedSharePayloads();

    // The rewrite is fire-and-forget, so the draft settles when it lands.
    await vi.waitFor(async () => {
      const draft = await loadDraft('userA', SHARE_PAYLOADS_DRAFT_KEY, isSharePayloadsDraft);
      expect(draft?.entries[id]?.files).toEqual([]);
    });
    const draft = await loadDraft('userA', SHARE_PAYLOADS_DRAFT_KEY, isSharePayloadsDraft);
    // The entry stays in the draft and still resumes: only the uri left, and
    // the name it named reports as one the next sign-in could not reach.
    expect(draft?.order).toEqual([id]);
    expect(draft?.entries[id]?.text).toBe('retained text');
    expect(draft?.entries[id]?.failedFiles).toEqual(['photo.jpg']);
  });

  it('leaves a surviving copy in the rewritten draft', async () => {
    armDraftStorage();
    setSharePersistUserId('userA');
    const id = putSharePayload({
      text: 'retained text',
      files: [{ name: 'photo.jpg', uri: 'file:///cache/photo.jpg' }],
      failedFiles: [],
    });
    await persistSharePayloadsNow();
    __setCheckFileExistsForTests(() => true);
    const writesBefore = kvMock.setItem.mock.calls.length;

    clearAccountStagedSharePayloads();

    // Wait for the rewrite itself, so the assertions below cannot pass on the
    // draft the persist wrote before the boundary ran.
    await vi.waitFor(() => {
      expect(kvMock.setItem.mock.calls.length).toBeGreaterThan(writesBefore);
    });
    const draft = await loadDraft('userA', SHARE_PAYLOADS_DRAFT_KEY, isSharePayloadsDraft);
    expect(draft?.entries[id]?.files).toEqual([
      { name: 'photo.jpg', uri: 'file:///cache/photo.jpg' },
    ]);
    expect(draft?.entries[id]?.failedFiles).toEqual([]);
    expect(draft?.entries[id]?.text).toBe('retained text');
  });

  it('does not rewrite a draft for an account that is no longer the persist scope', async () => {
    armDraftStorage();
    setSharePersistUserId('userA');
    const id = putSharePayload({
      text: 'staged by a',
      files: [{ name: 'photo.jpg', uri: 'file:///cache/photo.jpg' }],
      failedFiles: [],
    });
    await persistSharePayloadsNow();
    __setCheckFileExistsForTests(() => false);

    // Hold the rewrite's draft read, so the scope change is guaranteed to land
    // between that read and the write it would otherwise make.
    const armedRead = kvMock.getItem.getMockImplementation();
    const readHeld = Promise.withResolvers<boolean>();
    let holdNextRead = true;
    kvMock.getItem.mockImplementation(async (scope, k) => {
      if (holdNextRead) {
        holdNextRead = false;
        await readHeld.promise;
      }
      return armedRead?.(scope, k) ?? null;
    });
    const readsBefore = kvMock.getItem.mock.calls.length;
    const writesBefore = kvMock.setItem.mock.calls.length;

    clearAccountStagedSharePayloads();
    // The boundary returns synchronously while its rewrite is parked on the
    // draft read; the scope moves before that read settles.
    await vi.waitFor(() => {
      expect(kvMock.getItem.mock.calls.length).toBeGreaterThan(readsBefore);
    });
    setSharePersistUserId('userB');
    readHeld.resolve(true);
    await drainAsync();

    // The rewrite read the draft and then declined to write it, so the draft is
    // exactly what the departing account left behind.
    expect(kvMock.setItem.mock.calls.length).toBe(writesBefore);
    const draft = await loadDraft('userA', SHARE_PAYLOADS_DRAFT_KEY, isSharePayloadsDraft);
    expect(draft?.entries[id]?.files).toEqual([
      { name: 'photo.jpg', uri: 'file:///cache/photo.jpg' },
    ]);
    expect(draft?.entries[id]?.failedFiles).toEqual([]);
  });
});

describe('pending share id draft helpers', () => {
  beforeEach(() => {
    __resetSharePayloadStoreForTests();
    vi.clearAllMocks();
    kvStore.clear();
    nextUpdatedAt = 1;
    kvMock.getItem.mockImplementation(
      async (scope, k) => kvStore.get(storageKey(scope, k))?.v ?? null
    );
    kvMock.setItem.mockImplementation(async (scope, k, v) => {
      kvStore.set(storageKey(scope, k), { scope, k, v, updatedAt: nextUpdatedAt });
      nextUpdatedAt += 1;
    });
    kvMock.removeItem.mockImplementation(async (scope, k) => {
      kvStore.delete(storageKey(scope, k));
    });
    kvMock.getItems.mockImplementation(async (scope, keys) => {
      const found = new Map<string, string>();
      for (const key of keys) {
        const entry = kvStore.get(storageKey(scope, key));
        if (entry) {
          found.set(key, entry.v);
        }
      }
      return found;
    });
    kvMock.removeItemIfValue.mockImplementation(async (scope, k, v) => {
      const key = storageKey(scope, k);
      const entry = kvStore.get(key);
      if (entry?.v === v) {
        kvStore.delete(key);
        return true;
      }
      return false;
    });
    kvMock.removeItems.mockImplementation(async (scope, keys) => {
      for (const key of keys) {
        kvStore.delete(storageKey(scope, key));
      }
    });
    const rowsForScope = (scope: string) =>
      [...kvStore.values()]
        .filter(entry => entry.scope === scope)
        .toSorted((a, b) => a.updatedAt - b.updatedAt || (a.k < b.k ? -1 : Number(a.k > b.k)));
    kvMock.listEntries.mockImplementation(async scope =>
      rowsForScope(scope).map(entry => ({ k: entry.k, updatedAt: entry.updatedAt }))
    );
    kvMock.countEntries.mockImplementation(async scope => rowsForScope(scope).length);
    kvMock.listOldestKeys.mockImplementation(async (scope, limit) =>
      rowsForScope(scope)
        .slice(0, limit)
        .map(entry => ({ k: entry.k, updatedAt: entry.updatedAt }))
    );
    kvMock.listBlankStringCandidates.mockImplementation(async (scope, after, limit) =>
      rowsForScope(scope)
        .filter(entry => {
          try {
            const parsed: unknown = JSON.parse(entry.v);
            return typeof parsed === 'string' && !/[!-~]/.test(parsed);
          } catch {
            return false;
          }
        })
        .filter(
          entry =>
            after === null ||
            entry.updatedAt > after.updatedAt ||
            (entry.updatedAt === after.updatedAt && entry.k > after.k)
        )
        .slice(0, limit)
        .map(entry => ({ k: entry.k, v: entry.v, updatedAt: entry.updatedAt }))
    );
  });

  it('persist then load returns the id', async () => {
    await persistPendingShareIdDraft('draft-u1', 'share-1');
    expect(await loadPendingShareIdDraft('draft-u1')).toBe('share-1');
  });

  it('a persisted id is still cleared by clearPendingShareIdDraft', async () => {
    await persistPendingShareIdDraft('draft-u2', 'share-2');
    setSharePersistUserId('draft-u2');
    await clearPendingShareIdDraft('share-2');
    expect(await loadPendingShareIdDraft('draft-u2')).toBeNull();
  });

  it('load returns null when nothing was written', async () => {
    expect(await loadPendingShareIdDraft('draft-u3')).toBeNull();
  });

  it('deduplicates overlapping and repeated pending-id clears', async () => {
    await persistPendingShareIdDraft('draft-u1', 'share-dup');
    setSharePersistUserId('draft-u1');
    vi.clearAllMocks();

    await Promise.all([
      clearPendingShareIdDraft('share-dup'),
      clearPendingShareIdDraft('share-dup'),
    ]);
    expect(kvMock.removeItemIfValue).toHaveBeenCalledTimes(1);

    await clearPendingShareIdDraft('share-dup');
    expect(kvMock.removeItemIfValue).toHaveBeenCalledTimes(1);
    expect(await loadPendingShareIdDraft('draft-u1')).toBeNull();
  });

  it('invalidates a confirmed clear when the id is re-armed', async () => {
    await persistPendingShareIdDraft('draft-u1', 'share-rearm');
    setSharePersistUserId('draft-u1');
    await clearPendingShareIdDraft('share-rearm');

    await persistPendingShareIdDraft('draft-u1', 'share-rearm');
    vi.clearAllMocks();
    await clearPendingShareIdDraft('share-rearm');

    expect(kvMock.removeItemIfValue).toHaveBeenCalledTimes(1);
    expect(await loadPendingShareIdDraft('draft-u1')).toBeNull();
  });

  it('expires a confirmed clear after its TTL', async () => {
    await persistPendingShareIdDraft('draft-u1', 'share-ttl');
    setSharePersistUserId('draft-u1');
    await clearPendingShareIdDraft('share-ttl');

    // Seed the id again without going through the re-arm invalidator so the
    // TTL is what lets the next clear through.
    kvStore.set(storageKey(draftScope('draft-u1'), PENDING_SHARE_ID_DRAFT_KEY), {
      scope: draftScope('draft-u1'),
      k: PENDING_SHARE_ID_DRAFT_KEY,
      v: JSON.stringify('share-ttl'),
      updatedAt: nextUpdatedAt,
    });
    nextUpdatedAt += 1;
    const nowSpy = vi
      .spyOn(Date, 'now')
      .mockReturnValue(Date.now() + PENDING_SHARE_ID_CLEAR_TTL_MS + 1);
    try {
      await clearPendingShareIdDraft('share-ttl');
    } finally {
      nowSpy.mockRestore();
    }

    expect(await loadPendingShareIdDraft('draft-u1')).toBeNull();
  });

  it('invalidates confirmed clears on an account change', async () => {
    await persistPendingShareIdDraft('draft-u1', 'share-account');
    setSharePersistUserId('draft-u1');
    await clearPendingShareIdDraft('share-account');

    setSharePersistUserId('draft-u2');
    setSharePersistUserId('draft-u1');
    vi.clearAllMocks();
    await clearPendingShareIdDraft('share-account');

    expect(kvMock.removeItemIfValue).toHaveBeenCalledTimes(1);
  });

  it('bounds confirmed clears to the share capacity', async () => {
    setSharePersistUserId('draft-u1');
    const ids = Array.from({ length: SHARE_PAYLOAD_MAX_ENTRIES + 1 }, (_, index) => `cap-${index}`);
    for (const id of ids) {
      // eslint-disable-next-line no-await-in-loop -- clears are sequenced to exercise capacity eviction in insertion order
      await clearPendingShareIdDraft(id);
    }
    vi.clearAllMocks();

    await clearPendingShareIdDraft(ids[0] ?? '');
    expect(kvMock.removeItemIfValue).toHaveBeenCalledTimes(1);

    await clearPendingShareIdDraft(ids.at(-1) ?? '');
    expect(kvMock.removeItemIfValue).toHaveBeenCalledTimes(1);
  });

  it('retries a failed pending-id clear', async () => {
    await persistPendingShareIdDraft('draft-u1', 'share-retry');
    setSharePersistUserId('draft-u1');
    vi.clearAllMocks();
    kvMock.removeItemIfValue.mockRejectedValueOnce(new Error('store busy'));

    await clearPendingShareIdDraft('share-retry');
    expect(kvMock.removeItemIfValue).toHaveBeenCalledTimes(1);

    await clearPendingShareIdDraft('share-retry');
    expect(kvMock.removeItemIfValue).toHaveBeenCalledTimes(2);
    expect(await loadPendingShareIdDraft('draft-u1')).toBeNull();
  });
});

describe('normalizeShareIntent', () => {
  it('copies files into cache paths rather than keeping share-container URIs', async () => {
    const incoming = 'file:///share-container/photo.jpg';
    const payload = await normalizeShareIntent(
      {
        text: null,
        webUrl: null,
        meta: null,
        files: [
          {
            fileName: 'photo.jpg',
            mimeType: 'image/jpeg',
            path: incoming,
            size: 12,
            width: null,
            height: null,
            duration: null,
          },
        ],
      },
      async ({ from, fileName }) => {
        expect(from).toBe(incoming);
        await Promise.resolve();
        return `file:///cache/copied-${fileName}`;
      }
    );

    expect(payload.files).toEqual([
      {
        name: 'photo.jpg',
        uri: 'file:///cache/copied-photo.jpg',
        mimeType: 'image/jpeg',
        size: 12,
      },
    ]);
    expect(payload.failedFiles).toEqual([]);
    const file = payload.files[0];
    expect(file).toBeDefined();
    expect(file?.uri).not.toBe(incoming);
    expect(file?.uri.includes('cache')).toBe(true);
  });
});
