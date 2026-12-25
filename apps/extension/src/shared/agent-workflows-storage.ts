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
import {
  ACCOUNT_STORE_KEYS,
  accountScope,
  accountScopeGeneration,
  scopedStoreKey,
  workflowItemStoreKey,
} from './account-scope';
import type {
  AgentWorkflow,
  AgentWorkflowInput,
  AgentWorkflowMetadata,
  AgentWorkflowSettings,
  PendingAgentWorkflowDraft,
} from './agent-workflows';

export const AGENT_WORKFLOWS_STORAGE_KEY = ACCOUNT_STORE_KEYS.agentWorkflows;
export const AGENT_WORKFLOW_ITEM_STORAGE_KEY = ACCOUNT_STORE_KEYS.agentWorkflowItem;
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
  getItems?(keys: AgentWorkflowsStorageKey[]): MaybePromise<unknown>;
  setItem(key: AgentWorkflowsStorageKey, value: unknown): MaybePromise<void>;
  setItems?(items: { key: AgentWorkflowsStorageKey; value: unknown }[]): MaybePromise<void>;
  removeItem(key: AgentWorkflowsStorageKey): MaybePromise<void>;
  removeItems?(keys: AgentWorkflowsStorageKey[]): MaybePromise<void>;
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

interface CachedWorkflowById {
  raw: unknown;
  source: 'item' | 'canonical';
  value: AgentWorkflow | undefined;
}

