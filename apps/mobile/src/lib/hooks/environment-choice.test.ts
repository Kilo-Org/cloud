/* eslint-disable max-lines -- pure rules and the storage-boundary suite share one mock harness */
import * as SecureStore from 'expo-secure-store';
import type * as ReactTypes from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { setProtectedDataAvailable } from '@/lib/protected-data';
import { LAST_CLOUD_ENVIRONMENT_KEY } from '@/lib/storage-keys';

const SCOPE = LAST_CLOUD_ENVIRONMENT_KEY;
const LEGACY_KEY = LAST_CLOUD_ENVIRONMENT_KEY;

const secureStore = vi.hoisted(() => new Map<string, string>());
const kvStore = vi.hoisted(() => new Map<string, string>());
const kvWrites = vi.hoisted(() => ({
  setItem: [] as { scope: string; k: string; v: string }[],
  removeItems: [] as { scope: string; keys: string[] }[],
}));

function kvKey(scope: string, key: string): string {
  return `${scope}\u0000${key}`;
}

const kvMock = vi.hoisted(() => ({
  getItem: vi.fn<(scope: string, k: string) => Promise<string | null>>(),
  getItems: vi.fn<(scope: string, keys: readonly string[]) => Promise<Map<string, string>>>(),
  setItem: vi.fn<(scope: string, k: string, v: string) => Promise<void>>(),
  removeItem: vi.fn<(scope: string, k: string) => Promise<void>>(),
  removeItems: vi.fn<(scope: string, keys: readonly string[]) => Promise<void>>(),
  clearScope: vi.fn<(scope: string) => Promise<void>>(),
  listEntries: vi.fn<(scope: string) => Promise<{ k: string; updatedAt: number }[]>>(),
}));

vi.mock('@/lib/persist/encrypted-kv', () => kvMock);

// The storage-boundary suite calls the hook directly instead of mounting a
// React tree; read the external-store snapshot without a render dispatcher.
vi.mock('react', async importOriginal => {
  const actual = await importOriginal<typeof ReactTypes>();
  return {
    ...actual,
    useSyncExternalStore: (
      _subscribe: (listener: () => void) => () => void,
      getSnapshot: () => Record<string, string>
    ) => getSnapshot(),
  };
});

vi.mock('expo-secure-store', () => ({
  getItemAsync: vi.fn<(key: string) => Promise<string | null>>(),
  setItemAsync: vi.fn<(key: string, value: string) => Promise<void>>(),
  deleteItemAsync: vi.fn<(key: string) => Promise<void>>(),
}));

const toastError = vi.hoisted(() => vi.fn());
vi.mock('@/lib/a11y/announcing-toast', () => ({
  announcingToast: { error: toastError },
}));

vi.mock('@/i18n', () => ({
  i18n: { t: (key: string) => key },
}));

const store = secureStore;
const kv = kvStore;

function installStorage(): void {
  vi.mocked(SecureStore.getItemAsync).mockImplementation(async key => {
    await Promise.resolve();
    return store.get(key) ?? null;
  });
  vi.mocked(SecureStore.setItemAsync).mockImplementation(async (key, value) => {
    await Promise.resolve();
    store.set(key, value);
  });
  vi.mocked(SecureStore.deleteItemAsync).mockImplementation(async key => {
    await Promise.resolve();
    store.delete(key);
  });
  kvMock.getItem.mockImplementation(async (scope, key) => {
    await Promise.resolve();
    return kv.get(kvKey(scope, key)) ?? null;
  });
  kvMock.getItems.mockImplementation(async (scope, keys) => {
    await Promise.resolve();
    const found = new Map<string, string>();
    for (const key of keys) {
      const value = kv.get(kvKey(scope, key));
      if (value !== undefined) {
        found.set(key, value);
      }
    }
    return found;
  });
  kvMock.setItem.mockImplementation(async (scope, key, value) => {
    await Promise.resolve();
    kvWrites.setItem.push({ scope, k: key, v: value });
    kv.set(kvKey(scope, key), value);
  });
  kvMock.removeItem.mockImplementation(async (scope, key) => {
    await Promise.resolve();
    kv.delete(kvKey(scope, key));
  });
  kvMock.removeItems.mockImplementation(async (scope, keys) => {
    await Promise.resolve();
    kvWrites.removeItems.push({ scope, keys: [...keys] });
    for (const key of keys) {
      kv.delete(kvKey(scope, key));
    }
  });
  kvMock.clearScope.mockImplementation(async scope => {
    await Promise.resolve();
    for (const key of kv.keys()) {
      if (key.startsWith(`${scope}\u0000`)) {
        kv.delete(key);
      }
    }
  });
  kvMock.listEntries.mockImplementation(async scope => {
    await Promise.resolve();
    const prefix = `${scope}\u0000`;
    return [...kv.keys()]
      .filter(key => key.startsWith(prefix))
      .map(key => ({ k: key.slice(prefix.length), updatedAt: 0 }));
  });
}

async function importFresh() {
  vi.resetModules();
  const [environmentChoice, saveChain, protectedData] = await Promise.all([
    import('./environment-choice'),
    import('@/lib/hooks/save-chain'),
    import('@/lib/protected-data'),
  ]);
  return {
    ...environmentChoice,
    protectedData,
    settle: () => saveChain.awaitSaveChain(SCOPE),
    hasPending: () => saveChain.hasInFlightSave(SCOPE),
  };
}

async function importFreshLocked() {
  vi.resetModules();
  const protectedData = await import('@/lib/protected-data');
  protectedData.setProtectedDataAvailable(false);
  const [environmentChoice, saveChain] = await Promise.all([
    import('./environment-choice'),
    import('@/lib/hooks/save-chain'),
  ]);
  return {
    ...environmentChoice,
    protectedData,
    settle: () => saveChain.awaitSaveChain(SCOPE),
    hasPending: () => saveChain.hasInFlightSave(SCOPE),
  };
}

