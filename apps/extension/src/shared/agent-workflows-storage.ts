/* eslint-disable max-lines -- Cache, storage, and index invariants stay together in one module. */
import type { z } from 'zod';
import {
  DEFAULT_WORKFLOW_SETTINGS,
  MAX_WORKFLOW_COUNT,
  WORKFLOW_STORAGE_MANIFEST_VERSION,
  agentWorkflowInputSchema,
  agentWorkflowMetadataSchema,
  agentWorkflowSchema,
  pendingAgentWorkflowDraftSchema,
  storedAgentWorkflowsSchema,
  storedWorkflowIdentitySchema,
  storedWorkflowManifestSchema,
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

interface StoredWorkflowManifest {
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
    if (parsed.success) {
      metadata.push(toAgentWorkflowMetadata(parsed.data));
    }
  }
  return metadata;
};

const parseManifest = (value: unknown): StoredWorkflowManifest | undefined => {
  const envelope = storedWorkflowManifestSchema.safeParse(value);
  if (!envelope.success) {
    return undefined;
  }

  const metadata = parseMetadataEntries(envelope.data.metadata);
  if (metadata === undefined) {
    return undefined;
  }

  return { metadata, revision: envelope.data.revision };
};

const parseWorkflowRecord = (value: unknown): AgentWorkflow | undefined => {
  const parsed = agentWorkflowSchema.safeParse(value);
  return parsed.success ? toAgentWorkflow(parsed.data) : undefined;
};

