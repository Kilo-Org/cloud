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
  authorityRaw: unknown;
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
      // eslint-disable-next-line anti-slop/no-runtime-typeof -- getItems entries are unparsed storage results; the key is indexed only after proving it is a string.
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

const MAX_INDEX_VERIFY_ATTEMPTS = 3;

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

const workflowMatchesMetadata = (
  workflow: AgentWorkflow,
  metadata: AgentWorkflowMetadata
): boolean =>
  workflow.approvedScriptHash === metadata.approvedScriptHash &&
  workflow.createdAt === metadata.createdAt &&
  workflow.description === metadata.description &&
  workflow.id === metadata.id &&
  workflow.name === metadata.name &&
  workflow.pathPrefix === metadata.pathPrefix &&
  workflow.scopeOrigin === metadata.scopeOrigin &&
  workflow.startUrl === metadata.startUrl &&
  workflow.updatedAt === metadata.updatedAt &&
  areWorkflowParamsEqual(workflow.params, metadata.params);

type IndexRecord =
  | { status: 'absent' }
  | { status: 'invalid' }
  | { index: StoredWorkflowMetadataIndex; indexRaw: unknown; status: 'present' }
  | { status: 'scope-changed' };

const readIndexRecord = async (
  storageArea: AgentWorkflowsStorageArea,
  accountGeneration: number
): Promise<IndexRecord> => {
  const indexKey = scopedStoreKey(AGENT_WORKFLOWS_INDEX_STORAGE_KEY);
  const indexRaw = await storageArea.getItem(indexKey);
  if (accountScopeGeneration() !== accountGeneration) {
    return { status: 'scope-changed' };
  }
  if (indexRaw === null || indexRaw === undefined) {
    return { status: 'absent' };
  }
  const index = parseMetadataIndex(indexRaw);
  if (index === undefined) {
    return { status: 'invalid' };
  }
  return { index, indexRaw, status: 'present' };
};

interface VerifiedIndexFallback {
  index: StoredWorkflowMetadataIndex;
  indexRaw: unknown;
}

type VerifiedIndex =
  | { fallback?: VerifiedIndexFallback; status: 'invalid' }
  | { index: StoredWorkflowMetadataIndex; indexRaw: unknown; status: 'valid' }
  | { status: 'absent' }
  | { status: 'scope-changed' };

const readVerifiedIndex = async (
  storageArea: AgentWorkflowsStorageArea,
  accountGeneration: number
): Promise<VerifiedIndex> => {
  const revisionKey = scopedStoreKey(AGENT_WORKFLOWS_INDEX_REVISION_STORAGE_KEY);
  let fallback: VerifiedIndexFallback | null = null;
  for (let attempt = 0; attempt < MAX_INDEX_VERIFY_ATTEMPTS; attempt += 1) {
    // eslint-disable-next-line no-await-in-loop -- Retries verify the index against a concurrent writer's revision.
    const record = await readIndexRecord(storageArea, accountGeneration);
    if (record.status !== 'present') {
      return record;
    }
    // eslint-disable-next-line no-await-in-loop -- Retries verify the index against a concurrent writer's revision.
    const revisionRaw = await storageArea.getItem(revisionKey);
    if (accountScopeGeneration() !== accountGeneration) {
      return { status: 'scope-changed' };
    }
    if (revisionRaw === record.index.revision) {
      return { index: record.index, indexRaw: record.indexRaw, status: 'valid' };
    }
    fallback = { index: record.index, indexRaw: record.indexRaw };
  }
  return fallback === null ? { status: 'invalid' } : { fallback, status: 'invalid' };
};

type IndexedWorkflowLoad =
  | { fallback?: IndexedWorkflowSnapshot; status: 'invalid' }
  | { snapshot: IndexedWorkflowSnapshot; status: 'indexed' }
  | { status: 'absent' }
  | { status: 'scope-changed' };

