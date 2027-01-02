import { vi } from 'vitest';

/**
 * In-memory `@/lib/persist/encrypted-kv` double for suites that exercise
 * durable draft persistence without the native SQLCipher chain. Methods stay
 * unarmed until {@link armInMemoryEncryptedKv} binds them to the shared store,
 * so suites can run pure in-memory cases with no-op storage first.
 */

type InMemoryEncryptedKvEntry = {
  scope: string;
  k: string;
  v: string;
  updatedAt: number;
  hasVisibleText?: boolean | null;
};

const store = new Map<string, InMemoryEncryptedKvEntry>();
let nextUpdatedAt = 1;

export const inMemoryEncryptedKvStore = store;

export function storageKey(scope: string, k: string): string {
  return `${scope}\u0000${k}`;
}

function isMockStorageEnvironmentError(value: unknown): boolean {
  const signals = ['SQLITE_FULL', 'database or disk is full', 'SQLITE_READONLY'];
  let current: unknown = value;
  for (let depth = 0; current instanceof Error && depth < 4; depth += 1) {
    const candidate = current;
    if (signals.some(signal => candidate.message.includes(signal))) {
      return true;
    }
    current = candidate.cause;
  }
  return false;
}

function isBlankCandidateValue(raw: string): boolean {
  try {
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === 'string' && !/[!-~]/.test(parsed);
  } catch {
    return false;
  }
}

function compareDraftRows(
  a: { k: string; updatedAt: number },
  b: { k: string; updatedAt: number }
): number {
  if (a.updatedAt !== b.updatedAt) {
    return a.updatedAt - b.updatedAt;
  }
  if (a.k === b.k) {
    return 0;
  }
  return a.k < b.k ? -1 : 1;
}

function writeEntry(
  scope: string,
  k: string,
  entry: { v: string; hasVisibleText?: boolean | null }
): void {
  store.set(storageKey(scope, k), {
    scope,
    k,
    v: entry.v,
    updatedAt: nextUpdatedAt,
    hasVisibleText: entry.hasVisibleText ?? null,
  });
  nextUpdatedAt += 1;
}

function rowsForScope(scope: string): InMemoryEncryptedKvEntry[] {
  return [...store.values()].filter(entry => entry.scope === scope).toSorted(compareDraftRows);
}

export const kvMock = {
  isStorageEnvironmentError: vi.fn(isMockStorageEnvironmentError),
  getItem: vi.fn((_scope: string, _k: string): Promise<string | null> => Promise.resolve(null)),
  getItems: vi.fn((_scope: string, _keys: readonly string[]): Promise<Map<string, string>> =>
    Promise.resolve(new Map())
  ),
  setItem: vi.fn(
    // eslint-disable-next-line max-params -- mock mirrors setItem's optional metadata argument
    (
      _scope: string,
      _k: string,
      _v: string,
      _options?: { hasVisibleText?: boolean | null }
    ): Promise<void> => Promise.resolve()
  ),
  removeItem: vi.fn((_scope: string, _k: string): Promise<void> => Promise.resolve()),
  removeItemIfValue: vi.fn((_scope: string, _k: string, _v: string): Promise<boolean> =>
    Promise.resolve(false)
  ),
  removeItems: vi.fn((_scope: string, _keys: readonly string[]): Promise<void> =>
    Promise.resolve()
  ),
  listEntries: vi.fn((_scope: string): Promise<{ k: string; updatedAt: number }[]> =>
    Promise.resolve([])
  ),
  countEntries: vi.fn((_scope: string): Promise<number> => Promise.resolve(0)),
  listOldestKeys: vi.fn(
    (_scope: string, _limit: number): Promise<{ k: string; updatedAt: number }[]> =>
      Promise.resolve([])
  ),
  listBlankStringCandidates: vi.fn(
    (
      _scope: string,
      _after: { k: string; updatedAt: number } | null,
      _limit: number
    ): Promise<{ k: string; v: string; updatedAt: number; hasVisibleText?: boolean | null }[]> =>
      Promise.resolve([])
  ),
};

// eslint-disable-next-line max-params -- helper mirrors kv row fields including visibility metadata
export function seedInMemoryEncryptedKv(
  scope: string,
  k: string,
  v: string,
  hasVisibleText?: boolean | null
): void {
  writeEntry(scope, k, { v, hasVisibleText });
}

/**
 * Point the mocked encrypted-KV methods at the in-memory store so `saveDraft`,
 * `flushDraft`, `loadDraft`, and the eviction queries round-trip like the real
 * storage layer.
 */
export function armInMemoryEncryptedKv(): void {
  store.clear();
  nextUpdatedAt = 1;
  kvMock.isStorageEnvironmentError.mockImplementation(isMockStorageEnvironmentError);
  kvMock.getItem.mockImplementation((scope, k) =>
    Promise.resolve(store.get(storageKey(scope, k))?.v ?? null)
  );
  kvMock.getItems.mockImplementation((scope, keys) => {
    const found = new Map<string, string>();
    for (const k of keys) {
      const entry = store.get(storageKey(scope, k));
      if (entry) {
        found.set(k, entry.v);
      }
    }
    return Promise.resolve(found);
  });
  // eslint-disable-next-line max-params -- mock mirrors setItem's optional metadata argument
  kvMock.setItem.mockImplementation((scope, k, v, options) => {
    writeEntry(scope, k, { v, hasVisibleText: options?.hasVisibleText });
    return Promise.resolve();
  });
  kvMock.removeItem.mockImplementation((scope, k) => {
    store.delete(storageKey(scope, k));
    return Promise.resolve();
  });
  kvMock.removeItemIfValue.mockImplementation((scope, k, v) => {
    const key = storageKey(scope, k);
    const entry = store.get(key);
    if (entry?.v === v) {
      store.delete(key);
      return Promise.resolve(true);
    }
    return Promise.resolve(false);
  });
  kvMock.removeItems.mockImplementation((scope, keys) => {
    for (const key of keys) {
      store.delete(storageKey(scope, key));
    }
    return Promise.resolve();
  });
  kvMock.listEntries.mockImplementation(scope =>
    Promise.resolve(rowsForScope(scope).map(entry => ({ k: entry.k, updatedAt: entry.updatedAt })))
  );
  kvMock.countEntries.mockImplementation(scope => Promise.resolve(rowsForScope(scope).length));
  kvMock.listOldestKeys.mockImplementation((scope, limit) =>
    Promise.resolve(
      rowsForScope(scope)
        .slice(0, limit)
        .map(entry => ({ k: entry.k, updatedAt: entry.updatedAt }))
    )
  );
  kvMock.listBlankStringCandidates.mockImplementation((scope, after, limit) =>
    Promise.resolve(
      rowsForScope(scope)
        .filter(entry => {
          if (entry.hasVisibleText === true) {
            return false;
          }
          if (entry.hasVisibleText === false) {
            return true;
          }
          return isBlankCandidateValue(entry.v);
        })
        .filter(
          entry =>
            after === null ||
            entry.updatedAt > after.updatedAt ||
            (entry.updatedAt === after.updatedAt && entry.k > after.k)
        )
        .slice(0, limit)
        .map(entry => ({
          k: entry.k,
          v: entry.hasVisibleText === false ? '' : entry.v,
          updatedAt: entry.updatedAt,
          hasVisibleText: entry.hasVisibleText ?? null,
        }))
    )
  );
}
