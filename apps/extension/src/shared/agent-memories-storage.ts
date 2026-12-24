import type { z } from 'zod';
import {
  MAX_MEMORY_COUNT,
  agentMemoryInputSchema,
  agentMemorySchema,
  pendingAgentMemoryDraftSchema,
  storedAgentMemoriesSchema,
} from './agent-memories';
import type { AgentMemory, AgentMemoryInput, PendingAgentMemoryDraft } from './agent-memories';
import {
  ACCOUNT_STORE_KEYS,
  accountScopeGeneration,
  accountStoreKey,
  scopedStoreKey,
} from './account-scope';

export const AGENT_MEMORIES_STORAGE_KEY = ACCOUNT_STORE_KEYS.agentMemories;
export const PENDING_AGENT_MEMORY_DRAFT_STORAGE_KEY = ACCOUNT_STORE_KEYS.pendingAgentMemoryDraft;

type MaybePromise<Value> = Promise<Value> | Value;

type AgentMemoriesStorageKey = `local:${string}`;

export interface MemoryWriteScope {
  readonly generation: number;
  readonly memoriesKey: `local:${string}`;
  readonly pendingDraftKey: `local:${string}`;
}

export const captureMemoryWriteScope = (): MemoryWriteScope => ({
  generation: accountScopeGeneration(),
  memoriesKey: scopedStoreKey(AGENT_MEMORIES_STORAGE_KEY),
  pendingDraftKey: scopedStoreKey(PENDING_AGENT_MEMORY_DRAFT_STORAGE_KEY),
});

const isScopeCurrent = (scope: MemoryWriteScope): boolean =>
  accountScopeGeneration() === scope.generation;

export interface AgentMemoriesStorageArea {
  getItem(key: AgentMemoriesStorageKey): MaybePromise<unknown>;
  setItem(key: AgentMemoriesStorageKey, value: unknown): MaybePromise<void>;
  removeItem(key: AgentMemoriesStorageKey): MaybePromise<void>;
}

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

const loadMemoriesForScope = async (
  storageArea: AgentMemoriesStorageArea,
  scope: MemoryWriteScope
): Promise<AgentMemory[]> => {
  if (!isScopeCurrent(scope)) {
    return [];
  }
  const value = await storageArea.getItem(scope.memoriesKey);
  if (!isScopeCurrent(scope)) {
    return [];
  }
  return normalizeAgentMemories(value);
};

export const loadAgentMemories = async (
  storageArea: AgentMemoriesStorageArea
): Promise<AgentMemory[]> => {
  const key = scopedStoreKey(AGENT_MEMORIES_STORAGE_KEY);
  const generation = accountScopeGeneration();
  const value = await storageArea.getItem(key);
  if (accountScopeGeneration() !== generation) {
    return [];
  }
  return normalizeAgentMemories(value);
};

export const saveAgentMemories = async (
  storageArea: AgentMemoriesStorageArea,
  memories: readonly AgentMemory[],
  scope: MemoryWriteScope = captureMemoryWriteScope()
): Promise<void> => {
  const normalized = normalizeAgentMemories(memories);
  if (!isScopeCurrent(scope)) {
    return;
  }
  await storageArea.setItem(scope.memoriesKey, normalized);
};

export const addAgentMemory = async (
  storageArea: AgentMemoriesStorageArea,
  input: AgentMemoryInput,
  scope: MemoryWriteScope = captureMemoryWriteScope()
): Promise<AgentMemory> => {
  const parsedInput = agentMemoryInputSchema.parse(input);
  const trimmedNote = parsedInput.note?.trim();
  const candidate: AgentMemory = {
    createdAt: parsedInput.createdAt,
    id: crypto.randomUUID(),
    pageTitle: parsedInput.pageTitle,
    pageUrl: parsedInput.pageUrl,
    text: parsedInput.text,
    ...(parsedInput.truncated === undefined ? {} : { truncated: parsedInput.truncated }),
    ...(trimmedNote === undefined || trimmedNote.length === 0 ? {} : { note: trimmedNote }),
  };
  const memory = toAgentMemory(agentMemorySchema.parse(candidate));

  if (!isScopeCurrent(scope)) {
    return memory;
  }
  const memories = await loadMemoriesForScope(storageArea, scope);
  if (!isScopeCurrent(scope)) {
    return memory;
  }

  if (memories.length >= MAX_MEMORY_COUNT) {
    throw new AgentMemoryStoreFullError();
  }

  await saveAgentMemories(storageArea, [...memories, memory], scope);
  return memory;
};

export const deleteAgentMemory = async (
  storageArea: AgentMemoriesStorageArea,
  id: string
): Promise<void> => {
  const scope = captureMemoryWriteScope();
  const memories = await loadMemoriesForScope(storageArea, scope);
  if (!isScopeCurrent(scope)) {
    return;
  }
  await saveAgentMemories(
    storageArea,
    memories.filter(memory => memory.id !== id),
    scope
  );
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

export const savePendingAgentMemoryDraftForSubject = async (
  storageArea: AgentMemoriesStorageArea,
  subject: string,
  draft: PendingAgentMemoryDraft
): Promise<void> => {
  const parsed = toPendingDraft(pendingAgentMemoryDraftSchema.parse(draft));
  await storageArea.setItem(
    accountStoreKey(PENDING_AGENT_MEMORY_DRAFT_STORAGE_KEY, subject),
    parsed
  );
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
