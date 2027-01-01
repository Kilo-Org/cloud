/* eslint-disable max-lines -- Snapshot cache, storage writes, and draft persistence share one module. */
import type { z } from 'zod';
import {
  MAX_MEMORY_COUNT,
  agentMemoryInputSchema,
  agentMemorySchema,
  invalidateMemorySearchTokenCache,
  pendingAgentMemoryDraftSchema,
  storedAgentMemoriesSchema,
} from './agent-memories';
import type { AgentMemory, AgentMemoryInput, PendingAgentMemoryDraft } from './agent-memories';
import {
  ACCOUNT_STORE_KEYS,
  accountScopeGeneration,
  accountStoreKey,
  scopedStoreKey,
} from './account-scope';

export const AGENT_MEMORIES_STORAGE_KEY = ACCOUNT_STORE_KEYS.agentMemories;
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
  readonly generation: number;
  readonly memoriesKey: `local:${string}`;
  readonly pendingDraftKey: `local:${string}`;
}

export const captureMemoryWriteScope = (): MemoryWriteScope => ({
  generation: accountScopeGeneration(),
  memoriesKey: scopedStoreKey(AGENT_MEMORIES_STORAGE_KEY),
  pendingDraftKey: scopedStoreKey(PENDING_AGENT_MEMORY_DRAFT_STORAGE_KEY),
});

