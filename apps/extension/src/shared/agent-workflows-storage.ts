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
import type {
  AgentWorkflow,
  AgentWorkflowInput,
  AgentWorkflowMetadata,
  AgentWorkflowSettings,
  PendingAgentWorkflowDraft,
} from './agent-workflows';
import { ACCOUNT_STORE_KEYS, accountScopeGeneration, scopedStoreKey } from './account-scope';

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

interface WorkflowStorageScope {
  readonly generation: number;
  readonly keys: {
    readonly workflows: AgentWorkflowsStorageKey;
    readonly index: AgentWorkflowsStorageKey;
    readonly revision: AgentWorkflowsStorageKey;
    readonly draft: AgentWorkflowsStorageKey;
    readonly settings: AgentWorkflowsStorageKey;
  };
}

function captureWorkflowStorageScope(): WorkflowStorageScope;
function captureWorkflowStorageScope(
  expectedGeneration: number | undefined
): WorkflowStorageScope | undefined;
function captureWorkflowStorageScope(
  expectedGeneration?: number
): WorkflowStorageScope | undefined {
  const generation = accountScopeGeneration();
  if (expectedGeneration !== undefined && expectedGeneration !== generation) {
    return undefined;
  }
  return {
    generation,
    keys: {
      workflows: scopedStoreKey(AGENT_WORKFLOWS_STORAGE_KEY),
      index: scopedStoreKey(AGENT_WORKFLOWS_INDEX_STORAGE_KEY),
      revision: scopedStoreKey(AGENT_WORKFLOWS_INDEX_REVISION_STORAGE_KEY),
      draft: scopedStoreKey(PENDING_WORKFLOW_SAVE_STORAGE_KEY),
      settings: scopedStoreKey(WORKFLOW_SETTINGS_STORAGE_KEY),
    },
  };
}

const isScopeCurrent = (generation: number): boolean => accountScopeGeneration() === generation;

