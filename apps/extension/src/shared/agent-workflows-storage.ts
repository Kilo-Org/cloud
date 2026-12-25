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
    if (!parsed.success) {
      return undefined;
    }
    metadata.push(toAgentWorkflowMetadata(parsed.data));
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
      watchedItemKeys: new Map(),
      watchable: false,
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
    let workflows: AgentWorkflow[];
    let metadata: AgentWorkflowMetadata[];
    if (manifest !== undefined) {
      const itemKeys = manifest.metadata.map(meta => workflowItemStoreKey(subject, meta.id));
      for (const itemKey of itemKeys) {
        watchItemKey(storageArea, entry, itemKey);
      }
      const itemRaws = await Promise.all(itemKeys.map(itemKey => storageArea.getItem(itemKey)));
      if (accountScopeGeneration() !== accountGeneration) {
        return [];
      }
      workflows = [];
      for (const [index, itemRaw] of itemRaws.entries()) {
        const expected = manifest.metadata[index];
        const workflow = parseWorkflowRecord(itemRaw);
        if (expected !== undefined && workflow !== undefined && workflow.id === expected.id) {
          workflows.push(workflow);
        }
      }
      metadata = manifest.metadata;
    } else if (Array.isArray(raw)) {
      workflows = normalizeAgentWorkflows(raw);
      metadata = workflows.map(workflow => toAgentWorkflowMetadata(workflow));
    } else {
      workflows = [];
      metadata = [];
    }

    if (isEntryCurrent(storageArea, entry, generation)) {
      entry.workflows = { raw, value: workflows };
      entry.metadata = {
        raw,
        source: manifest !== undefined ? 'manifest' : 'legacy',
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
  let metadata: AgentWorkflowMetadata[];
  let source: 'manifest' | 'legacy';
  if (manifest !== undefined) {
    metadata = manifest.metadata;
    source = 'manifest';
  } else if (Array.isArray(raw)) {
    metadata = normalizeAgentWorkflows(raw).map(workflow => toAgentWorkflowMetadata(workflow));
    source = 'legacy';
  } else {
    metadata = [];
    source = 'legacy';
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

const persistWorkflowRecord = async (
  storageArea: AgentWorkflowsStorageArea,
  scope: WorkflowWriteScope,
  record: AgentWorkflow,
  metadata: AgentWorkflowMetadata[]
): Promise<void> => {
  if (!isScopeCurrent(scope)) {
    return;
  }
  const itemKey = workflowItemStoreKey(scope.subject, record.id);
  const manifest = buildManifest(metadata);
  if (storageArea.setItems !== undefined) {
    await storageArea.setItems([
      { key: itemKey, value: record },
      { key: scope.workflowsKey, value: manifest },
    ]);
    return;
  }
  await storageArea.setItem(itemKey, record);
  if (!isScopeCurrent(scope)) {
    return;
  }
  await storageArea.setItem(scope.workflowsKey, manifest);
};

const persistWorkflowCollection = async (
  storageArea: AgentWorkflowsStorageArea,
  scope: WorkflowWriteScope,
  workflows: AgentWorkflow[]
): Promise<void> => {
  if (!isScopeCurrent(scope)) {
    return;
  }
  const itemWrites = workflows.map(workflow => ({
    key: workflowItemStoreKey(scope.subject, workflow.id),
    value: workflow,
  }));
  const manifest = buildManifest(workflows.map(workflow => toAgentWorkflowMetadata(workflow)));
  if (storageArea.setItems !== undefined) {
    await storageArea.setItems([...itemWrites, { key: scope.workflowsKey, value: manifest }]);
    return;
  }
  for (const item of itemWrites) {
    if (!isScopeCurrent(scope)) {
      return;
    }
    // eslint-disable-next-line no-await-in-loop -- Items must be persisted before the manifest becomes visible.
    await storageArea.setItem(item.key, item.value);
  }
  if (!isScopeCurrent(scope)) {
    return;
  }
  await storageArea.setItem(scope.workflowsKey, manifest);
};

const removeWorkflowRecord = async (
  storageArea: AgentWorkflowsStorageArea,
  scope: WorkflowWriteScope,
  id: string,
  metadata: AgentWorkflowMetadata[]
): Promise<void> => {
  if (!isScopeCurrent(scope)) {
    return;
  }
  await storageArea.removeItem(workflowItemStoreKey(scope.subject, id));
  if (!isScopeCurrent(scope)) {
    return;
  }
  await storageArea.setItem(scope.workflowsKey, buildManifest(metadata));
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
      const previousIds =
        previousState.kind === 'partitioned'
          ? previousState.metadata.map(metadata => metadata.id)
          : previousState.kind === 'legacy'
            ? previousState.workflows.map(workflow => workflow.id)
            : [];
      const nextIds = new Set(normalized.map(workflow => workflow.id));
      for (const previousId of previousIds) {
        if (!nextIds.has(previousId) && isScopeCurrent(scope)) {
          // eslint-disable-next-line no-await-in-loop -- Scope is checked before each sequential removal.
          await storageArea.removeItem(workflowItemStoreKey(scope.subject, previousId));
        }
      }
      if (!isScopeCurrent(scope)) {
        return;
      }
      await persistWorkflowCollection(storageArea, scope, normalized);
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
  await persistWorkflowCollection(storageArea, scope, replaced);
  return validated;
};

export const addAgentWorkflow = async (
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
      const currentCount =
        state.kind === 'partitioned'
          ? state.metadata.length
          : state.kind === 'legacy'
            ? state.workflows.length
            : 0;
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
        await persistWorkflowCollection(storageArea, scope, [...state.workflows, workflow]);
      } else {
        const metadata =
          state.kind === 'partitioned'
            ? [...state.metadata, toAgentWorkflowMetadata(workflow)]
            : [toAgentWorkflowMetadata(workflow)];
        await persistWorkflowRecord(storageArea, scope, workflow, metadata);
      }
      return workflow;
    } finally {
      invalidateCachedEntry(storageArea);
    }
  });
};

