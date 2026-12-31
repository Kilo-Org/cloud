/* eslint-disable max-lines -- Snapshot cache, per-record index, storage writes, and draft persistence share one module. */
import type { z } from 'zod';
import {
  MAX_MEMORY_COUNT,
  agentMemoryInputSchema,
  agentMemorySchema,
  invalidateMemorySearchTokenCache,
  pendingAgentMemoryDraftSchema,
  storedAgentMemoriesSchema,
  storedMemoryIndexSchema,
} from './agent-memories';
import type { AgentMemory, AgentMemoryInput, PendingAgentMemoryDraft } from './agent-memories';
import {
  ACCOUNT_STORE_KEYS,
  accountScope,
  accountScopeGeneration,
  accountStoreKey,
  memoryItemStoreKey,
  scopedStoreKey,
} from './account-scope';

export const AGENT_MEMORIES_STORAGE_KEY = ACCOUNT_STORE_KEYS.agentMemories;
export const AGENT_MEMORY_ITEM_STORAGE_KEY = ACCOUNT_STORE_KEYS.agentMemoryItem;
export const AGENT_MEMORIES_INDEX_STORAGE_KEY = ACCOUNT_STORE_KEYS.agentMemoriesIndex;
export const AGENT_MEMORIES_INDEX_REVISION_STORAGE_KEY =
  ACCOUNT_STORE_KEYS.agentMemoriesIndexRevision;
export const PENDING_AGENT_MEMORY_DRAFT_STORAGE_KEY = ACCOUNT_STORE_KEYS.pendingAgentMemoryDraft;

export const AGENT_MEMORIES_CACHE_TTL_MS = 30_000;
export const AGENT_MEMORIES_CACHE_MAX_SIZE = 16;
export const AGENT_MEMORIES_BY_ID_CACHE_MAX_SIZE = MAX_MEMORY_COUNT;

type MaybePromise<Value> = Promise<Value> | Value;

type AgentMemoriesStorageKey = `local:${string}`;

export interface AgentMemoriesStorageArea {
  getItem(key: AgentMemoriesStorageKey): MaybePromise<unknown>;
  getItems?(keys: AgentMemoriesStorageKey[]): MaybePromise<unknown>;
  setItem(key: AgentMemoriesStorageKey, value: unknown): MaybePromise<void>;
  setItems?(items: { key: AgentMemoriesStorageKey; value: unknown }[]): MaybePromise<void>;
  removeItem(key: AgentMemoriesStorageKey): MaybePromise<void>;
  removeItems?(keys: AgentMemoriesStorageKey[]): MaybePromise<void>;
  watch?(key: AgentMemoriesStorageKey, callback: () => void): () => void;
}

export interface MemoryWriteScope {
  readonly account: string | null;
  readonly generation: number;
  readonly memoriesKey: `local:${string}`;
  readonly indexKey: `local:${string}`;
  readonly revisionKey: `local:${string}`;
  readonly pendingDraftKey: `local:${string}`;
}

export const captureMemoryWriteScope = (): MemoryWriteScope => ({
  account: accountScope(),
  generation: accountScopeGeneration(),
  indexKey: scopedStoreKey(AGENT_MEMORIES_INDEX_STORAGE_KEY),
  memoriesKey: scopedStoreKey(AGENT_MEMORIES_STORAGE_KEY),
  pendingDraftKey: scopedStoreKey(PENDING_AGENT_MEMORY_DRAFT_STORAGE_KEY),
  revisionKey: scopedStoreKey(AGENT_MEMORIES_INDEX_REVISION_STORAGE_KEY),
});

/** A scope for one explicit account, for contexts without a panel account scope (the worker). */
export const memoryWriteScopeForSubject = (subject: string): MemoryWriteScope => ({
  account: subject,
  generation: accountScopeGeneration(),
  indexKey: accountStoreKey(AGENT_MEMORIES_INDEX_STORAGE_KEY, subject),
  memoriesKey: accountStoreKey(AGENT_MEMORIES_STORAGE_KEY, subject),
  pendingDraftKey: accountStoreKey(PENDING_AGENT_MEMORY_DRAFT_STORAGE_KEY, subject),
  revisionKey: accountStoreKey(AGENT_MEMORIES_INDEX_REVISION_STORAGE_KEY, subject),
});

const isScopeCurrent = (scope: MemoryWriteScope): boolean =>
  accountScopeGeneration() === scope.generation;

export class AgentMemoryStoreFullError extends Error {
  constructor(message = 'Agent memory store is full.') {
    super(message);
    this.name = 'AgentMemoryStoreFullError';
  }
}

const toAgentMemory = (value: z.infer<typeof agentMemorySchema>): AgentMemory => ({
  createdAt: value.createdAt,
  id: value.id,
  pageTitle: value.pageTitle,
  pageUrl: value.pageUrl,
  text: value.text,
  ...(value.note === undefined ? {} : { note: value.note }),
  ...(value.truncated === undefined ? {} : { truncated: value.truncated }),
});