/**
 * Advances fake timers until the save chain reaches an idle gap between
 * background retries, then waits for that slot to settle.
 */
async function settleThroughRetries(
  mod: { hasPending: () => boolean; settle: () => Promise<void> },
  maxSteps = 2_000
): Promise<void> {
  for (let step = 0; step < maxSteps; step += 1) {
    if (!mod.hasPending()) {
      // eslint-disable-next-line no-await-in-loop -- waiting out the slot is the loop exit
      await mod.settle();
      return;
    }
    // eslint-disable-next-line no-await-in-loop -- advance in small increments to stop at the retry gap
    await vi.advanceTimersByTimeAsync(50);
  }
  throw new Error('save chain did not reach an idle gap');
}

async function readChoiceKeys(): Promise<string[]> {
  const entries = await kvMock.listEntries(SCOPE);
  return entries.map(entry => entry.k);
}

function storedChoices(count: number): Record<string, string> {
  return Object.fromEntries(
    Array.from({ length: count }, (_, index) => [`personal|github|repo-${index}`, `env-${index}`])
  );
}

beforeEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  setProtectedDataAvailable(true);
  store.clear();
  kv.clear();
  kvWrites.setItem.length = 0;
  kvWrites.removeItems.length = 0;
  installStorage();
});

describe('withEnvironmentChoice', () => {
  it('records the pick against its repository', async () => {
    const mod = await importFresh();
    await mod.settle();
    expect(mod.withEnvironmentChoice({}, 'personal|github|a/b', 'env-1')).toEqual({
      'personal|github|a/b': 'env-1',
    });
  });

  it('moves a re-picked repository to the most recent position', async () => {
    const mod = await importFresh();
    await mod.settle();
    const stored = { 'personal|github|a/b': 'env-1', 'personal|github|c/d': 'env-2' };

    const next = mod.withEnvironmentChoice(stored, 'personal|github|a/b', 'env-3');

    expect(Object.keys(next)).toEqual(['personal|github|c/d', 'personal|github|a/b']);
    expect(next['personal|github|a/b']).toBe('env-3');
  });

  it('keeps the most recent repositories and drops the oldest past the cap', async () => {
    const mod = await importFresh();
    await mod.settle();
    const next = mod.withEnvironmentChoice(storedChoices(50), 'new|repo', 'env-new');

    expect(Object.keys(next)).toHaveLength(50);
    expect(Object.hasOwn(next, 'new|repo')).toBe(true);
    expect(Object.hasOwn(next, 'personal|github|repo-0')).toBe(false);
    expect(Object.hasOwn(next, 'personal|github|repo-1')).toBe(true);
  });

  it('keeps every entry under the cap', async () => {
    const mod = await importFresh();
    await mod.settle();
    const next = mod.withEnvironmentChoice(storedChoices(3), 'new|repo', 'env-new');

    expect(Object.keys(next)).toHaveLength(4);
  });
});

describe('withoutEnvironmentChoice', () => {
  it('drops only the named repository', async () => {
    const mod = await importFresh();
    await mod.settle();
    const stored = { 'personal|github|a/b': 'env-1', 'personal|github|c/d': 'env-2' };

    expect(mod.withoutEnvironmentChoice(stored, 'personal|github|a/b')).toEqual({
      'personal|github|c/d': 'env-2',
    });
  });

  it('returns the map unchanged when the key is absent', async () => {
    const mod = await importFresh();
    await mod.settle();
    const stored = { 'personal|github|a/b': 'env-1' };

    expect(mod.withoutEnvironmentChoice(stored, 'personal|github|c/d')).toEqual(stored);
  });
});

describe('parseStoredEnvironmentChoice', () => {
  it('reads the persisted map', async () => {
    const mod = await importFresh();
    await mod.settle();
    expect(mod.parseStoredEnvironmentChoice('{"personal|github|a/b":"env-1"}')).toEqual({
      'personal|github|a/b': 'env-1',
    });
  });

  it('drops entries that are not environment ids', async () => {
    const mod = await importFresh();
    await mod.settle();
    expect(mod.parseStoredEnvironmentChoice('{"a":"env-1","b":7,"c":null}')).toEqual({
      a: 'env-1',
    });
  });

  it('starts empty for a missing or unreadable value', async () => {
    const mod = await importFresh();
    await mod.settle();
    expect(mod.parseStoredEnvironmentChoice(null)).toEqual({});
    expect(mod.parseStoredEnvironmentChoice('not json')).toEqual({});
    expect(mod.parseStoredEnvironmentChoice('["env-1"]')).toEqual({});
  });
});

describe('module surface', () => {
  it('exports the public choice helpers without a test-only reset hook', async () => {
    const mod = await importFresh();
    await mod.settle();

    expect(mod.MAX_STORED_ENVIRONMENT_CHOICES).toBe(50);
    expect(typeof mod.withEnvironmentChoice).toBe('function');
    expect(typeof mod.withoutEnvironmentChoice).toBe('function');
    expect(typeof mod.parseStoredEnvironmentChoice).toBe('function');
    expect('resetEnvironmentChoicesForTests' in mod).toBe(false);
  });
});

