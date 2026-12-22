/* eslint-disable max-lines -- Cache, storage, and index invariants stay together in one module. */
import type { z } from 'zod';
import {
  ACCOUNT_STORE_KEYS,
  AccountScopeChangedError,
  accountScopeGeneration,
  scopedStoreKey,
} from './account-scope';
import {
  DEFAULT_WORKFLOW_SETTINGS,
  MAX_WORKFLOW_COUNT,
  agentWorkflowInputSchema,
  agentWorkflowMetadataSchema,
  agentWorkflowSchema,
  pendingAgentWorkflowDraftSchema,
  storedAgentWorkflowsSchema,
  storedWorkflowIdentitySchema,
  storedWorkflowMetadataIndexSchema,
  agentWorkflowSettingsSchema,
} from './agent-workflows';
import type {
  AgentWorkflow,
  AgentWorkflowInput,
  AgentWorkflowMetadata,
  AgentWorkflowSettings,
  PendingAgentWorkflowDraft,
} from './agent-workflows';

export const AGENT_WORKFLOWS_STORAGE_KEY = ACCOUNT_STORE_KEYS.agentWorkflows;
export const AGENT_WORKFLOWS_INDEX_STORAGE_KEY = ACCOUNT_STORE_KEYS.agentWorkflowsIndex;
export const AGENT_WORKFLOWS_INDEX_REVISION_STORAGE_KEY =
  ACCOUNT_STORE_KEYS.agentWorkflowsIndexRevision;
export const PENDING_WORKFLOW_SAVE_STORAGE_KEY = ACCOUNT_STORE_KEYS.pendingWorkflowSave;
export const WORKFLOW_SETTINGS_STORAGE_KEY = ACCOUNT_STORE_KEYS.workflowSettings;

export const AGENT_WORKFLOWS_CACHE_TTL_MS = 30_000;
export const AGENT_WORKFLOWS_CACHE_MAX_SIZE = 16;

type MaybePromise<Value> = Promise<Value> | Value;

type AgentWorkflowsStorageKey = `local:${string}`;

interface WorkflowStorageKeys {
  index: AgentWorkflowsStorageKey;
  indexRevision: AgentWorkflowsStorageKey;
  pendingDraft: AgentWorkflowsStorageKey;
  settings: AgentWorkflowsStorageKey;
  workflows: AgentWorkflowsStorageKey;
}

const currentWorkflowStorageKeys = (): WorkflowStorageKeys => ({
  index: scopedStoreKey(AGENT_WORKFLOWS_INDEX_STORAGE_KEY),
  indexRevision: scopedStoreKey(AGENT_WORKFLOWS_INDEX_REVISION_STORAGE_KEY),
  pendingDraft: scopedStoreKey(PENDING_WORKFLOW_SAVE_STORAGE_KEY),
  settings: scopedStoreKey(WORKFLOW_SETTINGS_STORAGE_KEY),
  workflows: scopedStoreKey(AGENT_WORKFLOWS_STORAGE_KEY),
});

export interface AgentWorkflowsStorageArea {
  getItem(key: AgentWorkflowsStorageKey): MaybePromise<unknown>;
  setItem(key: AgentWorkflowsStorageKey, value: unknown): MaybePromise<void>;
  setItems?(items: { key: AgentWorkflowsStorageKey; value: unknown }[]): MaybePromise<void>;
  removeItem(key: AgentWorkflowsStorageKey): MaybePromise<void>;
  watch?(key: AgentWorkflowsStorageKey, callback: () => void): () => void;
}

export class AgentWorkflowStoreFullError extends Error {
  constructor(message = 'Agent workflow store is full.') {
    super(message);
    this.name = 'AgentWorkflowStoreFullError';
  }
}

const toAgentWorkflow = (value: z.infer<typeof agentWorkflowSchema>): AgentWorkflow => ({
  approvedScriptHash: value.approvedScriptHash,
  createdAt: value.createdAt,
  description: value.description,
  id: value.id,
  name: value.name,
  scopeOrigin: value.scopeOrigin,
  script: value.script,
  updatedAt: value.updatedAt,
  ...(value.params === undefined || value.params.length === 0 ? {} : { params: value.params }),
  ...(value.pathPrefix === undefined ? {} : { pathPrefix: value.pathPrefix }),
  ...(value.startUrl === undefined ? {} : { startUrl: value.startUrl }),
});

