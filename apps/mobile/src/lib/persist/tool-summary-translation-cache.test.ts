/* eslint-disable max-lines -- the clear barrier and abandoned-write regression cases extend the cache lifecycle suite */
/* eslint-disable require-await, @typescript-eslint/require-await -- the in-memory KV fake settles without await */
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

// The translation cache stores through the encrypted-kv module; the mock below
// is an in-memory per-scope store with the real map semantics, keeping the
// native SQLCipher chain out of this node suite.
const kvMock = vi.hoisted(() => {
  const scopes = new Map<string, Map<string, { v: string; updatedAt: number }>>();
  let clock = 0;
  return {
    scopes,
    getItem: vi.fn<(scope: string, k: string) => Promise<string | null>>(
      async (scope, k) => scopes.get(scope)?.get(k)?.v ?? null
    ),
    setItems: vi.fn(async (scope: string, items: { k: string; value: string }[]) => {
      let bucket = scopes.get(scope);
      if (!bucket) {
        bucket = new Map();
        scopes.set(scope, bucket);
      }
      for (const item of items) {
        clock += 1;
        bucket.set(item.k, { v: item.value, updatedAt: clock });
      }
    }),
    removeItems: vi.fn(async (scope: string, keys: string[]) => {
      const bucket = scopes.get(scope);
      if (!bucket) {
        return;
      }
      for (const k of keys) {
        bucket.delete(k);
      }
    }),
    removeItemIfValue: vi.fn(async (scope: string, k: string, v: string) => {
      const bucket = scopes.get(scope);
      if (bucket?.get(k)?.v !== v) {
        return false;
      }
      bucket.delete(k);
      return true;
    }),
    clearScope: vi.fn(async (scope: string) => {
      scopes.delete(scope);
    }),
    evictOldestEntries: vi.fn(async (scope: string, maxEntries: number) => {
      const bucket = scopes.get(scope);
      if (!bucket) {
        return 0;
      }
      const entries = [...bucket.entries()].toSorted(([, a], [, b]) => a.updatedAt - b.updatedAt);
      const overflow = entries.length - maxEntries;
      if (overflow <= 0) {
        return 0;
      }
      for (const [k] of entries.slice(0, overflow)) {
        bucket.delete(k);
      }
      return overflow;
    }),
    listEntries: vi.fn(async (scope: string) =>
      [...(scopes.get(scope)?.entries() ?? [])]
        .map(([k, entry]) => ({ k, updatedAt: entry.updatedAt }))
        .sort((a, b) => a.updatedAt - b.updatedAt)
    ),
    listValues: vi.fn(async (scope: string) =>
      [...(scopes.get(scope)?.values() ?? [])]
        .toSorted((a, b) => a.updatedAt - b.updatedAt)
        .map(entry => entry.v)
    ),
  };
});

vi.mock('@/lib/persist/encrypted-kv', () => ({
  getItem: kvMock.getItem,
  setItems: kvMock.setItems,
  removeItems: kvMock.removeItems,
  removeItemIfValue: kvMock.removeItemIfValue,
  clearScope: kvMock.clearScope,
  evictOldestEntries: kvMock.evictOldestEntries,
  listEntries: kvMock.listEntries,
  listValues: kvMock.listValues,
}));

/* eslint-disable import/first */
import { bumpAuthEpoch, currentAuthEpoch } from '@/lib/auth/auth-epoch';
import { TOOL_SUMMARY_TRANSLATION_CACHE_SCOPE } from '@/lib/storage-keys';
import {
  type CachedToolSummaryTranslation,
  clearToolSummaryTranslationsForSignOut,
  readToolSummaryTranslations,
  TOOL_SUMMARY_TRANSLATION_CACHE_CAP,
  TOOL_SUMMARY_TRANSLATION_SCOPE_CLEAR_TIMEOUT_MS,
  waitForToolSummaryTranslationClearBarrier,
  writeToolSummaryTranslations,
} from './tool-summary-translation-cache';
/* eslint-enable import/first */