const tryLoadIndexedWorkflows = async (
  storageArea: AgentWorkflowsStorageArea,
  subject: string | null,
  accountGeneration: number
): Promise<IndexedWorkflowLoad> => {
  const revisionKey = scopedStoreKey(AGENT_WORKFLOWS_INDEX_REVISION_STORAGE_KEY);
  let fallback: IndexedWorkflowSnapshot | null = null;
  for (let attempt = 0; attempt < MAX_INDEX_VERIFY_ATTEMPTS; attempt += 1) {
    // eslint-disable-next-line no-await-in-loop -- Retries fall back when the revision changes during an item read.
    const record = await readIndexRecord(storageArea, accountGeneration);
    if (record.status !== 'present') {
      return record;
    }
    const keys = record.index.metadata.map(metadata =>
      workflowItemStoreKey(subject, metadata.id)
    ) as AgentWorkflowsStorageKey[];
    // eslint-disable-next-line no-await-in-loop -- Retries re-read items when the revision changes during the read.
    const rawItems = await readStorageItems(storageArea, keys);
    if (accountScopeGeneration() !== accountGeneration) {
      return { status: 'scope-changed' };
    }
    // Read the revision after the items so a concurrently committed writer invalidates a torn snapshot.
    // eslint-disable-next-line no-await-in-loop -- Retries re-check the revision after the item read.
    const revisionRaw = await storageArea.getItem(revisionKey);
    if (accountScopeGeneration() !== accountGeneration) {
      return { status: 'scope-changed' };
    }
    const workflows: AgentWorkflow[] = [];
    let itemsValid = true;
    for (const [position, metadata] of record.index.metadata.entries()) {
      const key = keys[position];
      const workflow =
        key === undefined ? undefined : parseStoredWorkflowById(rawItems.get(key), metadata.id);
      if (workflow === undefined) {
        itemsValid = false;
        break;
      }
      workflows.push(workflow);
    }
    if (revisionRaw === record.index.revision) {
      return itemsValid
        ? {
            snapshot: { index: record.index, indexRaw: record.indexRaw, workflows },
            status: 'indexed',
          }
        : { status: 'invalid' };
    }
    if (
      itemsValid &&
      record.index.metadata.every((metadata, position) => {
        const workflow = workflows[position];
        return workflow !== undefined && workflowMatchesMetadata(workflow, metadata);
      })
    ) {
      fallback = { index: record.index, indexRaw: record.indexRaw, workflows };
    }
  }
  return fallback === null ? { status: 'invalid' } : { fallback, status: 'invalid' };
};

interface WorkflowLoadOutcome {
  authoritative: boolean;
  legacy: boolean;
  workflows: AgentWorkflow[];
}

const loadWorkflowsWithEntry = async (
  storageArea: AgentWorkflowsStorageArea,
  entry: WorkflowCacheEntry
): Promise<WorkflowLoadOutcome> => {
  const fresh = entry.expiresAt > Date.now();
  if (entry.watchable && fresh && entry.workflows !== undefined) {
    return {
      authoritative: true,
      legacy: entry.legacySourceKey !== undefined,
      workflows: entry.workflows.value,
    };
  }

  const workflowsKey = scopedStoreKey(AGENT_WORKFLOWS_STORAGE_KEY);
  const subject = accountScope();
  const accountGeneration = accountScopeGeneration();
  const { generation } = entry;

  const indexed = await tryLoadIndexedWorkflows(storageArea, subject, accountGeneration);
  if (indexed.status === 'indexed') {
    if (isEntryCurrent(storageArea, entry, generation)) {
      entry.workflows = {
        raw: indexed.snapshot.indexRaw,
        source: 'index',
        value: indexed.snapshot.workflows,
      };
      entry.workflowsById = undefined;
      entry.metadata = {
        raw: indexed.snapshot.indexRaw,
        source: 'index',
        value: indexed.snapshot.index.metadata,
      };
      entry.legacySourceKey = undefined;
      entry.expiresAt = Date.now() + AGENT_WORKFLOWS_CACHE_TTL_MS;
    }
    return { authoritative: true, legacy: false, workflows: indexed.snapshot.workflows };
  }
  if (indexed.status === 'scope-changed' || accountScopeGeneration() !== accountGeneration) {
    return { authoritative: false, legacy: false, workflows: [] };
  }

  // Missing, malformed, or stale index: transparently fall back to the legacy collection store.
  const raw = await storageArea.getItem(workflowsKey);
  if (accountScopeGeneration() !== accountGeneration) {
    return { authoritative: false, legacy: false, workflows: [] };
  }
  const hasLegacy = raw !== null && raw !== undefined;
  if (indexed.status === 'invalid' && !hasLegacy) {
    // Never cache an empty fallback over an index that exists but could not be verified.
    return {
      authoritative: false,
      legacy: false,
      workflows: indexed.fallback?.workflows ?? entry.workflows?.value ?? [],
    };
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
    entry.legacySourceKey = hasLegacy ? workflowsKey : undefined;
    entry.expiresAt = Date.now() + AGENT_WORKFLOWS_CACHE_TTL_MS;
  }

  return { authoritative: true, legacy: hasLegacy, workflows: value };
};

