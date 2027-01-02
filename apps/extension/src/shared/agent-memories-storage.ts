/* eslint-disable max-lines -- Snapshot cache, storage writes, and draft persistence share one module. */
import type { z } from 'zod';
import {
  MAX_MEMORY_COUNT,
  agentMemoryInputSchema,
  agentMemorySchema,
  invalidateMemorySearchTokenCache,
  pendingAgentMemoryDraftSchema,
  storedAgentMemoriesSchema,
  storedAgentMemoryIndexSchema,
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
export const AGENT_MEMORIES_INDEX_STORAGE_KEY = ACCOUNT_STORE_KEYS.agentMemoriesIndex;
export const AGENT_MEMORIES_INDEX_REVISION_STORAGE_KEY =
  ACCOUNT_STORE_KEYS.agentMemoriesIndexRevision;
export const AGENT_MEMORY_ITEM_STORAGE_KEY = ACCOUNT_STORE_KEYS.agentMemoryItem;
export const PENDING_AGENT_MEMORY_DRAFT_STORAGE_KEY = ACCOUNT_STORE_KEYS.pendingAgentMemoryDraft;

export const AGENT_MEMORIES_CACHE_TTL_MS = 30_000;
export const AGENT_MEMORIES_CACHE_MAX_SIZE = 16;

type MaybePromise<Value> = Promise<Value> | Value;

type AgentMemoriesStorageKey = `local:${string}`;

export interface AgentMemoriesStorageArea {
  getItem(key: AgentMemoriesStorageKey): MaybePromise<unknown>;
  setItem(key: AgentMemoriesStorageKey, value: unknown): MaybePromise<void>;
  removeItem(key: AgentMemoriesStorageKey): MaybePromise<void>;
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
  const parsed = storedAgentMemoryIndexSchema.safeParse(value);
  if (!parsed.success) {
    return undefined;
  }
  return { ids: parsed.data.ids, revision: parsed.data.revision };
};

const parseMemoryRecord = (raw: unknown, id: string): AgentMemory | undefined => {
  const parsed = agentMemorySchema.safeParse(raw);
  if (!parsed.success || parsed.data.id !== id) {
    return undefined;
  }
  return toAgentMemory(parsed.data);
};

export interface AgentMemoriesSnapshot {
  readonly byId: ReadonlyMap<string, AgentMemory>;
  readonly memories: AgentMemory[];
}

const toSnapshot = (memories: AgentMemory[]): AgentMemoriesSnapshot => ({
  byId: new Map(memories.map(memory => [memory.id, memory] as const)),
  memories,
});

interface CachedMemoryById {
  raw: unknown;
  value: AgentMemory | undefined;
}

interface MemoriesCacheEntry {
  generation: number;
  accountGeneration: number;
  expiresAt: number;
  watchable: boolean;
  unwatch: (() => void) | undefined;
  snapshot: { raw: unknown; source: 'index' | 'legacy'; value: AgentMemoriesSnapshot } | undefined;
  byId: Map<string, CachedMemoryById> | undefined;
}

const cacheEntries = new Map<AgentMemoriesStorageArea, MemoriesCacheEntry>();
let generationCounter = 0;

const clearEntryData = (entry: MemoriesCacheEntry): void => {
  entry.generation = ++generationCounter;
  entry.expiresAt = 0;
  entry.snapshot = undefined;
  entry.byId = undefined;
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
      byId: undefined,
      expiresAt: 0,
      generation: ++generationCounter,
      snapshot: undefined,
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
    entry.snapshot = undefined;
    entry.byId = undefined;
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
  if (entry.watchable && fresh && entry.snapshot !== undefined) {
    return entry.snapshot.value;
  }

  const account = accountScope();
  const accountGeneration = accountScopeGeneration();
  const { generation } = entry;
  const indexKey = scopedStoreKey(AGENT_MEMORIES_INDEX_STORAGE_KEY);
  const indexRaw = await storageArea.getItem(indexKey);
  if (accountScopeGeneration() !== accountGeneration) {
    return toSnapshot([]);
  }
  const indexed = parseMemoryIndex(indexRaw);
  if (indexed !== undefined) {
    /*
     * A parsable index is authoritative even when its revision marker lags behind
     * an interrupted commit. The records it lists were written before the index,
     * so serving them recovers the committed memories instead of falling back to
     * an empty legacy store and caching that empty snapshot.
     */
    const keys = indexed.ids.map(id => memoryItemStoreKey(account, id));
    const raws = await Promise.all(keys.map(key => storageArea.getItem(key)));
    if (accountScopeGeneration() !== accountGeneration) {
      return toSnapshot([]);
    }
    const memories: AgentMemory[] = [];
    for (const [index, raw] of raws.entries()) {
      const id = indexed.ids[index];
      if (id !== undefined) {
        const memory = parseMemoryRecord(raw, id);
        if (memory !== undefined) {
          memories.push(memory);
        }
      }
    }
    const value =
      fresh &&
      entry.snapshot !== undefined &&
      entry.snapshot.source === 'index' &&
      entry.snapshot.raw === indexRaw
        ? entry.snapshot.value
        : toSnapshot(memories);
    if (isEntryCurrent(storageArea, entry, generation)) {
      entry.snapshot = { raw: indexRaw, source: 'index', value };
      entry.expiresAt = Date.now() + AGENT_MEMORIES_CACHE_TTL_MS;
    }
    return value;
  }

  const key = scopedStoreKey(AGENT_MEMORIES_STORAGE_KEY);
  const raw = await storageArea.getItem(key);
  if (accountScopeGeneration() !== accountGeneration) {
    return toSnapshot([]);
  }
  const value =
    fresh &&
    entry.snapshot !== undefined &&
    entry.snapshot.source === 'legacy' &&
    entry.snapshot.raw === raw
      ? entry.snapshot.value
      : toSnapshot(normalizeAgentMemories(raw));

  if (isEntryCurrent(storageArea, entry, generation)) {
    entry.snapshot = { raw, source: 'legacy', value };
    entry.expiresAt = Date.now() + AGENT_MEMORIES_CACHE_TTL_MS;
  }

  return value;
};

export const loadAgentMemories = async (
  storageArea: AgentMemoriesStorageArea
): Promise<AgentMemory[]> => {
  const entry = getCacheEntry(storageArea);
  const snapshot = await loadSnapshotWithEntry(storageArea, entry);
  return snapshot.memories;
};

const hasPerRecordMemoryValues = async (
  storageArea: AgentMemoriesStorageArea,
  {
    account,
    accountGeneration,
    indexedIds,
  }: {
    account: string | null;
    accountGeneration: number;
    indexedIds: readonly string[];
  }
): Promise<boolean | undefined> => {
  if (indexedIds.length === 0) {
    return false;
  }
  const raws = await Promise.all(
    indexedIds.map(id => storageArea.getItem(memoryItemStoreKey(account, id)))
  );
  if (accountScopeGeneration() !== accountGeneration) {
    return undefined;
  }
  return raws.some(raw => raw !== undefined && raw !== null);
};

const loadLegacyMemoryFallbackRaw = async (
  storageArea: AgentMemoriesStorageArea,
  accountGeneration: number,
  id: string
): Promise<{ raw: unknown } | undefined> => {
  const account = accountScope();
  const indexKey = scopedStoreKey(AGENT_MEMORIES_INDEX_STORAGE_KEY);
  const indexRaw = await storageArea.getItem(indexKey);
  if (accountScopeGeneration() !== accountGeneration) {
    return undefined;
  }
  const indexed = parseMemoryIndex(indexRaw);
  if (indexed !== undefined) {
    if (!indexed.ids.includes(id)) {
      return undefined;
    }
    /*
     * Only an untouched legacy-written index (no per-record keys exist yet) may fall
     * back to the legacy collection. Once per-record storage is active, a missing or
     * corrupt record must not resurface a stale legacy copy.
     */
    const hasPerRecordValues = await hasPerRecordMemoryValues(storageArea, {
      account,
      accountGeneration,
      indexedIds: indexed.ids,
    });
    if (hasPerRecordValues === undefined || hasPerRecordValues) {
      return undefined;
    }
  }
  const legacyKey = scopedStoreKey(AGENT_MEMORIES_STORAGE_KEY);
  const legacyRaw = await storageArea.getItem(legacyKey);
  if (accountScopeGeneration() !== accountGeneration) {
    return undefined;
  }
  if (legacyRaw === undefined || legacyRaw === null) {
    return undefined;
  }
  return { raw: legacyRaw };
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

const cacheMemoryById = (
  entry: MemoriesCacheEntry,
  id: string,
  { raw, value }: { raw: unknown; value: AgentMemory | undefined }
): void => {
  const values = entry.byId ?? new Map<string, CachedMemoryById>();
  values.delete(id);
  values.set(id, { raw, value });
  while (values.size > AGENT_MEMORIES_CACHE_MAX_SIZE) {
    const oldest = values.keys().next();
    if (oldest.done === true) {
      break;
    }
    values.delete(oldest.value);
  }
  entry.byId = values;
};

export const loadAgentMemoryById = async (
  storageArea: AgentMemoriesStorageArea,
  id: string
): Promise<AgentMemory | undefined> => {
  const entry = getCacheEntry(storageArea);
  const fresh = entry.expiresAt > Date.now();
  if (entry.watchable && fresh) {
    if (entry.byId !== undefined) {
      const cached = lookupCachedMemoryById(entry.byId, id);
      if (cached !== undefined) {
        return cached.value;
      }
    }
    if (entry.snapshot !== undefined) {
      const memory = entry.snapshot.value.byId.get(id);
      cacheMemoryById(entry, id, { raw: entry.snapshot.raw, value: memory });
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

  if (raw !== undefined && raw !== null) {
    const cachedById = fresh ? entry.byId : undefined;
    const cached = cachedById?.get(id);
    if (cachedById !== undefined && cached !== undefined && cached.raw === raw) {
      lookupCachedMemoryById(cachedById, id);
      return cached.value;
    }
    const memory = parseMemoryRecord(raw, id);
    if (isEntryCurrent(storageArea, entry, generation)) {
      cacheMemoryById(entry, id, { raw, value: memory });
      entry.expiresAt = Date.now() + AGENT_MEMORIES_CACHE_TTL_MS;
    }
    return memory;
  }

  const legacyFallback = await loadLegacyMemoryFallbackRaw(storageArea, accountGeneration, id);
  if (legacyFallback === undefined) {
    return undefined;
  }
  const { raw: legacyRaw } = legacyFallback;
  const cachedById = fresh ? entry.byId : undefined;
  const cached = cachedById?.get(id);
  if (cachedById !== undefined && cached !== undefined && cached.raw === legacyRaw) {
    lookupCachedMemoryById(cachedById, id);
    return cached.value;
  }
  const memory = normalizeAgentMemories(legacyRaw).find(item => item.id === id);
  if (isEntryCurrent(storageArea, entry, generation)) {
    cacheMemoryById(entry, id, { raw: legacyRaw, value: memory });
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

interface MemoryWriteState {
  readonly migrated: boolean;
  readonly ids: string[];
  readonly legacyMemories: AgentMemory[];
  readonly legacyPresent: boolean;
  readonly previousIndexRaw: unknown;
  readonly previousRevisionRaw: unknown;
  readonly previousIndex: StoredMemoryIndex | undefined;
}

const readMemoryWriteState = async (
  storageArea: AgentMemoriesStorageArea,
  scope: MemoryWriteScope
): Promise<MemoryWriteState | undefined> => {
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
  const legacyPresent = legacyRaw !== undefined && legacyRaw !== null;
  if (previousIndex !== undefined) {
    /*
     * When the revision marker lags behind an interrupted commit, trust the index:
     * its listed records were written before the index was published.
     */
    return {
      ids: previousIndex.ids,
      legacyMemories: [],
      legacyPresent,
      migrated: true,
      previousIndex,
      previousIndexRaw,
      previousRevisionRaw,
    };
  }

  const legacyMemories = legacyPresent ? normalizeAgentMemories(legacyRaw) : [];
  return {
    ids: legacyMemories.map(memory => memory.id),
    legacyMemories,
    legacyPresent,
    migrated: false,
    previousIndex,
    previousIndexRaw,
    previousRevisionRaw,
  };
};

interface MemoryWriteChange {
  readonly ids: string[];
  readonly put: readonly AgentMemory[];
  readonly removeIds: readonly string[];
  readonly removeLegacy: boolean;
}

const commitMemoryWrite = async (
  storageArea: AgentMemoriesStorageArea,
  {
    change,
    scope,
    state,
  }: {
    change: MemoryWriteChange;
    scope: MemoryWriteScope;
    state: MemoryWriteState;
  }
): Promise<void> => {
  if (!isScopeCurrent(scope)) {
    return;
  }
  invalidateAgentMemoriesCache(storageArea);
  const previousIds = new Set<string>([
    ...(state.migrated ? state.ids : state.legacyMemories.map(memory => memory.id)),
    ...(state.previousIndex?.ids ?? []),
  ]);
  const touchedIds = new Set<string>([...change.put.map(memory => memory.id), ...change.removeIds]);
  const touchedKeys = [...touchedIds].map(id => ({
    id,
    key: memoryItemStoreKey(scope.account, id),
  }));
  const previousRecordRaw = new Map<string, unknown>();
  for (const { id, key } of touchedKeys) {
    if (previousIds.has(id)) {
      // eslint-disable-next-line no-await-in-loop -- rollback snapshots touched records before writing.
      const raw = await storageArea.getItem(key);
      if (!isScopeCurrent(scope)) {
        return;
      }
      previousRecordRaw.set(key, raw);
    }
  }

  const restoreTouchedRecords = async (): Promise<void> => {
    for (const { key } of touchedKeys) {
      try {
        const previousRaw = previousRecordRaw.get(key);
        // eslint-disable-next-line no-await-in-loop -- rollback restores one touched key at a time.
        await (previousRaw === undefined || previousRaw === null
          ? storageArea.removeItem(key)
          : storageArea.setItem(key, previousRaw));
      } catch {
        // Best-effort rollback; the original failure stays authoritative.
      }
    }
  };
  const restoreIndex = async (): Promise<void> => {
    try {
      await (state.previousRevisionRaw === undefined || state.previousRevisionRaw === null
        ? storageArea.removeItem(scope.revisionKey)
        : storageArea.setItem(scope.revisionKey, state.previousRevisionRaw));
    } catch {
      // Best-effort restore; the original failure stays authoritative.
    }
    try {
      await (state.previousIndexRaw === undefined || state.previousIndexRaw === null
        ? storageArea.removeItem(scope.indexKey)
        : storageArea.setItem(scope.indexKey, state.previousIndexRaw));
    } catch {
      // Best-effort restore; the original failure stays authoritative.
    }
  };
  const rollbackWrite = async (): Promise<void> => {
    await restoreTouchedRecords();
    await restoreIndex();
    if (isScopeCurrent(scope)) {
      invalidateAgentMemoriesCache(storageArea);
    }
  };

  const revision = crypto.randomUUID();
  try {
    for (const id of change.removeIds) {
      if (!isScopeCurrent(scope)) {
        // eslint-disable-next-line no-await-in-loop -- rollback runs once before aborting the write.
        await rollbackWrite();
        return;
      }
      // eslint-disable-next-line no-await-in-loop -- sequential removal keeps rollback ordering deterministic.
      await storageArea.removeItem(memoryItemStoreKey(scope.account, id));
    }
    for (const memory of change.put) {
      if (!isScopeCurrent(scope)) {
        // eslint-disable-next-line no-await-in-loop -- rollback runs once before aborting the write.
        await rollbackWrite();
        return;
      }
      // eslint-disable-next-line no-await-in-loop -- per-record writes complete before the index is published.
      await storageArea.setItem(memoryItemStoreKey(scope.account, memory.id), memory);
    }
    if (!isScopeCurrent(scope)) {
      await rollbackWrite();
      return;
    }
    await storageArea.setItem(scope.indexKey, { ids: change.ids, revision });
    if (!isScopeCurrent(scope)) {
      await rollbackWrite();
      return;
    }
    await storageArea.setItem(scope.revisionKey, revision);
  } catch (error) {
    await rollbackWrite();
    if (!isScopeCurrent(scope)) {
      return;
    }
    throw error;
  }
  if (!isScopeCurrent(scope)) {
    await rollbackWrite();
    return;
  }
  if (change.removeLegacy) {
    try {
      await storageArea.removeItem(scope.memoriesKey);
    } catch {
      // The valid index takes precedence, and a later write retries legacy cleanup.
    }
  }
  invalidateAgentMemoriesCache(storageArea);
};

export const saveAgentMemories = async (
  storageArea: AgentMemoriesStorageArea,
  memories: readonly AgentMemory[],
  scope: MemoryWriteScope = captureMemoryWriteScope()
): Promise<void> => {
  const normalized = normalizeAgentMemories(memories);
  await enqueueWrite(storageArea, async () => {
    if (!isScopeCurrent(scope)) {
      return;
    }
    const state = await readMemoryWriteState(storageArea, scope);
    if (state === undefined) {
      return;
    }
    const ids = normalized.map(memory => memory.id);
    const targetIds = new Set(ids);
    const previousIds = new Set<string>([
      ...(state.migrated ? state.ids : state.legacyMemories.map(memory => memory.id)),
      ...(state.previousIndex?.ids ?? []),
    ]);
    await commitMemoryWrite(storageArea, {
      change: {
        ids,
        put: normalized,
        removeIds: [...previousIds].filter(id => !targetIds.has(id)),
        removeLegacy: state.legacyPresent,
      },
      scope,
      state,
    });
  });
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

  await enqueueWrite(storageArea, async () => {
    if (!isScopeCurrent(scope)) {
      return;
    }
    const state = await readMemoryWriteState(storageArea, scope);
    if (state === undefined) {
      return;
    }
    if (state.ids.length >= MAX_MEMORY_COUNT) {
      throw new AgentMemoryStoreFullError();
    }

    const ids = [...state.ids, memory.id];
    const targetIds = new Set(ids);
    await commitMemoryWrite(storageArea, {
      change: {
        ids,
        put: state.migrated ? [memory] : [...state.legacyMemories, memory],
        removeIds: (state.previousIndex?.ids ?? []).filter(id => !targetIds.has(id)),
        removeLegacy: state.legacyPresent,
      },
      scope,
      state,
    });
  });
  return memory;
};

export const deleteAgentMemory = async (
  storageArea: AgentMemoriesStorageArea,
  id: string,
  scope: MemoryWriteScope = captureMemoryWriteScope()
): Promise<void> => {
  await enqueueWrite(storageArea, async () => {
    if (!isScopeCurrent(scope)) {
      return;
    }
    const state = await readMemoryWriteState(storageArea, scope);
    if (state === undefined) {
      return;
    }
    if (state.migrated && !state.ids.includes(id)) {
      return;
    }
    const remaining = state.migrated ? [] : state.legacyMemories.filter(memory => memory.id !== id);
    const ids = state.migrated
      ? state.ids.filter(itemId => itemId !== id)
      : remaining.map(memory => memory.id);
    const targetIds = new Set(ids);
    const removeIds = new Set<string>([id]);
    for (const previousId of state.previousIndex?.ids ?? []) {
      if (!targetIds.has(previousId)) {
        removeIds.add(previousId);
      }
    }
    await commitMemoryWrite(storageArea, {
      change: {
        ids,
        put: state.migrated ? [] : remaining,
        removeIds: [...removeIds].filter(itemId => !targetIds.has(itemId)),
        removeLegacy: state.legacyPresent,
      },
      scope,
      state,
    });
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
