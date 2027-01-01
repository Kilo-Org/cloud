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
 * Per-storage-area snapshot cache state.
 *
 * Invariants:
 * - `generation` increments whenever cached data is invalidated so an in-flight read from an older
 *   generation cannot commit its result.
 * - `accountGeneration` tracks the account scope the cached snapshot belongs to; a mismatch means
 *   the snapshot is stale and must be invalidated and rewired to the new scoped key.
 * - `expiresAt` bounds snapshot freshness; zero or past timestamps mean no usable snapshot.
 * - `watchable` is true only when the storage area provides a working `watch` subscription (local
 *   writes do not fire watchers, so invalidation must also happen around writes).
 * - `snapshot` retains the raw stored value alongside the parsed snapshot for raw-identity reuse.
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

const clearEntryData = (entry: MemoriesCacheEntry): void => {
  entry.generation = ++generationCounter;
  entry.expiresAt = 0;
  entry.snapshot = undefined;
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
 * Resolves the agent memories snapshot for `entry`, using the cache only when all consistency
 * conditions hold.
 *
 * - Fast path: return the cached snapshot only when the storage area is watchable, the entry is
 *   fresh (`expiresAt > Date.now()`), and a snapshot exists.
 * - When re-reading storage, reuse the parsed snapshot if it is still fresh and the raw stored
 *   value is identical, avoiding re-parsing unchanged data.
 * - If the account scope changes while the read is in flight, return an empty snapshot rather than
 *   exposing data from the previous account.
 * - Commit the snapshot and reset expiry only when `isEntryCurrent` confirms the entry is still
 *   mapped to this storage area, its generation is unchanged, and the account scope generation is
 *   unchanged; otherwise a stale in-flight read must not overwrite a newer or invalidated entry.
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

export const saveAgentMemories = async (
  storageArea: AgentMemoriesStorageArea,
  memories: readonly AgentMemory[],
  scope: MemoryWriteScope = captureMemoryWriteScope()
): Promise<void> => {
  const normalized = normalizeAgentMemories(memories);
  if (!isScopeCurrent(scope)) {
    return;
  }
  // Local writes do not fire storage watchers, so invalidate both before and after `setItem`
  // (also clearing the memory search token cache) to prevent serving stale data or racing an
  // in-flight read with a newer snapshot.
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