// eslint-disable-next-line max-params -- The store, target id, updates, and captured write scope are separate inputs.
export const updateAgentWorkflow = async (
  storageArea: AgentWorkflowsStorageArea,
  id: string,
  updates: Partial<AgentWorkflowInput>,
  scope: WorkflowWriteScope = captureWorkflowWriteScope()
): Promise<AgentWorkflow> => {
  return enqueueWrite(storageArea, async () => {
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
          await persistWorkflowRecord(storageArea, scope, validated, metadata);
          return validated;
        }
        if (Array.isArray(manifestRaw)) {
          return updateLegacyCollection(storageArea, scope, manifestRaw, id, updates);
        }
        const validated = buildUpdatedWorkflow(itemWorkflow, updates);
        await persistWorkflowRecord(storageArea, scope, validated, [
          toAgentWorkflowMetadata(validated),
        ]);
        return validated;
      }

      const raw = await storageArea.getItem(workflowsKey);
      if (accountScopeGeneration() !== accountGeneration || !Array.isArray(raw)) {
        throw new Error('Workflow not found.');
      }
      return updateLegacyCollection(storageArea, scope, raw, id, updates);
    } finally {
      invalidateCachedEntry(storageArea);
    }
  });
};

export const deleteAgentWorkflow = async (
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
        return undefined;
      }
      const itemWorkflow = parseWorkflowRecord(itemRaw);
      if (itemWorkflow !== undefined && itemWorkflow.id === id) {
        const manifestRaw = await storageArea.getItem(workflowsKey);
        if (accountScopeGeneration() !== accountGeneration) {
          return undefined;
        }
        const manifest = parseManifest(manifestRaw);
        if (manifest !== undefined) {
          const metadata = manifest.metadata.filter(entry => entry.id !== id);
          await removeWorkflowRecord(storageArea, scope, id, metadata);
          return itemWorkflow;
        }
        if (Array.isArray(manifestRaw)) {
          const workflows = normalizeAgentWorkflows(manifestRaw);
          const deleted = workflows.find(workflow => workflow.id === id) ?? itemWorkflow;
          if (isScopeCurrent(scope)) {
            await storageArea.removeItem(workflowItemStoreKey(scope.subject, id));
          }
          await persistWorkflowCollection(
            storageArea,
            scope,
            workflows.filter(workflow => workflow.id !== id)
          );
          return deleted;
        }
        await removeWorkflowRecord(storageArea, scope, id, []);
        return itemWorkflow;
      }

      const raw = await storageArea.getItem(workflowsKey);
      if (accountScopeGeneration() !== accountGeneration || !Array.isArray(raw)) {
        return undefined;
      }
      const workflows = normalizeAgentWorkflows(raw);
      const deleted = workflows.find(workflow => workflow.id === id);
      if (deleted === undefined) {
        return undefined;
      }
      await persistWorkflowCollection(
        storageArea,
        scope,
        workflows.filter(workflow => workflow.id !== id)
      );
      return deleted;
    } finally {
      invalidateCachedEntry(storageArea);
    }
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
