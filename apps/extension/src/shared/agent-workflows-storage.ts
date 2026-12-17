import type { z } from 'zod';
import {
  DEFAULT_WORKFLOW_SETTINGS,
  MAX_WORKFLOW_COUNT,
  MAX_WORKFLOW_SCRIPT_LENGTH,
  agentWorkflowInputSchema,
  agentWorkflowMetadataSchema,
  agentWorkflowSchema,
  pendingAgentWorkflowDraftSchema,
  storedAgentWorkflowsSchema,
  agentWorkflowSettingsSchema,
} from './agent-workflows';
import type {
  AgentWorkflow,
  AgentWorkflowInput,
  AgentWorkflowMetadata,
  AgentWorkflowSettings,
  PendingAgentWorkflowDraft,
} from './agent-workflows';

export const AGENT_WORKFLOWS_STORAGE_KEY = 'local:kiloAgentWorkflows';
export const AGENT_WORKFLOW_SCRIPT_STORAGE_KEY_PREFIX = 'local:kiloAgentWorkflowScript:';
export const PENDING_WORKFLOW_SAVE_STORAGE_KEY = 'local:kiloPendingWorkflowSave';
export const WORKFLOW_SETTINGS_STORAGE_KEY = 'local:kiloWorkflowSettings';

export const agentWorkflowScriptStorageKey = (id: string): string =>
  `${AGENT_WORKFLOW_SCRIPT_STORAGE_KEY_PREFIX}${id}`;

type MaybePromise<Value> = Promise<Value> | Value;