const toAgentWorkflowMetadata = (
  value: z.infer<typeof agentWorkflowMetadataSchema>
): AgentWorkflowMetadata => ({
  approvedScriptHash: value.approvedScriptHash,
  createdAt: value.createdAt,
  description: value.description,
  id: value.id,
  name: value.name,
  scopeOrigin: value.scopeOrigin,
  updatedAt: value.updatedAt,
  ...(value.params === undefined || value.params.length === 0 ? {} : { params: value.params }),
  ...(value.pathPrefix === undefined ? {} : { pathPrefix: value.pathPrefix }),
  ...(value.startUrl === undefined ? {} : { startUrl: value.startUrl }),
});

const toPendingDraft = (
  value: z.infer<typeof pendingAgentWorkflowDraftSchema>
): PendingAgentWorkflowDraft => {
  const draft: PendingAgentWorkflowDraft = {
    createdAt: value.createdAt,
    description: value.description,
    name: value.name,
    scopeOrigin: value.scopeOrigin,
    script: value.script,
  };

  // Preserve clear intent: null becomes '' (empty string sentinel) so
  // Object.hasOwn detects the key and the card never renders raw null.
  if (Object.hasOwn(value, 'pathPrefix')) {
    draft.pathPrefix = value.pathPrefix === null ? '' : value.pathPrefix;
  }
  if (Object.hasOwn(value, 'startUrl')) {
    draft.startUrl = value.startUrl === null ? '' : value.startUrl;
  }
  if (Object.hasOwn(value, 'workflowId')) {
    draft.workflowId = value.workflowId;
  }
  if (value.params !== undefined) {
    draft.params = value.params;
  }

  return draft;
};

export const normalizeAgentWorkflows = (value: unknown): AgentWorkflow[] => {
  const parsed = storedAgentWorkflowsSchema.safeParse(value);
  if (!parsed.success) {
    return [];
  }

  return parsed.data.flatMap(entry => {
    const workflow = agentWorkflowSchema.safeParse(entry);
    return workflow.success ? [toAgentWorkflow(workflow.data)] : [];
  });
};

interface StoredWorkflowMetadataIndex {
  metadata: AgentWorkflowMetadata[];
  revision: string;
}

const parseMetadataEntries = (value: unknown): AgentWorkflowMetadata[] | undefined => {
  const stored = storedAgentWorkflowsSchema.safeParse(value);
  if (!stored.success) {
    return undefined;
  }

  const metadata: AgentWorkflowMetadata[] = [];
  for (const entry of stored.data) {
    const parsed = agentWorkflowMetadataSchema.safeParse(entry);
    if (!parsed.success) {
      return undefined;
    }
    metadata.push(toAgentWorkflowMetadata(parsed.data));
  }
  return metadata;
};

const parseMetadataIndex = (value: unknown): StoredWorkflowMetadataIndex | undefined => {
  const envelope = storedWorkflowMetadataIndexSchema.safeParse(value);
  if (!envelope.success) {
    return undefined;
  }

  const metadata = parseMetadataEntries(envelope.data.metadata);
  if (metadata === undefined) {
    return undefined;
  }

  return { metadata, revision: envelope.data.revision };
};

interface WorkflowCacheEntry {
  accountGeneration: number;
  generation: number;
  expiresAt: number;
  watchable: boolean;
  unwatch: (() => void) | undefined;
  workflows: { raw: unknown; value: AgentWorkflow[] } | undefined;
  metadata:
    | {
        raw: unknown;
        source: 'index' | 'canonical';
        value: AgentWorkflowMetadata[];
      }
    | undefined;
}

const cacheEntries = new Map<AgentWorkflowsStorageArea, WorkflowCacheEntry>();
let generationCounter = 0;

