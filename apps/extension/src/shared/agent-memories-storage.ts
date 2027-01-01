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
  accountScope,
  accountScopeGeneration,
  accountStoreKey,
  memoryItemStoreKey,
  scopedStoreKey,
} from './account-scope';

export const AGENT_MEMORIES_STORAGE_KEY = ACCOUNT_STORE_KEYS.agentMemories;
export const AGENT_MEMORIES_INDEX_STORAGE_KEY = ACCOUNT_STORE_KEYS.agentMemoriesIndex;
export const AGENT_MEMORY_ITEM_STORAGE_KEY = ACCOUNT_STORE_KEYS.agentMemoryItem;
export const PENDING_AGENT_MEMORY_DRAFT_STORAGE_KEY = ACCOUNT_STORE_KEYS.pendingAgentMemoryDraft;

export const AGENT_MEMORIES_CACHE_TTL_MS = 30_000;
export const AGENT_MEMORIES_CACHE_MAX_SIZE = 16;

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
  readonly generation: number;
  readonly account: string | null;
  readonly memoriesKey: `local:${string}`;
  readonly indexKey: `local:${string}`;
  readonly pendingDraftKey: `local:${string}`;
}

export const captureMemoryWriteScope = (): MemoryWriteScope => ({
  account: accountScope(),
  generation: accountScopeGeneration(),
  indexKey: scopedStoreKey(AGENT_MEMORIES_INDEX_STORAGE_KEY),
  memoriesKey: scopedStoreKey(AGENT_MEMORIES_STORAGE_KEY),
  pendingDraftKey: scopedStoreKey(PENDING_AGENT_MEMORY_DRAFT_STORAGE_KEY),
});