const accountChangedError = (): Error => new Error('Account changed while saving workflow.');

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
  entry: WorkflowCacheEntry
): void => {
  if (storageArea.watch === undefined) {
    return;
  }

  const keys = captureWorkflowStorageScope().keys;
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
    };
    cacheEntries.set(storageArea, entry);
    if (cacheEntries.size > AGENT_WORKFLOWS_CACHE_MAX_SIZE) {
      evictOldestEntry();
    }
    subscribeToChanges(storageArea, entry);
  } else {
    if (entry.accountGeneration !== accountScopeGeneration()) {
      entry.unwatch?.();
      entry.unwatch = undefined;
      entry.watchable = false;
      clearEntryData(entry);
      entry.accountGeneration = accountScopeGeneration();
      subscribeToChanges(storageArea, entry);
    }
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

const loadWorkflowsWithEntry = async (
  storageArea: AgentWorkflowsStorageArea,
  entry: WorkflowCacheEntry,
  scope: WorkflowStorageScope
): Promise<AgentWorkflow[]> => {
  const fresh = entry.expiresAt > Date.now();
  if (entry.watchable && fresh && entry.workflows !== undefined) {
    return entry.workflows.value;
  }

  const { generation } = entry;
  const raw = await storageArea.getItem(scope.keys.workflows);
  if (!isScopeCurrent(scope.generation)) {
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

export const loadAgentWorkflows = (
  storageArea: AgentWorkflowsStorageArea
): Promise<AgentWorkflow[]> => {
  const scope = captureWorkflowStorageScope();
  const entry = getCacheEntry(storageArea);
  return loadWorkflowsWithEntry(storageArea, entry, scope);
};

export const loadAgentWorkflowMetadata = async (
  storageArea: AgentWorkflowsStorageArea
): Promise<AgentWorkflowMetadata[]> => {
  const scope = captureWorkflowStorageScope();
  const entry = getCacheEntry(storageArea);
  const fresh = entry.expiresAt > Date.now();
  if (entry.watchable && fresh && entry.metadata !== undefined) {
    return entry.metadata.value;
  }

  const { generation } = entry;
  const indexRaw = await storageArea.getItem(scope.keys.index);
  if (!isScopeCurrent(scope.generation)) {
    return [];
  }
  const indexed = parseMetadataIndex(indexRaw);
  if (indexed !== undefined) {
    let revisionMatches = false;
    try {
      revisionMatches = (await storageArea.getItem(scope.keys.revision)) === indexed.revision;
    } catch {
      revisionMatches = false;
    }
    if (!isScopeCurrent(scope.generation)) {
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
  const canonicalRaw = await storageArea.getItem(scope.keys.workflows);
  if (!isScopeCurrent(scope.generation)) {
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
  const scope = captureWorkflowStorageScope();
  const entry = getCacheEntry(storageArea);
  const fresh = entry.expiresAt > Date.now();
  if (entry.watchable && fresh && entry.workflows !== undefined) {
    return entry.workflows.value.find(workflow => workflow.id === id);
  }

  const raw = await storageArea.getItem(scope.keys.workflows);
  if (!isScopeCurrent(scope.generation)) {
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

const isCanonicalPersisted = async (
  storageArea: AgentWorkflowsStorageArea,
  workflows: readonly AgentWorkflow[],
  workflowsKey: AgentWorkflowsStorageKey
): Promise<boolean> => {
  try {
    const raw = await storageArea.getItem(workflowsKey);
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
  revision: string,
  scope: WorkflowStorageScope
): Promise<void> => {
  try {
    await storageArea.removeItem(scope.keys.index);
  } catch {
    await storageArea.setItem(scope.keys.revision, revision);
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

const writeWorkflowStore = (
  storageArea: AgentWorkflowsStorageArea,
  workflows: AgentWorkflow[],
  scope: WorkflowStorageScope,
  previousWorkflows?: readonly AgentWorkflow[]
): Promise<boolean> =>
  enqueueWrite(storageArea, async (): Promise<boolean> => {
    if (!isScopeCurrent(scope.generation)) {
      return false;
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
      (await isCanonicalPersisted(storageArea, workflows, scope.keys.workflows));

    await detachStaleIndex(storageArea, revision, scope);
    if (!isScopeCurrent(scope.generation)) {
      return false;
    }

    if (storageArea.setItems !== undefined) {
      try {
        await storageArea.setItems([
          { key: scope.keys.revision, value: revision },
          { key: scope.keys.workflows, value: workflows },
          { key: scope.keys.index, value: indexValue },
        ]);
      } catch (error) {
        if (await canonicalPersistedByThisWrite()) {
          // A partial batch persisted canonical storage; the derived index failure is non-fatal.
          cacheWrittenWorkflows(storageArea, { entry, generation, metadata, workflows });
          return isScopeCurrent(scope.generation);
        }

        // The derived index may be what exceeded quota.
        // Persist canonical and its revision marker without the index so the save still succeeds.
        if (!isScopeCurrent(scope.generation)) {
          return false;
        }
        try {
          await storageArea.setItems([
            { key: scope.keys.revision, value: revision },
            { key: scope.keys.workflows, value: workflows },
          ]);
        } catch {
          if (!(await canonicalPersistedByThisWrite())) {
            invalidateCachedEntry(storageArea);
            throw error;
          }
        }
        cacheWrittenWorkflows(storageArea, { entry, generation, metadata, workflows });
        return isScopeCurrent(scope.generation);
      }

      cacheWrittenWorkflows(storageArea, { entry, generation, indexValue, metadata, workflows });
      return isScopeCurrent(scope.generation);
    }

    // Without an atomic batch, canonical and the derived index cannot be kept consistent across contexts.
    // Write canonical only; detachStaleIndex above already removed or invalidated any older index.
    // Readers therefore fall back to canonical storage.
    if (!isScopeCurrent(scope.generation)) {
      return false;
    }
    try {
      await storageArea.setItem(scope.keys.workflows, workflows);
    } catch (error) {
      invalidateCachedEntry(storageArea);
      throw error;
    }

    cacheWrittenWorkflows(storageArea, { entry, generation, metadata, workflows });
    return isScopeCurrent(scope.generation);
  });

export const saveAgentWorkflows = async (
  storageArea: AgentWorkflowsStorageArea,
  workflows: readonly AgentWorkflow[],
  expectedGeneration?: number
): Promise<void> => {
  const scope = captureWorkflowStorageScope(expectedGeneration);
  if (scope === undefined) {
    throw accountChangedError();
  }
  const persisted = await writeWorkflowStore(
    storageArea,
    normalizeAgentWorkflows(workflows),
    scope
  );
  if (!persisted) {
    throw accountChangedError();
  }
};

export const addAgentWorkflow = async (
  storageArea: AgentWorkflowsStorageArea,
  input: AgentWorkflowInput,
  expectedGeneration?: number
): Promise<AgentWorkflow> => {
  const scope = captureWorkflowStorageScope(expectedGeneration);
  if (scope === undefined) {
    throw accountChangedError();
  }
  const parsedInput = agentWorkflowInputSchema.parse(input);
  const workflows = await loadAgentWorkflows(storageArea);
  if (!isScopeCurrent(scope.generation)) {
    throw accountChangedError();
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
  const persisted = await writeWorkflowStore(
    storageArea,
    [...workflows, workflow],
    scope,
    workflows
  );
  if (!persisted) {
    throw accountChangedError();
  }
  return workflow;
};

export const updateAgentWorkflow = async (
  storageArea: AgentWorkflowsStorageArea,
  id: string,
  updates: Partial<AgentWorkflowInput>,
  expectedGeneration?: number
): Promise<AgentWorkflow> => {
  const scope = captureWorkflowStorageScope(expectedGeneration);
  if (scope === undefined) {
    throw accountChangedError();
  }
  const workflows = await loadAgentWorkflows(storageArea);
  if (!isScopeCurrent(scope.generation)) {
    throw accountChangedError();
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
  const persisted = await writeWorkflowStore(storageArea, replaced, scope, workflows);
  if (!persisted) {
    throw accountChangedError();
  }
  return validated;
};

export const deleteAgentWorkflow = async (
  storageArea: AgentWorkflowsStorageArea,
  id: string,
  expectedGeneration?: number
): Promise<AgentWorkflow | undefined> => {
  const scope = captureWorkflowStorageScope(expectedGeneration);
  if (scope === undefined) {
    throw accountChangedError();
  }
  const workflows = await loadAgentWorkflows(storageArea);
  if (!isScopeCurrent(scope.generation)) {
    throw accountChangedError();
  }
  const deleted = workflows.find(workflow => workflow.id === id);
  if (deleted === undefined) {
    return undefined;
  }

  const persisted = await writeWorkflowStore(
    storageArea,
    workflows.filter(workflow => workflow.id !== id),
    scope,
    workflows
  );
  if (!persisted) {
    throw accountChangedError();
  }
  return deleted;
};

export const savePendingWorkflowDraft = async (
  storageArea: AgentWorkflowsStorageArea,
  draft: PendingAgentWorkflowDraft,
  expectedGeneration?: number
): Promise<void> => {
  const scope = captureWorkflowStorageScope(expectedGeneration);
  if (scope === undefined) {
    throw accountChangedError();
  }
  const parsed = toPendingDraft(pendingAgentWorkflowDraftSchema.parse(draft));
  await storageArea.setItem(scope.keys.draft, parsed);
  if (!isScopeCurrent(scope.generation)) {
    throw accountChangedError();
  }
};

export const loadPendingWorkflowDraft = async (
  storageArea: AgentWorkflowsStorageArea
): Promise<PendingAgentWorkflowDraft | undefined> => {
  const scope = captureWorkflowStorageScope();
  const value = await storageArea.getItem(scope.keys.draft);
  if (!isScopeCurrent(scope.generation)) {
    return undefined;
  }
  if (value === null || value === undefined) {
    return undefined;
  }

  const parsed = pendingAgentWorkflowDraftSchema.safeParse(value);
  if (!parsed.success) {
    if (!isScopeCurrent(scope.generation)) {
      return undefined;
    }
    await storageArea.removeItem(scope.keys.draft);
    return undefined;
  }

  return toPendingDraft(parsed.data);
};

export const clearPendingWorkflowDraft = async (
  storageArea: AgentWorkflowsStorageArea,
  expectedGeneration?: number
): Promise<void> => {
  const scope = captureWorkflowStorageScope(expectedGeneration);
  if (scope === undefined) {
    return;
  }
  await storageArea.removeItem(scope.keys.draft);
};

export const loadWorkflowSettings = async (
  storageArea: AgentWorkflowsStorageArea
): Promise<AgentWorkflowSettings> => {
  const scope = captureWorkflowStorageScope();
  const value = await storageArea.getItem(scope.keys.settings);
  if (!isScopeCurrent(scope.generation)) {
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
  settings: AgentWorkflowSettings,
  expectedGeneration?: number
): Promise<void> => {
  const scope = captureWorkflowStorageScope(expectedGeneration);
  if (scope === undefined) {
    throw accountChangedError();
  }
  const parsed = agentWorkflowSettingsSchema.parse(settings);
  await storageArea.setItem(scope.keys.settings, parsed);
  if (!isScopeCurrent(scope.generation)) {
    throw accountChangedError();
  }
};