const clearEntryData = (entry: WorkflowCacheEntry): void => {
  entry.generation = ++generationCounter;
  entry.expiresAt = 0;
  entry.workflows = undefined;
  entry.metadata = undefined;
};

const invalidateEntry = (entry: WorkflowCacheEntry): void => {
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
  storageArea: AgentWorkflowsStorageArea,
  entry: WorkflowCacheEntry,
  keys: WorkflowStorageKeys
): void => {
  entry.unwatch?.();
  entry.unwatch = undefined;
  entry.watchable = false;
  if (storageArea.watch === undefined) {
    return;
  }

  const unwatchers: (() => void)[] = [];
  const onExternalChange = (): void => {
    invalidateEntry(entry);
  };

  try {
    unwatchers.push(storageArea.watch(keys.workflows, onExternalChange));
    unwatchers.push(storageArea.watch(keys.index, onExternalChange));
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

const getCacheEntry = (
  storageArea: AgentWorkflowsStorageArea,
  keys: WorkflowStorageKeys,
  accountGeneration: number
): WorkflowCacheEntry => {
  let entry = cacheEntries.get(storageArea);
  if (entry === undefined) {
    entry = {
      accountGeneration,
      expiresAt: 0,
      generation: ++generationCounter,
      metadata: undefined,
      unwatch: undefined,
      watchable: false,
      workflows: undefined,
    };
    cacheEntries.set(storageArea, entry);
    if (cacheEntries.size > AGENT_WORKFLOWS_CACHE_MAX_SIZE) {
      evictOldestEntry();
    }
    subscribeToChanges(storageArea, entry, keys);
  } else {
    // Refresh LRU position.
    cacheEntries.delete(storageArea);
    cacheEntries.set(storageArea, entry);
    if (entry.accountGeneration !== accountGeneration) {
      entry.accountGeneration = accountGeneration;
      clearEntryData(entry);
      subscribeToChanges(storageArea, entry, keys);
    }
  }

  if (entry.expiresAt <= Date.now()) {
    entry.expiresAt = 0;
    entry.workflows = undefined;
    entry.metadata = undefined;
  }

  return entry;
};

const isEntryCurrent = (
  storageArea: AgentWorkflowsStorageArea,
  entry: WorkflowCacheEntry,
  generation: number
): boolean =>
  cacheEntries.get(storageArea) === entry &&
  entry.generation === generation &&
  entry.accountGeneration === accountScopeGeneration();

export const invalidateAgentWorkflowsCache = (storageArea?: AgentWorkflowsStorageArea): void => {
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

// eslint-disable-next-line max-params -- storage area, cache entry, keys and account generation stay explicit.
const loadWorkflowsWithEntry = async (
  storageArea: AgentWorkflowsStorageArea,
  entry: WorkflowCacheEntry,
  keys: WorkflowStorageKeys,
  accountGeneration: number
): Promise<AgentWorkflow[]> => {
  const fresh = entry.expiresAt > Date.now();
  if (entry.watchable && fresh && entry.workflows !== undefined) {
    return entry.workflows.value;
  }

  const { generation } = entry;
  const raw = await storageArea.getItem(keys.workflows);
  if (accountScopeGeneration() !== accountGeneration) {
    return [];
  }
  const value =
    fresh && entry.workflows !== undefined && entry.workflows.raw === raw
      ? entry.workflows.value
      : normalizeAgentWorkflows(raw);

  if (isEntryCurrent(storageArea, entry, generation)) {
    entry.workflows = { raw, value };
    entry.expiresAt = Date.now() + AGENT_WORKFLOWS_CACHE_TTL_MS;
  }

  return value;
};

const loadWorkflowsWithScope = (
  storageArea: AgentWorkflowsStorageArea,
  keys: WorkflowStorageKeys,
  accountGeneration: number
): Promise<AgentWorkflow[]> => {
  if (accountScopeGeneration() !== accountGeneration) {
    return Promise.resolve([]);
  }
  const entry = getCacheEntry(storageArea, keys, accountGeneration);
  return loadWorkflowsWithEntry(storageArea, entry, keys, accountGeneration);
};

export const loadAgentWorkflows = (
  storageArea: AgentWorkflowsStorageArea
): Promise<AgentWorkflow[]> =>
  loadWorkflowsWithScope(storageArea, currentWorkflowStorageKeys(), accountScopeGeneration());

export const loadAgentWorkflowMetadata = async (
  storageArea: AgentWorkflowsStorageArea
): Promise<AgentWorkflowMetadata[]> => {
  const keys = currentWorkflowStorageKeys();
  const accountGeneration = accountScopeGeneration();
  if (accountScopeGeneration() !== accountGeneration) {
    return [];
  }
  const entry = getCacheEntry(storageArea, keys, accountGeneration);
  const fresh = entry.expiresAt > Date.now();
  if (entry.watchable && fresh && entry.metadata !== undefined) {
    return entry.metadata.value;
  }

  const { generation } = entry;
  const indexRaw = await storageArea.getItem(keys.index);
  if (accountScopeGeneration() !== accountGeneration) {
    return [];
  }
  const indexed = parseMetadataIndex(indexRaw);
  if (indexed !== undefined) {
    let revisionMatches = false;
    try {
      revisionMatches = (await storageArea.getItem(keys.indexRevision)) === indexed.revision;
    } catch {
      revisionMatches = false;
    }
    if (accountScopeGeneration() !== accountGeneration) {
      return [];
    }

    if (revisionMatches) {
      const value =
        fresh &&
        entry.metadata !== undefined &&
        entry.metadata.source === 'index' &&
        entry.metadata.raw === indexRaw
          ? entry.metadata.value
          : indexed.metadata;

      if (isEntryCurrent(storageArea, entry, generation)) {
        entry.metadata = { raw: indexRaw, source: 'index', value };
        entry.expiresAt = Date.now() + AGENT_WORKFLOWS_CACHE_TTL_MS;
      }
      return value;
    }
  }

  // Missing, malformed, or stale index: transparently fall back to the canonical store.
  const canonicalRaw = await storageArea.getItem(keys.workflows);
  if (accountScopeGeneration() !== accountGeneration) {
    return [];
  }
  const workflows =
    fresh && entry.workflows !== undefined && entry.workflows.raw === canonicalRaw
      ? entry.workflows.value
      : normalizeAgentWorkflows(canonicalRaw);
  const metadata = workflows.map(workflow => toAgentWorkflowMetadata(workflow));

  if (isEntryCurrent(storageArea, entry, generation)) {
    entry.workflows = { raw: canonicalRaw, value: workflows };
    entry.metadata = { raw: canonicalRaw, source: 'canonical', value: metadata };
    entry.expiresAt = Date.now() + AGENT_WORKFLOWS_CACHE_TTL_MS;
  }

  return metadata;
};

export const loadAgentWorkflowById = async (
  storageArea: AgentWorkflowsStorageArea,
  id: string
): Promise<AgentWorkflow | undefined> => {
  const keys = currentWorkflowStorageKeys();
  const accountGeneration = accountScopeGeneration();
  if (accountScopeGeneration() !== accountGeneration) {
    return undefined;
  }
  const entry = getCacheEntry(storageArea, keys, accountGeneration);
  const fresh = entry.expiresAt > Date.now();
  if (entry.watchable && fresh && entry.workflows !== undefined) {
    return entry.workflows.value.find(workflow => workflow.id === id);
  }

  const raw = await storageArea.getItem(keys.workflows);
  if (accountScopeGeneration() !== accountGeneration) {
    return undefined;
  }
  if (fresh && entry.workflows !== undefined && entry.workflows.raw === raw) {
    return entry.workflows.value.find(workflow => workflow.id === id);
  }

  const parsed = storedAgentWorkflowsSchema.safeParse(raw);
  if (!parsed.success) {
    return undefined;
  }

  // Validate only entries that match the requested id; sibling workflows stay untouched.
  for (const item of parsed.data) {
    const identity = storedWorkflowIdentitySchema.safeParse(item);
    if (identity.success && identity.data.id === id) {
      const workflow = agentWorkflowSchema.safeParse(item);
      if (workflow.success) {
        return toAgentWorkflow(workflow.data);
      }
    }
  }

  return undefined;
};

const writeQueues = new WeakMap<AgentWorkflowsStorageArea, Promise<void>>();

const enqueueWrite = <Value>(
  storageArea: AgentWorkflowsStorageArea,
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

const invalidateCachedEntry = (storageArea: AgentWorkflowsStorageArea): void => {
  const entry = cacheEntries.get(storageArea);
  if (entry !== undefined) {
    invalidateEntry(entry);
  }
};

const areWorkflowParamsEqual = (
  left: AgentWorkflow['params'],
  right: AgentWorkflow['params']
): boolean => {
  if (left === undefined || right === undefined) {
    return left === right;
  }
  if (left.length !== right.length) {
    return false;
  }
  return left.every((param, index) => {
    const other = right[index];
    return (
      other !== undefined &&
      param.name === other.name &&
      param.description === other.description &&
      param.example === other.example &&
      param.required === other.required
    );
  });
};

const areWorkflowsEqual = (left: AgentWorkflow, right: AgentWorkflow): boolean =>
  left.approvedScriptHash === right.approvedScriptHash &&
  left.createdAt === right.createdAt &&
  left.description === right.description &&
  left.id === right.id &&
  left.name === right.name &&
  left.pathPrefix === right.pathPrefix &&
  left.scopeOrigin === right.scopeOrigin &&
  left.script === right.script &&
  left.startUrl === right.startUrl &&
  left.updatedAt === right.updatedAt &&
  areWorkflowParamsEqual(left.params, right.params);

const areWorkflowListsEqual = (
  left: readonly AgentWorkflow[],
  right: readonly AgentWorkflow[]
): boolean =>
  left.length === right.length &&
  left.every((workflow, index) => {
    const other = right[index];
    return other !== undefined && areWorkflowsEqual(workflow, other);
  });

// eslint-disable-next-line max-params -- storage area, keys, generation fence and workflows stay explicit.
const isCanonicalPersisted = async (
  storageArea: AgentWorkflowsStorageArea,
  keys: WorkflowStorageKeys,
  accountGeneration: number,
  workflows: readonly AgentWorkflow[]
): Promise<boolean> => {
  try {
    const raw = await storageArea.getItem(keys.workflows);
    if (accountScopeGeneration() !== accountGeneration) {
      return false;
    }
    return areWorkflowListsEqual(normalizeAgentWorkflows(raw), workflows);
  } catch {
    return false;
  }
};

/**
 * Detach any previously written index before canonical storage changes, so a
 * partial write can never leave an old index matching the stored revision.
 * If the index cannot be removed, a fresh revision marker invalidates it.
 */
const detachStaleIndex = async (
  storageArea: AgentWorkflowsStorageArea,
  keys: WorkflowStorageKeys,
  revision: string
): Promise<void> => {
  try {
    await storageArea.removeItem(keys.index);
  } catch {
    await storageArea.setItem(keys.indexRevision, revision);
  }
};

interface WrittenWorkflowCacheSnapshot {
  entry: WorkflowCacheEntry;
  generation: number;
  workflows: AgentWorkflow[];
  metadata: AgentWorkflowMetadata[];
  indexValue?: StoredWorkflowMetadataIndex;
}

const cacheWrittenWorkflows = (
  storageArea: AgentWorkflowsStorageArea,
  snapshot: WrittenWorkflowCacheSnapshot
): void => {
  const { entry, generation, workflows, metadata, indexValue } = snapshot;
  // A watch notification or explicit invalidation during the write wins over this snapshot.
  // Never commit a cache entry from a superseded generation.
  if (!isEntryCurrent(storageArea, entry, generation)) {
    return;
  }
  entry.workflows = { raw: workflows, value: workflows };
  entry.metadata =
    indexValue === undefined
      ? { raw: workflows, source: 'canonical', value: metadata }
      : { raw: indexValue, source: 'index', value: indexValue.metadata };
  entry.expiresAt = Date.now() + AGENT_WORKFLOWS_CACHE_TTL_MS;
};

// eslint-disable-next-line max-params -- storage area, workflows, previous list, keys and generation fence stay explicit.
const writeWorkflowStore = (
  storageArea: AgentWorkflowsStorageArea,
  workflows: AgentWorkflow[],
  previousWorkflows: readonly AgentWorkflow[] | undefined,
  keys: WorkflowStorageKeys,
  accountGeneration: number
): Promise<boolean> =>
  enqueueWrite(storageArea, async (): Promise<boolean> => {
    if (accountScopeGeneration() !== accountGeneration) {
      return false;
    }
    const entry = getCacheEntry(storageArea, keys, accountGeneration);
    invalidateEntry(entry);
    const { generation } = entry;

    const metadata = workflows.map(workflow => toAgentWorkflowMetadata(workflow));
    const revision = crypto.randomUUID();
    const indexValue: StoredWorkflowMetadataIndex = { metadata, revision };
    // A failed batched write may still have persisted canonical storage.
    // Only count that as success when this write was actually changing the stored list.
    // An idempotent save whose write fails must reject.
    const writeChangesCanonical =
      previousWorkflows !== undefined && !areWorkflowListsEqual(previousWorkflows, workflows);
    const canonicalPersistedByThisWrite = async (): Promise<boolean> =>
      writeChangesCanonical &&
      (await isCanonicalPersisted(storageArea, keys, accountGeneration, workflows));
    const clearSupersededKeys = async (): Promise<void> => {
      await Promise.all(
        [keys.index, keys.indexRevision, keys.workflows].map(async key => {
          try {
            await storageArea.removeItem(key);
          } catch {
            // Best effort: the account's cleanup also removes these keys.
          }
        })
      );
    };

    await detachStaleIndex(storageArea, keys, revision);
    if (accountScopeGeneration() !== accountGeneration) {
      return false;
    }

    if (storageArea.setItems !== undefined) {
      try {
        await storageArea.setItems([
          { key: keys.indexRevision, value: revision },
          { key: keys.workflows, value: workflows },
          { key: keys.index, value: indexValue },
        ]);
      } catch (error) {
        if (await canonicalPersistedByThisWrite()) {
          // A partial batch persisted canonical storage; the derived index failure is non-fatal.
          cacheWrittenWorkflows(storageArea, { entry, generation, metadata, workflows });
          return true;
        }
        if (accountScopeGeneration() !== accountGeneration) {
          await clearSupersededKeys();
          return false;
        }

        // The derived index may be what exceeded quota.
        // Persist canonical and its revision marker without the index so the save still succeeds.
        try {
          await storageArea.setItems([
            { key: keys.indexRevision, value: revision },
            { key: keys.workflows, value: workflows },
          ]);
        } catch {
          if (await canonicalPersistedByThisWrite()) {
            // Canonical storage survived the batch failure; the derived index may be rebuilt.
          } else if (accountScopeGeneration() === accountGeneration) {
            invalidateCachedEntry(storageArea);
            throw error;
          } else {
            await clearSupersededKeys();
            return false;
          }
        }
        if (accountScopeGeneration() !== accountGeneration) {
          await clearSupersededKeys();
          return false;
        }
        cacheWrittenWorkflows(storageArea, { entry, generation, metadata, workflows });
        return true;
      }

      if (accountScopeGeneration() !== accountGeneration) {
        await clearSupersededKeys();
        return false;
      }
      cacheWrittenWorkflows(storageArea, { entry, generation, indexValue, metadata, workflows });
      return true;
    }

    // Without an atomic batch, canonical and the derived index cannot be kept consistent across contexts.
    // Write canonical only; detachStaleIndex above already removed or invalidated any older index.
    // Readers therefore fall back to canonical storage.
    try {
      await storageArea.setItem(keys.workflows, workflows);
    } catch (error) {
      if (accountScopeGeneration() !== accountGeneration) {
        await clearSupersededKeys();
        return false;
      }
      invalidateCachedEntry(storageArea);
      throw error;
    }
    if (accountScopeGeneration() !== accountGeneration) {
      await clearSupersededKeys();
      return false;
    }

    cacheWrittenWorkflows(storageArea, { entry, generation, metadata, workflows });
    return true;
  });

export const saveAgentWorkflows = async (
  storageArea: AgentWorkflowsStorageArea,
  workflows: readonly AgentWorkflow[]
): Promise<void> => {
  const keys = currentWorkflowStorageKeys();
  const generation = accountScopeGeneration();
  await writeWorkflowStore(
    storageArea,
    normalizeAgentWorkflows(workflows),
    undefined,
    keys,
    generation
  );
};

export const addAgentWorkflow = async (
  storageArea: AgentWorkflowsStorageArea,
  input: AgentWorkflowInput
): Promise<AgentWorkflow> => {
  const keys = currentWorkflowStorageKeys();
  const generation = accountScopeGeneration();
  const parsedInput = agentWorkflowInputSchema.parse(input);
  const workflows = await loadWorkflowsWithScope(storageArea, keys, generation);
  if (accountScopeGeneration() !== generation) {
    throw new AccountScopeChangedError();
  }

  if (workflows.length >= MAX_WORKFLOW_COUNT) {
    throw new AgentWorkflowStoreFullError();
  }

  const now = Date.now();
  const candidate: AgentWorkflow = {
    approvedScriptHash: parsedInput.approvedScriptHash,
    createdAt: now,
    description: parsedInput.description,
    id: crypto.randomUUID(),
    name: parsedInput.name,
    scopeOrigin: parsedInput.scopeOrigin,
    script: parsedInput.script,
    updatedAt: now,
    ...(parsedInput.params === undefined || parsedInput.params.length === 0
      ? {}
      : { params: parsedInput.params }),
    ...(parsedInput.pathPrefix === undefined ? {} : { pathPrefix: parsedInput.pathPrefix }),
    ...(parsedInput.startUrl === undefined ? {} : { startUrl: parsedInput.startUrl }),
  };

  const workflow = toAgentWorkflow(agentWorkflowSchema.parse(candidate));
  const written = await writeWorkflowStore(
    storageArea,
    [...workflows, workflow],
    workflows,
    keys,
    generation
  );
  if (!written) {
    throw new AccountScopeChangedError();
  }
  return workflow;
};

export const updateAgentWorkflow = async (
  storageArea: AgentWorkflowsStorageArea,
  id: string,
  updates: Partial<AgentWorkflowInput>
): Promise<AgentWorkflow> => {
  const keys = currentWorkflowStorageKeys();
  const generation = accountScopeGeneration();
  const workflows = await loadWorkflowsWithScope(storageArea, keys, generation);
  if (accountScopeGeneration() !== generation) {
    throw new AccountScopeChangedError();
  }
  const existing = workflows.find(workflow => workflow.id === id);
  if (existing === undefined) {
    throw new Error('Workflow not found.');
  }

  const scriptChanged = updates.script !== undefined && updates.script !== existing.script;

  const approvedScriptHash = scriptChanged
    ? (updates.approvedScriptHash ?? undefined)
    : (updates.approvedScriptHash ?? existing.approvedScriptHash);

  const pathPrefixProvided = Object.hasOwn(updates, 'pathPrefix');
  const resolvedPathPrefix = pathPrefixProvided ? updates.pathPrefix : existing.pathPrefix;
  const startUrlProvided = Object.hasOwn(updates, 'startUrl');
  const resolvedStartUrl = startUrlProvided ? updates.startUrl : existing.startUrl;
  const paramsProvided = Object.hasOwn(updates, 'params');
  const resolvedParams = paramsProvided ? updates.params : existing.params;

  const updated: AgentWorkflow = {
    approvedScriptHash,
    createdAt: existing.createdAt,
    description: updates.description ?? existing.description,
    id: existing.id,
    name: updates.name ?? existing.name,
    scopeOrigin: updates.scopeOrigin ?? existing.scopeOrigin,
    script: updates.script ?? existing.script,
    updatedAt: Date.now(),
    ...(resolvedParams === undefined || resolvedParams.length === 0
      ? {}
      : { params: resolvedParams }),
    ...(resolvedPathPrefix === undefined ? {} : { pathPrefix: resolvedPathPrefix }),
    ...(resolvedStartUrl === undefined ? {} : { startUrl: resolvedStartUrl }),
  };

  const validated = toAgentWorkflow(agentWorkflowSchema.parse(updated));
  const replaced = workflows.map(workflow => (workflow.id === id ? validated : workflow));
  const written = await writeWorkflowStore(storageArea, replaced, workflows, keys, generation);
  if (!written) {
    throw new AccountScopeChangedError();
  }
  return validated;
};

export const deleteAgentWorkflow = async (
  storageArea: AgentWorkflowsStorageArea,
  id: string
): Promise<AgentWorkflow | undefined> => {
  const keys = currentWorkflowStorageKeys();
  const generation = accountScopeGeneration();
  const workflows = await loadWorkflowsWithScope(storageArea, keys, generation);
  if (accountScopeGeneration() !== generation) {
    throw new AccountScopeChangedError();
  }
  const deleted = workflows.find(workflow => workflow.id === id);
  if (deleted === undefined) {
    return undefined;
  }

  const written = await writeWorkflowStore(
    storageArea,
    workflows.filter(workflow => workflow.id !== id),
    workflows,
    keys,
    generation
  );
  if (!written) {
    throw new AccountScopeChangedError();
  }
  return deleted;
};

export const savePendingWorkflowDraft = async (
  storageArea: AgentWorkflowsStorageArea,
  draft: PendingAgentWorkflowDraft
): Promise<void> => {
  const keys = currentWorkflowStorageKeys();
  const generation = accountScopeGeneration();
  const parsed = toPendingDraft(pendingAgentWorkflowDraftSchema.parse(draft));
  if (accountScopeGeneration() !== generation) {
    return;
  }
  await storageArea.setItem(keys.pendingDraft, parsed);
};

export const loadPendingWorkflowDraft = async (
  storageArea: AgentWorkflowsStorageArea
): Promise<PendingAgentWorkflowDraft | undefined> => {
  const keys = currentWorkflowStorageKeys();
  const generation = accountScopeGeneration();
  const value = await storageArea.getItem(keys.pendingDraft);
  if (accountScopeGeneration() !== generation) {
    return undefined;
  }
  if (value === null || value === undefined) {
    return undefined;
  }

  const parsed = pendingAgentWorkflowDraftSchema.safeParse(value);
  if (!parsed.success) {
    if (accountScopeGeneration() === generation) {
      await storageArea.removeItem(keys.pendingDraft);
    }
    return undefined;
  }

  return toPendingDraft(parsed.data);
};

export const clearPendingWorkflowDraft = async (
  storageArea: AgentWorkflowsStorageArea
): Promise<void> => {
  const keys = currentWorkflowStorageKeys();
  const generation = accountScopeGeneration();
  if (accountScopeGeneration() !== generation) {
    return;
  }
  await storageArea.removeItem(keys.pendingDraft);
};

export const loadWorkflowSettings = async (
  storageArea: AgentWorkflowsStorageArea
): Promise<AgentWorkflowSettings> => {
  const keys = currentWorkflowStorageKeys();
  const generation = accountScopeGeneration();
  const value = await storageArea.getItem(keys.settings);
  if (accountScopeGeneration() !== generation) {
    return DEFAULT_WORKFLOW_SETTINGS;
  }
  if (value === null || value === undefined) {
    return DEFAULT_WORKFLOW_SETTINGS;
  }

  const parsed = agentWorkflowSettingsSchema.safeParse(value);
  if (!parsed.success) {
    return DEFAULT_WORKFLOW_SETTINGS;
  }

  return parsed.data;
};

export const saveWorkflowSettings = async (
  storageArea: AgentWorkflowsStorageArea,
  settings: AgentWorkflowSettings
): Promise<void> => {
  const keys = currentWorkflowStorageKeys();
  const generation = accountScopeGeneration();
  const parsed = agentWorkflowSettingsSchema.parse(settings);
  if (accountScopeGeneration() !== generation) {
    return;
  }
  await storageArea.setItem(keys.settings, parsed);
};