const SCOPE = TOOL_SUMMARY_TRANSLATION_CACHE_SCOPE;
const ITEM_KEY = 'tt:de:kilo-auto/small:item-1:Ran the tests';

function makeEntry(
  overrides: Partial<CachedToolSummaryTranslation> = {}
): CachedToolSummaryTranslation {
  return {
    itemId: 'item-1',
    language: 'de',
    modelId: 'kilo-auto/small',
    text: 'Ran the tests',
    translation: 'Tests ausgeführt',
    storedAt: 1_700_000_000_000,
    ...overrides,
  };
}

function seed(entries: [string, string][]): void {
  kvMock.scopes.set(
    SCOPE,
    new Map(entries.map(([k, v], index) => [k, { v, updatedAt: index + 1 }]))
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  kvMock.scopes.clear();
});

describe('tool summary translation cache', () => {
  it('round-trips an entry under its item id key', async () => {
    const entry = makeEntry();

    await writeToolSummaryTranslations([entry]);

    await expect(readToolSummaryTranslations()).resolves.toEqual([entry]);
    expect(kvMock.setItems).toHaveBeenCalledWith(SCOPE, [
      { k: ITEM_KEY, value: JSON.stringify(entry) },
    ]);
  });

  it('reads an empty scope as no entries', async () => {
    await expect(readToolSummaryTranslations()).resolves.toEqual([]);
  });

  it('hydrates a full cache without per-entry native reads', async () => {
    const entries = Array.from({ length: TOOL_SUMMARY_TRANSLATION_CACHE_CAP }, (_, index) =>
      makeEntry({ itemId: `item-${index}` })
    );
    seed(entries.map(entry => [entry.itemId, JSON.stringify(entry)]));

    await expect(readToolSummaryTranslations()).resolves.toEqual(entries);
    expect(kvMock.getItem).not.toHaveBeenCalled();
    expect(kvMock.listValues).toHaveBeenCalledExactlyOnceWith(SCOPE);
  });

  it.each([{ language: 'fr' }, { modelId: 'other/model' }])(
    'keeps same-item translations distinct for %j',
    async variant => {
      const original = makeEntry();
      const changed = makeEntry(variant);
      await writeToolSummaryTranslations([original]);
      await writeToolSummaryTranslations([changed]);

      expect(kvMock.scopes.get(SCOPE)?.size).toBe(2);
      await expect(readToolSummaryTranslations()).resolves.toEqual([original, changed]);
    }
  );

  it('drops malformed values and keeps the valid ones', async () => {
    seed([
      [ITEM_KEY, JSON.stringify(makeEntry())],
      ['tt:de:kilo-auto/small:item-not-json:not-json', 'not-json'],
      ['tt:de:kilo-auto/small:item-wrong-shape:shape', '{"itemId":"item-wrong-shape"}'],
      [
        'tt:de:kilo-auto/small:item-bad-time:time',
        JSON.stringify({ ...makeEntry(), itemId: 'item-bad-time', storedAt: null }),
      ],
    ]);

    await expect(readToolSummaryTranslations()).resolves.toEqual([makeEntry()]);
  });

  it('swallows a KV read failure', async () => {
    seed([[ITEM_KEY, JSON.stringify(makeEntry())]]);
    kvMock.listValues.mockRejectedValueOnce(new Error('kv down'));

    await expect(readToolSummaryTranslations()).resolves.toEqual([]);
  });

  it('swallows a KV write failure', async () => {
    kvMock.setItems.mockRejectedValueOnce(new Error('kv down'));

    await expect(writeToolSummaryTranslations([makeEntry()])).resolves.toBeUndefined();
    await expect(readToolSummaryTranslations()).resolves.toEqual([]);
  });

  it('ignores an entry that fails validation', async () => {
    await writeToolSummaryTranslations([{ ...makeEntry(), storedAt: Number.NaN }]);

    expect(kvMock.setItems).not.toHaveBeenCalled();
    await expect(readToolSummaryTranslations()).resolves.toEqual([]);
  });

  it('rejects oversized text and translation on write and read', async () => {
    await writeToolSummaryTranslations([
      { ...makeEntry(), text: 'a'.repeat(501) },
      { ...makeEntry(), translation: 'a'.repeat(2001) },
    ]);
    expect(kvMock.setItems).not.toHaveBeenCalled();

    seed([
      [
        'tt:de:kilo-auto/small:item-big-text:big',
        JSON.stringify({ ...makeEntry(), text: 'a'.repeat(501) }),
      ],
      [
        'tt:de:kilo-auto/small:item-big-translation:big',
        JSON.stringify({ ...makeEntry(), translation: 'a'.repeat(2001) }),
      ],
    ]);
    await expect(readToolSummaryTranslations()).resolves.toEqual([]);
  });

  it('evicts the oldest entries beyond the cap and keeps the newest', async () => {
    const total = TOOL_SUMMARY_TRANSLATION_CACHE_CAP + 2;
    for (let index = 0; index < total; index += 1) {
      // Sequential writes keep `updated_at` strictly increasing so the evicted
      // entries are deterministic.
      // eslint-disable-next-line no-await-in-loop -- eviction order depends on write order.
      await writeToolSummaryTranslations([makeEntry({ itemId: `item-${index}` })]);
    }

    const keys = [...(kvMock.scopes.get(SCOPE)?.keys() ?? [])];
    expect(keys).toHaveLength(TOOL_SUMMARY_TRANSLATION_CACHE_CAP);
    expect(keys).not.toContain('tt:de:kilo-auto/small:item-0:Ran the tests');
    expect(keys).not.toContain('tt:de:kilo-auto/small:item-1:Ran the tests');
    expect(keys).toContain(`tt:de:kilo-auto/small:item-${total - 1}:Ran the tests`);
  });

  it('persists a batch in one setItems call and evicts through the bounded scope helper', async () => {
    const seeded = Array.from({ length: TOOL_SUMMARY_TRANSLATION_CACHE_CAP }, (_, index) =>
      makeEntry({ itemId: `item-${index}` })
    );
    await writeToolSummaryTranslations(seeded);
    kvMock.setItems.mockClear();
    kvMock.evictOldestEntries.mockClear();
    kvMock.listEntries.mockClear();
    kvMock.removeItems.mockClear();

    await writeToolSummaryTranslations([
      makeEntry({ itemId: 'item-new-1' }),
      makeEntry({ itemId: 'item-new-2' }),
    ]);

    expect(kvMock.setItems).toHaveBeenCalledTimes(1);
    expect(kvMock.setItems.mock.calls[0]?.[1]).toHaveLength(2);
    expect(kvMock.evictOldestEntries).toHaveBeenCalledTimes(1);
    expect(kvMock.evictOldestEntries).toHaveBeenCalledWith(
      SCOPE,
      TOOL_SUMMARY_TRANSLATION_CACHE_CAP
    );
    expect(kvMock.listEntries).not.toHaveBeenCalled();
    expect(kvMock.removeItems).not.toHaveBeenCalled();
    const keys = [...(kvMock.scopes.get(SCOPE)?.keys() ?? [])];
    expect(keys).not.toContain('tt:de:kilo-auto/small:item-0:Ran the tests');
    expect(keys).not.toContain('tt:de:kilo-auto/small:item-1:Ran the tests');
    expect(keys).toContain('tt:de:kilo-auto/small:item-new-2:Ran the tests');
  });

  it('drops malformed entries without failing valid siblings in the same batch', async () => {
    const valid = makeEntry({ itemId: 'item-valid' });
    await writeToolSummaryTranslations([
      valid,
      { ...makeEntry({ itemId: 'item-bad' }), storedAt: Number.NaN },
      makeEntry({ itemId: 'item-valid-2' }),
    ]);

    expect(kvMock.setItems).toHaveBeenCalledTimes(1);
    expect(kvMock.setItems.mock.calls[0]?.[1]).toHaveLength(2);
    const entries = await readToolSummaryTranslations();
    expect(entries.map(entry => entry.itemId).toSorted()).toEqual(['item-valid', 'item-valid-2']);
  });

  it('deduplicates duplicate keys last-write-wins within a batch', async () => {
    const first = makeEntry({ translation: 'Alt' });
    const last = makeEntry({ translation: 'Neu' });

    await writeToolSummaryTranslations([first, last]);

    expect(kvMock.setItems).toHaveBeenCalledTimes(1);
    expect(kvMock.setItems.mock.calls[0]?.[1]).toEqual([
      { k: ITEM_KEY, value: JSON.stringify(last) },
    ]);
    await expect(readToolSummaryTranslations()).resolves.toEqual([last]);
  });

  it('trims an over-cap batch to its newest entries before writing', async () => {
    const entries = Array.from({ length: TOOL_SUMMARY_TRANSLATION_CACHE_CAP + 3 }, (_, index) =>
      makeEntry({ itemId: `item-${index}` })
    );

    await writeToolSummaryTranslations(entries);

    expect(kvMock.setItems).toHaveBeenCalledTimes(1);
    expect(kvMock.setItems.mock.calls[0]?.[1]).toHaveLength(TOOL_SUMMARY_TRANSLATION_CACHE_CAP);
    const writtenKeys = ((kvMock.setItems.mock.calls[0]?.[1] ?? []) as { k: string }[]).map(
      item => item.k
    );
    expect(writtenKeys).not.toContain('tt:de:kilo-auto/small:item-0:Ran the tests');
    expect(writtenKeys).not.toContain('tt:de:kilo-auto/small:item-2:Ran the tests');
    expect(writtenKeys[0]).toBe('tt:de:kilo-auto/small:item-3:Ran the tests');
    expect(kvMock.scopes.get(SCOPE)?.size).toBe(TOOL_SUMMARY_TRANSLATION_CACHE_CAP);
  });

  it('does not touch KV for an empty or all-invalid batch', async () => {
    await writeToolSummaryTranslations([]);
    await writeToolSummaryTranslations([{ ...makeEntry(), storedAt: Number.NaN }]);

    expect(kvMock.setItems).not.toHaveBeenCalled();
    expect(kvMock.evictOldestEntries).not.toHaveBeenCalled();
    expect(kvMock.listEntries).not.toHaveBeenCalled();
  });

  it('keeps two entries apart that share the text but not the item id', async () => {
    await writeToolSummaryTranslations([
      makeEntry({ itemId: 'item-1' }),
      makeEntry({ itemId: 'item-2' }),
    ]);

    const entries = await readToolSummaryTranslations();
    expect(entries).toHaveLength(2);
    expect(entries.map(entry => entry.itemId).toSorted()).toEqual(['item-1', 'item-2']);
    expect(kvMock.setItems).toHaveBeenCalledWith(SCOPE, [
      {
        k: 'tt:de:kilo-auto/small:item-1:Ran the tests',
        value: JSON.stringify(makeEntry({ itemId: 'item-1' })),
      },
      {
        k: 'tt:de:kilo-auto/small:item-2:Ran the tests',
        value: JSON.stringify(makeEntry({ itemId: 'item-2' })),
      },
    ]);
  });

  it('keeps two entries apart that share the item id but not the source text', async () => {
    // A part whose source string changed: the write for the old text must not
    // replace the current text's entry, or a cold-start offline row misses its
    // translation.
    await writeToolSummaryTranslations([
      makeEntry({ text: 'Previous summary', translation: 'Alt' }),
    ]);
    await writeToolSummaryTranslations([
      makeEntry({ text: 'Current summary', translation: 'Neu' }),
    ]);

    const entries = await readToolSummaryTranslations();
    expect(entries).toHaveLength(2);
    expect(entries.map(entry => entry.text).toSorted()).toEqual([
      'Current summary',
      'Previous summary',
    ]);

    // A late write for the old text leaves the current text's entry intact.
    await writeToolSummaryTranslations([
      makeEntry({ text: 'Previous summary', translation: 'Alt' }),
    ]);
    const after = await readToolSummaryTranslations();
    const current = after.find(entry => entry.text === 'Current summary');
    expect(current?.translation).toBe('Neu');
  });

  it('sign-out clear drops the whole scope', async () => {
    await writeToolSummaryTranslations([
      makeEntry({ itemId: 'item-1' }),
      makeEntry({ itemId: 'item-2' }),
    ]);

    await clearToolSummaryTranslationsForSignOut();

    expect(kvMock.clearScope).toHaveBeenCalledWith(SCOPE);
    await expect(readToolSummaryTranslations()).resolves.toEqual([]);
  });

  it('clears a missing scope as a no-op', async () => {
    await expect(clearToolSummaryTranslationsForSignOut()).resolves.toBeUndefined();
    expect(kvMock.clearScope).toHaveBeenCalledWith(SCOPE);
  });

  it('swallows a KV clear failure so sign-out can continue', async () => {
    await writeToolSummaryTranslations([makeEntry()]);
    kvMock.clearScope.mockRejectedValueOnce(new Error('kv down'));

    await expect(clearToolSummaryTranslationsForSignOut()).resolves.toBeUndefined();
  });

  it('resolves the sign-out clear when the KV clear never settles', async () => {
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    // A native clear that never answers, as a hung SQLCipher operation would.
    kvMock.clearScope.mockImplementationOnce(
      // eslint-disable-next-line @typescript-eslint/promise-function-async -- the mock hands back a promise that never settles
      () => new Promise<void>(() => undefined)
    );
    await writeToolSummaryTranslations([makeEntry()]);

    let settled = false;
    const clear = (async () => {
      await clearToolSummaryTranslationsForSignOut();
      settled = true;
    })();
    await vi.advanceTimersByTimeAsync(TOOL_SUMMARY_TRANSLATION_SCOPE_CLEAR_TIMEOUT_MS + 1);
    await clear;

    expect(settled).toBe(true);
  });

  it('removes a write that lands after an auth transition cleared the scope', async () => {
    // A store write the sign-out drain would have abandoned: it is still in
    // flight when the scope is cleared, and lands afterwards.
    const gate = Promise.withResolvers<undefined>();
    kvMock.setItems.mockImplementationOnce(
      async (scope: string, items: { k: string; value: string }[]) => {
        await gate.promise;
        // The native write commits after the clear, as a slow SQLCipher write
        // would; without the fence the entry survives the clear.
        kvMock.scopes.set(
          scope,
          new Map(items.map(item => [item.k, { v: item.value, updatedAt: 1 }]))
        );
      }
    );

    // `persistTranslations` captures the epoch at dispatch, before the store
    // module can load.
    const dispatchedEpoch = currentAuthEpoch();
    const write = writeToolSummaryTranslations(
      [makeEntry({ itemId: 'item-late' })],
      dispatchedEpoch
    );

    // Sign-out (or a direct account switch) moves the epoch and clears the
    // scope while the write is still in flight.
    bumpAuthEpoch();
    await clearToolSummaryTranslationsForSignOut();

    gate.resolve(undefined);
    await write;

    // The late write must not have recreated the previous account's entry.
    await expect(readToolSummaryTranslations()).resolves.toEqual([]);
    expect(kvMock.removeItemIfValue).toHaveBeenCalledWith(
      SCOPE,
      'tt:de:kilo-auto/small:item-late:Ran the tests',
      JSON.stringify(makeEntry({ itemId: 'item-late' }))
    );
  });

  it('does not delete a newer same-key entry when the abandoned late write settles', async () => {
    // A store write the sign-out drain abandoned. Its value commits, but its
    // promise does not settle until the gate opens, so a newer write under the
    // current epoch can land on the same key in between.
    const gate = Promise.withResolvers<undefined>();
    kvMock.setItems.mockImplementationOnce(
      async (scope: string, items: { k: string; value: string }[]) => {
        let bucket = kvMock.scopes.get(scope);
        if (!bucket) {
          bucket = new Map();
          kvMock.scopes.set(scope, bucket);
        }
        for (const item of items) {
          bucket.set(item.k, { v: item.value, updatedAt: 1 });
        }
        await gate.promise;
      }
    );

    const dispatchedEpoch = currentAuthEpoch();
    const late = writeToolSummaryTranslations(
      [makeEntry({ itemId: 'item-shared' })],
      dispatchedEpoch
    );

    // The epoch moves and the scope is cleared while the write is unsettled.
    bumpAuthEpoch();
    await clearToolSummaryTranslationsForSignOut();

    // The next account reopens the same part under the current epoch: the same
    // item id and text produce the same key.
    const newer = makeEntry({
      itemId: 'item-shared',
      translation: 'Neu',
      storedAt: 1_700_000_001_000,
    });
    await writeToolSummaryTranslations([newer]);

    gate.resolve(undefined);
    await late;

    // The abandoned write must not delete the newer, valid entry.
    await expect(readToolSummaryTranslations()).resolves.toEqual([newer]);
  });

  it('keeps a write made under the current auth epoch', async () => {
    await writeToolSummaryTranslations([makeEntry({ itemId: 'item-current' })], currentAuthEpoch());

    await expect(readToolSummaryTranslations()).resolves.toEqual([
      makeEntry({ itemId: 'item-current' }),
    ]);
    expect(kvMock.removeItemIfValue).not.toHaveBeenCalled();
  });

  it('regression: an in-flight write removes itself after a clear without an auth epoch change', async () => {
    const gate = Promise.withResolvers<undefined>();
    kvMock.setItems.mockImplementationOnce(
      async (scope: string, items: { k: string; value: string }[]) => {
        await gate.promise;
        kvMock.scopes.set(
          scope,
          new Map(items.map(item => [item.k, { v: item.value, updatedAt: 1 }]))
        );
      }
    );
    const epoch = currentAuthEpoch();
    // Dispatch the write and the clear in the same tick: the write is pre-clear
    // and must start its store call before the clear begins.
    const write = writeToolSummaryTranslations([makeEntry({ itemId: 'item-late' })], epoch);
    expect(kvMock.setItems).toHaveBeenCalledTimes(1);

    // The clear must not wait for the pre-clear write, and the write must
    // remove its value because the clear generation moved even though the auth
    // epoch stayed the same.
    await expect(clearToolSummaryTranslationsForSignOut()).resolves.toBeUndefined();
    gate.resolve(undefined);
    await write;

    expect(kvMock.removeItemIfValue).toHaveBeenCalledWith(
      SCOPE,
      'tt:de:kilo-auto/small:item-late:Ran the tests',
      JSON.stringify(makeEntry({ itemId: 'item-late' }))
    );
    await expect(readToolSummaryTranslations()).resolves.toEqual([]);
  });

  it('regression: a read initiated during an active clear waits for the clear to settle', async () => {
    const gate = Promise.withResolvers<undefined>();
    kvMock.clearScope.mockImplementationOnce(async () => {
      await gate.promise;
    });
    const clear = clearToolSummaryTranslationsForSignOut();
    await vi.waitFor(() => {
      expect(kvMock.clearScope).toHaveBeenCalled();
    });

    const read = readToolSummaryTranslations();
    await Promise.resolve();
    await Promise.resolve();
    expect(kvMock.listValues).not.toHaveBeenCalled();

    gate.resolve(undefined);
    await clear;
    await expect(read).resolves.toEqual([]);
    expect(kvMock.listValues).toHaveBeenCalledTimes(1);
  });

  it('regression: waits for every overlapping clear before touching disk', async () => {
    const slowClear = Promise.withResolvers<undefined>();
    kvMock.clearScope.mockImplementationOnce(async () => {
      await slowClear.promise;
    });

    const first = clearToolSummaryTranslationsForSignOut();
    await vi.waitFor(() => {
      expect(kvMock.clearScope).toHaveBeenCalledTimes(1);
    });
    const second = clearToolSummaryTranslationsForSignOut();
    await second;

    // The newer clear finished, but the older clear is still in flight: a read
    // started now must wait for it rather than touch the scope it will wipe.
    const read = readToolSummaryTranslations();
    await Promise.resolve();
    await Promise.resolve();
    expect(kvMock.listValues).not.toHaveBeenCalled();

    slowClear.resolve(undefined);
    await first;
    await expect(read).resolves.toEqual([]);
  });

  it('regression: a write initiated during an active clear waits for the clear to settle', async () => {
    const gate = Promise.withResolvers<undefined>();
    kvMock.clearScope.mockImplementationOnce(async () => {
      await gate.promise;
    });
    const clear = clearToolSummaryTranslationsForSignOut();
    await vi.waitFor(() => {
      expect(kvMock.clearScope).toHaveBeenCalled();
    });

    const write = writeToolSummaryTranslations([makeEntry({ itemId: 'item-new' })]);
    await Promise.resolve();
    await Promise.resolve();
    expect(kvMock.setItems).not.toHaveBeenCalled();

    gate.resolve(undefined);
    await clear;
    await write;
    expect(kvMock.setItems).toHaveBeenCalledTimes(1);
    await expect(readToolSummaryTranslations()).resolves.toEqual([
      makeEntry({ itemId: 'item-new' }),
    ]);
  });

  it('regression: discards a write waiting behind clear 1 when clear 2 begins without an auth epoch change', async () => {
    const firstClearGate = Promise.withResolvers<undefined>();
    kvMock.clearScope.mockImplementationOnce(async () => {
      await firstClearGate.promise;
      kvMock.scopes.delete(SCOPE);
    });

    // Clear 1 (A -> B) is held open.
    const firstClear = clearToolSummaryTranslationsForSignOut();
    await vi.waitFor(() => {
      expect(kvMock.clearScope).toHaveBeenCalledTimes(1);
    });

    // A write for B enters during clear 1 and waits behind it at the same epoch.
    const epoch = currentAuthEpoch();
    const accountBEntry = makeEntry({ itemId: 'item-b', translation: 'Konto B' });
    const accountBWrite = writeToolSummaryTranslations([accountBEntry], epoch);
    await Promise.resolve();
    await Promise.resolve();
    expect(kvMock.setItems).not.toHaveBeenCalled();

    // Clear 2 (B -> C) runs without changing authEpoch while clear 1 is still
    // open, then a legitimate write for C enters after clear 2 started.
    const secondClear = clearToolSummaryTranslationsForSignOut();
    await secondClear;
    const accountCEntry = makeEntry({ itemId: 'item-c', translation: 'Konto C' });
    const accountCWrite = writeToolSummaryTranslations([accountCEntry], epoch);
    await Promise.resolve();
    await Promise.resolve();
    expect(kvMock.setItems).not.toHaveBeenCalled();

    // Releasing clear 1 must discard B's waiting write (generation moved from
    // 1 to 2) while allowing C's write (captured generation 2) to persist.
    firstClearGate.resolve(undefined);
    await firstClear;
    await accountBWrite;
    await accountCWrite;

    expect(kvMock.setItems).toHaveBeenCalledTimes(1);
    expect(kvMock.setItems).toHaveBeenCalledWith(SCOPE, [
      {
        k: 'tt:de:kilo-auto/small:item-c:Ran the tests',
        value: JSON.stringify(accountCEntry),
      },
    ]);
    await expect(readToolSummaryTranslations()).resolves.toEqual([accountCEntry]);
  });

  it('exposes the in-flight clear barrier until active scope clears settle', async () => {
    const clearGate = Promise.withResolvers<undefined>();
    kvMock.clearScope.mockImplementationOnce(async () => {
      await clearGate.promise;
    });

    const clear = clearToolSummaryTranslationsForSignOut();
    await vi.waitFor(() => {
      expect(kvMock.clearScope).toHaveBeenCalledTimes(1);
    });

    let barrierResolved = false;
    const barrierWait = (async () => {
      await waitForToolSummaryTranslationClearBarrier();
      barrierResolved = true;
    })();
    await Promise.resolve();
    await Promise.resolve();
    expect(barrierResolved).toBe(false);

    clearGate.resolve(undefined);
    await clear;
    await barrierWait;
    expect(barrierResolved).toBe(true);
  });
});