/** A scope for one explicit account, for contexts without a panel account scope (the worker). */
export const memoryWriteScopeForSubject = (subject: string): MemoryWriteScope => ({
  generation: accountScopeGeneration(),
  memoriesKey: accountStoreKey(AGENT_MEMORIES_STORAGE_KEY, subject),
  pendingDraftKey: accountStoreKey(PENDING_AGENT_MEMORY_DRAFT_STORAGE_KEY, subject),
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

export interface AgentMemoriesSnapshot {
  readonly byId: ReadonlyMap<string, AgentMemory>;
  readonly memories: AgentMemory[];
}

const toSnapshot = (memories: AgentMemory[]): AgentMemoriesSnapshot => ({
  byId: new Map(memories.map(memory => [memory.id, memory] as const)),
  memories,
});

/**
 * Per-storage-area snapshot cache.
 *
 * Cache invariants:
 * - `generation` increases on every invalidation, and `accountGeneration` tracks
 *   the active account scope. Both fence in-flight reads: a read that started
 *   before an invalidation or account switch is only allowed to populate the
 *   cache (`isEntryCurrent`) and only returns data if its account scope is
 *   still current; its result is never written back over newer state.
 * - `watchable` means the storage area reported a change subscription.
 *   Time-based TTL reuse of `snapshot.value` applies only to watchable entries,
 *   because external changes are pushed to them. Non-watchable entries still
 *   re-read storage, but reuse the parsed snapshot when the raw value is equal.
 * - `unwatch` is owned by the entry and must be released on eviction and on
 *   account switches so old watchers cannot invalidate the wrong scope.
 * - Cache entries are kept in insertion order; `getCacheEntry` refreshes an
 *   entry's position and evicts the oldest beyond
 *   `AGENT_MEMORIES_CACHE_MAX_SIZE`.
 */
interface MemoriesCacheEntry {
  generation: number;
  accountGeneration: number;
  expiresAt: number;
  watchable: boolean;
  unwatch: (() => void) | undefined;
  snapshot: { raw: unknown; value: AgentMemoriesSnapshot } | undefined;
}

const cacheEntries = new Map<AgentMemoriesStorageArea, MemoriesCacheEntry>();
let generationCounter = 0;

/** Drop cached data and bump the entry generation so in-flight reads go stale. */
const clearEntryData = (entry: MemoriesCacheEntry): void => {
  entry.generation = ++generationCounter;
  entry.expiresAt = 0;
  entry.snapshot = undefined;
};

const invalidateEntry = (entry: MemoriesCacheEntry): void => {
  clearEntryData(entry);
};

/** Evict the least-recently-used entry and release its storage watcher. */
const evictOldestEntry = (): void => {
  const oldest = cacheEntries.keys().next();
  if (oldest.done === true) {
    return;
  }
  const entry = cacheEntries.get(oldest.value);
  cacheEntries.delete(oldest.value);
  entry?.unwatch?.();
};

/**
 * Subscribe to external storage changes when supported. External changes
 * invalidate this entry and the memory search token cache, unless an account
 * switch has already moved the cache to another scope.
 */
const subscribeToChanges = (
  storageArea: AgentMemoriesStorageArea,
  entry: MemoriesCacheEntry
): void => {
  if (storageArea.watch === undefined) {
    return;
  }

  const watchedGeneration = accountScopeGeneration();
  const memoriesKey = scopedStoreKey(AGENT_MEMORIES_STORAGE_KEY);
  const onExternalChange = (): void => {
    if (accountScopeGeneration() !== watchedGeneration) {
      return;
    }
    invalidateEntry(entry);
    invalidateMemorySearchTokenCache();
  };

  try {
    const unwatch = storageArea.watch(memoriesKey, onExternalChange);
    entry.watchable = true;
    entry.unwatch = unwatch;
  } catch {
    entry.watchable = false;
    entry.unwatch = undefined;
  }
};

/**
 * Rebind a cache entry after an account switch: release the old watcher,
 * invalidate cached snapshots and search tokens, and resubscribe in the new
 * account scope. Runs whenever an entry is accessed.
 */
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

/**
 * Look up or create the cache entry for a storage area, preserving LRU order,
 * syncing account scope, dropping expired snapshots, and subscribing new
 * entries.
 */
const getCacheEntry = (storageArea: AgentMemoriesStorageArea): MemoriesCacheEntry => {
  let entry = cacheEntries.get(storageArea);
  if (entry === undefined) {
    entry = {
      accountGeneration: accountScopeGeneration(),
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
  }

  return entry;
};

/**
 * True only when the entry is still installed for this storage area, has not
 * been invalidated since `generation` was captured, and belongs to the active
 * account scope. Guards against late in-flight reads repopulating stale data.
 */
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

/**
 * Load a snapshot through a cache entry.
 *
 * Watchable entries may return the cached snapshot without reading storage
 * while the TTL is fresh. All other cases read storage and reuse the parsed
 * snapshot only when the raw stored value is unchanged and still fresh. Reads
 * started under one account generation return an empty snapshot if the account
 * switches before storage resolves, and only current entries are updated.
 */
const loadSnapshotWithEntry = async (
  storageArea: AgentMemoriesStorageArea,
  entry: MemoriesCacheEntry
): Promise<AgentMemoriesSnapshot> => {
  const fresh = entry.expiresAt > Date.now();
  if (entry.watchable && fresh && entry.snapshot !== undefined) {
    return entry.snapshot.value;
  }

  const key = scopedStoreKey(AGENT_MEMORIES_STORAGE_KEY);
  const accountGeneration = accountScopeGeneration();
  const { generation } = entry;
  const raw = await storageArea.getItem(key);
  if (accountScopeGeneration() !== accountGeneration) {
    return toSnapshot([]);
  }
  const value =
    fresh && entry.snapshot !== undefined && entry.snapshot.raw === raw
      ? entry.snapshot.value
      : toSnapshot(normalizeAgentMemories(raw));

  if (isEntryCurrent(storageArea, entry, generation)) {
    entry.snapshot = { raw, value };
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

export const loadAgentMemoryById = async (
  storageArea: AgentMemoriesStorageArea,
  id: string
): Promise<AgentMemory | undefined> => {
  const entry = getCacheEntry(storageArea);
  const snapshot = await loadSnapshotWithEntry(storageArea, entry);
  return snapshot.byId.get(id);
};

/**
 * Replace all stored memories for the current account scope. Writes are
 * skipped if the scope went stale, and the snapshot cache is invalidated both
 * before and after the storage write so reads during the write cannot observe
 * stale cached data.
 */
export const saveAgentMemories = async (
  storageArea: AgentMemoriesStorageArea,
  memories: readonly AgentMemory[],
  scope: MemoryWriteScope = captureMemoryWriteScope()
): Promise<void> => {
  const normalized = normalizeAgentMemories(memories);
  if (!isScopeCurrent(scope)) {
    return;
  }
  invalidateAgentMemoriesCache(storageArea);
  await storageArea.setItem(scope.memoriesKey, normalized);
  invalidateAgentMemoriesCache(storageArea);
};

const loadMemoriesForScope = async (
  storageArea: AgentMemoriesStorageArea,
  scope: MemoryWriteScope
): Promise<AgentMemory[]> => {
  if (!isScopeCurrent(scope)) {
    return [];
  }
  const raw = await storageArea.getItem(scope.memoriesKey);
  if (!isScopeCurrent(scope)) {
    return [];
  }
  return normalizeAgentMemories(raw);
};

/** Append one validated memory, re-reading storage and fencing writes by scope. */
export const addAgentMemory = async (
  storageArea: AgentMemoriesStorageArea,
  input: AgentMemoryInput,
  scope: MemoryWriteScope = captureMemoryWriteScope()
): Promise<AgentMemory> => {
  const parsedInput = agentMemoryInputSchema.parse(input);
  const memories = await loadMemoriesForScope(storageArea, scope);

  if (memories.length >= MAX_MEMORY_COUNT) {
    throw new AgentMemoryStoreFullError();
  }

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
  if (isScopeCurrent(scope)) {
    invalidateAgentMemoriesCache(storageArea);
    await storageArea.setItem(scope.memoriesKey, [...memories, memory]);
    invalidateAgentMemoriesCache(storageArea);
  }
  return memory;
};

/** Remove one memory by id, re-reading storage and invalidating around the write. */
export const deleteAgentMemory = async (
  storageArea: AgentMemoriesStorageArea,
  id: string,
  scope: MemoryWriteScope = captureMemoryWriteScope()
): Promise<void> => {
  const memories = await loadMemoriesForScope(storageArea, scope);
  if (!isScopeCurrent(scope)) {
    return;
  }
  invalidateAgentMemoriesCache(storageArea);
  await storageArea.setItem(
    scope.memoriesKey,
    memories.filter(memory => memory.id !== id)
  );
  invalidateAgentMemoriesCache(storageArea);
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

/**
 * Load the pending draft for the active account scope. Returns `undefined` if
 * the account changes while reading, and removes malformed persisted drafts.
 */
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