export interface AgentWorkflowsStorageArea {
  getItem(key: string): MaybePromise<unknown>;
  setItem(key: string, value: unknown): MaybePromise<void>;
  removeItem(key: string): MaybePromise<void>;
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

const toStoredMetadata = (value: AgentWorkflowMetadata): AgentWorkflowMetadata => ({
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

interface StoredWorkflowIndexEntry {
  metadata: AgentWorkflowMetadata;
  inlineScript?: string;
}

const parseWorkflowIndexEntry = (entry: unknown): StoredWorkflowIndexEntry | undefined => {
  if (typeof entry !== 'object' || entry === null) {
    return undefined;
  }

  let inlineScript: string | undefined = undefined;
  if (Object.hasOwn(entry, 'script')) {
    const rawScript = (entry as Record<string, unknown>)['script'];
    if (rawScript !== undefined) {
      if (typeof rawScript !== 'string' || rawScript.length > MAX_WORKFLOW_SCRIPT_LENGTH) {
        return undefined;
      }
      inlineScript = rawScript;
    }
  }

  const parsed = agentWorkflowMetadataSchema.safeParse(entry);
  if (!parsed.success) {
    return undefined;
  }

  return {
    metadata: toAgentWorkflowMetadata(parsed.data),
    ...(inlineScript === undefined ? {} : { inlineScript }),
  };
};

const parseWorkflowIndex = (value: unknown): StoredWorkflowIndexEntry[] => {
  if (!Array.isArray(value)) {
    return [];
  }

  return value.flatMap(entry => {
    const parsed = parseWorkflowIndexEntry(entry);
    return parsed === undefined ? [] : [parsed];
  });
};

const parseStoredScript = (value: unknown): string | undefined =>
  typeof value === 'string' && value.length <= MAX_WORKFLOW_SCRIPT_LENGTH ? value : undefined;

const resolveWorkflowScript = (
  storedValue: unknown,
  inlineScript: string | undefined
): string | undefined => {
  if (storedValue === undefined || storedValue === null) {
    return inlineScript;
  }
  return parseStoredScript(storedValue);
};

const writeWorkflowIndex = async (
  storageArea: AgentWorkflowsStorageArea,
  entries: readonly StoredWorkflowIndexEntry[]
): Promise<void> => {
  for (const entry of entries) {
    if (entry.inlineScript === undefined) {
      continue;
    }
    const scriptKey = agentWorkflowScriptStorageKey(entry.metadata.id);
    const existing = await storageArea.getItem(scriptKey);
    if (existing === undefined || existing === null) {
      await storageArea.setItem(scriptKey, entry.inlineScript);
    }
  }

  await storageArea.setItem(
    AGENT_WORKFLOWS_STORAGE_KEY,
    entries.map(entry => toStoredMetadata(entry.metadata))
  );
};

export const loadAgentWorkflowMetadata = async (
  storageArea: AgentWorkflowsStorageArea
): Promise<AgentWorkflowMetadata[]> => {
  const entries = parseWorkflowIndex(await storageArea.getItem(AGENT_WORKFLOWS_STORAGE_KEY));
  return entries.map(entry => entry.metadata);
};

export const loadAgentWorkflow = async (
  storageArea: AgentWorkflowsStorageArea,
  id: string
): Promise<AgentWorkflow | undefined> => {
  const value = await storageArea.getItem(AGENT_WORKFLOWS_STORAGE_KEY);
  if (!Array.isArray(value)) {
    return undefined;
  }

  const rawEntry = value.find(
    entry =>
      typeof entry === 'object' && entry !== null && (entry as Record<string, unknown>)['id'] === id
  );
  if (rawEntry === undefined) {
    return undefined;
  }

  const parsed = parseWorkflowIndexEntry(rawEntry);
  if (parsed === undefined) {
    return undefined;
  }

  const storedScript = await storageArea.getItem(agentWorkflowScriptStorageKey(id));
  const script = resolveWorkflowScript(storedScript, parsed.inlineScript);
  if (script === undefined) {
    return undefined;
  }

  return { ...parsed.metadata, script };
};

export const loadAgentWorkflows = async (
  storageArea: AgentWorkflowsStorageArea
): Promise<AgentWorkflow[]> => {
  const entries = parseWorkflowIndex(await storageArea.getItem(AGENT_WORKFLOWS_STORAGE_KEY));
  const scripts = await Promise.all(
    entries.map(entry => storageArea.getItem(agentWorkflowScriptStorageKey(entry.metadata.id)))
  );

  return entries.flatMap((entry, index) => {
    const script = resolveWorkflowScript(scripts[index], entry.inlineScript);
    return script === undefined ? [] : [{ ...entry.metadata, script }];
  });
};

export const saveAgentWorkflows = async (
  storageArea: AgentWorkflowsStorageArea,
  workflows: readonly AgentWorkflow[]
): Promise<void> => {
  const normalized = normalizeAgentWorkflows(workflows);
  for (const workflow of normalized) {
    await storageArea.setItem(agentWorkflowScriptStorageKey(workflow.id), workflow.script);
  }
  await storageArea.setItem(
    AGENT_WORKFLOWS_STORAGE_KEY,
    normalized.map(workflow => toStoredMetadata(workflow))
  );
};

export const addAgentWorkflow = async (
  storageArea: AgentWorkflowsStorageArea,
  input: AgentWorkflowInput
): Promise<AgentWorkflow> => {
  const parsedInput = agentWorkflowInputSchema.parse(input);
  const entries = parseWorkflowIndex(await storageArea.getItem(AGENT_WORKFLOWS_STORAGE_KEY));

  if (entries.length >= MAX_WORKFLOW_COUNT) {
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
  await storageArea.setItem(agentWorkflowScriptStorageKey(workflow.id), workflow.script);
  await writeWorkflowIndex(storageArea, [
    ...entries,
    { metadata: toAgentWorkflowMetadata(workflow) },
  ]);
  return workflow;
};

export const updateAgentWorkflow = async (
  storageArea: AgentWorkflowsStorageArea,
  id: string,
  updates: Partial<AgentWorkflowInput>
): Promise<AgentWorkflow> => {
  const entries = parseWorkflowIndex(await storageArea.getItem(AGENT_WORKFLOWS_STORAGE_KEY));
  const existingEntry = entries.find(entry => entry.metadata.id === id);
  if (existingEntry === undefined) {
    throw new Error('Workflow not found.');
  }

  const storedScript = await storageArea.getItem(agentWorkflowScriptStorageKey(id));
  const existingScript = resolveWorkflowScript(storedScript, existingEntry.inlineScript);
  if (existingScript === undefined) {
    throw new Error('Workflow not found.');
  }

  const existing: AgentWorkflow = { ...existingEntry.metadata, script: existingScript };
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
  await storageArea.setItem(agentWorkflowScriptStorageKey(id), validated.script);
  const nextEntries = entries.map(entry =>
    entry.metadata.id === id ? { metadata: toAgentWorkflowMetadata(validated) } : entry
  );
  await writeWorkflowIndex(storageArea, nextEntries);
  return validated;
};

export const deleteAgentWorkflow = async (
  storageArea: AgentWorkflowsStorageArea,
  id: string
): Promise<AgentWorkflowMetadata | undefined> => {
  const entries = parseWorkflowIndex(await storageArea.getItem(AGENT_WORKFLOWS_STORAGE_KEY));
  const existing = entries.find(entry => entry.metadata.id === id);
  if (existing === undefined) {
    return undefined;
  }

  await writeWorkflowIndex(
    storageArea,
    entries.filter(entry => entry.metadata.id !== id)
  );
  await storageArea.removeItem(agentWorkflowScriptStorageKey(id));
  return existing.metadata;
};

export const savePendingWorkflowDraft = async (
  storageArea: AgentWorkflowsStorageArea,
  draft: PendingAgentWorkflowDraft
): Promise<void> => {
  const parsed = toPendingDraft(pendingAgentWorkflowDraftSchema.parse(draft));
  await storageArea.setItem(PENDING_WORKFLOW_SAVE_STORAGE_KEY, parsed);
};

export const loadPendingWorkflowDraft = async (
  storageArea: AgentWorkflowsStorageArea
): Promise<PendingAgentWorkflowDraft | undefined> => {
  const value = await storageArea.getItem(PENDING_WORKFLOW_SAVE_STORAGE_KEY);
  if (value === null || value === undefined) {
    return undefined;
  }

  const parsed = pendingAgentWorkflowDraftSchema.safeParse(value);
  if (!parsed.success) {
    await storageArea.removeItem(PENDING_WORKFLOW_SAVE_STORAGE_KEY);
    return undefined;
  }

  return toPendingDraft(parsed.data);
};

export const clearPendingWorkflowDraft = async (
  storageArea: AgentWorkflowsStorageArea
): Promise<void> => {
  await storageArea.removeItem(PENDING_WORKFLOW_SAVE_STORAGE_KEY);
};

export const loadWorkflowSettings = async (
  storageArea: AgentWorkflowsStorageArea
): Promise<AgentWorkflowSettings> => {
  const value = await storageArea.getItem(WORKFLOW_SETTINGS_STORAGE_KEY);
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
  await storageArea.setItem(WORKFLOW_SETTINGS_STORAGE_KEY, parsed);
};