const loadWorkflowsForMutation = async (
  storageArea: AgentWorkflowsStorageArea
): Promise<AgentWorkflow[]> => {
  const entry = getCacheEntry(storageArea);
  const outcome = await loadWorkflowsWithEntry(storageArea, entry);
  if (!outcome.authoritative) {
    throw new Error('Agent workflow storage could not be read.');
  }
  return outcome.workflows;
};

export const loadAgentWorkflows = async (
  storageArea: AgentWorkflowsStorageArea
): Promise<AgentWorkflow[]> => {
  const entry = getCacheEntry(storageArea);
  const outcome = await loadWorkflowsWithEntry(storageArea, entry);
  return outcome.workflows;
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
  const authority = await readVerifiedIndex(storageArea, accountGeneration);
  if (authority.status === 'scope-changed') {
    return [];
  }
  if (authority.status === 'valid') {
    const value =
      fresh &&
      entry.metadata !== undefined &&
      entry.metadata.source === 'index' &&
      entry.metadata.raw === authority.indexRaw
        ? entry.metadata.value
        : authority.index.metadata;

    if (isEntryCurrent(storageArea, entry, generation)) {
      entry.metadata = { raw: authority.indexRaw, source: 'index', value };
      entry.expiresAt = Date.now() + AGENT_WORKFLOWS_CACHE_TTL_MS;
    }
    return value;
  }

  // Missing, malformed, or stale index: transparently fall back to the legacy collection store.
  const canonicalRaw = await storageArea.getItem(workflowsKey);
  if (accountScopeGeneration() !== accountGeneration) {
    return [];
  }
  const hasLegacy = canonicalRaw !== null && canonicalRaw !== undefined;
  if (authority.status === 'invalid' && !hasLegacy) {
    // Never cache an empty fallback over an index that exists but could not be verified.
    return authority.fallback?.index.metadata ?? entry.metadata?.value ?? [];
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
    entry.legacySourceKey = hasLegacy ? workflowsKey : undefined;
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

// eslint-disable-next-line max-params -- Comparing the cached item, source, and index authority keeps stale entries from hitting.
const lookupCachedWorkflowById = (
  values: Map<string, CachedWorkflowById>,
  id: string,
  raw: unknown,
  source: CachedWorkflowById['source'],
  authorityRaw?: unknown
): WorkflowByIdLookup => {
  const cached = values.get(id);
  if (
    cached === undefined ||
    cached.source !== source ||
    cached.raw !== raw ||
    cached.authorityRaw !== authorityRaw
  ) {
    return { hit: false, value: undefined };
  }
  // Refresh LRU position on every hit.
  values.delete(id);
  values.set(id, cached);
  return { hit: true, value: cached.value };
};

// eslint-disable-next-line max-params -- The cache entry, requested id, raw record, source, value, and index authority are separate inputs.
const cacheWorkflowById = (
  entry: WorkflowCacheEntry,
  id: string,
  raw: unknown,
  source: CachedWorkflowById['source'],
  value: AgentWorkflow | undefined,
  authorityRaw?: unknown
): void => {
  const values = entry.workflowsById?.values ?? new Map<string, CachedWorkflowById>();
  values.delete(id);
  values.set(id, { authorityRaw, raw, source, value });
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

// eslint-disable-next-line max-params -- Entry, requested id, raw record, source, and index authority are separate cache inputs.
const lookupCachedEntry = (
  entry: WorkflowCacheEntry,
  id: string,
  raw: unknown,
  source: CachedWorkflowById['source'],
  authorityRaw?: unknown
): WorkflowByIdLookup =>
  entry.workflowsById === undefined
    ? { hit: false, value: undefined }
    : lookupCachedWorkflowById(entry.workflowsById.values, id, raw, source, authorityRaw);

// eslint-disable-next-line max-params -- The store, legacy key, requested id, cache entry, and read scope are separate inputs.
const loadLegacyWorkflowById = async (
  storageArea: AgentWorkflowsStorageArea,
  workflowsKey: AgentWorkflowsStorageKey,
  id: string,
  entry: WorkflowCacheEntry,
  generation: number,
  accountGeneration: number,
  fresh: boolean
): Promise<AgentWorkflow | undefined> => {
  const legacyRaw = await storageArea.getItem(workflowsKey);
  if (accountScopeGeneration() !== accountGeneration) {
    return undefined;
  }
  if (fresh) {
    const cached = lookupCachedEntry(entry, id, legacyRaw, 'canonical');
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

export const loadAgentWorkflowById = async (
  storageArea: AgentWorkflowsStorageArea,
  id: string
): Promise<AgentWorkflow | undefined> => {
  const entry = getCacheEntry(storageArea);
  const fresh = entry.expiresAt > Date.now();
  const workflowsKey = scopedStoreKey(AGENT_WORKFLOWS_STORAGE_KEY);
  const revisionKey = scopedStoreKey(AGENT_WORKFLOWS_INDEX_REVISION_STORAGE_KEY);
  const subject = accountScope();
  const accountGeneration = accountScopeGeneration();
  const { generation } = entry;
  const itemKey = workflowItemStoreKey(subject, id) as AgentWorkflowsStorageKey;

  // eslint-disable-next-line max-params -- Workflow, raw record, source, and index authority are separate cache inputs.
  const remember = (
    workflow: AgentWorkflow | undefined,
    raw: unknown,
    source: CachedWorkflowById['source'],
    authorityRaw?: unknown
  ): AgentWorkflow | undefined => {
    if (isEntryCurrent(storageArea, entry, generation)) {
      cacheWorkflowById(entry, id, raw, source, workflow, authorityRaw);
      entry.expiresAt = Date.now() + AGENT_WORKFLOWS_CACHE_TTL_MS;
    }
    return workflow;
  };

  if (entry.watchable && fresh) {
    if (entry.workflowsById !== undefined) {
      const cached = touchCachedWorkflowById(entry.workflowsById.values, id);
      if (cached.hit) {
        return cached.value;
      }
    }
    if (entry.workflows !== undefined) {
      const workflow = entry.workflows.value.find(item => item.id === id);
      if (entry.workflows.source === 'index') {
        return remember(workflow, entry.workflows.raw, 'item', entry.workflows.raw);
      }
      return remember(workflow, entry.workflows.raw, 'canonical');
    }
    if (entry.metadata !== undefined && entry.metadata.source === 'index') {
      if (!entry.metadata.value.some(metadata => metadata.id === id)) {
        return remember(undefined, undefined, 'item', entry.metadata.raw);
      }
      const itemRaw = await storageArea.getItem(itemKey);
      if (accountScopeGeneration() !== accountGeneration) {
        return undefined;
      }
      if (fresh) {
        const cached = lookupCachedEntry(entry, id, itemRaw, 'item', entry.metadata.raw);
        if (cached.hit) {
          return cached.value;
        }
      }
      const itemWorkflow =
        itemRaw === null || itemRaw === undefined
          ? undefined
          : parseStoredWorkflowById(itemRaw, id);
      if (itemWorkflow !== undefined) {
        return remember(itemWorkflow, itemRaw, 'item', entry.metadata.raw);
      }
      // The index still lists this id; allow a legacy copy to fill a missing item record.
      return loadLegacyWorkflowById(
        storageArea,
        workflowsKey,
        id,
        entry,
        generation,
        accountGeneration,
        fresh
      );
    }
  }

  for (let attempt = 0; attempt < MAX_INDEX_VERIFY_ATTEMPTS; attempt += 1) {
    // eslint-disable-next-line no-await-in-loop -- Retries verify index membership while a writer updates the index.
    const record = await readIndexRecord(storageArea, accountGeneration);
    if (record.status === 'scope-changed') {
      return undefined;
    }
    if (record.status === 'absent') {
      // No index: the legacy collection blob is authoritative when present.
      // eslint-disable-next-line no-await-in-loop -- Legacy read decides the unmigrated fallback authority.
      const legacyRaw = await storageArea.getItem(workflowsKey);
      if (accountScopeGeneration() !== accountGeneration) {
        return undefined;
      }
      if (legacyRaw !== null && legacyRaw !== undefined) {
        const cached = fresh ? lookupCachedEntry(entry, id, legacyRaw, 'canonical') : undefined;
        if (cached?.hit === true) {
          return cached.value;
        }
        const legacyWorkflow = parseWorkflowById(legacyRaw, id);
        return remember(legacyWorkflow, legacyRaw, 'canonical');
      }
      // No index and no legacy blob: allow a per-record item to serve stores without a blob.
      // eslint-disable-next-line no-await-in-loop -- Item read is the last chance before returning missing.
      const itemRaw = await storageArea.getItem(itemKey);
      if (accountScopeGeneration() !== accountGeneration) {
        return undefined;
      }
      if (itemRaw === null || itemRaw === undefined) {
        return undefined;
      }
      if (fresh) {
        const cached = lookupCachedEntry(entry, id, itemRaw, 'item');
        if (cached.hit) {
          return cached.value;
        }
      }
      const itemWorkflow = parseStoredWorkflowById(itemRaw, id);
      if (itemWorkflow === undefined) {
        return undefined;
      }
      return remember(itemWorkflow, itemRaw, 'item');
    }
    if (record.status === 'invalid') {
      return loadLegacyWorkflowById(
        storageArea,
        workflowsKey,
        id,
        entry,
        generation,
        accountGeneration,
        fresh
      );
    }

    const listed = record.index.metadata.some(metadata => metadata.id === id);
    // eslint-disable-next-line no-await-in-loop -- The revision check that follows validates this item read.
    const itemRaw = listed ? await storageArea.getItem(itemKey) : null;
    if (listed && accountScopeGeneration() !== accountGeneration) {
      return undefined;
    }
    // eslint-disable-next-line no-await-in-loop -- Re-checks the revision after the item read to reject torn snapshots.
    const revisionRaw = await storageArea.getItem(revisionKey);
    if (accountScopeGeneration() !== accountGeneration) {
      return undefined;
    }
    if (revisionRaw === record.index.revision) {
      if (!listed) {
        const cached = fresh
          ? lookupCachedEntry(entry, id, undefined, 'item', record.indexRaw)
          : undefined;
        if (cached?.hit === true) {
          return cached.value;
        }
        return remember(undefined, undefined, 'item', record.indexRaw);
      }
      if (fresh) {
        const cached = lookupCachedEntry(entry, id, itemRaw, 'item', record.indexRaw);
        if (cached.hit) {
          return cached.value;
        }
      }
      const itemWorkflow =
        itemRaw === null || itemRaw === undefined
          ? undefined
          : parseStoredWorkflowById(itemRaw, id);
      if (itemWorkflow !== undefined) {
        return remember(itemWorkflow, itemRaw, 'item', record.indexRaw);
      }
      return loadLegacyWorkflowById(
        storageArea,
        workflowsKey,
        id,
        entry,
        generation,
        accountGeneration,
        fresh
      );
    }
  }

  // The index revision kept changing; do not trust the item record and fall back to the legacy blob.
  return loadLegacyWorkflowById(
    storageArea,
    workflowsKey,
    id,
    entry,
    generation,
    accountGeneration,
    fresh
  );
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
    await (raw === null || raw === undefined
      ? storageArea.removeItem(key)
      : storageArea.setItem(key, raw));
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
    // Read the committed baseline inside the serialized queue.
    // A snapshot taken before an intervening mutation cannot produce stale change diffs.
    const baseline = await loadWorkflowsWithEntry(storageArea, entry);
    if (!isScopeCurrent(scope)) {
      return;
    }
    if (!baseline.authoritative) {
      throw new Error('Agent workflow storage could not be read.');
    }
    const previousWorkflows = baseline.workflows;
    const migrateLegacy = baseline.legacy && entry.legacySourceKey === scope.workflowsKey;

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
      if (isScopeCurrent(scope)) {
        invalidateCachedEntry(storageArea);
      }
      const previousById = new Map(previousWorkflows.map(workflow => [workflow.id, workflow]));
      for (const item of upsertItems) {
        const previous = migrateLegacy ? undefined : previousById.get(item.value.id);
        // eslint-disable-next-line no-await-in-loop -- rollback restores each written item before the previous index snapshot.
        await restoreStorageItem(storageArea, item.key, previous);
      }
      await restoreStorageItem(storageArea, scope.revisionKey, snapshot.revisionRaw);
      await restoreStorageItem(storageArea, scope.indexKey, snapshot.indexRaw);
    };

    const writeStore = async (): Promise<void> => {
      if (storageArea.setItems !== undefined) {
        await storageArea.setItems([
          { key: scope.revisionKey, value: revision },
          ...upsertItems,
          { key: scope.indexKey, value: indexValue },
        ]);
        return;
      }
      // The revision changes before the items so a concurrent reader re-checking it rejects torn item reads.
      await storageArea.setItem(scope.revisionKey, revision);
      for (const item of upsertItems) {
        if (!isScopeCurrent(scope)) {
          return;
        }
        // eslint-disable-next-line no-await-in-loop -- unbatched writes keep revision and item updates ordered.
        await storageArea.setItem(item.key, item.value);
      }
      if (!isScopeCurrent(scope)) {
        return;
      }
      await storageArea.setItem(scope.indexKey, indexValue);
    };

    try {
      await writeStore();
    } catch (error) {
      await rollback();
      throw error;
    }
    if (!isScopeCurrent(scope)) {
      await rollback();
      return;
    }
    // Deleted items are removed only after the new index and revision commit.
    // A rejected write therefore never drops data the old index references.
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
  const workflows = await loadWorkflowsForMutation(storageArea);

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
  const workflows = await loadWorkflowsForMutation(storageArea);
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
  const workflows = await loadWorkflowsForMutation(storageArea);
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