interface WorkflowCacheEntry {
  generation: number;
  accountGeneration: number;
  expiresAt: number;
  watchable: boolean;
  unwatch: (() => void) | undefined;
  watchedItemKeys: Map<string, () => void>;
  workflows: { raw: unknown; value: AgentWorkflow[] } | undefined;
  metadata:
    | {
        raw: unknown;
        source: 'manifest' | 'legacy';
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

const releaseEntryWatches = (entry: WorkflowCacheEntry): void => {
  entry.unwatch?.();
  entry.unwatch = undefined;
  for (const unwatch of entry.watchedItemKeys.values()) {
    unwatch();
  }
  entry.watchedItemKeys.clear();
  entry.watchable = false;
};

const evictOldestEntry = (): void => {
  const oldest = cacheEntries.keys().next();
  if (oldest.done === true) {
    return;
  }
  const entry = cacheEntries.get(oldest.value);
  cacheEntries.delete(oldest.value);
  if (entry !== undefined) {
    releaseEntryWatches(entry);
  }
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
  const onExternalChange = (): void => {
    if (accountScopeGeneration() !== watchedGeneration) {
      return;
    }
    invalidateEntry(entry);
  };

  try {
    entry.unwatch = storageArea.watch(workflowsKey, onExternalChange);
    entry.watchable = true;
  } catch {
    entry.watchable = false;
    entry.unwatch = undefined;
  }
};

const watchItemKey = (
  storageArea: AgentWorkflowsStorageArea,
  entry: WorkflowCacheEntry,
  itemKey: `local:${string}`
): void => {
  if (!entry.watchable || storageArea.watch === undefined) {
    return;
  }
  if (entry.watchedItemKeys.has(itemKey)) {
    return;
  }

  const watchedGeneration = accountScopeGeneration();
  const onExternalChange = (): void => {
    if (accountScopeGeneration() !== watchedGeneration) {
      return;
    }
    invalidateEntry(entry);
  };
  try {
    entry.watchedItemKeys.set(itemKey, storageArea.watch(itemKey, onExternalChange));
    if (entry.watchedItemKeys.size > MAX_WORKFLOW_COUNT) {
      const oldestKey = entry.watchedItemKeys.keys().next().value;
      if (oldestKey !== undefined) {
        entry.watchedItemKeys.get(oldestKey)?.();
        entry.watchedItemKeys.delete(oldestKey);
      }
    }
  } catch {
    entry.watchedItemKeys.delete(itemKey);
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
  releaseEntryWatches(entry);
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
      watchedItemKeys: new Map(),
      workflows: undefined,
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

type WorkflowStoreState =
  | { kind: 'partitioned'; metadata: AgentWorkflowMetadata[] }
  | { kind: 'legacy'; workflows: AgentWorkflow[] }
  | { kind: 'empty' };

const parseStoreState = (raw: unknown): WorkflowStoreState => {
  const manifest = parseManifest(raw);
  if (manifest !== undefined) {
    return { kind: 'partitioned', metadata: manifest.metadata };
  }
  if (Array.isArray(raw)) {
    return { kind: 'legacy', workflows: normalizeAgentWorkflows(raw) };
  }
  return { kind: 'empty' };
};

const storedWorkflowIds = (state: WorkflowStoreState): string[] => {
  if (state.kind === 'partitioned') {
    return state.metadata.map(metadata => metadata.id);
  }
  if (state.kind === 'legacy') {
    return state.workflows.map(workflow => workflow.id);
  }
  return [];
};

const storedWorkflowCount = (state: WorkflowStoreState): number => {
  if (state.kind === 'partitioned') {
    return state.metadata.length;
  }
  if (state.kind === 'legacy') {
    return state.workflows.length;
  }
  return 0;
};

export const loadAgentWorkflows = (
  storageArea: AgentWorkflowsStorageArea
): Promise<AgentWorkflow[]> => {
  const entry = getCacheEntry(storageArea);
  return (async (): Promise<AgentWorkflow[]> => {
    const fresh = entry.expiresAt > Date.now();
    if (entry.watchable && fresh && entry.workflows !== undefined) {
      return entry.workflows.value;
    }

    const workflowsKey = scopedStoreKey(AGENT_WORKFLOWS_STORAGE_KEY);
    const accountGeneration = accountScopeGeneration();
    const subject = accountScope();
    const { generation } = entry;
    const raw = await storageArea.getItem(workflowsKey);
    if (accountScopeGeneration() !== accountGeneration) {
      return [];
    }
    if (fresh && entry.workflows !== undefined && entry.workflows.raw === raw) {
      return entry.workflows.value;
    }

    const manifest = parseManifest(raw);
    let workflows: AgentWorkflow[] = [];
    let metadata: AgentWorkflowMetadata[] = [];
    if (manifest !== undefined) {
      const { metadata: manifestMetadata } = manifest;
      const itemKeys = manifestMetadata.map(meta => workflowItemStoreKey(subject, meta.id));
      for (const itemKey of itemKeys) {
        watchItemKey(storageArea, entry, itemKey);
      }
      const itemRaws = await Promise.all(itemKeys.map(itemKey => storageArea.getItem(itemKey)));
      if (accountScopeGeneration() !== accountGeneration) {
        return [];
      }
      for (const [index, itemRaw] of itemRaws.entries()) {
        const expected = manifestMetadata[index];
        const workflow = parseWorkflowRecord(itemRaw);
        if (expected !== undefined && workflow !== undefined && workflow.id === expected.id) {
          workflows.push(workflow);
        }
      }
      metadata = manifestMetadata;
    } else if (Array.isArray(raw)) {
      workflows = normalizeAgentWorkflows(raw);
      metadata = workflows.map(workflow => toAgentWorkflowMetadata(workflow));
    }

    if (isEntryCurrent(storageArea, entry, generation)) {
      entry.workflows = { raw, value: workflows };
      entry.metadata = {
        raw,
        source: manifest === undefined ? 'legacy' : 'manifest',
        value: metadata,
      };
      entry.expiresAt = Date.now() + AGENT_WORKFLOWS_CACHE_TTL_MS;
    }

    return workflows;
  })();
};

export const loadAgentWorkflowMetadata = async (
  storageArea: AgentWorkflowsStorageArea
): Promise<AgentWorkflowMetadata[]> => {
  const entry = getCacheEntry(storageArea);
  const fresh = entry.expiresAt > Date.now();
  if (entry.watchable && fresh && entry.metadata !== undefined) {
    return entry.metadata.value;
  }

  const workflowsKey = scopedStoreKey(AGENT_WORKFLOWS_STORAGE_KEY);
  const accountGeneration = accountScopeGeneration();
  const { generation } = entry;
  const raw = await storageArea.getItem(workflowsKey);
  if (accountScopeGeneration() !== accountGeneration) {
    return [];
  }

  const manifest = parseManifest(raw);
  let metadata: AgentWorkflowMetadata[] = [];
  let source: 'manifest' | 'legacy' = 'legacy';
  if (manifest !== undefined) {
    ({ metadata } = manifest);
    source = 'manifest';
  } else if (Array.isArray(raw)) {
    metadata = normalizeAgentWorkflows(raw).map(workflow => toAgentWorkflowMetadata(workflow));
  }

  const value =
    fresh && entry.metadata !== undefined && entry.metadata.raw === raw
      ? entry.metadata.value
      : metadata;

  if (isEntryCurrent(storageArea, entry, generation)) {
    entry.metadata = { raw, source, value };
    entry.expiresAt = Date.now() + AGENT_WORKFLOWS_CACHE_TTL_MS;
  }

  return value;
};

export const loadAgentWorkflowById = async (
  storageArea: AgentWorkflowsStorageArea,
  id: string
): Promise<AgentWorkflow | undefined> => {
  const entry = getCacheEntry(storageArea);
  const fresh = entry.expiresAt > Date.now();
  if (entry.watchable && fresh && entry.workflows !== undefined) {
    return entry.workflows.value.find(workflow => workflow.id === id);
  }

  const accountGeneration = accountScopeGeneration();
  const subject = accountScope();
  const itemKey = workflowItemStoreKey(subject, id);
  watchItemKey(storageArea, entry, itemKey);
  const rawItem = await storageArea.getItem(itemKey);
  if (accountScopeGeneration() !== accountGeneration) {
    return undefined;
  }
  if (rawItem !== null && rawItem !== undefined) {
    const parsedItem = parseWorkflowRecord(rawItem);
    if (parsedItem !== undefined && parsedItem.id === id) {
      return parsedItem;
    }
  }

  // Legacy fallback: read the monolithic array only when the per-record key is absent.
  const workflowsKey = scopedStoreKey(AGENT_WORKFLOWS_STORAGE_KEY);
  const raw = await storageArea.getItem(workflowsKey);
  if (accountScopeGeneration() !== accountGeneration) {
    return undefined;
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

export interface WorkflowWriteScope {
  readonly generation: number;
  readonly subject: string | null;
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
  subject: accountScope(),
  workflowsKey: scopedStoreKey(AGENT_WORKFLOWS_STORAGE_KEY),
});

const isScopeCurrent = (scope: WorkflowWriteScope): boolean =>
  accountScopeGeneration() === scope.generation;

interface WrittenWorkflowManifest {
  metadata: AgentWorkflowMetadata[];
  revision: string;
  version: typeof WORKFLOW_STORAGE_MANIFEST_VERSION;
}

const buildManifest = (metadata: AgentWorkflowMetadata[]): WrittenWorkflowManifest => ({
  metadata,
  revision: crypto.randomUUID(),
  version: WORKFLOW_STORAGE_MANIFEST_VERSION,
});

const isRecord = (value: unknown): value is Record<string, unknown> =>
  // eslint-disable-next-line anti-slop/no-runtime-typeof -- Compares unparsed storage entries field-by-field without revalidating the whole list.
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isAbsentStoredValue = (value: unknown): boolean => value === undefined || value === null;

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
  if (isAbsentStoredValue(raw) || (Array.isArray(raw) && raw.length === 0)) {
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

const areMetadataEqual = (left: AgentWorkflowMetadata, right: AgentWorkflowMetadata): boolean =>
  left.approvedScriptHash === right.approvedScriptHash &&
  left.createdAt === right.createdAt &&
  left.description === right.description &&
  left.id === right.id &&
  left.name === right.name &&
  left.pathPrefix === right.pathPrefix &&
  left.scopeOrigin === right.scopeOrigin &&
  left.startUrl === right.startUrl &&
  left.updatedAt === right.updatedAt &&
  areWorkflowParamsEqual(left.params, right.params);

const areManifestMetadataEqual = (
  previousRaw: unknown,
  metadata: readonly AgentWorkflowMetadata[]
): boolean => {
  const previous = parseManifest(previousRaw);
  if (previous === undefined || previous.metadata.length !== metadata.length) {
    return false;
  }
  return previous.metadata.every((entry, index) => {
    const other = metadata[index];
    return other !== undefined && areMetadataEqual(entry, other);
  });
};

interface WorkflowStorageEntry {
  key: `local:${string}`;
  value: unknown;
  previous: unknown;
  changesState: boolean;
  isPersisted: (raw: unknown) => boolean;
}

interface WorkflowCollectionSnapshot {
  manifest: unknown;
  records: ReadonlyMap<string, unknown>;
}

const manifestStorageEntry = (
  key: `local:${string}`,
  manifest: WrittenWorkflowManifest,
  previous: unknown
): WorkflowStorageEntry => ({
  changesState: !areManifestMetadataEqual(previous, manifest.metadata),
  isPersisted: raw => {
    const parsed = parseManifest(raw);
    return parsed !== undefined && parsed.revision === manifest.revision;
  },
  key,
  previous,
  value: manifest,
});

const workflowRecordStorageEntry = (
  key: `local:${string}`,
  record: AgentWorkflow,
  previous: unknown
): WorkflowStorageEntry => ({
  changesState: !isStoredWorkflowEqual(previous, record),
  isPersisted: raw => isStoredWorkflowEqual(raw, record),
  key,
  previous,
  value: record,
});

const readPersistedEntries = (
  storageArea: AgentWorkflowsStorageArea,
  entries: readonly WorkflowStorageEntry[]
): Promise<boolean[]> =>
  Promise.all(
    entries.map(async entry => {
      try {
        return entry.isPersisted(await storageArea.getItem(entry.key));
      } catch {
        return false;
      }
    })
  );

const restoreWorkflowEntry = async (
  storageArea: AgentWorkflowsStorageArea,
  entry: WorkflowStorageEntry
): Promise<void> => {
  if (isAbsentStoredValue(entry.previous)) {
    await storageArea.removeItem(entry.key);
    return;
  }
  await storageArea.setItem(entry.key, entry.previous);
};

const restoreWorkflowEntries = async (
  storageArea: AgentWorkflowsStorageArea,
  entries: readonly WorkflowStorageEntry[]
): Promise<void> => {
  for (const entry of entries) {
    try {
      // eslint-disable-next-line no-await-in-loop -- Rollback restores item records before the manifest.
      await restoreWorkflowEntry(storageArea, entry);
    } catch {
      // Rollback is best-effort; the caller still receives the original write error.
    }
  }
};

const writeWorkflowEntries = async (
  storageArea: AgentWorkflowsStorageArea,
  scope: WorkflowWriteScope,
  entries: readonly WorkflowStorageEntry[]
): Promise<void> => {
  if (!isScopeCurrent(scope)) {
    return;
  }
  if (entries.length === 0) {
    return;
  }
  const changesState = entries.some(entry => entry.changesState);
  try {
    if (storageArea.setItems !== undefined && entries.length > 1) {
      await storageArea.setItems(entries.map(({ key, value }) => ({ key, value })));
      return;
    }
    for (const entry of entries) {
      // eslint-disable-next-line no-await-in-loop -- Item records must be persisted before the manifest becomes visible.
      await storageArea.setItem(entry.key, entry.value);
    }
  } catch (error) {
    if (!changesState) {
      await restoreWorkflowEntries(storageArea, entries);
      throw error;
    }
    const persisted = await readPersistedEntries(storageArea, entries);
    if (persisted.every(Boolean)) {
      return;
    }
    for (const [index, entry] of entries.entries()) {
      if (persisted[index] !== true) {
        try {
          // eslint-disable-next-line no-await-in-loop -- Recovery completes missing writes in order before re-verifying.
          await storageArea.setItem(entry.key, entry.value);
        } catch {
          // Verification below decides between success and rollback.
        }
      }
    }
    const verified = await readPersistedEntries(storageArea, entries);
    if (verified.every(Boolean)) {
      return;
    }
    await restoreWorkflowEntries(storageArea, entries);
    throw error;
  }
};

// eslint-disable-next-line max-params -- The store, write scope, record, metadata, and previous values are separate inputs.
const persistWorkflowRecord = async (
  storageArea: AgentWorkflowsStorageArea,
  scope: WorkflowWriteScope,
  record: AgentWorkflow,
  metadata: AgentWorkflowMetadata[],
  snapshot: { manifest: unknown; record: unknown }
): Promise<void> => {
  if (!isScopeCurrent(scope)) {
    return;
  }
  const itemKey = workflowItemStoreKey(scope.subject, record.id);
  const manifest = buildManifest(metadata);
  await writeWorkflowEntries(storageArea, scope, [
    workflowRecordStorageEntry(itemKey, record, snapshot.record),
    manifestStorageEntry(scope.workflowsKey, manifest, snapshot.manifest),
  ]);
};

// eslint-disable-next-line max-params -- The store, write scope, workflows, and previous snapshot are separate inputs.
const persistWorkflowCollection = async (
  storageArea: AgentWorkflowsStorageArea,
  scope: WorkflowWriteScope,
  workflows: AgentWorkflow[],
  snapshot: WorkflowCollectionSnapshot
): Promise<void> => {
  if (!isScopeCurrent(scope)) {
    return;
  }
  const manifest = buildManifest(workflows.map(workflow => toAgentWorkflowMetadata(workflow)));
  await writeWorkflowEntries(storageArea, scope, [
    ...workflows.map(workflow =>
      workflowRecordStorageEntry(
        workflowItemStoreKey(scope.subject, workflow.id),
        workflow,
        snapshot.records.get(workflow.id)
      )
    ),
    manifestStorageEntry(scope.workflowsKey, manifest, snapshot.manifest),
  ]);
};

const pruneWorkflowItemKeys = async (
  storageArea: AgentWorkflowsStorageArea,
  scope: WorkflowWriteScope,
  ids: Iterable<string>
): Promise<void> => {
  for (const id of ids) {
    // eslint-disable-next-line no-await-in-loop -- Cleanup removes stale item keys after the manifest is visible.
    await storageArea.removeItem(workflowItemStoreKey(scope.subject, id));
  }
};

// eslint-disable-next-line max-params -- The store, write scope, target id, next metadata, and previous manifest are separate inputs.
const removeWorkflowRecord = async (
  storageArea: AgentWorkflowsStorageArea,
  scope: WorkflowWriteScope,
  id: string,
  metadata: AgentWorkflowMetadata[],
  previousManifest: unknown
): Promise<void> => {
  if (!isScopeCurrent(scope)) {
    return;
  }
  const manifest = buildManifest(metadata);
  const manifestEntry = manifestStorageEntry(scope.workflowsKey, manifest, previousManifest);
  await writeWorkflowEntries(storageArea, scope, [manifestEntry]);
  const itemKey = workflowItemStoreKey(scope.subject, id);
  try {
    await storageArea.removeItem(itemKey);
  } catch (error) {
    try {
      const current = await storageArea.getItem(itemKey);
      if (isAbsentStoredValue(current)) {
        return;
      }
    } catch {
      // The item may still exist; restoring the manifest below returns the store to its prior state.
    }
    await restoreWorkflowEntries(storageArea, [manifestEntry]);
    throw error;
  }
};

export const saveAgentWorkflows = async (
  storageArea: AgentWorkflowsStorageArea,
  workflows: readonly AgentWorkflow[]
): Promise<void> => {
  const normalized = normalizeAgentWorkflows(workflows);
  const scope = captureWorkflowWriteScope();
  await enqueueWrite(storageArea, async () => {
    if (!isScopeCurrent(scope)) {
      return;
    }
    invalidateCachedEntry(storageArea);
    try {
      const previousRaw = await storageArea.getItem(scope.workflowsKey);
      if (!isScopeCurrent(scope)) {
        return;
      }
      const previousState = parseStoreState(previousRaw);
      const previousIds = storedWorkflowIds(previousState);
      const nextIds = new Set(normalized.map(workflow => workflow.id));
      const previousRecords = new Map<string, unknown>();
      if (previousState.kind === 'partitioned') {
        for (const metadata of previousState.metadata) {
          if (nextIds.has(metadata.id) && !previousRecords.has(metadata.id)) {
            // eslint-disable-next-line no-await-in-loop -- Snapshot reads must finish before the replacement write.
            const itemRaw = await storageArea.getItem(
              workflowItemStoreKey(scope.subject, metadata.id)
            );
            previousRecords.set(metadata.id, itemRaw);
          }
        }
        if (!isScopeCurrent(scope)) {
          return;
        }
      }
      await persistWorkflowCollection(storageArea, scope, normalized, {
        manifest: previousRaw,
        records: previousRecords,
      });
      if (isScopeCurrent(scope)) {
        await pruneWorkflowItemKeys(
          storageArea,
          scope,
          previousIds.filter(previousId => !nextIds.has(previousId))
        );
      }
    } finally {
      invalidateCachedEntry(storageArea);
    }
  });
};

const buildUpdatedWorkflow = (
  existing: AgentWorkflow,
  updates: Partial<AgentWorkflowInput>
): AgentWorkflow => {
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

  return toAgentWorkflow(agentWorkflowSchema.parse(updated));
};

// eslint-disable-next-line max-params -- The store, write scope, raw collection, target id, and updates are separate inputs.
const updateLegacyCollection = async (
  storageArea: AgentWorkflowsStorageArea,
  scope: WorkflowWriteScope,
  raw: unknown,
  id: string,
  updates: Partial<AgentWorkflowInput>
): Promise<AgentWorkflow> => {
  const workflows = normalizeAgentWorkflows(raw);
  const existing = workflows.find(workflow => workflow.id === id);
  if (existing === undefined) {
    throw new Error('Workflow not found.');
  }
  const validated = buildUpdatedWorkflow(existing, updates);
  const replaced = workflows.map(workflow => (workflow.id === id ? validated : workflow));
  await persistWorkflowCollection(storageArea, scope, replaced, {
    manifest: raw,
    records: new Map(),
  });
  return validated;
};

export const addAgentWorkflow = (
  storageArea: AgentWorkflowsStorageArea,
  input: AgentWorkflowInput,
  scope: WorkflowWriteScope = captureWorkflowWriteScope()
): Promise<AgentWorkflow> => {
  const parsedInput = agentWorkflowInputSchema.parse(input);
  return enqueueWrite(storageArea, async () => {
    const accountGeneration = accountScopeGeneration();
    const workflowsKey = scopedStoreKey(AGENT_WORKFLOWS_STORAGE_KEY);
    invalidateCachedEntry(storageArea);
    try {
      const raw = await storageArea.getItem(workflowsKey);
      const state =
        accountScopeGeneration() === accountGeneration
          ? parseStoreState(raw)
          : ({ kind: 'empty' } as const);
      const currentCount = storedWorkflowCount(state);
      if (currentCount >= MAX_WORKFLOW_COUNT) {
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
      if (state.kind === 'legacy') {
        await persistWorkflowCollection(storageArea, scope, [...state.workflows, workflow], {
          manifest: raw,
          records: new Map(),
        });
      } else {
        const metadata =
          state.kind === 'partitioned'
            ? [...state.metadata, toAgentWorkflowMetadata(workflow)]
            : [toAgentWorkflowMetadata(workflow)];
        await persistWorkflowRecord(storageArea, scope, workflow, metadata, {
          manifest: raw,
          record: undefined,
        });
      }
      return workflow;
    } finally {
      invalidateCachedEntry(storageArea);
    }
  });
};

// eslint-disable-next-line max-params -- The store, target id, updates, and captured write scope are separate inputs.
export const updateAgentWorkflow = (
  storageArea: AgentWorkflowsStorageArea,
  id: string,
  updates: Partial<AgentWorkflowInput>,
  scope: WorkflowWriteScope = captureWorkflowWriteScope()
): Promise<AgentWorkflow> =>
  enqueueWrite(storageArea, async () => {
    const accountGeneration = accountScopeGeneration();
    const readSubject = accountScope();
    const workflowsKey = scopedStoreKey(AGENT_WORKFLOWS_STORAGE_KEY);
    const itemKey = workflowItemStoreKey(readSubject, id);
    invalidateCachedEntry(storageArea);
    try {
      const itemRaw = await storageArea.getItem(itemKey);
      if (accountScopeGeneration() !== accountGeneration) {
        throw new Error('Workflow not found.');
      }
      const itemWorkflow = parseWorkflowRecord(itemRaw);
      if (itemWorkflow !== undefined && itemWorkflow.id === id) {
        const manifestRaw = await storageArea.getItem(workflowsKey);
        if (accountScopeGeneration() !== accountGeneration) {
          throw new Error('Workflow not found.');
        }
        const manifest = parseManifest(manifestRaw);
        if (manifest !== undefined) {
          const validated = buildUpdatedWorkflow(itemWorkflow, updates);
          const metadata = manifest.metadata.some(entry => entry.id === id)
            ? manifest.metadata.map(entry =>
                entry.id === id ? toAgentWorkflowMetadata(validated) : entry
              )
            : [...manifest.metadata, toAgentWorkflowMetadata(validated)];
          await persistWorkflowRecord(storageArea, scope, validated, metadata, {
            manifest: manifestRaw,
            record: itemRaw,
          });
          return validated;
        }
        if (Array.isArray(manifestRaw)) {
          return await updateLegacyCollection(storageArea, scope, manifestRaw, id, updates);
        }
        const validated = buildUpdatedWorkflow(itemWorkflow, updates);
        await persistWorkflowRecord(
          storageArea,
          scope,
          validated,
          [toAgentWorkflowMetadata(validated)],
          { manifest: manifestRaw, record: itemRaw }
        );
        return validated;
      }

      const raw = await storageArea.getItem(workflowsKey);
      if (accountScopeGeneration() !== accountGeneration) {
        throw new Error('Workflow not found.');
      }
      if (Array.isArray(raw)) {
        return await updateLegacyCollection(storageArea, scope, raw, id, updates);
      }
      const manifest = parseManifest(raw);
      if (manifest !== undefined && manifest.metadata.some(entry => entry.id === id)) {
        await removeWorkflowRecord(
          storageArea,
          scope,
          id,
          manifest.metadata.filter(entry => entry.id !== id),
          raw
        );
      }
      throw new Error('Workflow not found.');
    } finally {
      invalidateCachedEntry(storageArea);
    }
  });

export const deleteAgentWorkflow = (
  storageArea: AgentWorkflowsStorageArea,
  id: string
): Promise<AgentWorkflow | undefined> => {
  const scope = captureWorkflowWriteScope();
  return enqueueWrite(storageArea, async () => {
    const accountGeneration = accountScopeGeneration();
    const readSubject = accountScope();
    const workflowsKey = scopedStoreKey(AGENT_WORKFLOWS_STORAGE_KEY);
    const itemKey = workflowItemStoreKey(readSubject, id);
    invalidateCachedEntry(storageArea);
    try {
      const itemRaw = await storageArea.getItem(itemKey);
      if (accountScopeGeneration() !== accountGeneration) {
        return;
      }
      const itemWorkflow = parseWorkflowRecord(itemRaw);
      if (itemWorkflow !== undefined && itemWorkflow.id === id) {
        const manifestRaw = await storageArea.getItem(workflowsKey);
        if (accountScopeGeneration() !== accountGeneration) {
          return;
        }
        const manifest = parseManifest(manifestRaw);
        if (manifest !== undefined) {
          const metadata = manifest.metadata.filter(entry => entry.id !== id);
          await removeWorkflowRecord(storageArea, scope, id, metadata, manifestRaw);
          return itemWorkflow;
        }
        if (Array.isArray(manifestRaw)) {
          const workflows = normalizeAgentWorkflows(manifestRaw);
          const deleted = workflows.find(workflow => workflow.id === id) ?? itemWorkflow;
          await persistWorkflowCollection(
            storageArea,
            scope,
            workflows.filter(workflow => workflow.id !== id),
            { manifest: manifestRaw, records: new Map() }
          );
          if (isScopeCurrent(scope)) {
            await pruneWorkflowItemKeys(storageArea, scope, [id]);
          }
          return deleted;
        }
        await removeWorkflowRecord(storageArea, scope, id, [], manifestRaw);
        return itemWorkflow;
      }

      const raw = await storageArea.getItem(workflowsKey);
      if (accountScopeGeneration() !== accountGeneration) {
        return;
      }
      if (Array.isArray(raw)) {
        const workflows = normalizeAgentWorkflows(raw);
        const deleted = workflows.find(workflow => workflow.id === id);
        if (deleted === undefined) {
          return;
        }
        await persistWorkflowCollection(
          storageArea,
          scope,
          workflows.filter(workflow => workflow.id !== id),
          { manifest: raw, records: new Map() }
        );
        if (isScopeCurrent(scope)) {
          await pruneWorkflowItemKeys(storageArea, scope, [id]);
        }
        return deleted;
      }
      const manifest = parseManifest(raw);
      if (manifest !== undefined && manifest.metadata.some(entry => entry.id === id)) {
        await removeWorkflowRecord(
          storageArea,
          scope,
          id,
          manifest.metadata.filter(entry => entry.id !== id),
          raw
        );
      }
    } finally {
      invalidateCachedEntry(storageArea);
    }
    // eslint-disable-next-line unicorn/no-useless-undefined -- Missing workflows resolve to undefined.
    return undefined;
  });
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
