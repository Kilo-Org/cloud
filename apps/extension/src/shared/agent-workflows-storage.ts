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

const isRecord = (value: unknown): value is Record<string, unknown> =>
  // eslint-disable-next-line anti-slop/no-runtime-typeof -- normalizes unparsed storage entries without revalidating whole collections
  typeof value === 'object' && value !== null && !Array.isArray(value);

const recordStorageItems = (
  values: Map<string, unknown>,
  keys: readonly AgentWorkflowsStorageKey[],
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

const readWorkflowItems = async (
  storageArea: AgentWorkflowsStorageArea,
  keys: AgentWorkflowsStorageKey[]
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

const removeWorkflowItems = async (
  storageArea: AgentWorkflowsStorageArea,
  keys: AgentWorkflowsStorageKey[]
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

const parseWorkflowRecord = (raw: unknown, id: string): AgentWorkflow | undefined => {
  const parsed = agentWorkflowSchema.safeParse(raw);
  if (!parsed.success || parsed.data.id !== id) {
    return undefined;
  }
  return toAgentWorkflow(parsed.data);
};

// eslint-disable-next-line max-params -- The storage area, account, indexed ids, and generation are separate inputs.
const hasPerRecordWorkflowValues = async (
  storageArea: AgentWorkflowsStorageArea,
  account: string | null,
  metadataIds: readonly string[],
  accountGeneration: number
): Promise<boolean | undefined> => {
  if (metadataIds.length === 0) {
    return false;
  }
  const keys = metadataIds.map(id => workflowItemStoreKey(account, id));
  const items = await readWorkflowItems(storageArea, keys);
  if (accountScopeGeneration() !== accountGeneration) {
    return undefined;
  }
  return keys.some(key => {
    const raw = items.get(key);
    return raw !== undefined && raw !== null;
  });
};

const loadWorkflowList = async (
  storageArea: AgentWorkflowsStorageArea,
  accountGeneration: number
): Promise<AgentWorkflow[] | undefined> => {
  const account = accountScope();
  const indexKey = scopedStoreKey(AGENT_WORKFLOWS_INDEX_STORAGE_KEY);
  const revisionKey = scopedStoreKey(AGENT_WORKFLOWS_INDEX_REVISION_STORAGE_KEY);
  const legacyKey = scopedStoreKey(AGENT_WORKFLOWS_STORAGE_KEY);
  const indexRaw = await storageArea.getItem(indexKey);
  if (accountScopeGeneration() !== accountGeneration) {
    return undefined;
  }
  const indexed = parseMetadataIndex(indexRaw);
  if (indexed !== undefined) {
    const revisionRaw = await storageArea.getItem(revisionKey);
    if (accountScopeGeneration() !== accountGeneration) {
      return undefined;
    }
    if (revisionRaw === indexed.revision) {
      const keys = indexed.metadata.map(metadata => workflowItemStoreKey(account, metadata.id));
      const items = await readWorkflowItems(storageArea, keys);
      if (accountScopeGeneration() !== accountGeneration) {
        return undefined;
      }
      const workflows: AgentWorkflow[] = [];
      let hasPerRecordValue = false;
      for (const metadata of indexed.metadata) {
        const rawRecord = items.get(workflowItemStoreKey(account, metadata.id));
        if (rawRecord !== undefined && rawRecord !== null) {
          hasPerRecordValue = true;
        }
        const workflow = parseWorkflowRecord(rawRecord, metadata.id);
        if (workflow !== undefined) {
          workflows.push(workflow);
        }
      }
      if (indexed.metadata.length === 0) {
        return workflows;
      }
      // An untouched legacy-written index has metadata but no per-record keys yet.
      // Fall back to the legacy collection, but only expose workflows the index lists.
      if (!hasPerRecordValue) {
        const legacyRaw = await storageArea.getItem(legacyKey);
        if (accountScopeGeneration() !== accountGeneration) {
          return undefined;
        }
        const indexedIds = new Set(indexed.metadata.map(metadata => metadata.id));
        return normalizeAgentWorkflows(legacyRaw).filter(workflow => indexedIds.has(workflow.id));
      }
      return workflows;
    }
  }
  const legacyRaw = await storageArea.getItem(legacyKey);
  if (accountScopeGeneration() !== accountGeneration) {
    return undefined;
  }
  return normalizeAgentWorkflows(legacyRaw);
};

interface CachedWorkflowById {
  raw: unknown;
  value: AgentWorkflow | undefined;
}

interface CachedLegacyWorkflowsById {
  raw: unknown;
  values: Map<string, AgentWorkflow | undefined>;
}

interface LegacyCachedWorkflowLookup {
  hit: boolean;
  value: AgentWorkflow | undefined;
}

interface WorkflowCacheEntry {
  generation: number;
  accountGeneration: number;
  expiresAt: number;
  watchable: boolean;
  unwatch: (() => void) | undefined;
  workflows: { raw?: unknown; value: AgentWorkflow[] } | undefined;
  workflowsById: Map<string, CachedWorkflowById> | undefined;
  legacyWorkflowsById: CachedLegacyWorkflowsById | undefined;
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
  entry.legacyWorkflowsById = undefined;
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
      legacyWorkflowsById: undefined,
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
    entry.legacyWorkflowsById = undefined;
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

  const accountGeneration = accountScopeGeneration();
  const { generation } = entry;
  const loaded = await loadWorkflowList(storageArea, accountGeneration);
  if (loaded === undefined) {
    return [];
  }
  const value = loaded;

  if (isEntryCurrent(storageArea, entry, generation)) {
    entry.workflows = { value };
    entry.workflowsById = undefined;
    entry.legacyWorkflowsById = undefined;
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
    const revisionRaw = await storageArea.getItem(revisionKey);
    if (accountScopeGeneration() !== accountGeneration) {
      return [];
    }

    if (revisionRaw === indexed.revision) {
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
    entry.legacyWorkflowsById = undefined;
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

const lookupCachedWorkflowById = (
  values: Map<string, CachedWorkflowById>,
  id: string
): CachedWorkflowById | undefined => {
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
const cacheWorkflowById = (
  entry: WorkflowCacheEntry,
  raw: unknown,
  id: string,
  value: AgentWorkflow | undefined
): void => {
  const values = entry.workflowsById ?? new Map<string, CachedWorkflowById>();
  values.delete(id);
  values.set(id, { raw, value });
  while (values.size > AGENT_WORKFLOWS_BY_ID_CACHE_MAX_SIZE) {
    const oldest = values.keys().next();
    if (oldest.done === true) {
      break;
    }
    values.delete(oldest.value);
  }
  entry.workflowsById = values;
};

const lookupLegacyCachedWorkflow = (
  values: Map<string, AgentWorkflow | undefined>,
  id: string
): LegacyCachedWorkflowLookup => {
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
const cacheLegacyWorkflowById = (
  entry: WorkflowCacheEntry,
  raw: unknown,
  id: string,
  value: AgentWorkflow | undefined
): void => {
  const existing = entry.legacyWorkflowsById;
  const values =
    existing !== undefined && existing.raw === raw
      ? existing.values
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
  entry.legacyWorkflowsById = { raw, values };
};

const loadLegacyFallbackRaw = async (
  storageArea: AgentWorkflowsStorageArea,
  accountGeneration: number,
  id: string
): Promise<{ raw: unknown } | undefined> => {
  const account = accountScope();
  const indexKey = scopedStoreKey(AGENT_WORKFLOWS_INDEX_STORAGE_KEY);
  const revisionKey = scopedStoreKey(AGENT_WORKFLOWS_INDEX_REVISION_STORAGE_KEY);
  const legacyKey = scopedStoreKey(AGENT_WORKFLOWS_STORAGE_KEY);
  const indexRaw = await storageArea.getItem(indexKey);
  if (accountScopeGeneration() !== accountGeneration) {
    return undefined;
  }
  const indexed = parseMetadataIndex(indexRaw);
  if (indexed !== undefined) {
    const revisionRaw = await storageArea.getItem(revisionKey);
    if (accountScopeGeneration() !== accountGeneration) {
      return undefined;
    }
    if (revisionRaw === indexed.revision) {
      if (!indexed.metadata.some(metadata => metadata.id === id)) {
        return undefined;
      }
      /*
       * Only an untouched legacy-written index (no per-record keys exist yet) may fall
       * back to the legacy collection. Once per-record storage is active, a missing or
       * corrupt record must not resurface a stale legacy copy.
       */
      const hasPerRecordValues = await hasPerRecordWorkflowValues(
        storageArea,
        account,
        indexed.metadata.map(metadata => metadata.id),
        accountGeneration
      );
      if (hasPerRecordValues === undefined || hasPerRecordValues) {
        return undefined;
      }
    }
  }
  const legacyRaw = await storageArea.getItem(legacyKey);
  if (accountScopeGeneration() !== accountGeneration) {
    return undefined;
  }
  if (legacyRaw === undefined || legacyRaw === null) {
    return undefined;
  }
  return { raw: legacyRaw };
};

export const loadAgentWorkflowById = async (
  storageArea: AgentWorkflowsStorageArea,
  id: string
): Promise<AgentWorkflow | undefined> => {
  const entry = getCacheEntry(storageArea);
  const fresh = entry.expiresAt > Date.now();
  if (entry.watchable && fresh) {
    const cached =
      entry.workflowsById === undefined
        ? undefined
        : lookupCachedWorkflowById(entry.workflowsById, id);
    if (cached !== undefined) {
      return cached.value;
    }
    if (entry.legacyWorkflowsById !== undefined) {
      const legacyCached = lookupLegacyCachedWorkflow(entry.legacyWorkflowsById.values, id);
      if (legacyCached.hit) {
        return legacyCached.value;
      }
    }
    if (entry.workflows !== undefined) {
      const workflow = entry.workflows.value.find(item => item.id === id);
      cacheWorkflowById(entry, entry.workflows.raw ?? entry.workflows.value, id, workflow);
      return workflow;
    }
  }

  const account = accountScope();
  const accountGeneration = accountScopeGeneration();
  const { generation } = entry;
  const raw = await storageArea.getItem(workflowItemStoreKey(account, id));
  if (accountScopeGeneration() !== accountGeneration) {
    return undefined;
  }

  if (isRecord(raw)) {
    const cachedById = fresh ? entry.workflowsById : undefined;
    const cached = cachedById?.get(id);
    if (cachedById !== undefined && cached !== undefined && cached.raw === raw) {
      lookupCachedWorkflowById(cachedById, id);
      return cached.value;
    }
    const workflow = parseWorkflowRecord(raw, id);
    if (isEntryCurrent(storageArea, entry, generation)) {
      cacheWorkflowById(entry, raw, id, workflow);
      entry.expiresAt = Date.now() + AGENT_WORKFLOWS_CACHE_TTL_MS;
    }
    return workflow;
  }

  const legacyFallback = await loadLegacyFallbackRaw(storageArea, accountGeneration, id);
  if (legacyFallback === undefined) {
    return undefined;
  }
  const { raw: legacyRaw } = legacyFallback;
  if (
    fresh &&
    entry.legacyWorkflowsById !== undefined &&
    entry.legacyWorkflowsById.raw === legacyRaw
  ) {
    const cached = lookupLegacyCachedWorkflow(entry.legacyWorkflowsById.values, id);
    if (cached.hit) {
      return cached.value;
    }
  }
  const workflow = parseWorkflowById(legacyRaw, id);
  if (isEntryCurrent(storageArea, entry, generation)) {
    cacheLegacyWorkflowById(entry, legacyRaw, id, workflow);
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
  readonly account: string | null;
  readonly generation: number;
  readonly workflowsKey: `local:${string}`;
  readonly indexKey: `local:${string}`;
  readonly revisionKey: `local:${string}`;
  readonly pendingDraftKey: `local:${string}`;
}

export const captureWorkflowWriteScope = (): WorkflowWriteScope => ({
  account: accountScope(),
  generation: accountScopeGeneration(),
  indexKey: scopedStoreKey(AGENT_WORKFLOWS_INDEX_STORAGE_KEY),
  pendingDraftKey: scopedStoreKey(PENDING_WORKFLOW_SAVE_STORAGE_KEY),
  revisionKey: scopedStoreKey(AGENT_WORKFLOWS_INDEX_REVISION_STORAGE_KEY),
  workflowsKey: scopedStoreKey(AGENT_WORKFLOWS_STORAGE_KEY),
});

const isScopeCurrent = (scope: WorkflowWriteScope): boolean =>
  accountScopeGeneration() === scope.generation;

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

const areWorkflowRecordsPersisted = async (
  storageArea: AgentWorkflowsStorageArea,
  items: readonly { key: AgentWorkflowsStorageKey; value: AgentWorkflow }[]
): Promise<boolean> => {
  try {
    for (const item of items) {
      // eslint-disable-next-line no-await-in-loop -- verifies each persisted record before treating a partial batch as committed.
      const raw = await storageArea.getItem(item.key);
      if (!isStoredWorkflowEqual(raw, item.value)) {
        return false;
      }
    }
    return items.length > 0;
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
  workflows?: AgentWorkflow[];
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
  entry.workflows = workflows === undefined ? undefined : { raw: workflows, value: workflows };
  entry.workflowsById = undefined;
  entry.legacyWorkflowsById = undefined;
  entry.metadata =
    indexValue === undefined
      ? { raw: workflows, source: 'canonical', value: metadata }
      : { raw: indexValue, source: 'index', value: indexValue.metadata };
  entry.expiresAt = Date.now() + AGENT_WORKFLOWS_CACHE_TTL_MS;
};

interface WorkflowWriteChange {
  readonly changed: boolean;
  readonly put: readonly AgentWorkflow[];
  readonly removeIds: readonly string[];
  readonly workflows?: AgentWorkflow[];
}

const removeLegacyWorkflows = async (
  storageArea: AgentWorkflowsStorageArea,
  scope: WorkflowWriteScope
): Promise<void> => {
  try {
    await storageArea.removeItem(scope.workflowsKey);
  } catch {
    // The valid index takes precedence, and a later write retries legacy cleanup.
  }
};

interface WorkflowStoreWritePlan {
  readonly metadata: AgentWorkflowMetadata[];
  readonly change: WorkflowWriteChange;
}

// eslint-disable-next-line max-params -- The store, queued write planner, and captured write scope are separate inputs.
const writeWorkflowStore = async (
  storageArea: AgentWorkflowsStorageArea,
  prepare: () => Promise<WorkflowStoreWritePlan | undefined>,
  scope: WorkflowWriteScope = captureWorkflowWriteScope()
): Promise<void> => {
  await enqueueWrite(storageArea, async () => {
    if (!isScopeCurrent(scope)) {
      return;
    }
    const plan = await prepare();
    if (plan === undefined || !isScopeCurrent(scope)) {
      return;
    }
    const { metadata, change } = plan;
    const entry = getCacheEntry(storageArea);
    invalidateEntry(entry);
    const { generation } = entry;

    const revision = crypto.randomUUID();
    const indexValue: StoredWorkflowMetadataIndex = { metadata, revision };

    const previousIndexRaw = await storageArea.getItem(scope.indexKey);
    if (!isScopeCurrent(scope)) {
      return;
    }
    const previousRevisionRaw = await storageArea.getItem(scope.revisionKey);
    if (!isScopeCurrent(scope)) {
      return;
    }
    const legacyRaw = await storageArea.getItem(scope.workflowsKey);
    if (!isScopeCurrent(scope)) {
      return;
    }

    const previousIndex = parseMetadataIndex(previousIndexRaw);
    const previousIndexMatches =
      previousIndex !== undefined &&
      previousRevisionRaw !== undefined &&
      previousRevisionRaw !== null &&
      previousRevisionRaw === previousIndex.revision;
    const legacyPresent = legacyRaw !== undefined && legacyRaw !== null;

    let legacyIndexIncomplete = false;
    if (
      previousIndexMatches &&
      previousIndex !== undefined &&
      legacyPresent &&
      previousIndex.metadata.length > 0
    ) {
      const indexedKeys = previousIndex.metadata.map(item =>
        workflowItemStoreKey(scope.account, item.id)
      );
      const indexedRecords = await readWorkflowItems(storageArea, indexedKeys);
      if (!isScopeCurrent(scope)) {
        return;
      }
      legacyIndexIncomplete = indexedKeys.some(key => {
        const raw = indexedRecords.get(key);
        return raw === undefined || raw === null;
      });
    }
    const shouldMigrateLegacy = legacyPresent && (!previousIndexMatches || legacyIndexIncomplete);

    const removeIds = new Set(change.removeIds);
    const putById = new Map<string, AgentWorkflow>();
    if (shouldMigrateLegacy) {
      const nextMetadataIds = new Set(metadata.map(item => item.id));
      const legacyCandidates = normalizeAgentWorkflows(legacyRaw).filter(
        workflow => nextMetadataIds.has(workflow.id) && !removeIds.has(workflow.id)
      );
      const candidateKeys = legacyCandidates.map(workflow =>
        workflowItemStoreKey(scope.account, workflow.id)
      );
      const existingRecords =
        candidateKeys.length === 0
          ? new Map<string, unknown>()
          : await readWorkflowItems(storageArea, candidateKeys);
      if (!isScopeCurrent(scope)) {
        return;
      }
      for (const workflow of legacyCandidates) {
        const existingRaw = existingRecords.get(workflowItemStoreKey(scope.account, workflow.id));
        if (existingRaw === undefined || existingRaw === null) {
          putById.set(workflow.id, workflow);
        }
      }
    }
    for (const workflow of change.put) {
      putById.set(workflow.id, workflow);
    }
    const putItems = [...putById.values()].map(workflow => ({
      key: workflowItemStoreKey(scope.account, workflow.id),
      value: workflow,
    }));
    const removeKeys = change.removeIds
      .filter(id => !putById.has(id))
      .map(id => workflowItemStoreKey(scope.account, id));

    const touchedKeys = [
      ...new Set<AgentWorkflowsStorageKey>([...putItems.map(item => item.key), ...removeKeys]),
    ];
    const previousRecordRaw =
      touchedKeys.length === 0
        ? new Map<string, unknown>()
        : await readWorkflowItems(storageArea, touchedKeys);
    if (!isScopeCurrent(scope)) {
      return;
    }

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
        invalidateCachedEntry(storageArea);
      }
    };

    if (!isScopeCurrent(scope)) {
      return;
    }
    let detached = false;
    try {
      detached = await detachStaleIndex(storageArea, scope, revision);
    } catch (error) {
      await restoreDetachedIndex();
      if (isScopeCurrent(scope)) {
        invalidateCachedEntry(storageArea);
      }
      throw error;
    }
    if (!detached) {
      await restoreDetachedIndex();
      return;
    }

    const finishWrite = async (): Promise<void> => {
      if (!isScopeCurrent(scope)) {
        return;
      }
      if (legacyPresent) {
        await removeLegacyWorkflows(storageArea, scope);
      }
      cacheWrittenWorkflows(storageArea, {
        entry,
        generation,
        indexValue,
        metadata,
        ...(change.workflows === undefined ? {} : { workflows: change.workflows }),
      });
    };

    if (storageArea.setItems !== undefined) {
      if (removeKeys.length > 0) {
        try {
          await removeWorkflowItems(storageArea, removeKeys);
        } catch (error) {
          await rollbackWrite();
          if (!isScopeCurrent(scope)) {
            return;
          }
          throw error;
        }
      }
      if (!isScopeCurrent(scope)) {
        await rollbackWrite();
        return;
      }
      try {
        await storageArea.setItems([
          { key: scope.revisionKey, value: revision },
          ...putItems,
          { key: scope.indexKey, value: indexValue },
        ]);
      } catch (error) {
        if (!isScopeCurrent(scope)) {
          await rollbackWrite();
          return;
        }
        const recordsPersisted =
          change.changed && (await areWorkflowRecordsPersisted(storageArea, putItems));
        if (!isScopeCurrent(scope)) {
          await rollbackWrite();
          return;
        }
        if (!recordsPersisted) {
          await rollbackWrite();
          throw error;
        }
        try {
          await storageArea.setItems([
            { key: scope.revisionKey, value: revision },
            { key: scope.indexKey, value: indexValue },
          ]);
        } catch {
          await rollbackWrite();
          if (!isScopeCurrent(scope)) {
            return;
          }
          throw error;
        }
      }
      if (!isScopeCurrent(scope)) {
        await rollbackWrite();
        return;
      }
      await finishWrite();
      return;
    }

    if (removeKeys.length > 0) {
      try {
        await removeWorkflowItems(storageArea, removeKeys);
      } catch (error) {
        await rollbackWrite();
        if (!isScopeCurrent(scope)) {
          return;
        }
        throw error;
      }
    }
    if (!isScopeCurrent(scope)) {
      await rollbackWrite();
      return;
    }
    try {
      for (const item of putItems) {
        if (!isScopeCurrent(scope)) {
          // eslint-disable-next-line no-await-in-loop -- rollback runs once before aborting the sequential write.
          await rollbackWrite();
          return;
        }
        // eslint-disable-next-line no-await-in-loop -- sequential fallback preserves record order without batch support.
        await storageArea.setItem(item.key, item.value);
      }
      if (!isScopeCurrent(scope)) {
        await rollbackWrite();
        return;
      }
      await storageArea.setItem(scope.revisionKey, revision);
      if (!isScopeCurrent(scope)) {
        await rollbackWrite();
        return;
      }
      await storageArea.setItem(scope.indexKey, indexValue);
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
    await finishWrite();
  });
};

export const saveAgentWorkflows = async (
  storageArea: AgentWorkflowsStorageArea,
  workflows: readonly AgentWorkflow[]
): Promise<void> => {
  const scope = captureWorkflowWriteScope();
  const nextWorkflows = normalizeAgentWorkflows(workflows);
  await writeWorkflowStore(
    storageArea,
    async () => {
      if (!isScopeCurrent(scope)) {
        return;
      }
      const previousWorkflows = await loadAgentWorkflows(storageArea);
      if (!isScopeCurrent(scope)) {
        return;
      }
      const nextIds = new Set(nextWorkflows.map(workflow => workflow.id));
      return {
        change: {
          changed: !areWorkflowListsEqual(previousWorkflows, nextWorkflows),
          put: nextWorkflows,
          removeIds: previousWorkflows.map(workflow => workflow.id).filter(id => !nextIds.has(id)),
          workflows: nextWorkflows,
        },
        metadata: nextWorkflows.map(workflow => toAgentWorkflowMetadata(workflow)),
      };
    },
    scope
  );
};

export const addAgentWorkflow = async (
  storageArea: AgentWorkflowsStorageArea,
  input: AgentWorkflowInput,
  scope: WorkflowWriteScope = captureWorkflowWriteScope()
): Promise<AgentWorkflow> => {
  const parsedInput = agentWorkflowInputSchema.parse(input);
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
  await writeWorkflowStore(
    storageArea,
    async () => {
      if (!isScopeCurrent(scope)) {
        return;
      }
      const metadata = await loadAgentWorkflowMetadata(storageArea);
      if (!isScopeCurrent(scope)) {
        return;
      }
      if (metadata.length >= MAX_WORKFLOW_COUNT) {
        throw new AgentWorkflowStoreFullError();
      }
      return {
        change: { changed: true, put: [workflow], removeIds: [] },
        metadata: [...metadata, toAgentWorkflowMetadata(workflow)],
      };
    },
    scope
  );
  return workflow;
};

export function updateAgentWorkflow(
  storageArea: AgentWorkflowsStorageArea,
  id: string,
  updates: Partial<AgentWorkflowInput>
): Promise<AgentWorkflow>;
// eslint-disable-next-line max-params -- The store, target id, updates, and captured write scope are separate inputs.
export function updateAgentWorkflow(
  storageArea: AgentWorkflowsStorageArea,
  id: string,
  updates: Partial<AgentWorkflowInput>,
  scope: WorkflowWriteScope
): Promise<AgentWorkflow | undefined>;
// eslint-disable-next-line max-params -- The store, target id, updates, and captured write scope are separate inputs.
export async function updateAgentWorkflow(
  storageArea: AgentWorkflowsStorageArea,
  id: string,
  updates: Partial<AgentWorkflowInput>,
  scope?: WorkflowWriteScope
): Promise<AgentWorkflow | undefined> {
  const explicitScope = scope !== undefined;
  const writeScope = scope ?? captureWorkflowWriteScope();
  // eslint-disable-next-line init-declarations -- assigned by the queued write planner when the scope is current.
  let validated: AgentWorkflow | undefined;
  await writeWorkflowStore(
    storageArea,
    async () => {
      if (!isScopeCurrent(writeScope)) {
        return;
      }
      const metadata = await loadAgentWorkflowMetadata(storageArea);
      if (!isScopeCurrent(writeScope)) {
        return;
      }
      const existing = await loadAgentWorkflowById(storageArea, id);
      if (!isScopeCurrent(writeScope)) {
        return;
      }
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

      const validatedWorkflow = toAgentWorkflow(agentWorkflowSchema.parse(updated));
      if (!isScopeCurrent(writeScope)) {
        return;
      }
      validated = validatedWorkflow;
      const validatedMetadata = toAgentWorkflowMetadata(validated);
      const nextMetadata = metadata.some(item => item.id === id)
        ? metadata.map(item => (item.id === id ? validatedMetadata : item))
        : [...metadata, validatedMetadata];
      return {
        change: { changed: true, put: [validated], removeIds: [] },
        metadata: nextMetadata,
      };
    },
    writeScope
  );
  if (validated === undefined || !isScopeCurrent(writeScope)) {
    // The queued write was skipped because the account scope changed first.
    if (explicitScope) {
      return;
    }
    throw new Error('Workflow update aborted because the account scope changed.');
  }
  return validated;
}

export const deleteAgentWorkflow = async (
  storageArea: AgentWorkflowsStorageArea,
  id: string
): Promise<AgentWorkflow | undefined> => {
  const scope = captureWorkflowWriteScope();
  // eslint-disable-next-line init-declarations -- assigned by the queued write planner when the scope is current.
  let deleted: AgentWorkflow | undefined;
  await writeWorkflowStore(
    storageArea,
    async () => {
      if (!isScopeCurrent(scope)) {
        return;
      }
      const metadata = await loadAgentWorkflowMetadata(storageArea);
      if (!isScopeCurrent(scope)) {
        return;
      }
      const existing = await loadAgentWorkflowById(storageArea, id);
      if (!isScopeCurrent(scope)) {
        return;
      }
      if (existing === undefined) {
        return;
      }
      deleted = existing;
      return {
        change: { changed: true, put: [], removeIds: [id] },
        metadata: metadata.filter(item => item.id !== id),
      };
    },
    scope
  );
  return isScopeCurrent(scope) ? deleted : undefined;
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
