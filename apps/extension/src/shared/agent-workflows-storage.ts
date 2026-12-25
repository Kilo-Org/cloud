/* eslint-disable max-lines -- Cache, storage, and index invariants stay together in one module. */
import type { z } from 'zod';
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
import { ACCOUNT_STORE_KEYS, accountScopeGeneration, scopedStoreKey } from './account-scope';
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
export const AGENT_WORKFLOWS_BY_ID_CACHE_MAX_SIZE = MAX_WORKFLOW_COUNT;

type MaybePromise<Value> = Promise<Value> | Value;

type AgentWorkflowsStorageKey = `local:${string}`;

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
  generation: number;
  accountGeneration: number;
  expiresAt: number;
  watchable: boolean;
  unwatch: (() => void) | undefined;
  workflows: { raw: unknown; value: AgentWorkflow[] } | undefined;
  workflowsById:
    | {
        raw: unknown;
        values: Map<string, AgentWorkflow | undefined>;
      }
    | undefined;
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
  entry.workflowsById = undefined;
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
  entry: WorkflowCacheEntry
): void => {
  if (storageArea.watch === undefined) {
    return;
  }

  const watchedGeneration = accountScopeGeneration();
  const workflowsKey = scopedStoreKey(AGENT_WORKFLOWS_STORAGE_KEY);
  const indexKey = scopedStoreKey(AGENT_WORKFLOWS_INDEX_STORAGE_KEY);
  const unwatchers: (() => void)[] = [];
  const onExternalChange = (): void => {
    if (accountScopeGeneration() !== watchedGeneration) {
      return;
    }
    invalidateEntry(entry);
  };

  try {
    unwatchers.push(storageArea.watch(workflowsKey, onExternalChange));
    unwatchers.push(storageArea.watch(indexKey, onExternalChange));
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
  storageArea: AgentWorkflowsStorageArea,
  entry: WorkflowCacheEntry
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
  subscribeToChanges(storageArea, entry);
};

const getCacheEntry = (storageArea: AgentWorkflowsStorageArea): WorkflowCacheEntry => {
  let entry = cacheEntries.get(storageArea);
  if (entry === undefined) {
    entry = {
      accountGeneration: accountScopeGeneration(),
      expiresAt: 0,
      generation: ++generationCounter,
      metadata: undefined,
      unwatch: undefined,
      watchable: false,
      workflows: undefined,
      workflowsById: undefined,
    };
    cacheEntries.set(storageArea, entry);
    if (cacheEntries.size > AGENT_WORKFLOWS_CACHE_MAX_SIZE) {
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
    entry.workflows = undefined;
    entry.workflowsById = undefined;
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

const loadWorkflowsWithEntry = async (
  storageArea: AgentWorkflowsStorageArea,
  entry: WorkflowCacheEntry
): Promise<AgentWorkflow[]> => {
  const fresh = entry.expiresAt > Date.now();
  if (entry.watchable && fresh && entry.workflows !== undefined) {
    return entry.workflows.value;
  }

  const workflowsKey = scopedStoreKey(AGENT_WORKFLOWS_STORAGE_KEY);
  const accountGeneration = accountScopeGeneration();
  const { generation } = entry;
  const raw = await storageArea.getItem(workflowsKey);
  if (accountScopeGeneration() !== accountGeneration) {
    return [];
  }
  const value =
    fresh && entry.workflows !== undefined && entry.workflows.raw === raw
      ? entry.workflows.value
      : normalizeAgentWorkflows(raw);

  if (isEntryCurrent(storageArea, entry, generation)) {
    entry.workflows = { raw, value };
    entry.workflowsById = undefined;
    entry.expiresAt = Date.now() + AGENT_WORKFLOWS_CACHE_TTL_MS;
  }

  return value;
};

export const loadAgentWorkflows = (
  storageArea: AgentWorkflowsStorageArea
): Promise<AgentWorkflow[]> => {
  const entry = getCacheEntry(storageArea);
  return loadWorkflowsWithEntry(storageArea, entry);
};

export const loadAgentWorkflowMetadata = async (
  storageArea: AgentWorkflowsStorageArea
): Promise<AgentWorkflowMetadata[]> => {
  const entry = getCacheEntry(storageArea);
  const fresh = entry.expiresAt > Date.now();
  if (entry.watchable && fresh && entry.metadata !== undefined) {
    return entry.metadata.value;
  }

  const indexKey = scopedStoreKey(AGENT_WORKFLOWS_INDEX_STORAGE_KEY);
  const revisionKey = scopedStoreKey(AGENT_WORKFLOWS_INDEX_REVISION_STORAGE_KEY);
  const workflowsKey = scopedStoreKey(AGENT_WORKFLOWS_STORAGE_KEY);
  const accountGeneration = accountScopeGeneration();
  const { generation } = entry;
  const indexRaw = await storageArea.getItem(indexKey);
  if (accountScopeGeneration() !== accountGeneration) {
    return [];
  }
  const indexed = parseMetadataIndex(indexRaw);
  if (indexed !== undefined) {
    let revisionMatches = false;
    try {
      revisionMatches = (await storageArea.getItem(revisionKey)) === indexed.revision;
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
  const canonicalRaw = await storageArea.getItem(workflowsKey);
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
    entry.workflowsById = undefined;
    entry.metadata = { raw: canonicalRaw, source: 'canonical', value: metadata };
    entry.expiresAt = Date.now() + AGENT_WORKFLOWS_CACHE_TTL_MS;
  }

  return metadata;
};

const parseWorkflowById = (raw: unknown, id: string): AgentWorkflow | undefined => {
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

interface WorkflowByIdLookup {
  hit: boolean;
  value: AgentWorkflow | undefined;
}

const lookupCachedWorkflowById = (
  values: Map<string, AgentWorkflow | undefined>,
  id: string
): WorkflowByIdLookup => {
  if (!values.has(id)) {
    return { hit: false, value: undefined };
  }
  const value = values.get(id);
  // Refresh LRU position on every hit.
  values.delete(id);
  values.set(id, value);
  return { hit: true, value };
};

// eslint-disable-next-line max-params -- The cache entry, raw collection, requested id, and resolved value are separate inputs.
const cacheWorkflowById = (
  entry: WorkflowCacheEntry,
  raw: unknown,
  id: string,
  value: AgentWorkflow | undefined
): void => {
  const values =
    entry.workflowsById !== undefined && entry.workflowsById.raw === raw
      ? entry.workflowsById.values
      : new Map<string, AgentWorkflow | undefined>();
  values.delete(id);
  values.set(id, value);
  while (values.size > AGENT_WORKFLOWS_BY_ID_CACHE_MAX_SIZE) {
    const oldest = values.keys().next();
    if (oldest.done === true) {
      break;
    }
    values.delete(oldest.value);
  }
  entry.workflowsById = { raw, values };
};

export const loadAgentWorkflowById = async (
  storageArea: AgentWorkflowsStorageArea,
  id: string
): Promise<AgentWorkflow | undefined> => {
  const entry = getCacheEntry(storageArea);
  const fresh = entry.expiresAt > Date.now();
  if (entry.watchable && fresh) {
    if (entry.workflowsById !== undefined) {
      const cached = lookupCachedWorkflowById(entry.workflowsById.values, id);
      if (cached.hit) {
        return cached.value;
      }
    }
    if (entry.workflows !== undefined) {
      const workflow = entry.workflows.value.find(item => item.id === id);
      cacheWorkflowById(entry, entry.workflows.raw, id, workflow);
      return workflow;
    }
    if (entry.workflowsById !== undefined) {
      const workflow = parseWorkflowById(entry.workflowsById.raw, id);
      cacheWorkflowById(entry, entry.workflowsById.raw, id, workflow);
      return workflow;
    }
  }

  const workflowsKey = scopedStoreKey(AGENT_WORKFLOWS_STORAGE_KEY);
  const accountGeneration = accountScopeGeneration();
  const { generation } = entry;
  const raw = await storageArea.getItem(workflowsKey);
  if (accountScopeGeneration() !== accountGeneration) {
    return undefined;
  }
  if (fresh && entry.workflows !== undefined && entry.workflows.raw === raw) {
    const workflow = entry.workflows.value.find(item => item.id === id);
    if (isEntryCurrent(storageArea, entry, generation)) {
      cacheWorkflowById(entry, raw, id, workflow);
    }
    return workflow;
  }
  if (fresh && entry.workflowsById !== undefined && entry.workflowsById.raw === raw) {
    const cached = lookupCachedWorkflowById(entry.workflowsById.values, id);
    if (cached.hit) {
      return cached.value;
    }
  }

  const workflow = parseWorkflowById(raw, id);
  if (isEntryCurrent(storageArea, entry, generation)) {
    cacheWorkflowById(entry, raw, id, workflow);
    entry.expiresAt = Date.now() + AGENT_WORKFLOWS_CACHE_TTL_MS;
  }
  return workflow;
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

export interface WorkflowWriteScope {
  readonly generation: number;
  readonly workflowsKey: `local:${string}`;
  readonly indexKey: `local:${string}`;
  readonly revisionKey: `local:${string}`;
  readonly pendingDraftKey: `local:${string}`;
}

export const captureWorkflowWriteScope = (): WorkflowWriteScope => ({
  generation: accountScopeGeneration(),
  indexKey: scopedStoreKey(AGENT_WORKFLOWS_INDEX_STORAGE_KEY),
  pendingDraftKey: scopedStoreKey(PENDING_WORKFLOW_SAVE_STORAGE_KEY),
  revisionKey: scopedStoreKey(AGENT_WORKFLOWS_INDEX_REVISION_STORAGE_KEY),
  workflowsKey: scopedStoreKey(AGENT_WORKFLOWS_STORAGE_KEY),
});

const isScopeCurrent = (scope: WorkflowWriteScope): boolean =>
  accountScopeGeneration() === scope.generation;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  // eslint-disable-next-line anti-slop/no-runtime-typeof -- compares unparsed canonical storage entries field-by-field without revalidating the whole list
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isStoredParamEqual = (
  raw: unknown,
  target: NonNullable<AgentWorkflow['params']>[number]
): boolean => {
  if (!isRecord(raw)) {
    return false;
  }
  return (
    raw['description'] === target.description &&
    raw['example'] === target.example &&
    raw['name'] === target.name &&
    raw['required'] === target.required
  );
};

const areStoredParamsEqual = (raw: unknown, target: AgentWorkflow['params']): boolean => {
  if (raw === undefined || (Array.isArray(raw) && raw.length === 0)) {
    return target === undefined;
  }
  if (!Array.isArray(raw) || target === undefined || raw.length !== target.length) {
    return false;
  }
  return raw.every((param, index) => {
    const other = target[index];
    return other !== undefined && isStoredParamEqual(param, other);
  });
};

const isStoredWorkflowEqual = (raw: unknown, target: AgentWorkflow): boolean => {
  if (!isRecord(raw)) {
    return false;
  }
  return (
    raw['approvedScriptHash'] === target.approvedScriptHash &&
    raw['createdAt'] === target.createdAt &&
    raw['description'] === target.description &&
    raw['id'] === target.id &&
    raw['name'] === target.name &&
    raw['pathPrefix'] === target.pathPrefix &&
    raw['scopeOrigin'] === target.scopeOrigin &&
    raw['script'] === target.script &&
    raw['startUrl'] === target.startUrl &&
    raw['updatedAt'] === target.updatedAt &&
    areStoredParamsEqual(raw['params'], target.params)
  );
};

const isCanonicalPersisted = async (
  storageArea: AgentWorkflowsStorageArea,
  workflowsKey: `local:${string}`,
  workflows: readonly AgentWorkflow[]
): Promise<boolean> => {
  try {
    const raw = await storageArea.getItem(workflowsKey);
    return (
      Array.isArray(raw) &&
      raw.length === workflows.length &&
      raw.every((entry, index) => {
        const target = workflows[index];
        return target !== undefined && isStoredWorkflowEqual(entry, target);
      })
    );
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
  scope: WorkflowWriteScope,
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
  // Supersede in-flight reads that started during this write so they cannot
  // Later commit a pre-write snapshot over the just-written cache state.
  entry.generation = ++generationCounter;
  entry.workflows = { raw: workflows, value: workflows };
  entry.workflowsById = undefined;
  entry.metadata =
    indexValue === undefined
      ? { raw: workflows, source: 'canonical', value: metadata }
      : { raw: indexValue, source: 'index', value: indexValue.metadata };
  entry.expiresAt = Date.now() + AGENT_WORKFLOWS_CACHE_TTL_MS;
};

// eslint-disable-next-line max-params -- The store, next and previous lists, and captured write scope are separate inputs.
const writeWorkflowStore = async (
  storageArea: AgentWorkflowsStorageArea,
  workflows: AgentWorkflow[],
  previousWorkflows?: readonly AgentWorkflow[],
  scope: WorkflowWriteScope = captureWorkflowWriteScope()
): Promise<void> => {
  await enqueueWrite(storageArea, async () => {
    if (!isScopeCurrent(scope)) {
      return;
    }
    const entry = getCacheEntry(storageArea);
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
      (await isCanonicalPersisted(storageArea, scope.workflowsKey, workflows));

    if (!(await detachStaleIndex(storageArea, scope, revision))) {
      return;
    }

    if (storageArea.setItems !== undefined) {
      if (!isScopeCurrent(scope)) {
        return;
      }
      try {
        await storageArea.setItems([
          { key: scope.revisionKey, value: revision },
          { key: scope.workflowsKey, value: workflows },
          { key: scope.indexKey, value: indexValue },
        ]);
      } catch (error) {
        if (!isScopeCurrent(scope)) {
          return;
        }
        const canonicalPersisted = await canonicalPersistedByThisWrite();
        if (!isScopeCurrent(scope)) {
          return;
        }
        if (canonicalPersisted) {
          // A partial batch persisted canonical storage; the derived index failure is non-fatal.
          cacheWrittenWorkflows(storageArea, { entry, generation, metadata, workflows });
          return;
        }

        // The derived index may be what exceeded quota.
        // Persist canonical and its revision marker without the index so the save still succeeds.
        try {
          await storageArea.setItems([
            { key: scope.revisionKey, value: revision },
            { key: scope.workflowsKey, value: workflows },
          ]);
        } catch {
          if (!isScopeCurrent(scope)) {
            return;
          }
          const canonicalPersistedAfterRetry = await canonicalPersistedByThisWrite();
          if (!canonicalPersistedAfterRetry && isScopeCurrent(scope)) {
            invalidateCachedEntry(storageArea);
          }
          if (!canonicalPersistedAfterRetry) {
            throw error;
          }
        }
        if (isScopeCurrent(scope)) {
          cacheWrittenWorkflows(storageArea, { entry, generation, metadata, workflows });
        }
        return;
      }

      if (isScopeCurrent(scope)) {
        cacheWrittenWorkflows(storageArea, { entry, generation, indexValue, metadata, workflows });
      }
      return;
    }

    // Without an atomic batch, canonical and the derived index cannot be kept consistent across contexts.
    // Write canonical only; detachStaleIndex above already removed or invalidated any older index.
    // Readers therefore fall back to canonical storage.
    if (!isScopeCurrent(scope)) {
      return;
    }
    try {
      await storageArea.setItem(scope.workflowsKey, workflows);
    } catch (error) {
      if (isScopeCurrent(scope)) {
        invalidateCachedEntry(storageArea);
      }
      throw error;
    }

    if (isScopeCurrent(scope)) {
      cacheWrittenWorkflows(storageArea, { entry, generation, metadata, workflows });
    }
  });
};

export const saveAgentWorkflows = async (
  storageArea: AgentWorkflowsStorageArea,
  workflows: readonly AgentWorkflow[]
): Promise<void> => {
  await writeWorkflowStore(storageArea, normalizeAgentWorkflows(workflows));
};

export const addAgentWorkflow = async (
  storageArea: AgentWorkflowsStorageArea,
  input: AgentWorkflowInput,
  scope: WorkflowWriteScope = captureWorkflowWriteScope()
): Promise<AgentWorkflow> => {
  const parsedInput = agentWorkflowInputSchema.parse(input);
  const workflows = await loadAgentWorkflows(storageArea);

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
  await writeWorkflowStore(storageArea, [...workflows, workflow], workflows, scope);
  return workflow;
};

// eslint-disable-next-line max-params -- The store, target id, updates, and captured write scope are separate inputs.
export const updateAgentWorkflow = async (
  storageArea: AgentWorkflowsStorageArea,
  id: string,
  updates: Partial<AgentWorkflowInput>,
  scope: WorkflowWriteScope = captureWorkflowWriteScope()
): Promise<AgentWorkflow> => {
  const workflows = await loadAgentWorkflows(storageArea);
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
  await writeWorkflowStore(storageArea, replaced, workflows, scope);
  return validated;
};

export const deleteAgentWorkflow = async (
  storageArea: AgentWorkflowsStorageArea,
  id: string
): Promise<AgentWorkflow | undefined> => {
  const scope = captureWorkflowWriteScope();
  const workflows = await loadAgentWorkflows(storageArea);
  const deleted = workflows.find(workflow => workflow.id === id);
  if (deleted === undefined) {
    return undefined;
  }

  await writeWorkflowStore(
    storageArea,
    workflows.filter(workflow => workflow.id !== id),
    workflows,
    scope
  );
  return deleted;
};

export const savePendingWorkflowDraft = async (
  storageArea: AgentWorkflowsStorageArea,
  draft: PendingAgentWorkflowDraft,
  scope: WorkflowWriteScope = captureWorkflowWriteScope()
): Promise<void> => {
  const parsed = toPendingDraft(pendingAgentWorkflowDraftSchema.parse(draft));
  if (!isScopeCurrent(scope)) {
    return;
  }
  await storageArea.setItem(scope.pendingDraftKey, parsed);
};

export const loadPendingWorkflowDraft = async (
  storageArea: AgentWorkflowsStorageArea
): Promise<PendingAgentWorkflowDraft | undefined> => {
  const key = scopedStoreKey(PENDING_WORKFLOW_SAVE_STORAGE_KEY);
  const generation = accountScopeGeneration();
  const value = await storageArea.getItem(key);
  if (accountScopeGeneration() !== generation) {
    return undefined;
  }
  if (value === null || value === undefined) {
    return undefined;
  }

  const parsed = pendingAgentWorkflowDraftSchema.safeParse(value);
  if (!parsed.success) {
    await storageArea.removeItem(key);
    return undefined;
  }

  return toPendingDraft(parsed.data);
};

export const clearPendingWorkflowDraft = async (
  storageArea: AgentWorkflowsStorageArea,
  scope: WorkflowWriteScope = captureWorkflowWriteScope()
): Promise<void> => {
  if (!isScopeCurrent(scope)) {
    return;
  }
  await storageArea.removeItem(scope.pendingDraftKey);
};

export const loadWorkflowSettings = async (
  storageArea: AgentWorkflowsStorageArea
): Promise<AgentWorkflowSettings> => {
  const key = scopedStoreKey(WORKFLOW_SETTINGS_STORAGE_KEY);
  const generation = accountScopeGeneration();
  const value = await storageArea.getItem(key);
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
  const parsed = agentWorkflowSettingsSchema.parse(settings);
  const key = scopedStoreKey(WORKFLOW_SETTINGS_STORAGE_KEY);
  await storageArea.setItem(key, parsed);
};