interface WorkflowCacheEntry {
  generation: number;
  accountGeneration: number;
  expiresAt: number;
  watchable: boolean;
  unwatch: (() => void) | undefined;
  legacySourceKey: AgentWorkflowsStorageKey | undefined;
  workflows:
    | {
        raw: unknown;
        source: 'index' | 'canonical';
        value: AgentWorkflow[];
      }
    | undefined;
  workflowsById:
    | {
        values: Map<string, CachedWorkflowById>;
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
  entry.legacySourceKey = undefined;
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
  const revisionKey = scopedStoreKey(AGENT_WORKFLOWS_INDEX_REVISION_STORAGE_KEY);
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
      legacySourceKey: undefined,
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
    entry.legacySourceKey = undefined;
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

const parseStoredWorkflow = (raw: unknown): AgentWorkflow | undefined => {
  const parsed = agentWorkflowSchema.safeParse(raw);
  return parsed.success ? toAgentWorkflow(parsed.data) : undefined;
};

const parseStoredWorkflowById = (raw: unknown, id: string): AgentWorkflow | undefined => {
  const workflow = parseStoredWorkflow(raw);
  return workflow?.id === id ? workflow : undefined;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  // eslint-disable-next-line anti-slop/no-runtime-typeof -- compares unparsed storage entries field-by-field without revalidating the whole record
  typeof value === 'object' && value !== null && !Array.isArray(value);

const recordStorageItems = (
  values: Map<string, unknown>,
  keys: readonly AgentWorkflowsStorageKey[],
  raw: unknown
): void => {
  if (Array.isArray(raw)) {
    for (const [index, entry] of raw.entries()) {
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

const readStorageItems = async (
  storageArea: AgentWorkflowsStorageArea,
  keys: readonly AgentWorkflowsStorageKey[]
): Promise<Map<string, unknown>> => {
  const values = new Map<string, unknown>();
  if (keys.length === 0) {
    return values;
  }
  if (storageArea.getItems !== undefined) {
    recordStorageItems(values, keys, await storageArea.getItems([...keys]));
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

interface IndexedWorkflowSnapshot {
  index: StoredWorkflowMetadataIndex;
  indexRaw: unknown;
  workflows: AgentWorkflow[];
}

const tryLoadIndexedWorkflows = async (
  storageArea: AgentWorkflowsStorageArea,
  subject: string | null,
  accountGeneration: number
): Promise<IndexedWorkflowSnapshot | undefined> => {
  const indexKey = scopedStoreKey(AGENT_WORKFLOWS_INDEX_STORAGE_KEY);
  const revisionKey = scopedStoreKey(AGENT_WORKFLOWS_INDEX_REVISION_STORAGE_KEY);
  const indexRaw = await storageArea.getItem(indexKey);
  if (accountScopeGeneration() !== accountGeneration) {
    return undefined;
  }
  const index = parseMetadataIndex(indexRaw);
  if (index === undefined) {
    return undefined;
  }
  let revisionMatches = false;
  try {
    revisionMatches = (await storageArea.getItem(revisionKey)) === index.revision;
  } catch {
    revisionMatches = false;
  }
  if (accountScopeGeneration() !== accountGeneration) {
    return undefined;
  }
  if (!revisionMatches) {
    return undefined;
  }

  const keys = index.metadata.map(metadata =>
    workflowItemStoreKey(subject, metadata.id)
  ) as AgentWorkflowsStorageKey[];
  let rawItems: Map<string, unknown>;
  try {
    rawItems = await readStorageItems(storageArea, keys);
  } catch {
    return undefined;
  }
  if (accountScopeGeneration() !== accountGeneration) {
    return undefined;
  }

  const workflows: AgentWorkflow[] = [];
  for (const [position, metadata] of index.metadata.entries()) {
    const key = keys[position];
    const workflow =
      key === undefined ? undefined : parseStoredWorkflowById(rawItems.get(key), metadata.id);
    if (workflow === undefined) {
      return undefined;
    }
    workflows.push(workflow);
  }
  return { index, indexRaw, workflows };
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
  const subject = accountScope();
  const accountGeneration = accountScopeGeneration();
  const { generation } = entry;

  const indexed = await tryLoadIndexedWorkflows(storageArea, subject, accountGeneration);
  if (indexed !== undefined) {
    if (isEntryCurrent(storageArea, entry, generation)) {
      entry.workflows = { raw: indexed.indexRaw, source: 'index', value: indexed.workflows };
      entry.workflowsById = undefined;
      entry.metadata = { raw: indexed.indexRaw, source: 'index', value: indexed.index.metadata };
      entry.legacySourceKey = undefined;
      entry.expiresAt = Date.now() + AGENT_WORKFLOWS_CACHE_TTL_MS;
    }
    return indexed.workflows;
  }
  if (accountScopeGeneration() !== accountGeneration) {
    return [];
  }

  // Missing, malformed, or stale index: transparently fall back to the legacy collection store.
  const raw = await storageArea.getItem(workflowsKey);
  if (accountScopeGeneration() !== accountGeneration) {
    return [];
  }
  const value =
    fresh &&
    entry.workflows !== undefined &&
    entry.workflows.source === 'canonical' &&
    entry.workflows.raw === raw
      ? entry.workflows.value
      : normalizeAgentWorkflows(raw);

  if (isEntryCurrent(storageArea, entry, generation)) {
    entry.workflows = { raw, source: 'canonical', value };
    entry.workflowsById = undefined;
    entry.legacySourceKey = raw === null || raw === undefined ? undefined : workflowsKey;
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

  // Missing, malformed, or stale index: transparently fall back to the legacy collection store.
  const canonicalRaw = await storageArea.getItem(workflowsKey);
  if (accountScopeGeneration() !== accountGeneration) {
    return [];
  }
  const workflows =
    fresh &&
    entry.workflows !== undefined &&
    entry.workflows.source === 'canonical' &&
    entry.workflows.raw === canonicalRaw
      ? entry.workflows.value
      : normalizeAgentWorkflows(canonicalRaw);
  const metadata = workflows.map(workflow => toAgentWorkflowMetadata(workflow));

  if (isEntryCurrent(storageArea, entry, generation)) {
    entry.workflows = { raw: canonicalRaw, source: 'canonical', value: workflows };
    entry.workflowsById = undefined;
    entry.metadata = { raw: canonicalRaw, source: 'canonical', value: metadata };
    entry.legacySourceKey =
      canonicalRaw === null || canonicalRaw === undefined ? undefined : workflowsKey;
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
  values: Map<string, CachedWorkflowById>,
  id: string,
  raw: unknown,
  source: CachedWorkflowById['source']
): WorkflowByIdLookup => {
  const cached = values.get(id);
  if (cached === undefined || cached.source !== source || cached.raw !== raw) {
    return { hit: false, value: undefined };
  }
  // Refresh LRU position on every hit.
  values.delete(id);
  values.set(id, cached);
  return { hit: true, value: cached.value };
};

// eslint-disable-next-line max-params -- The cache entry, requested id, raw record, source, and resolved value are separate inputs.
const cacheWorkflowById = (
  entry: WorkflowCacheEntry,
  id: string,
  raw: unknown,
  source: CachedWorkflowById['source'],
  value: AgentWorkflow | undefined
): void => {
  const values = entry.workflowsById?.values ?? new Map<string, CachedWorkflowById>();
  values.delete(id);
  values.set(id, { raw, source, value });
  while (values.size > AGENT_WORKFLOWS_BY_ID_CACHE_MAX_SIZE) {
    const oldest = values.keys().next();
    if (oldest.done === true) {
      break;
    }
    values.delete(oldest.value);
  }
  entry.workflowsById = { values };
};

const touchCachedWorkflowById = (
  values: Map<string, CachedWorkflowById>,
  id: string
): WorkflowByIdLookup => {
  const cached = values.get(id);
  if (cached === undefined) {
    return { hit: false, value: undefined };
  }
  values.delete(id);
  values.set(id, cached);
  return { hit: true, value: cached.value };
};

export const loadAgentWorkflowById = async (
  storageArea: AgentWorkflowsStorageArea,
  id: string
): Promise<AgentWorkflow | undefined> => {
  const entry = getCacheEntry(storageArea);
  const fresh = entry.expiresAt > Date.now();
  if (entry.watchable && fresh) {
    if (entry.workflowsById !== undefined) {
      const cached = touchCachedWorkflowById(entry.workflowsById.values, id);
      if (cached.hit) {
        return cached.value;
      }
    }
    if (entry.workflows !== undefined) {
      const workflow = entry.workflows.value.find(item => item.id === id);
      cacheWorkflowById(entry, id, entry.workflows.raw, 'item', workflow);
      return workflow;
    }
  }

  const workflowsKey = scopedStoreKey(AGENT_WORKFLOWS_STORAGE_KEY);
  const subject = accountScope();
  const accountGeneration = accountScopeGeneration();
  const { generation } = entry;
  const itemKey = workflowItemStoreKey(subject, id) as AgentWorkflowsStorageKey;
  const itemRaw = await storageArea.getItem(itemKey);
  if (accountScopeGeneration() !== accountGeneration) {
    return undefined;
  }
  if (fresh && entry.workflowsById !== undefined && itemRaw !== null && itemRaw !== undefined) {
    const cached = lookupCachedWorkflowById(entry.workflowsById.values, id, itemRaw, 'item');
    if (cached.hit) {
      return cached.value;
    }
  }
  if (itemRaw !== null && itemRaw !== undefined) {
    const workflow = parseStoredWorkflowById(itemRaw, id);
    if (workflow !== undefined) {
      if (isEntryCurrent(storageArea, entry, generation)) {
        cacheWorkflowById(entry, id, itemRaw, 'item', workflow);
        entry.expiresAt = Date.now() + AGENT_WORKFLOWS_CACHE_TTL_MS;
      }
      return workflow;
    }
  }

  // Legacy collection fallback for installs that only hold the monolithic blob.
  const legacyRaw = await storageArea.getItem(workflowsKey);
  if (accountScopeGeneration() !== accountGeneration) {
    return undefined;
  }
  if (fresh && entry.workflowsById !== undefined) {
    const cached = lookupCachedWorkflowById(entry.workflowsById.values, id, legacyRaw, 'canonical');
    if (cached.hit) {
      return cached.value;
    }
  }
  const workflow = parseWorkflowById(legacyRaw, id);
  if (isEntryCurrent(storageArea, entry, generation)) {
    cacheWorkflowById(entry, id, legacyRaw, 'canonical', workflow);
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

export interface WorkflowWriteScope {
  readonly generation: number;
  readonly workflowsKey: `local:${string}`;
  readonly workflowItemPrefix: `local:${string}`;
  readonly indexKey: `local:${string}`;
  readonly revisionKey: `local:${string}`;
  readonly pendingDraftKey: `local:${string}`;
}

const workflowItemPrefix = (subject: string | null): `local:${string}` =>
  subject === null
    ? `${AGENT_WORKFLOW_ITEM_STORAGE_KEY}::`
    : `${AGENT_WORKFLOW_ITEM_STORAGE_KEY}:${encodeURIComponent(subject)}::`;

export const captureWorkflowWriteScope = (): WorkflowWriteScope => ({
  generation: accountScopeGeneration(),
  indexKey: scopedStoreKey(AGENT_WORKFLOWS_INDEX_STORAGE_KEY),
  pendingDraftKey: scopedStoreKey(PENDING_WORKFLOW_SAVE_STORAGE_KEY),
  revisionKey: scopedStoreKey(AGENT_WORKFLOWS_INDEX_REVISION_STORAGE_KEY),
  workflowItemPrefix: workflowItemPrefix(accountScope()),
  workflowsKey: scopedStoreKey(AGENT_WORKFLOWS_STORAGE_KEY),
});

const isScopeCurrent = (scope: WorkflowWriteScope): boolean =>
  accountScopeGeneration() === scope.generation;

interface WorkflowWriteChanges {
  upserts: AgentWorkflow[];
  removals: string[];
}

const getWorkflowWriteChanges = (
  workflows: readonly AgentWorkflow[],
  previousWorkflows: readonly AgentWorkflow[],
  migrateLegacy: boolean
): WorkflowWriteChanges => {
  const previousById = new Map(previousWorkflows.map(workflow => [workflow.id, workflow]));
  const nextIds = new Set(workflows.map(workflow => workflow.id));
  const upserts = workflows.filter(workflow => {
    if (migrateLegacy) {
      return true;
    }
    const previous = previousById.get(workflow.id);
    return previous === undefined || !areWorkflowsEqual(previous, workflow);
  });
  const removals = migrateLegacy
    ? []
    : previousWorkflows.filter(workflow => !nextIds.has(workflow.id)).map(workflow => workflow.id);
  return { removals, upserts };
};

interface PersistedWorkflowIndexSnapshot {
  readonly indexRaw: unknown;
  readonly revisionRaw: unknown;
}

const readWorkflowIndexSnapshot = async (
  storageArea: AgentWorkflowsStorageArea,
  scope: WorkflowWriteScope
): Promise<PersistedWorkflowIndexSnapshot> => {
  const [indexRaw, revisionRaw] = await Promise.all([
    storageArea.getItem(scope.indexKey),
    storageArea.getItem(scope.revisionKey),
  ]);
  return { indexRaw, revisionRaw };
};

const restoreStorageItem = async (
  storageArea: AgentWorkflowsStorageArea,
  key: AgentWorkflowsStorageKey,
  raw: unknown
): Promise<void> => {
  try {
    if (raw === null || raw === undefined) {
      await storageArea.removeItem(key);
    } else {
      await storageArea.setItem(key, raw);
    }
  } catch {
    // Best effort: keep the original write error if rollback storage is also failing.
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
  entry.legacySourceKey = undefined;
  entry.workflows =
    indexValue === undefined
      ? { raw: workflows, source: 'canonical', value: workflows }
      : { raw: indexValue, source: 'index', value: workflows };
  entry.workflowsById = undefined;
  entry.metadata =
    indexValue === undefined
      ? { raw: workflows, source: 'canonical', value: metadata }
      : { raw: indexValue, source: 'index', value: indexValue.metadata };
  entry.expiresAt = Date.now() + AGENT_WORKFLOWS_CACHE_TTL_MS;
};

const removeStorageItems = async (
  storageArea: AgentWorkflowsStorageArea,
  keys: readonly AgentWorkflowsStorageKey[]
): Promise<void> => {
  if (keys.length === 0) {
    return;
  }
  if (storageArea.removeItems !== undefined) {
    await storageArea.removeItems([...keys]);
    return;
  }
  for (const key of keys) {
    // eslint-disable-next-line no-await-in-loop -- the single-item fallback preserves removal order when batching is unavailable.
    await storageArea.removeItem(key);
  }
};

// eslint-disable-next-line max-params -- The store, next list, caller snapshot slot, and captured write scope are separate inputs.
const writeWorkflowStore = async (
  storageArea: AgentWorkflowsStorageArea,
  workflows: AgentWorkflow[],
  _previousWorkflows?: readonly AgentWorkflow[],
  scope: WorkflowWriteScope = captureWorkflowWriteScope()
): Promise<void> => {
  await enqueueWrite(storageArea, async () => {
    if (!isScopeCurrent(scope)) {
      return;
    }
    const entry = getCacheEntry(storageArea);
    // Read the committed baseline inside the serialized queue so a snapshot
    // taken before an intervening mutation cannot produce stale change diffs.
    const previousWorkflows = await loadWorkflowsWithEntry(storageArea, entry);
    if (!isScopeCurrent(scope)) {
      return;
    }
    const migrateLegacy = entry.legacySourceKey === scope.workflowsKey;

    const metadata = workflows.map(workflow => toAgentWorkflowMetadata(workflow));
    const revision = crypto.randomUUID();
    const indexValue: StoredWorkflowMetadataIndex = { metadata, revision };
    const changes = getWorkflowWriteChanges(workflows, previousWorkflows, migrateLegacy);
    const itemKey = (id: string): AgentWorkflowsStorageKey =>
      `${scope.workflowItemPrefix}${encodeURIComponent(id)}`;
    const upsertItems = changes.upserts.map(workflow => ({
      key: itemKey(workflow.id),
      value: workflow,
    }));
    const removalKeys = changes.removals.map(itemKey);
    const snapshot = await readWorkflowIndexSnapshot(storageArea, scope);
    if (!isScopeCurrent(scope)) {
      return;
    }
    invalidateEntry(entry);
    const { generation } = entry;
    const rollback = async (): Promise<void> => {
      invalidateCachedEntry(storageArea);
      const previousById = new Map(previousWorkflows.map(workflow => [workflow.id, workflow]));
      for (const item of upsertItems) {
        const previous = migrateLegacy ? undefined : previousById.get(item.value.id);
        // eslint-disable-next-line no-await-in-loop -- rollback restores each written item before the previous index snapshot.
        await restoreStorageItem(storageArea, item.key, previous);
      }
      await restoreStorageItem(storageArea, scope.revisionKey, snapshot.revisionRaw);
      await restoreStorageItem(storageArea, scope.indexKey, snapshot.indexRaw);
    };

    if (storageArea.setItems !== undefined) {
      try {
        await storageArea.setItems([
          { key: scope.revisionKey, value: revision },
          ...upsertItems,
          { key: scope.indexKey, value: indexValue },
        ]);
      } catch (error) {
        if (isScopeCurrent(scope)) {
          await rollback();
        }
        throw error;
      }
    } else {
      try {
        for (const item of upsertItems) {
          if (!isScopeCurrent(scope)) {
            return;
          }
          // eslint-disable-next-line no-await-in-loop -- unbatched writes keep item updates ordered.
          await storageArea.setItem(item.key, item.value);
        }
        if (!isScopeCurrent(scope)) {
          return;
        }
        await storageArea.setItem(scope.revisionKey, revision);
        if (!isScopeCurrent(scope)) {
          return;
        }
        await storageArea.setItem(scope.indexKey, indexValue);
      } catch (error) {
        if (isScopeCurrent(scope)) {
          await rollback();
        }
        throw error;
      }
    }

    if (!isScopeCurrent(scope)) {
      return;
    }
    // Deleted items are removed only after the new index and revision are
    // committed, so a rejected write never drops data the old index references.
    if (removalKeys.length > 0) {
      try {
        await removeStorageItems(storageArea, removalKeys);
      } catch {
        // The new index no longer references these keys; cleanup failure leaves harmless orphans.
      }
    }
    if (!isScopeCurrent(scope)) {
      return;
    }
    if (migrateLegacy) {
      try {
        await storageArea.removeItem(scope.workflowsKey);
      } catch {
        // The per-record index is authoritative; a lingering legacy blob is ignored on reads.
      }
    }
    if (isScopeCurrent(scope)) {
      cacheWrittenWorkflows(storageArea, { entry, generation, indexValue, metadata, workflows });
    }
  });
};

export const saveAgentWorkflows = async (
  storageArea: AgentWorkflowsStorageArea,
  workflows: readonly AgentWorkflow[]
): Promise<void> => {
  const normalized = normalizeAgentWorkflows(workflows);
  await writeWorkflowStore(storageArea, normalized);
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