describe('environment choices storage', () => {
  it('writes one repository row per save without rewriting unrelated choices', async () => {
    const mod = await importFresh();
    const { usePersistedEnvironmentChoice } = mod;
    const { saveEnvironmentChoice } = usePersistedEnvironmentChoice();

    for (let index = 0; index < 50; index += 1) {
      saveEnvironmentChoice(`personal|github|repo-${index}`, `env-${index}`);
      // eslint-disable-next-line no-await-in-loop -- each settled save is a distinct selection
      await mod.settle();
    }
    expect(await readChoiceKeys()).toHaveLength(50);

    kvWrites.setItem.length = 0;
    saveEnvironmentChoice('personal|github|repo-10', 'env-updated');
    await mod.settle();

    expect(kvWrites.setItem).toHaveLength(1);
    expect(kvWrites.setItem[0]?.k).toBe('personal|github|repo-10');
    expect(kvWrites.removeItems).toEqual([]);
    expect(usePersistedEnvironmentChoice().stored['personal|github|repo-10']).toBe('env-updated');
    expect(Object.keys(usePersistedEnvironmentChoice().stored)).toHaveLength(50);
  });

  it('keeps 50 rows in selection-recency order and evicts the oldest', async () => {
    const mod = await importFresh();
    const { saveEnvironmentChoice } = mod.usePersistedEnvironmentChoice();

    vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    for (let index = 0; index < 50; index += 1) {
      saveEnvironmentChoice(`personal|github|repo-${index}`, `env-${index}`);
      // eslint-disable-next-line no-await-in-loop -- each settled save is a distinct selection
      await mod.settle();
    }
    saveEnvironmentChoice('personal|github|new', 'env-new');
    await mod.settle();

    const keys = await readChoiceKeys();
    expect(keys).toHaveLength(50);
    expect(keys).not.toContain('personal|github|repo-0');
    expect(keys).toContain('personal|github|new');
    expect(Object.keys(mod.usePersistedEnvironmentChoice().stored).at(-1)).toBe(
      'personal|github|new'
    );
  });

  it('orders same-millisecond selections deterministically across restarts', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    const first = await importFresh();
    const { saveEnvironmentChoice } = first.usePersistedEnvironmentChoice();
    saveEnvironmentChoice('personal|github|a', 'env-a');
    await first.settle();
    saveEnvironmentChoice('personal|github|b', 'env-b');
    await first.settle();
    saveEnvironmentChoice('personal|github|a', 'env-a2');
    await first.settle();

    const restarted = await importFresh();
    await restarted.settle();
    expect(Object.keys(restarted.usePersistedEnvironmentChoice().stored)).toEqual([
      'personal|github|b',
      'personal|github|a',
    ]);
  });

  it('migrates the legacy map in order, drops invalid entries, and caps at 50', async () => {
    const legacyEntries: [string, unknown][] = [];
    for (let index = 0; index < 52; index += 1) {
      legacyEntries.push([`personal|github|repo-${index}`, `env-${index}`]);
      if (index % 10 === 0) {
        legacyEntries.push([`invalid-${index}`, 7]);
      }
    }
    store.set(LEGACY_KEY, JSON.stringify(Object.fromEntries(legacyEntries)));

    const mod = await importFresh();
    await mod.settle();

    const keys = await readChoiceKeys();
    expect(keys).toHaveLength(50);
    expect(keys).not.toContain('personal|github|repo-0');
    expect(keys).not.toContain('personal|github|repo-1');
    expect(keys).toContain('personal|github|repo-2');
    expect(keys.some(key => key.startsWith('invalid-'))).toBe(false);
    expect(store.has(LEGACY_KEY)).toBe(false);
    expect(Object.keys(mod.usePersistedEnvironmentChoice().stored)).toEqual(
      Array.from({ length: 50 }, (_, index) => `personal|github|repo-${index + 2}`)
    );
  });

  it('keeps an existing repository row over the legacy map during migration', async () => {
    kv.set(
      kvKey(SCOPE, 'personal|github|a'),
      JSON.stringify({ environmentId: 'env-newer', order: 100 })
    );
    store.set(LEGACY_KEY, JSON.stringify({ 'personal|github|a': 'env-old' }));

    const mod = await importFresh();
    await mod.settle();

    expect(mod.usePersistedEnvironmentChoice().stored).toEqual({
      'personal|github|a': 'env-newer',
    });
    expect(await readChoiceKeys()).toEqual(['personal|github|a']);
  });

  it('reconciles pending selections after migration and caps afterward', async () => {
    const legacy = storedChoices(50);
    store.set(LEGACY_KEY, JSON.stringify(legacy));
    const gate = Promise.withResolvers<undefined>();
    vi.mocked(SecureStore.getItemAsync).mockImplementation(async key => {
      if (key === LEGACY_KEY) {
        await gate.promise;
      }
      await Promise.resolve();
      return store.get(key) ?? null;
    });

    const mod = await importFresh();
    // Selections made while the legacy read/migration is still pending.
    mod
      .usePersistedEnvironmentChoice()
      .saveEnvironmentChoice('personal|github|repo-10', 'env-pending');
    mod
      .usePersistedEnvironmentChoice()
      .saveEnvironmentChoice('personal|github|pending', 'env-pending-new');
    gate.resolve(undefined);
    await mod.settle();

    const keys = await readChoiceKeys();
    expect(keys).toHaveLength(50);
    expect(keys).not.toContain('personal|github|repo-0');
    expect(keys).toContain('personal|github|repo-10');
    expect(keys).toContain('personal|github|pending');
    expect(mod.usePersistedEnvironmentChoice().stored).toMatchObject({
      'personal|github|repo-10': 'env-pending',
      'personal|github|pending': 'env-pending-new',
    });
    expect(Object.keys(mod.usePersistedEnvironmentChoice().stored).at(-1)).toBe(
      'personal|github|pending'
    );
  });

  it('preserves pending removals across migration', async () => {
    store.set(
      LEGACY_KEY,
      JSON.stringify({ 'personal|github|a': 'env-a', 'personal|github|b': 'env-b' })
    );
    const gate = Promise.withResolvers<undefined>();
    vi.mocked(SecureStore.getItemAsync).mockImplementation(async key => {
      if (key === LEGACY_KEY) {
        await gate.promise;
      }
      await Promise.resolve();
      return store.get(key) ?? null;
    });

    const mod = await importFresh();
    mod.forgetEnvironmentChoice('personal|github|a');
    gate.resolve(undefined);
    await mod.settle();

    expect(Object.keys(mod.usePersistedEnvironmentChoice().stored)).toEqual(['personal|github|b']);
    expect(await readChoiceKeys()).toEqual(['personal|github|b']);
  });

  it('caps overflowing stored rows on load and removes the evicted rows', async () => {
    for (let index = 0; index < 55; index += 1) {
      kv.set(
        kvKey(SCOPE, `personal|github|stored-${index}`),
        JSON.stringify({ environmentId: `env-${index}`, order: index + 1 })
      );
    }

    const mod = await importFresh();
    await mod.settle();

    const keys = await readChoiceKeys();
    expect(keys).toHaveLength(50);
    expect(keys).not.toContain('personal|github|stored-0');
    expect(keys).not.toContain('personal|github|stored-4');
    expect(keys).toContain('personal|github|stored-5');
    expect(Object.keys(mod.usePersistedEnvironmentChoice().stored)).toHaveLength(50);
  });

  it('does not replay stale legacy choices after a failed legacy delete', async () => {
    store.set(LEGACY_KEY, JSON.stringify({ 'personal|github|a': 'env-old' }));
    vi.mocked(SecureStore.deleteItemAsync).mockImplementation(async key => {
      if (key === LEGACY_KEY) {
        throw new Error('delete refused');
      }
      await Promise.resolve();
      store.delete(key);
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const mod = await importFresh();
    await vi.advanceTimersByTimeAsync(2_000);
    await mod.settle();
    vi.useRealTimers();
    installStorage();

    expect(store.has(LEGACY_KEY)).toBe(true);
    expect(mod.usePersistedEnvironmentChoice().stored['personal|github|a']).toBe('env-old');
    mod.usePersistedEnvironmentChoice().saveEnvironmentChoice('personal|github|a', 'env-new');
    await mod.settle();

    vi.mocked(SecureStore.deleteItemAsync).mockImplementation(async key => {
      await Promise.resolve();
      store.delete(key);
    });
    const restarted = await importFresh();
    await restarted.settle();

    expect(restarted.usePersistedEnvironmentChoice().stored['personal|github|a']).toBe('env-new');
  });

  it('clears both stores and fences writes made before the clear', async () => {
    const mod = await importFresh();
    const { saveEnvironmentChoice } = mod.usePersistedEnvironmentChoice();
    saveEnvironmentChoice('personal|github|a', 'env-a');
    await mod.settle();
    store.set(LEGACY_KEY, JSON.stringify({ 'personal|github|legacy': 'env-legacy' }));

    const clear = mod.clearEnvironmentChoices();
    expect(mod.usePersistedEnvironmentChoice().stored).toEqual({});
    await clear;
    await mod.settle();

    expect(await readChoiceKeys()).toEqual([]);
    expect(store.has(LEGACY_KEY)).toBe(false);
    expect(mod.usePersistedEnvironmentChoice().stored).toEqual({});
  });

  it('recovers a failed clear on restart without exposing previous choices', async () => {
    const mod = await importFresh();
    const { saveEnvironmentChoice } = mod.usePersistedEnvironmentChoice();
    saveEnvironmentChoice('personal|github|a', 'env-a');
    await mod.settle();
    vi.mocked(SecureStore.deleteItemAsync).mockImplementation(async key => {
      if (key === LEGACY_KEY) {
        throw new Error('delete refused');
      }
      await Promise.resolve();
      store.delete(key);
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const clear = mod.clearEnvironmentChoices();
    await vi.advanceTimersByTimeAsync(2_000);
    await clear;
    vi.useRealTimers();
    installStorage();

    const restarted = await importFresh();
    await restarted.settle();

    expect(restarted.usePersistedEnvironmentChoice().stored).toEqual({});
    expect(await readChoiceKeys()).toEqual([]);
    expect(store.has(LEGACY_KEY)).toBe(false);
  });

  it('recovers a pending clear when initialization retries after unlock', async () => {
    const markerKey = `${SCOPE}-clear-pending`;
    store.set(markerKey, '1');
    store.set(LEGACY_KEY, JSON.stringify({ 'personal|github|legacy': 'env-legacy' }));
    vi.mocked(SecureStore.deleteItemAsync).mockImplementation(async key => {
      if (key === LEGACY_KEY) {
        throw new Error('delete refused');
      }
      await Promise.resolve();
      store.delete(key);
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const mod = await importFreshLocked();
      await vi.advanceTimersByTimeAsync(4_000);
      await mod.settle();
      expect(store.has(LEGACY_KEY)).toBe(true);
      expect(mod.usePersistedEnvironmentChoice().stored).toEqual({});

      installStorage();
      mod.protectedData.setProtectedDataAvailable(true);
      await vi.advanceTimersByTimeAsync(4_000);
      await mod.settle();

      expect(store.has(LEGACY_KEY)).toBe(false);
      expect(store.has(markerKey)).toBe(false);
      mod.usePersistedEnvironmentChoice().saveEnvironmentChoice('personal|github|a', 'env-a');
      await mod.settle();
      expect(mod.usePersistedEnvironmentChoice().stored).toEqual({
        'personal|github|a': 'env-a',
      });
    } finally {
      vi.useRealTimers();
      installStorage();
    }
  });

  it('retries failed initialization while unlocked without an unlock transition', async () => {
    kv.set(kvKey(SCOPE, 'personal|github|a'), JSON.stringify({ environmentId: 'env-a', order: 1 }));
    kvMock.listEntries.mockRejectedValueOnce(new Error('transient read failure'));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const mod = await importFresh();
      await mod.settle();
      expect(mod.usePersistedEnvironmentChoice().stored).toEqual({});

      await vi.advanceTimersByTimeAsync(1_000);
      await mod.settle();
      expect(mod.usePersistedEnvironmentChoice().stored).toEqual({
        'personal|github|a': 'env-a',
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('retries a pending durable clear while unlocked without an unlock transition', async () => {
    const mod = await importFresh();
    await mod.settle();
    const { saveEnvironmentChoice } = mod.usePersistedEnvironmentChoice();
    saveEnvironmentChoice('personal|github|old', 'env-old');
    await mod.settle();
    store.set(LEGACY_KEY, JSON.stringify({ 'personal|github|legacy': 'env-legacy' }));
    const markerKey = `${SCOPE}-clear-pending`;
    const legacyMarkerKey = `${SCOPE}-legacy-migration-done`;
    const clearFenceScope = `${SCOPE}:clear-fence`;
    const legacyMigrationScope = `${SCOPE}:legacy-migration`;
    vi.mocked(SecureStore.setItemAsync).mockImplementation(async key => {
      if (key === markerKey || key === legacyMarkerKey) {
        throw new Error('keychain locked');
      }
      await Promise.resolve();
      store.set(key, '1');
    });
    vi.mocked(SecureStore.deleteItemAsync).mockImplementation(async key => {
      if (key === LEGACY_KEY) {
        throw new Error('delete refused');
      }
      await Promise.resolve();
      store.delete(key);
    });
    vi.mocked(kvMock.setItem).mockImplementation(async (scope, key, value) => {
      if (scope === clearFenceScope || scope === legacyMigrationScope) {
        throw new Error('kv refused');
      }
      await Promise.resolve();
      kv.set(kvKey(scope, key), value);
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const clear = mod.clearEnvironmentChoices();
      await vi.advanceTimersByTimeAsync(16_000);
      await clear;
      expect(store.has(LEGACY_KEY)).toBe(true);
      expect(await readChoiceKeys()).toEqual([]);

      installStorage();
      await vi.advanceTimersByTimeAsync(16_000);
      await mod.settle();

      expect(store.has(LEGACY_KEY)).toBe(false);
      expect(store.has(markerKey)).toBe(false);
      expect(await readChoiceKeys()).toEqual([]);
    } finally {
      vi.useRealTimers();
      installStorage();
    }
  });

  it('discards a save started while a clear is in flight', async () => {
    const mod = await importFresh();
    await mod.settle();
    const gate = Promise.withResolvers<undefined>();
    const started = Promise.withResolvers<undefined>();
    const baseClearScope = kvMock.clearScope.getMockImplementation();
    let gated = false;
    kvMock.clearScope.mockImplementation(async scope => {
      if (!gated) {
        gated = true;
        started.resolve(undefined);
        await gate.promise;
      }
      await baseClearScope?.(scope);
    });
    try {
      const clear = mod.clearEnvironmentChoices();
      await started.promise;
      mod.usePersistedEnvironmentChoice().saveEnvironmentChoice('personal|github|new', 'env-new');
      gate.resolve(undefined);
      await clear;
      await mod.settle();

      expect(mod.usePersistedEnvironmentChoice().stored).toEqual({});
      expect(await readChoiceKeys()).toEqual([]);
    } finally {
      installStorage();
    }
  });

  it('discards a forget started while a clear is in flight', async () => {
    const mod = await importFresh();
    await mod.settle();
    mod.usePersistedEnvironmentChoice().saveEnvironmentChoice('personal|github|old', 'env-old');
    await mod.settle();
    const markerKey = `${SCOPE}-clear-pending`;
    let markerDeletes = 0;
    vi.mocked(SecureStore.deleteItemAsync).mockImplementation(async key => {
      if (key === markerKey) {
        markerDeletes += 1;
        throw new Error('delete refused');
      }
      await Promise.resolve();
      store.delete(key);
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const clear = mod.clearEnvironmentChoices();
      await vi.advanceTimersByTimeAsync(100);
      mod.forgetEnvironmentChoice('personal|github|old');
      await vi.advanceTimersByTimeAsync(1_800);
      await clear;
      await vi.advanceTimersByTimeAsync(0);

      await mod.settle();
      expect(markerDeletes).toBe(4);
    } finally {
      vi.useRealTimers();
      installStorage();
    }
  });

  it('does not keep a stale durable-clear retry from an overlapped clear', async () => {
    const mod = await importFresh();
    await mod.settle();
    const { saveEnvironmentChoice } = mod.usePersistedEnvironmentChoice();
    saveEnvironmentChoice('personal|github|old', 'env-old');
    await mod.settle();

    const started = Promise.withResolvers<undefined>();
    const gate = Promise.withResolvers<undefined>();
    const baseClearScope = kvMock.clearScope.getMockImplementation();
    let gated = false;
    kvMock.clearScope.mockImplementation(async scope => {
      if (!gated) {
        gated = true;
        started.resolve(undefined);
        await gate.promise;
      }
      await baseClearScope?.(scope);
    });
    const legacyMarkerKey = `${SCOPE}-legacy-migration-done`;
    const legacyMigrationScope = `${SCOPE}:legacy-migration`;
    let legacyDeletes = 0;
    vi.mocked(SecureStore.deleteItemAsync).mockImplementation(async key => {
      if (key === LEGACY_KEY) {
        legacyDeletes += 1;
        if (legacyDeletes <= 4) {
          throw new Error('delete refused');
        }
      }
      await Promise.resolve();
      store.delete(key);
    });
    vi.mocked(SecureStore.setItemAsync).mockImplementation(async (key, value) => {
      if (key === legacyMarkerKey) {
        throw new Error('keychain locked');
      }
      await Promise.resolve();
      store.set(key, value);
    });
    vi.mocked(kvMock.setItem).mockImplementation(async (scope, key, value) => {
      if (scope === legacyMigrationScope) {
        throw new Error('kv refused');
      }
      await Promise.resolve();
      kvWrites.setItem.push({ scope, k: key, v: value });
      kv.set(kvKey(scope, key), value);
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const clearA = mod.clearEnvironmentChoices();
      await started.promise;
      const clearB = mod.clearEnvironmentChoices();
      gate.resolve(undefined);
      await vi.advanceTimersByTimeAsync(4_000);
      await Promise.all([clearA, clearB]);

      installStorage();
      saveEnvironmentChoice('personal|github|new', 'env-new');
      await mod.settle();
      expect(mod.usePersistedEnvironmentChoice().stored).toEqual({
        'personal|github|new': 'env-new',
      });

      mod.protectedData.setProtectedDataAvailable(false);
      mod.protectedData.setProtectedDataAvailable(true);
      await vi.advanceTimersByTimeAsync(4_000);
      await mod.settle();
      expect(mod.usePersistedEnvironmentChoice().stored).toEqual({
        'personal|github|new': 'env-new',
      });
      expect(await readChoiceKeys()).toEqual(['personal|github|new']);
    } finally {
      vi.useRealTimers();
      installStorage();
    }
  });

  it('reports a recoverable toast when a save write fails', async () => {
    const mod = await importFresh();
    await mod.settle();
    kvMock.setItem.mockRejectedValueOnce(new Error('disk full'));

    mod.usePersistedEnvironmentChoice().saveEnvironmentChoice('personal|github|a', 'env-a');
    await mod.settle();

    expect(toastError).toHaveBeenCalledWith('common.couldNotSaveSetting');
    expect(mod.usePersistedEnvironmentChoice().stored).toEqual({});
  });

  it('retries initialization after a transient read failure instead of latching', async () => {
    kvMock.listEntries.mockRejectedValueOnce(new Error('device locked'));
    const mod = await importFresh();
    await mod.settle();
    expect(mod.usePersistedEnvironmentChoice().stored).toEqual({});

    mod.usePersistedEnvironmentChoice().saveEnvironmentChoice('personal|github|a', 'env-a');
    await mod.settle();

    expect(toastError).not.toHaveBeenCalled();
    expect(mod.usePersistedEnvironmentChoice().stored).toEqual({
      'personal|github|a': 'env-a',
    });
    expect(await readChoiceKeys()).toEqual(['personal|github|a']);
  });

  it('keeps writes blocked while a surviving clear fence cannot be removed', async () => {
    const mod = await importFresh();
    const { saveEnvironmentChoice } = mod.usePersistedEnvironmentChoice();
    saveEnvironmentChoice('personal|github|a', 'env-a');
    await mod.settle();
    const markerKey = `${SCOPE}-clear-pending`;
    const refuseMarkerDelete = async (key: string) => {
      if (key === markerKey) {
        throw new Error('delete refused');
      }
      await Promise.resolve();
      store.delete(key);
    };
    vi.mocked(SecureStore.deleteItemAsync).mockImplementation(refuseMarkerDelete);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const clear = mod.clearEnvironmentChoices();
      await vi.advanceTimersByTimeAsync(4_000);
      await clear;
      expect(store.has(markerKey)).toBe(true);
      expect(await readChoiceKeys()).toEqual([]);

      saveEnvironmentChoice('personal|github|b', 'env-b');
      await vi.advanceTimersByTimeAsync(4_000);
      await settleThroughRetries(mod);

      expect(await readChoiceKeys()).toEqual([]);
      expect(mod.usePersistedEnvironmentChoice().stored).toEqual({});

      installStorage();
      saveEnvironmentChoice('personal|github|b', 'env-b');
      await mod.settle();
      expect(mod.usePersistedEnvironmentChoice().stored).toEqual({
        'personal|github|b': 'env-b',
      });
      expect(store.has(markerKey)).toBe(false);
    } finally {
      vi.useRealTimers();
      installStorage();
    }
  });

  it('retries a surviving clear fence while unlocked and recovers without another write', async () => {
    const mod = await importFresh();
    const { saveEnvironmentChoice } = mod.usePersistedEnvironmentChoice();
    saveEnvironmentChoice('personal|github|old', 'env-old');
    await mod.settle();
    const markerKey = `${SCOPE}-clear-pending`;
    const refuseMarkerDelete = async (key: string) => {
      if (key === markerKey) {
        throw new Error('delete refused');
      }
      await Promise.resolve();
      store.delete(key);
    };
    vi.mocked(SecureStore.deleteItemAsync).mockImplementation(refuseMarkerDelete);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const clear = mod.clearEnvironmentChoices();
      await vi.advanceTimersByTimeAsync(1_800);
      await clear;
      expect(store.has(markerKey)).toBe(true);
      expect(await readChoiceKeys()).toEqual([]);

      installStorage();
      await vi.advanceTimersByTimeAsync(10_000);
      await mod.settle();
      expect(store.has(markerKey)).toBe(false);

      saveEnvironmentChoice('personal|github|new', 'env-new');
      await mod.settle();
      expect(mod.usePersistedEnvironmentChoice().stored).toEqual({
        'personal|github|new': 'env-new',
      });
      expect(await readChoiceKeys()).toEqual(['personal|github|new']);
    } finally {
      vi.useRealTimers();
      installStorage();
    }
  });

  it('keeps retrying initialization after a recovery releases the clear latch but fails to remove the fence', async () => {
    const mod = await importFresh();
    const { saveEnvironmentChoice } = mod.usePersistedEnvironmentChoice();
    saveEnvironmentChoice('personal|github|old', 'env-old');
    await mod.settle();
    let allowClear = false;
    const baseClearScope = kvMock.clearScope.getMockImplementation();
    kvMock.clearScope.mockImplementation(async scope => {
      if (!allowClear) {
        throw new Error('kv clear failed');
      }
      await baseClearScope?.(scope);
    });
    const markerKey = `${SCOPE}-clear-pending`;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const clear = mod.clearEnvironmentChoices();
      await vi.advanceTimersByTimeAsync(1_800);
      await clear;
      expect(store.has(markerKey)).toBe(true);
      expect(mod.usePersistedEnvironmentChoice().stored).toEqual({});

      // Recovery clears the data and releases the latch, but removing the
      // fence marker fails, leaving loadFailed set while initialized is true.
      allowClear = true;
      vi.mocked(SecureStore.deleteItemAsync).mockImplementation(async key => {
        if (key === markerKey) {
          throw new Error('delete refused');
        }
        await Promise.resolve();
        store.delete(key);
      });
      await vi.advanceTimersByTimeAsync(250);
      await settleThroughRetries(mod);
      expect(store.has(markerKey)).toBe(true);

      // The next retry must still run initialization and finish recovery
      // without waiting for a save or restart.
      installStorage();
      await vi.advanceTimersByTimeAsync(5_000);
      await mod.settle();
      expect(store.has(markerKey)).toBe(false);
      expect(toastError).not.toHaveBeenCalled();

      saveEnvironmentChoice('personal|github|new', 'env-new');
      await mod.settle();
      expect(mod.usePersistedEnvironmentChoice().stored).toEqual({
        'personal|github|new': 'env-new',
      });
      expect(await readChoiceKeys()).toEqual(['personal|github|new']);
    } finally {
      vi.useRealTimers();
      installStorage();
    }
  });

  it('retries a failed clear whose fence persisted while unlocked without another write', async () => {
    const mod = await importFresh();
    const { saveEnvironmentChoice } = mod.usePersistedEnvironmentChoice();
    saveEnvironmentChoice('personal|github|old', 'env-old');
    await mod.settle();
    store.set(LEGACY_KEY, JSON.stringify({ 'personal|github|legacy': 'env-legacy' }));
    const markerKey = `${SCOPE}-clear-pending`;
    vi.mocked(SecureStore.deleteItemAsync).mockImplementation(async key => {
      if (key === LEGACY_KEY) {
        throw new Error('delete refused');
      }
      await Promise.resolve();
      store.delete(key);
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const clear = mod.clearEnvironmentChoices();
      await vi.advanceTimersByTimeAsync(1_800);
      await clear;
      expect(store.has(LEGACY_KEY)).toBe(true);
      expect(store.has(markerKey)).toBe(true);
      expect(await readChoiceKeys()).toEqual([]);

      // The fence persisted, so recovery must still be armed and release the
      // clear latch without waiting for a later save or restart.
      installStorage();
      await vi.advanceTimersByTimeAsync(1_000);
      await mod.settle();
      expect(store.has(LEGACY_KEY)).toBe(false);
      expect(store.has(markerKey)).toBe(false);

      saveEnvironmentChoice('personal|github|new', 'env-new');
      await mod.settle();
      expect(mod.usePersistedEnvironmentChoice().stored).toEqual({
        'personal|github|new': 'env-new',
      });
    } finally {
      vi.useRealTimers();
      installStorage();
    }
  });

  it('stops unlocked initialization polling after its retry budget and recovers on demand', async () => {
    kvMock.listEntries.mockRejectedValue(new Error('storage unavailable'));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const mod = await importFresh();
      await mod.settle();
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      await mod.settle();
      const retriedCalls = kvMock.listEntries.mock.calls.length;
      expect(retriedCalls).toBeGreaterThan(1);

      await vi.advanceTimersByTimeAsync(10 * 60_000);
      await mod.settle();
      expect(kvMock.listEntries.mock.calls.length).toBe(retriedCalls);

      installStorage();
      mod.usePersistedEnvironmentChoice().saveEnvironmentChoice('personal|github|new', 'env-new');
      await mod.settle();
      expect(mod.usePersistedEnvironmentChoice().stored).toEqual({
        'personal|github|new': 'env-new',
      });
    } finally {
      vi.useRealTimers();
      installStorage();
    }
  });

  it('reconciles a surviving clear fence before accepting writes on launch', async () => {
    const markerKey = `${SCOPE}-clear-pending`;
    store.set(markerKey, '1');
    kv.set(
      kvKey(SCOPE, 'personal|github|old'),
      JSON.stringify({ environmentId: 'env-old', order: 1 })
    );
    const refuseMarkerDelete = async (key: string) => {
      if (key === markerKey) {
        throw new Error('delete refused');
      }
      await Promise.resolve();
      store.delete(key);
    };
    vi.mocked(SecureStore.deleteItemAsync).mockImplementation(refuseMarkerDelete);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const mod = await importFresh();
      await vi.advanceTimersByTimeAsync(4_000);
      await settleThroughRetries(mod);
      expect(await readChoiceKeys()).toEqual([]);

      mod.usePersistedEnvironmentChoice().saveEnvironmentChoice('personal|github|new', 'env-new');
      await vi.advanceTimersByTimeAsync(4_000);
      await settleThroughRetries(mod);
      expect(await readChoiceKeys()).toEqual([]);
      expect(toastError).toHaveBeenCalledWith('common.couldNotSaveSetting');

      installStorage();
      mod.usePersistedEnvironmentChoice().saveEnvironmentChoice('personal|github|new', 'env-new');
      await vi.advanceTimersByTimeAsync(4_000);
      await mod.settle();
      expect(mod.usePersistedEnvironmentChoice().stored).toEqual({
        'personal|github|new': 'env-new',
      });
    } finally {
      vi.useRealTimers();
      installStorage();
    }
  });

  it('retries a failed clear whose durable fence could not be persisted after unlock', async () => {
    const mod = await importFresh();
    const { saveEnvironmentChoice } = mod.usePersistedEnvironmentChoice();
    saveEnvironmentChoice('personal|github|old', 'env-old');
    await mod.settle();
    store.set(LEGACY_KEY, JSON.stringify({ 'personal|github|legacy': 'env-legacy' }));
    mod.protectedData.setProtectedDataAvailable(false);
    const markerKey = `${SCOPE}-clear-pending`;
    const legacyMarkerKey = `${SCOPE}-legacy-migration-done`;
    const clearFenceScope = `${SCOPE}:clear-fence`;
    const legacyMigrationScope = `${SCOPE}:legacy-migration`;
    vi.mocked(SecureStore.setItemAsync).mockImplementation(async key => {
      if (key === markerKey || key === legacyMarkerKey) {
        throw new Error('keychain locked');
      }
      await Promise.resolve();
      store.set(key, '1');
    });
    vi.mocked(SecureStore.deleteItemAsync).mockImplementation(async key => {
      if (key === LEGACY_KEY) {
        throw new Error('delete refused');
      }
      await Promise.resolve();
      store.delete(key);
    });
    vi.mocked(kvMock.setItem).mockImplementation(async (scope, key, value) => {
      if (scope === clearFenceScope || scope === legacyMigrationScope) {
        throw new Error('kv refused');
      }
      await Promise.resolve();
      kv.set(kvKey(scope, key), value);
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const clear = mod.clearEnvironmentChoices();
      await vi.advanceTimersByTimeAsync(16_000);
      await clear;
      saveEnvironmentChoice('personal|github|new', 'env-new');
      await vi.advanceTimersByTimeAsync(16_000);
      await mod.settle();

      expect(await readChoiceKeys()).toEqual([]);
      expect(store.has(LEGACY_KEY)).toBe(true);
      expect(mod.usePersistedEnvironmentChoice().stored).toEqual({});
    } finally {
      vi.useRealTimers();
      installStorage();
    }

    mod.protectedData.setProtectedDataAvailable(true);
    await vi.waitFor(async () => {
      await mod.settle();
      expect(store.has(LEGACY_KEY)).toBe(false);
      expect(await readChoiceKeys()).toEqual([]);
    });

    mod.usePersistedEnvironmentChoice().saveEnvironmentChoice('personal|github|new', 'env-new');
    await mod.settle();
    expect(mod.usePersistedEnvironmentChoice().stored).toEqual({
      'personal|github|new': 'env-new',
    });
  });

  it('commits a landed save to memory and order when eviction fails', async () => {
    const mod = await importFresh();
    const { usePersistedEnvironmentChoice } = mod;
    const { saveEnvironmentChoice } = usePersistedEnvironmentChoice();
    for (let index = 0; index < 50; index += 1) {
      saveEnvironmentChoice(`personal|github|repo-${index}`, `env-${index}`);
      // eslint-disable-next-line no-await-in-loop -- each settled save is a distinct selection
      await mod.settle();
    }
    kvMock.removeItems.mockRejectedValueOnce(new Error('evict failed'));
    saveEnvironmentChoice('personal|github|new', 'env-new');
    await mod.settle();

    expect(usePersistedEnvironmentChoice().stored['personal|github|new']).toBe('env-new');
    expect(toastError).toHaveBeenCalledWith('common.couldNotSaveSetting');

    saveEnvironmentChoice('personal|github|newer', 'env-newer');
    await mod.settle();
    const keys = await readChoiceKeys();
    expect(keys).toHaveLength(50);
    expect(keys).not.toContain('personal|github|repo-0');
    expect(keys).not.toContain('personal|github|repo-1');
    expect(keys).toContain('personal|github|new');
    expect(keys).toContain('personal|github|newer');
    expect(Object.keys(usePersistedEnvironmentChoice().stored)).toHaveLength(50);
  });

  it('does not clear choices saved after an on-demand recovery of a pending durable clear', async () => {
    const mod = await importFresh();
    await mod.settle();
    mod.usePersistedEnvironmentChoice().saveEnvironmentChoice('personal|github|old', 'env-old');
    await mod.settle();
    store.set(LEGACY_KEY, JSON.stringify({ 'personal|github|legacy': 'env-legacy' }));
    const markerKey = `${SCOPE}-clear-pending`;
    const legacyMarkerKey = `${SCOPE}-legacy-migration-done`;
    const clearFenceScope = `${SCOPE}:clear-fence`;
    const legacyMigrationScope = `${SCOPE}:legacy-migration`;
    vi.mocked(SecureStore.setItemAsync).mockImplementation(async key => {
      if (key === markerKey || key === legacyMarkerKey) {
        throw new Error('keychain locked');
      }
      await Promise.resolve();
      store.set(key, '1');
    });
    vi.mocked(SecureStore.deleteItemAsync).mockImplementation(async key => {
      if (key === LEGACY_KEY) {
        throw new Error('delete refused');
      }
      await Promise.resolve();
      store.delete(key);
    });
    vi.mocked(kvMock.setItem).mockImplementation(async (scope, key, value) => {
      if (scope === clearFenceScope || scope === legacyMigrationScope) {
        throw new Error('kv refused');
      }
      await Promise.resolve();
      kv.set(kvKey(scope, key), value);
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const clear = mod.clearEnvironmentChoices();
      await vi.advanceTimersByTimeAsync(16_000);
      await clear;
      expect(await readChoiceKeys()).toEqual([]);
      // Let the unlocked retry budget run out so the on-demand recovery below,
      // not a queued timer retry, is what settles the pending clear.
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      await mod.settle();

      installStorage();
      mod.usePersistedEnvironmentChoice().saveEnvironmentChoice('personal|github|new', 'env-new');
      await mod.settle();
      expect(mod.usePersistedEnvironmentChoice().stored).toEqual({
        'personal|github|new': 'env-new',
      });
      expect(await readChoiceKeys()).toEqual(['personal|github|new']);

      mod.protectedData.setProtectedDataAvailable(false);
      mod.protectedData.setProtectedDataAvailable(true);
      await vi.advanceTimersByTimeAsync(60_000);
      await mod.settle();
      expect(mod.usePersistedEnvironmentChoice().stored).toEqual({
        'personal|github|new': 'env-new',
      });
      expect(await readChoiceKeys()).toEqual(['personal|github|new']);
    } finally {
      vi.useRealTimers();
      installStorage();
    }
  });
});