/** A scope for one explicit account, for contexts without a panel account scope (the worker). */
export const memoryWriteScopeForSubject = (subject: string): MemoryWriteScope => ({
  account: subject,
  generation: accountScopeGeneration(),
  indexKey: accountStoreKey(AGENT_MEMORIES_INDEX_STORAGE_KEY, subject),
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

const parseMemoryIndex = (value: unknown): string[] | undefined => {
  if (!Array.isArray(value)) {
    return undefined;
  }

  const ids: string[] = [];
  for (const entry of value) {
    // eslint-disable-next-line anti-slop/no-runtime-typeof -- index entries are validated structurally before reading records.
    if (typeof entry !== 'string' || entry.length === 0) {
      return undefined;
    }
    ids.push(entry);
  }
  return ids;
};

const parseMemoryRecord = (raw: unknown, id: string): AgentMemory | undefined => {
  if (raw === undefined || raw === null) {
    return undefined;
  }
  const parsed = agentMemorySchema.safeParse(raw);
  if (!parsed.success || parsed.data.id !== id) {
    return undefined;
  }
  return toAgentMemory(parsed.data);
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  // eslint-disable-next-line anti-slop/no-runtime-typeof -- normalizes unparsed storage entries without revalidating records.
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

const writeMemoryItems = async (
  storageArea: AgentMemoriesStorageArea,
  items: { key: AgentMemoriesStorageKey; value: unknown }[]
): Promise<void> => {
  if (items.length === 0) {
    return;
  }
  if (storageArea.setItems !== undefined) {
    await storageArea.setItems(items);
    return;
  }
  await Promise.all(
    items.map(async item => {
      await storageArea.setItem(item.key, item.value);
    })
  );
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
  snapshot:
    | { kind: 'index'; raw: unknown; value: AgentMemoriesSnapshot }
    | { kind: 'legacy'; raw: unknown; value: AgentMemoriesSnapshot }
    | undefined;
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
  const legacyKey = scopedStoreKey(AGENT_MEMORIES_STORAGE_KEY);
  const indexKey = scopedStoreKey(AGENT_MEMORIES_INDEX_STORAGE_KEY);
  const onExternalChange = (): void => {
    if (accountScopeGeneration() !== watchedGeneration) {
      return;
    }
    invalidateEntry(entry);
    invalidateMemorySearchTokenCache();
  };

  let unwatchIndex: (() => void) | undefined = undefined;
  try {
    unwatchIndex = storageArea.watch(indexKey, onExternalChange);
    const unwatchLegacy = storageArea.watch(legacyKey, onExternalChange);
    entry.watchable = true;
    entry.unwatch = () => {
      unwatchIndex?.();
      unwatchLegacy();
    };
  } catch {
    unwatchIndex?.();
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
  const ids = parseMemoryIndex(indexRaw);
  if (ids !== undefined) {
    if (fresh && entry.snapshot?.kind === 'index' && entry.snapshot.raw === indexRaw) {
      return entry.snapshot.value;
    }
    const items = await readMemoryItems(
      storageArea,
      ids.map(id => memoryItemStoreKey(account, id))
    );
    if (accountScopeGeneration() !== accountGeneration) {
      return toSnapshot([]);
    }
    const memories: AgentMemory[] = [];
    for (const id of ids) {
      const memory = parseMemoryRecord(items.get(memoryItemStoreKey(account, id)), id);
      if (memory !== undefined) {
        memories.push(memory);
      }
    }
    const value = toSnapshot(memories);
    if (isEntryCurrent(storageArea, entry, generation)) {
      entry.snapshot = { kind: 'index', raw: indexRaw, value };
      entry.expiresAt = Date.now() + AGENT_MEMORIES_CACHE_TTL_MS;
    }
    return value;
  }

  const legacyKey = scopedStoreKey(AGENT_MEMORIES_STORAGE_KEY);
  const legacyRaw = await storageArea.getItem(legacyKey);
  if (accountScopeGeneration() !== accountGeneration) {
    return toSnapshot([]);
  }
  const value =
    fresh && entry.snapshot?.kind === 'legacy' && entry.snapshot.raw === legacyRaw
      ? entry.snapshot.value
      : toSnapshot(normalizeAgentMemories(legacyRaw));

  if (isEntryCurrent(storageArea, entry, generation)) {
    entry.snapshot = { kind: 'legacy', raw: legacyRaw, value };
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
  const fresh = entry.expiresAt > Date.now();
  if (entry.watchable && fresh && entry.snapshot !== undefined) {
    return entry.snapshot.value.byId.get(id);
  }

  const account = accountScope();
  const accountGeneration = accountScopeGeneration();
  const itemKey = memoryItemStoreKey(account, id);
  const raw = await storageArea.getItem(itemKey);
  if (accountScopeGeneration() !== accountGeneration) {
    return undefined;
  }
  if (raw !== undefined && raw !== null) {
    return parseMemoryRecord(raw, id);
  }

  const indexRaw = await storageArea.getItem(scopedStoreKey(AGENT_MEMORIES_INDEX_STORAGE_KEY));
  if (accountScopeGeneration() !== accountGeneration) {
    return undefined;
  }
  if (parseMemoryIndex(indexRaw) !== undefined) {
    return undefined;
  }

  const legacyRaw = await storageArea.getItem(scopedStoreKey(AGENT_MEMORIES_STORAGE_KEY));
  if (accountScopeGeneration() !== accountGeneration) {
    return undefined;
  }
  return toSnapshot(normalizeAgentMemories(legacyRaw)).byId.get(id);
};

type MutableMemoryState =
  | { status: 'stale' }
  | { status: 'index'; ids: string[]; indexRaw: unknown }
  | { status: 'legacy'; memories: AgentMemory[]; indexRaw: unknown; legacyRaw: unknown };

const loadMutableMemoryState = async (
  storageArea: AgentMemoriesStorageArea,
  scope: MemoryWriteScope
): Promise<MutableMemoryState> => {
  if (!isScopeCurrent(scope)) {
    return { status: 'stale' };
  }
  const indexRaw = await storageArea.getItem(scope.indexKey);
  if (!isScopeCurrent(scope)) {
    return { status: 'stale' };
  }
  const ids = parseMemoryIndex(indexRaw);
  if (ids !== undefined) {
    return { ids, indexRaw, status: 'index' };
  }
  const legacyRaw = await storageArea.getItem(scope.memoriesKey);
  if (!isScopeCurrent(scope)) {
    return { status: 'stale' };
  }
  return {
    indexRaw,
    legacyRaw,
    memories: normalizeAgentMemories(legacyRaw),
    status: 'legacy',
  };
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

const capturePreviousMemoryItems = async (
  storageArea: AgentMemoriesStorageArea,
  keys: readonly AgentMemoriesStorageKey[],
  known: ReadonlyMap<AgentMemoriesStorageKey, unknown> = new Map()
): Promise<Map<AgentMemoriesStorageKey, unknown>> => {
  const previous = new Map<AgentMemoriesStorageKey, unknown>();
  const missing: AgentMemoriesStorageKey[] = [];
  for (const key of new Set(keys)) {
    if (known.has(key)) {
      previous.set(key, known.get(key));
    } else {
      missing.push(key);
    }
  }
  if (missing.length > 0) {
    const read = await readMemoryItems(storageArea, missing);
    for (const key of missing) {
      previous.set(key, read.get(key));
    }
  }
  return previous;
};

const rollbackMemoryItems = async (
  storageArea: AgentMemoriesStorageArea,
  previous: ReadonlyMap<AgentMemoriesStorageKey, unknown>
): Promise<void> => {
  for (const [key, value] of previous) {
    try {
      // eslint-disable-next-line no-await-in-loop -- rollback restores one touched key at a time.
      await (value === undefined || value === null
        ? storageArea.removeItem(key)
        : storageArea.setItem(key, value));
    } catch {
      // Best-effort rollback; the original failure stays authoritative.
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
    const previousIndexRaw = await storageArea.getItem(scope.indexKey);
    if (!isScopeCurrent(scope)) {
      return;
    }
    const previousIds = parseMemoryIndex(previousIndexRaw) ?? [];
    const nextIds = normalized.map(memory => memory.id);
    const nextIdSet = new Set(nextIds);
    const staleKeys = previousIds
      .filter(id => !nextIdSet.has(id))
      .map(id => memoryItemStoreKey(scope.account, id));
    const itemKeys = normalized.map(memory => memoryItemStoreKey(scope.account, memory.id));
    const touchedKeys = [
      ...new Set<AgentMemoriesStorageKey>([
        scope.indexKey,
        ...itemKeys,
        scope.memoriesKey,
        ...staleKeys,
      ]),
    ];
    const previousItems = await capturePreviousMemoryItems(
      storageArea,
      touchedKeys,
      new Map([[scope.indexKey, previousIndexRaw]])
    );
    if (!isScopeCurrent(scope)) {
      return;
    }

    invalidateAgentMemoriesCache(storageArea);
    try {
      await writeMemoryItems(
        storageArea,
        normalized.map(memory => ({
          key: memoryItemStoreKey(scope.account, memory.id),
          value: memory,
        }))
      );
      if (!isScopeCurrent(scope)) {
        await rollbackMemoryItems(storageArea, previousItems);
        return;
      }
      await storageArea.setItem(scope.indexKey, nextIds);
      if (!isScopeCurrent(scope)) {
        await rollbackMemoryItems(storageArea, previousItems);
        return;
      }
      await removeMemoryItems(storageArea, [scope.memoriesKey, ...staleKeys]);
    } catch (error) {
      await rollbackMemoryItems(storageArea, previousItems);
      if (!isScopeCurrent(scope)) {
        return;
      }
      throw error;
    } finally {
      invalidateAgentMemoriesCache(storageArea);
    }
  });
};

export const addAgentMemory = (
  storageArea: AgentMemoriesStorageArea,
  input: AgentMemoryInput,
  scope: MemoryWriteScope = captureMemoryWriteScope()
): Promise<AgentMemory> => {
  const parsedInput = agentMemoryInputSchema.safeParse(input);
  if (!parsedInput.success) {
    return Promise.reject(parsedInput.error);
  }
  const { data } = parsedInput;
  return enqueueWrite(storageArea, async () => {
    const state = await loadMutableMemoryState(storageArea, scope);
    if (state.status !== 'stale') {
      const count = state.status === 'index' ? state.ids.length : state.memories.length;
      if (count >= MAX_MEMORY_COUNT) {
        throw new AgentMemoryStoreFullError();
      }
    }

    const trimmedNote = data.note?.trim();
    const candidate: AgentMemory = {
      createdAt: data.createdAt,
      id: crypto.randomUUID(),
      pageTitle: data.pageTitle,
      pageUrl: data.pageUrl,
      text: data.text,
      ...(data.truncated === undefined ? {} : { truncated: data.truncated }),
      ...(trimmedNote === undefined || trimmedNote.length === 0 ? {} : { note: trimmedNote }),
    };

    const memory = toAgentMemory(agentMemorySchema.parse(candidate));
    if (state.status === 'stale') {
      return memory;
    }

    if (state.status === 'index') {
      const itemKey = memoryItemStoreKey(scope.account, memory.id);
      const previousItems = await capturePreviousMemoryItems(
        storageArea,
        [itemKey, scope.indexKey],
        new Map([[scope.indexKey, state.indexRaw]])
      );
      if (!isScopeCurrent(scope)) {
        return memory;
      }
      invalidateAgentMemoriesCache(storageArea);
      try {
        await storageArea.setItem(itemKey, memory);
        if (!isScopeCurrent(scope)) {
          await rollbackMemoryItems(storageArea, previousItems);
          return memory;
        }
        await storageArea.setItem(scope.indexKey, [...state.ids, memory.id]);
        return memory;
      } catch (error) {
        await rollbackMemoryItems(storageArea, previousItems);
        if (!isScopeCurrent(scope)) {
          return memory;
        }
        throw error;
      } finally {
        invalidateAgentMemoriesCache(storageArea);
      }
    }

    const memories = [...state.memories, memory];
    const itemKeys = memories.map(item => memoryItemStoreKey(scope.account, item.id));
    const touchedKeys = [
      ...new Set<AgentMemoriesStorageKey>([scope.indexKey, scope.memoriesKey, ...itemKeys]),
    ];
    const previousItems = await capturePreviousMemoryItems(
      storageArea,
      touchedKeys,
      new Map<AgentMemoriesStorageKey, unknown>([
        [scope.indexKey, state.indexRaw],
        [scope.memoriesKey, state.legacyRaw],
      ])
    );
    if (!isScopeCurrent(scope)) {
      return memory;
    }
    invalidateAgentMemoriesCache(storageArea);
    try {
      await writeMemoryItems(
        storageArea,
        memories.map(item => ({
          key: memoryItemStoreKey(scope.account, item.id),
          value: item,
        }))
      );
      if (!isScopeCurrent(scope)) {
        await rollbackMemoryItems(storageArea, previousItems);
        return memory;
      }
      await storageArea.setItem(
        scope.indexKey,
        memories.map(item => item.id)
      );
      if (!isScopeCurrent(scope)) {
        await rollbackMemoryItems(storageArea, previousItems);
        return memory;
      }
      await storageArea.removeItem(scope.memoriesKey);
      return memory;
    } catch (error) {
      await rollbackMemoryItems(storageArea, previousItems);
      if (!isScopeCurrent(scope)) {
        return memory;
      }
      throw error;
    } finally {
      invalidateAgentMemoriesCache(storageArea);
    }
  });
};

export const deleteAgentMemory = async (
  storageArea: AgentMemoriesStorageArea,
  id: string,
  scope: MemoryWriteScope = captureMemoryWriteScope()
): Promise<void> => {
  await enqueueWrite(storageArea, async () => {
    const state = await loadMutableMemoryState(storageArea, scope);
    if (state.status === 'stale') {
      return;
    }

    if (state.status === 'index') {
      const itemKey = memoryItemStoreKey(scope.account, id);
      const previousItems = await capturePreviousMemoryItems(
        storageArea,
        [scope.indexKey, itemKey],
        new Map([[scope.indexKey, state.indexRaw]])
      );
      if (!isScopeCurrent(scope)) {
        return;
      }
      invalidateAgentMemoriesCache(storageArea);
      try {
        await storageArea.setItem(
          scope.indexKey,
          state.ids.filter(memoryId => memoryId !== id)
        );
        if (!isScopeCurrent(scope)) {
          await rollbackMemoryItems(storageArea, previousItems);
          return;
        }
        await storageArea.removeItem(itemKey);
        return;
      } catch (error) {
        await rollbackMemoryItems(storageArea, previousItems);
        if (!isScopeCurrent(scope)) {
          return;
        }
        throw error;
      } finally {
        invalidateAgentMemoriesCache(storageArea);
      }
    }

    const remaining = state.memories.filter(memory => memory.id !== id);
    const remainingKeys = remaining.map(memory => memoryItemStoreKey(scope.account, memory.id));
    const itemKey = memoryItemStoreKey(scope.account, id);
    const touchedKeys = [
      ...new Set<AgentMemoriesStorageKey>([
        scope.indexKey,
        scope.memoriesKey,
        itemKey,
        ...remainingKeys,
      ]),
    ];
    const previousItems = await capturePreviousMemoryItems(
      storageArea,
      touchedKeys,
      new Map<AgentMemoriesStorageKey, unknown>([
        [scope.indexKey, state.indexRaw],
        [scope.memoriesKey, state.legacyRaw],
      ])
    );
    if (!isScopeCurrent(scope)) {
      return;
    }
    invalidateAgentMemoriesCache(storageArea);
    try {
      await writeMemoryItems(
        storageArea,
        remaining.map(memory => ({
          key: memoryItemStoreKey(scope.account, memory.id),
          value: memory,
        }))
      );
      if (!isScopeCurrent(scope)) {
        await rollbackMemoryItems(storageArea, previousItems);
        return;
      }
      await storageArea.setItem(
        scope.indexKey,
        remaining.map(memory => memory.id)
      );
      if (!isScopeCurrent(scope)) {
        await rollbackMemoryItems(storageArea, previousItems);
        return;
      }
      await removeMemoryItems(storageArea, [scope.memoriesKey, itemKey]);
    } catch (error) {
      await rollbackMemoryItems(storageArea, previousItems);
      if (!isScopeCurrent(scope)) {
        return;
      }
      throw error;
    } finally {
      invalidateAgentMemoriesCache(storageArea);
    }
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