const toPendingDraft = (
  value: z.infer<typeof pendingAgentMemoryDraftSchema>
): PendingAgentMemoryDraft => ({
  createdAt: value.createdAt,
  pageTitle: value.pageTitle,
  pageUrl: value.pageUrl,
  text: value.text,
  ...(value.note === undefined ? {} : { note: value.note }),
  ...(value.truncated === undefined ? {} : { truncated: value.truncated }),
});

export const normalizeAgentMemories = (value: unknown): AgentMemory[] => {
  const parsed = storedAgentMemoriesSchema.safeParse(value);
  if (!parsed.success) {
    return [];
  }

  return parsed.data.flatMap(entry => {
    const memory = agentMemorySchema.safeParse(entry);
    return memory.success ? [toAgentMemory(memory.data)] : [];
  });
};

interface StoredMemoryIndex {
  ids: string[];
  revision: string;
}

const parseMemoryIndex = (value: unknown): StoredMemoryIndex | undefined => {
  const parsed = storedMemoryIndexSchema.safeParse(value);
  if (!parsed.success) {
    return undefined;
  }
  return { ids: [...new Set(parsed.data.ids)], revision: parsed.data.revision };
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  // eslint-disable-next-line anti-slop/no-runtime-typeof -- normalizes unparsed storage entries without revalidating whole collections
  typeof value === 'object' && value !== null && !Array.isArray(value);

const recordStorageItems = (
  values: Map<string, unknown>,
  keys: readonly AgentMemoriesStorageKey[],
  raw: unknown
): void => {
  if (Array.isArray(raw)) {
    for (const [index, entry] of raw.entries()) {
      // eslint-disable-next-line anti-slop/no-runtime-typeof -- batch entry keys are validated structurally before reading.
      if (isRecord(entry) && typeof entry['key'] === 'string' && 'value' in entry) {
        values.set(entry['key'], entry['value']);
      } else {
        const key = keys[index];
        if (key !== undefined) {
          values.set(key, entry);
        }
      }
    }
    return;
  }
  if (!isRecord(raw)) {
    return;
  }
  for (const key of keys) {
    if (Object.hasOwn(raw, key)) {
      values.set(key, raw[key]);
    }
  }
};

const readMemoryItems = async (
  storageArea: AgentMemoriesStorageArea,
  keys: AgentMemoriesStorageKey[]
): Promise<Map<string, unknown>> => {
  const values = new Map<string, unknown>();
  if (keys.length === 0) {
    return values;
  }
  if (storageArea.getItems !== undefined) {
    recordStorageItems(values, keys, await storageArea.getItems(keys));
    return values;
  }
  const entries = await Promise.all(
    keys.map(async key => [key, await storageArea.getItem(key)] as const)
  );
  for (const [key, value] of entries) {
    values.set(key, value);
  }
  return values;
};

const removeMemoryItems = async (
  storageArea: AgentMemoriesStorageArea,
  keys: AgentMemoriesStorageKey[]
): Promise<void> => {
  if (keys.length === 0) {
    return;
  }
  if (storageArea.removeItems !== undefined) {
    await storageArea.removeItems(keys);
    return;
  }
  for (const key of keys) {
    // eslint-disable-next-line no-await-in-loop -- sequential fallback preserves removal order without batch support.
    await storageArea.removeItem(key);
  }
};

const parseMemoryRecord = (raw: unknown, id: string): AgentMemory | undefined => {
  const parsed = agentMemorySchema.safeParse(raw);
  if (!parsed.success || parsed.data.id !== id) {
    return undefined;
  }
  return toAgentMemory(parsed.data);
};

const parseMemoryById = (raw: unknown, id: string): AgentMemory | undefined => {
  const parsed = storedAgentMemoriesSchema.safeParse(raw);
  if (!parsed.success) {
    return undefined;
  }
  // Validate only entries that match the requested id; sibling memories stay untouched.
  for (const item of parsed.data) {
    if (isRecord(item) && item['id'] === id) {
      const memory = agentMemorySchema.safeParse(item);
      if (memory.success) {
        return toAgentMemory(memory.data);
      }
    }
  }
  return undefined;
};

// eslint-disable-next-line max-params -- The storage area, account, indexed ids, and generation are separate inputs.
const hasPerRecordMemoryValues = async (
  storageArea: AgentMemoriesStorageArea,
  account: string | null,
  ids: readonly string[],
  accountGeneration: number
): Promise<boolean | undefined> => {
  if (ids.length === 0) {
    return false;
  }
  const keys = ids.map(id => memoryItemStoreKey(account, id));
  const items = await readMemoryItems(storageArea, keys);
  if (accountScopeGeneration() !== accountGeneration) {
    return undefined;
  }
  return keys.some(key => {
    const raw = items.get(key);
    return raw !== undefined && raw !== null;
  });
};

const loadMemoryList = async (
  storageArea: AgentMemoriesStorageArea,
  accountGeneration: number
): Promise<AgentMemory[] | undefined> => {
  const account = accountScope();
  const indexKey = scopedStoreKey(AGENT_MEMORIES_INDEX_STORAGE_KEY);
  const revisionKey = scopedStoreKey(AGENT_MEMORIES_INDEX_REVISION_STORAGE_KEY);
  const legacyKey = scopedStoreKey(AGENT_MEMORIES_STORAGE_KEY);
  const indexRaw = await storageArea.getItem(indexKey);
  if (accountScopeGeneration() !== accountGeneration) {
    return undefined;
  }
  const indexed = parseMemoryIndex(indexRaw);
  if (indexed !== undefined) {
    const revisionRaw = await storageArea.getItem(revisionKey);
    if (accountScopeGeneration() !== accountGeneration) {
      return undefined;
    }
    if (revisionRaw === indexed.revision) {
      const keys = indexed.ids.map(id => memoryItemStoreKey(account, id));
      const items = await readMemoryItems(storageArea, keys);
      if (accountScopeGeneration() !== accountGeneration) {
        return undefined;
      }
      const memories: AgentMemory[] = [];
      let hasPerRecordValue = false;
      for (const id of indexed.ids) {
        const rawRecord = items.get(memoryItemStoreKey(account, id));
        if (rawRecord !== undefined && rawRecord !== null) {
          hasPerRecordValue = true;
        }
        const memory = parseMemoryRecord(rawRecord, id);
        if (memory !== undefined) {
          memories.push(memory);
        }
      }
      if (indexed.ids.length === 0) {
        return memories;
      }
      // An untouched legacy-written index has ids but no per-record keys yet.
      // Fall back to the legacy collection, but only expose memories the index lists.
      if (!hasPerRecordValue) {
        const legacyRaw = await storageArea.getItem(legacyKey);
        if (accountScopeGeneration() !== accountGeneration) {
          return undefined;
        }
        const indexedIds = new Set(indexed.ids);
        return normalizeAgentMemories(legacyRaw).filter(memory => indexedIds.has(memory.id));
      }
      return memories;
    }
  }
  const legacyRaw = await storageArea.getItem(legacyKey);
  if (accountScopeGeneration() !== accountGeneration) {
    return undefined;
  }
  return normalizeAgentMemories(legacyRaw);
};

interface CachedMemoryById {
  raw: unknown;
  value: AgentMemory | undefined;
}

interface CachedLegacyMemoriesById {
  raw: unknown;
  values: Map<string, AgentMemory | undefined>;
}

export interface AgentMemoriesSnapshot {
  readonly byId: ReadonlyMap<string, AgentMemory>;
  readonly memories: AgentMemory[];
}

const toSnapshot = (memories: AgentMemory[]): AgentMemoriesSnapshot => ({
  byId: new Map(memories.map(memory => [memory.id, memory] as const)),
  memories,
});

interface MemoriesCacheEntry {
  generation: number;
  accountGeneration: number;
  expiresAt: number;
  watchable: boolean;
  unwatch: (() => void) | undefined;
  list: { value: AgentMemory[] } | undefined;
  memoriesById: Map<string, CachedMemoryById> | undefined;
  legacyMemoriesById: CachedLegacyMemoriesById | undefined;
}

const cacheEntries = new Map<AgentMemoriesStorageArea, MemoriesCacheEntry>();
let generationCounter = 0;

const clearEntryData = (entry: MemoriesCacheEntry): void => {
  entry.generation = ++generationCounter;
  entry.expiresAt = 0;
  entry.list = undefined;
  entry.memoriesById = undefined;
  entry.legacyMemoriesById = undefined;
};

const invalidateEntry = (entry: MemoriesCacheEntry): void => {
  clearEntryData(entry);
};

const evictOldestEntry = (): void => {
  const oldest = cacheEntries.keys().next();
  if (oldest.done === true) {
    return;
  }
  const entry = cacheEntries.get(oldest.value);
  cacheEntries.delete(oldest.value);
  entry?.unwatch?.();
};

const subscribeToChanges = (
  storageArea: AgentMemoriesStorageArea,
  entry: MemoriesCacheEntry
): void => {
  if (storageArea.watch === undefined) {
    return;
  }

  const watchedGeneration = accountScopeGeneration();
  const memoriesKey = scopedStoreKey(AGENT_MEMORIES_STORAGE_KEY);
  const indexKey = scopedStoreKey(AGENT_MEMORIES_INDEX_STORAGE_KEY);
  const revisionKey = scopedStoreKey(AGENT_MEMORIES_INDEX_REVISION_STORAGE_KEY);
  const unwatchers: (() => void)[] = [];
  const onExternalChange = (): void => {
    if (accountScopeGeneration() !== watchedGeneration) {
      return;
    }
    invalidateEntry(entry);
    invalidateMemorySearchTokenCache();
  };

  try {
    unwatchers.push(storageArea.watch(memoriesKey, onExternalChange));
    unwatchers.push(storageArea.watch(indexKey, onExternalChange));
    unwatchers.push(storageArea.watch(revisionKey, onExternalChange));
    entry.watchable = true;
    entry.unwatch = () => {
      for (const unwatch of unwatchers) {
        unwatch();
      }
    };
  } catch {
    for (const unwatch of unwatchers) {
      unwatch();
    }
    entry.watchable = false;
    entry.unwatch = undefined;
  }
};

const syncEntryAccountScope = (
  storageArea: AgentMemoriesStorageArea,
  entry: MemoriesCacheEntry
): void => {
  const currentGeneration = accountScopeGeneration();
  if (entry.accountGeneration === currentGeneration) {
    return;
  }
  entry.unwatch?.();
  entry.unwatch = undefined;
  entry.watchable = false;
  entry.accountGeneration = currentGeneration;
  invalidateEntry(entry);
  invalidateMemorySearchTokenCache();
  subscribeToChanges(storageArea, entry);
};

const getCacheEntry = (storageArea: AgentMemoriesStorageArea): MemoriesCacheEntry => {
  let entry = cacheEntries.get(storageArea);
  if (entry === undefined) {
    entry = {
      accountGeneration: accountScopeGeneration(),
      expiresAt: 0,
      generation: ++generationCounter,
      legacyMemoriesById: undefined,
      list: undefined,
      memoriesById: undefined,
      unwatch: undefined,
      watchable: false,
    };
    cacheEntries.set(storageArea, entry);
    if (cacheEntries.size > AGENT_MEMORIES_CACHE_MAX_SIZE) {
      evictOldestEntry();
    }
    subscribeToChanges(storageArea, entry);
  } else {
    syncEntryAccountScope(storageArea, entry);
    // Refresh LRU position.
    cacheEntries.delete(storageArea);
    cacheEntries.set(storageArea, entry);
  }

  if (entry.expiresAt <= Date.now()) {
    entry.expiresAt = 0;
    entry.list = undefined;
    entry.memoriesById = undefined;
    entry.legacyMemoriesById = undefined;
  }

  return entry;
};

const isEntryCurrent = (
  storageArea: AgentMemoriesStorageArea,
  entry: MemoriesCacheEntry,
  generation: number
): boolean =>
  cacheEntries.get(storageArea) === entry &&
  entry.generation === generation &&
  entry.accountGeneration === accountScopeGeneration();

export const invalidateAgentMemoriesCache = (storageArea?: AgentMemoriesStorageArea): void => {
  invalidateMemorySearchTokenCache();
  if (storageArea !== undefined) {
    const entry = cacheEntries.get(storageArea);
    if (entry !== undefined) {
      invalidateEntry(entry);
    }
    return;
  }

  for (const entry of cacheEntries.values()) {
    invalidateEntry(entry);
  }
};

const loadSnapshotWithEntry = async (
  storageArea: AgentMemoriesStorageArea,
  entry: MemoriesCacheEntry
): Promise<AgentMemoriesSnapshot> => {
  const fresh = entry.expiresAt > Date.now();
  if (entry.watchable && fresh && entry.list !== undefined) {
    return toSnapshot(entry.list.value);
  }

  const accountGeneration = accountScopeGeneration();
  const { generation } = entry;
  const loaded = await loadMemoryList(storageArea, accountGeneration);
  if (loaded === undefined) {
    return toSnapshot([]);
  }

  if (isEntryCurrent(storageArea, entry, generation)) {
    entry.list = { value: loaded };
    entry.expiresAt = Date.now() + AGENT_MEMORIES_CACHE_TTL_MS;
  }

  return toSnapshot(loaded);
};

export const loadAgentMemories = async (
  storageArea: AgentMemoriesStorageArea
): Promise<AgentMemory[]> => {
  const entry = getCacheEntry(storageArea);
  const snapshot = await loadSnapshotWithEntry(storageArea, entry);
  return snapshot.memories;
};

const lookupCachedMemoryById = (
  values: Map<string, CachedMemoryById>,
  id: string
): CachedMemoryById | undefined => {
  const cached = values.get(id);
  if (cached === undefined) {
    return undefined;
  }
  // Refresh LRU position on every hit.
  values.delete(id);
  values.set(id, cached);
  return cached;
};

// eslint-disable-next-line max-params -- The cache entry, raw value, requested id, and resolved value are separate inputs.
const cacheMemoryById = (
  entry: MemoriesCacheEntry,
  raw: unknown,
  id: string,
  value: AgentMemory | undefined
): void => {
  const values = entry.memoriesById ?? new Map<string, CachedMemoryById>();
  values.delete(id);
  values.set(id, { raw, value });
  while (values.size > AGENT_MEMORIES_BY_ID_CACHE_MAX_SIZE) {
    const oldest = values.keys().next();
    if (oldest.done === true) {
      break;
    }
    values.delete(oldest.value);
  }
  entry.memoriesById = values;
};

const lookupLegacyCachedMemory = (
  values: Map<string, AgentMemory | undefined>,
  id: string
): { hit: boolean; value: AgentMemory | undefined } => {
  if (!values.has(id)) {
    return { hit: false, value: undefined };
  }
  const value = values.get(id);
  // Refresh LRU position on every hit.
  values.delete(id);
  values.set(id, value);
  return { hit: true, value };
};

// eslint-disable-next-line max-params -- The cache entry, legacy raw collection, requested id, and resolved value are separate inputs.
const cacheLegacyMemoryById = (
  entry: MemoriesCacheEntry,
  raw: unknown,
  id: string,
  value: AgentMemory | undefined
): void => {
  const existing = entry.legacyMemoriesById;
  const values =
    existing !== undefined && existing.raw === raw
      ? existing.values
      : new Map<string, AgentMemory | undefined>();
  values.delete(id);
  values.set(id, value);
  while (values.size > AGENT_MEMORIES_BY_ID_CACHE_MAX_SIZE) {
    const oldest = values.keys().next();
    if (oldest.done === true) {
      break;
    }
    values.delete(oldest.value);
  }
  entry.legacyMemoriesById = { raw, values };
};

const loadLegacyFallbackRaw = async (
  storageArea: AgentMemoriesStorageArea,
  accountGeneration: number,
  id: string
): Promise<{ raw: unknown } | undefined> => {
  const account = accountScope();
  const indexKey = scopedStoreKey(AGENT_MEMORIES_INDEX_STORAGE_KEY);
  const revisionKey = scopedStoreKey(AGENT_MEMORIES_INDEX_REVISION_STORAGE_KEY);
  const legacyKey = scopedStoreKey(AGENT_MEMORIES_STORAGE_KEY);
  const legacyRaw = await storageArea.getItem(legacyKey);
  if (accountScopeGeneration() !== accountGeneration) {
    return undefined;
  }
  if (legacyRaw === undefined || legacyRaw === null) {
    return undefined;
  }
  const indexRaw = await storageArea.getItem(indexKey);
  if (accountScopeGeneration() !== accountGeneration) {
    return undefined;
  }
  const indexed = parseMemoryIndex(indexRaw);
  if (indexed !== undefined) {
    const revisionRaw = await storageArea.getItem(revisionKey);
    if (accountScopeGeneration() !== accountGeneration) {
      return undefined;
    }
    if (revisionRaw === indexed.revision) {
      if (!indexed.ids.includes(id)) {
        return undefined;
      }
      /*
       * Only an untouched legacy-written index (no per-record keys exist yet) may fall
       * back to the legacy collection. Once per-record storage is active, a missing or
       * corrupt record must not resurface a stale legacy copy.
       */
      const hasPerRecordValues = await hasPerRecordMemoryValues(
        storageArea,
        account,
        indexed.ids,
        accountGeneration
      );
      if (hasPerRecordValues === undefined || hasPerRecordValues) {
        return undefined;
      }
    }
  }
  return { raw: legacyRaw };
};

export const loadAgentMemoryById = async (
  storageArea: AgentMemoriesStorageArea,
  id: string
): Promise<AgentMemory | undefined> => {
  const entry = getCacheEntry(storageArea);
  const fresh = entry.expiresAt > Date.now();
  if (entry.watchable && fresh) {
    const cached =
      entry.memoriesById === undefined ? undefined : lookupCachedMemoryById(entry.memoriesById, id);
    if (cached !== undefined) {
      return cached.value;
    }
    if (entry.legacyMemoriesById !== undefined) {
      const legacyCached = lookupLegacyCachedMemory(entry.legacyMemoriesById.values, id);
      if (legacyCached.hit) {
        return legacyCached.value;
      }
    }
    if (entry.list !== undefined) {
      const memory = entry.list.value.find(item => item.id === id);
      cacheMemoryById(entry, entry.list.value, id, memory);
      return memory;
    }
  }

  const account = accountScope();
  const accountGeneration = accountScopeGeneration();
  const { generation } = entry;
  const raw = await storageArea.getItem(memoryItemStoreKey(account, id));
  if (accountScopeGeneration() !== accountGeneration) {
    return undefined;
  }

  if (isRecord(raw)) {
    const cachedById = fresh ? entry.memoriesById : undefined;
    const cached = cachedById?.get(id);
    if (cachedById !== undefined && cached !== undefined && cached.raw === raw) {
      lookupCachedMemoryById(cachedById, id);
      return cached.value;
    }
    const memory = parseMemoryRecord(raw, id);
    if (isEntryCurrent(storageArea, entry, generation)) {
      cacheMemoryById(entry, raw, id, memory);
      entry.expiresAt = Date.now() + AGENT_MEMORIES_CACHE_TTL_MS;
    }
    return memory;
  }

  const legacyFallback = await loadLegacyFallbackRaw(storageArea, accountGeneration, id);
  if (legacyFallback === undefined) {
    return undefined;
  }
  const { raw: legacyRaw } = legacyFallback;
  if (
    fresh &&
    entry.legacyMemoriesById !== undefined &&
    entry.legacyMemoriesById.raw === legacyRaw
  ) {
    const cached = lookupLegacyCachedMemory(entry.legacyMemoriesById.values, id);
    if (cached.hit) {
      return cached.value;
    }
  }
  const memory = parseMemoryById(legacyRaw, id);
  if (isEntryCurrent(storageArea, entry, generation)) {
    cacheLegacyMemoryById(entry, legacyRaw, id, memory);
    entry.expiresAt = Date.now() + AGENT_MEMORIES_CACHE_TTL_MS;
  }
  return memory;
};

const writeQueues = new WeakMap<AgentMemoriesStorageArea, Promise<void>>();

const enqueueWrite = <Value>(
  storageArea: AgentMemoriesStorageArea,
  task: () => Promise<Value>
): Promise<Value> => {
  const previous = writeQueues.get(storageArea) ?? Promise.resolve();
  const result = (async (): Promise<Value> => {
    await previous;
    return task();
  })();
  const settled = (async (): Promise<void> => {
    try {
      await result;
    } catch {
      // Keep queued writes moving after a failed write; callers handle the rejection.
    }
  })();
  writeQueues.set(storageArea, settled);
  return result;
};

interface MemoryWritePlan<Result> {
  readonly indexIds: readonly string[];
  readonly put: readonly AgentMemory[];
  readonly removeIds: readonly string[];
  readonly result: Result;
}

/**
 * Detach any previously written index before canonical storage changes, so a
 * partial write can never leave an old index matching the stored revision.
 * If the index cannot be removed, a fresh revision marker invalidates it.
 */
const detachStaleIndex = async (
  storageArea: AgentMemoriesStorageArea,
  scope: MemoryWriteScope,
  revision: string
): Promise<boolean> => {
  if (!isScopeCurrent(scope)) {
    return false;
  }
  try {
    await storageArea.removeItem(scope.indexKey);
    return isScopeCurrent(scope);
  } catch {
    if (!isScopeCurrent(scope)) {
      return false;
    }
    await storageArea.setItem(scope.revisionKey, revision);
    return isScopeCurrent(scope);
  }
};

const removeLegacyMemories = async (
  storageArea: AgentMemoriesStorageArea,
  scope: MemoryWriteScope
): Promise<void> => {
  try {
    await storageArea.removeItem(scope.memoriesKey);
  } catch {
    // The valid index takes precedence, and a later write retries legacy cleanup.
  }
};

const writeMemoryStore = async <Result>(
  storageArea: AgentMemoriesStorageArea,
  scope: MemoryWriteScope,
  buildPlan: (currentIds: readonly string[]) => MemoryWritePlan<Result> | undefined
): Promise<Result | undefined> =>
  enqueueWrite(storageArea, async (): Promise<Result | undefined> => {
    if (!isScopeCurrent(scope)) {
      return undefined;
    }
    invalidateAgentMemoriesCache(storageArea);

    const revision = crypto.randomUUID();
    const previousIndexRaw = await storageArea.getItem(scope.indexKey);
    if (!isScopeCurrent(scope)) {
      return undefined;
    }
    const previousRevisionRaw = await storageArea.getItem(scope.revisionKey);
    if (!isScopeCurrent(scope)) {
      return undefined;
    }
    const legacyRaw = await storageArea.getItem(scope.memoriesKey);
    if (!isScopeCurrent(scope)) {
      return undefined;
    }

    const previousIndex = parseMemoryIndex(previousIndexRaw);
    const previousIndexMatches =
      previousIndex !== undefined &&
      previousRevisionRaw !== undefined &&
      previousRevisionRaw !== null &&
      previousRevisionRaw === previousIndex.revision;
    const legacyPresent = legacyRaw !== undefined && legacyRaw !== null;
    const legacyMemories = legacyPresent ? normalizeAgentMemories(legacyRaw) : undefined;
    const currentIds =
      previousIndexMatches && previousIndex !== undefined
        ? previousIndex.ids
        : (legacyMemories?.map(memory => memory.id) ?? []);

    const plan = buildPlan(currentIds);
    if (plan === undefined || !isScopeCurrent(scope)) {
      return undefined;
    }

    let legacyIndexIncomplete = false;
    if (
      previousIndexMatches &&
      previousIndex !== undefined &&
      legacyPresent &&
      previousIndex.ids.length > 0
    ) {
      const indexedKeys = previousIndex.ids.map(id => memoryItemStoreKey(scope.account, id));
      const indexedRecords = await readMemoryItems(storageArea, indexedKeys);
      if (!isScopeCurrent(scope)) {
        return undefined;
      }
      legacyIndexIncomplete = indexedKeys.some(key => {
        const raw = indexedRecords.get(key);
        return raw === undefined || raw === null;
      });
    }
    const shouldMigrateLegacy = legacyPresent && (!previousIndexMatches || legacyIndexIncomplete);

    const removeIds = new Set(plan.removeIds);
    const putById = new Map<string, AgentMemory>();
    if (shouldMigrateLegacy) {
      const nextIds = new Set(plan.indexIds);
      const legacyCandidates = (legacyMemories ?? []).filter(
        memory => nextIds.has(memory.id) && !removeIds.has(memory.id)
      );
      const candidateKeys = legacyCandidates.map(memory =>
        memoryItemStoreKey(scope.account, memory.id)
      );
      const existingRecords =
        candidateKeys.length === 0
          ? new Map<string, unknown>()
          : await readMemoryItems(storageArea, candidateKeys);
      if (!isScopeCurrent(scope)) {
        return undefined;
      }
      for (const memory of legacyCandidates) {
        const existingRaw = existingRecords.get(memoryItemStoreKey(scope.account, memory.id));
        if (existingRaw === undefined || existingRaw === null) {
          putById.set(memory.id, memory);
        }
      }
    }
    for (const memory of plan.put) {
      putById.set(memory.id, memory);
    }
    const putItems = [...putById.values()].map(memory => ({
      key: memoryItemStoreKey(scope.account, memory.id),
      value: memory,
    }));
    const removeKeys = plan.removeIds
      .filter(id => !putById.has(id))
      .map(id => memoryItemStoreKey(scope.account, id));

    const touchedKeys = [
      ...new Set<AgentMemoriesStorageKey>([...putItems.map(item => item.key), ...removeKeys]),
    ];
    const previousRecordRaw =
      touchedKeys.length === 0
        ? new Map<string, unknown>()
        : await readMemoryItems(storageArea, touchedKeys);
    if (!isScopeCurrent(scope)) {
      return undefined;
    }

    const indexValue: StoredMemoryIndex = {
      ids: [...new Set(plan.indexIds)],
      revision,
    };

    const restoreTouchedRecords = async (): Promise<void> => {
      for (const key of touchedKeys) {
        const previousRaw = previousRecordRaw.get(key);
        try {
          // eslint-disable-next-line no-await-in-loop -- rollback restores one touched key at a time.
          await (previousRaw === undefined || previousRaw === null
            ? storageArea.removeItem(key)
            : storageArea.setItem(key, previousRaw));
        } catch {
          // Best-effort rollback; the original failure stays authoritative.
        }
      }
    };
    const restoreDetachedIndex = async (): Promise<void> => {
      try {
        await (previousRevisionRaw === undefined || previousRevisionRaw === null
          ? storageArea.removeItem(scope.revisionKey)
          : storageArea.setItem(scope.revisionKey, previousRevisionRaw));
      } catch {
        // Best-effort restore; the original failure stays authoritative.
      }
      try {
        await (previousIndexRaw === undefined || previousIndexRaw === null
          ? storageArea.removeItem(scope.indexKey)
          : storageArea.setItem(scope.indexKey, previousIndexRaw));
      } catch {
        // Best-effort restore; the original failure stays authoritative.
      }
    };
    const rollbackWrite = async (): Promise<void> => {
      await restoreTouchedRecords();
      await restoreDetachedIndex();
      if (isScopeCurrent(scope)) {
        invalidateAgentMemoriesCache(storageArea);
      }
    };

    let detached = false;
    try {
      detached = await detachStaleIndex(storageArea, scope, revision);
    } catch (error) {
      await restoreDetachedIndex();
      if (isScopeCurrent(scope)) {
        invalidateAgentMemoriesCache(storageArea);
      }
      throw error;
    }
    if (!detached) {
      await restoreDetachedIndex();
      return undefined;
    }

    try {
      if (storageArea.setItems !== undefined) {
        if (removeKeys.length > 0) {
          await removeMemoryItems(storageArea, removeKeys);
        }
        if (!isScopeCurrent(scope)) {
          await rollbackWrite();
          return plan.result;
        }
        await storageArea.setItems([
          { key: scope.revisionKey, value: revision },
          ...putItems,
          { key: scope.indexKey, value: indexValue },
        ]);
      } else {
        if (removeKeys.length > 0) {
          await removeMemoryItems(storageArea, removeKeys);
        }
        if (!isScopeCurrent(scope)) {
          await rollbackWrite();
          return plan.result;
        }
        for (const item of putItems) {
          if (!isScopeCurrent(scope)) {
            // eslint-disable-next-line no-await-in-loop -- rollback runs once before aborting the sequential write.
            await rollbackWrite();
            return plan.result;
          }
          // eslint-disable-next-line no-await-in-loop -- sequential fallback preserves record order without batch support.
          await storageArea.setItem(item.key, item.value);
        }
        if (!isScopeCurrent(scope)) {
          await rollbackWrite();
          return plan.result;
        }
        await storageArea.setItem(scope.revisionKey, revision);
        if (!isScopeCurrent(scope)) {
          await rollbackWrite();
          return plan.result;
        }
        await storageArea.setItem(scope.indexKey, indexValue);
      }
    } catch (error) {
      await rollbackWrite();
      if (!isScopeCurrent(scope)) {
        return plan.result;
      }
      throw error;
    }
    if (!isScopeCurrent(scope)) {
      await rollbackWrite();
      return plan.result;
    }

    if (legacyPresent) {
      await removeLegacyMemories(storageArea, scope);
    }
    if (isScopeCurrent(scope)) {
      invalidateAgentMemoriesCache(storageArea);
    }
    return plan.result;
  });

export const saveAgentMemories = async (
  storageArea: AgentMemoriesStorageArea,
  memories: readonly AgentMemory[],
  scope: MemoryWriteScope = captureMemoryWriteScope()
): Promise<void> => {
  const normalized = normalizeAgentMemories(memories);
  const nextIds = new Set(normalized.map(memory => memory.id));
  const nextIndexIds = normalized.map(memory => memory.id);
  await writeMemoryStore(storageArea, scope, currentIds => ({
    indexIds: nextIndexIds,
    put: normalized,
    removeIds: currentIds.filter(id => !nextIds.has(id)),
    result: undefined,
  }));
};

export const addAgentMemory = async (
  storageArea: AgentMemoriesStorageArea,
  input: AgentMemoryInput,
  scope: MemoryWriteScope = captureMemoryWriteScope()
): Promise<AgentMemory> => {
  const parsedInput = agentMemoryInputSchema.parse(input);
  const trimmedNote = parsedInput.note?.trim();
  const candidate: AgentMemory = {
    createdAt: parsedInput.createdAt,
    id: crypto.randomUUID(),
    pageTitle: parsedInput.pageTitle,
    pageUrl: parsedInput.pageUrl,
    text: parsedInput.text,
    ...(parsedInput.truncated === undefined ? {} : { truncated: parsedInput.truncated }),
    ...(trimmedNote === undefined || trimmedNote.length === 0 ? {} : { note: trimmedNote }),
  };
  const memory = toAgentMemory(agentMemorySchema.parse(candidate));

  await writeMemoryStore(storageArea, scope, currentIds => {
    if (currentIds.length >= MAX_MEMORY_COUNT) {
      throw new AgentMemoryStoreFullError();
    }
    return {
      indexIds: [...currentIds, memory.id],
      put: [memory],
      removeIds: [],
      result: undefined,
    };
  });
  return memory;
};

export const deleteAgentMemory = async (
  storageArea: AgentMemoriesStorageArea,
  id: string,
  scope: MemoryWriteScope = captureMemoryWriteScope()
): Promise<void> => {
  await writeMemoryStore(storageArea, scope, currentIds => {
    if (!currentIds.includes(id)) {
      return undefined;
    }
    return {
      indexIds: currentIds.filter(currentId => currentId !== id),
      put: [],
      removeIds: [id],
      result: undefined,
    };
  });
};

export const savePendingAgentMemoryDraft = async (
  storageArea: AgentMemoriesStorageArea,
  draft: PendingAgentMemoryDraft,
  scope: MemoryWriteScope = captureMemoryWriteScope()
): Promise<void> => {
  const parsed = toPendingDraft(pendingAgentMemoryDraftSchema.parse(draft));
  if (!isScopeCurrent(scope)) {
    return;
  }
  await storageArea.setItem(scope.pendingDraftKey, parsed);
};

export const loadPendingAgentMemoryDraft = async (
  storageArea: AgentMemoriesStorageArea
): Promise<PendingAgentMemoryDraft | undefined> => {
  const key = scopedStoreKey(PENDING_AGENT_MEMORY_DRAFT_STORAGE_KEY);
  const generation = accountScopeGeneration();
  const value = await storageArea.getItem(key);
  if (accountScopeGeneration() !== generation) {
    return undefined;
  }
  if (value === null || value === undefined) {
    return undefined;
  }

  const parsed = pendingAgentMemoryDraftSchema.safeParse(value);
  if (!parsed.success) {
    await storageArea.removeItem(key);
    return undefined;
  }

  return toPendingDraft(parsed.data);
};

export const clearPendingAgentMemoryDraft = async (
  storageArea: AgentMemoriesStorageArea,
  scope: MemoryWriteScope = captureMemoryWriteScope()
): Promise<void> => {
  if (!isScopeCurrent(scope)) {
    return;
  }
  await storageArea.removeItem(scope.pendingDraftKey);
};
