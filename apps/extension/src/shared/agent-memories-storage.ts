/* eslint-disable max-classes-per-file -- Store-full and stale-write failures are distinct classes caught by name. */
import type { z } from 'zod';
import {
  ACCOUNT_STORE_KEYS,
  accountScopeGeneration,
  accountStoreKey,
  scopedStoreKey,
} from './account-scope';
import {
  MAX_MEMORY_COUNT,
  agentMemoryInputSchema,
  agentMemorySchema,
  pendingAgentMemoryDraftSchema,
  storedAgentMemoriesSchema,
} from './agent-memories';
import type { AgentMemory, AgentMemoryInput, PendingAgentMemoryDraft } from './agent-memories';

export const AGENT_MEMORIES_STORAGE_KEY = ACCOUNT_STORE_KEYS.agentMemories;
export const PENDING_AGENT_MEMORY_DRAFT_STORAGE_KEY = ACCOUNT_STORE_KEYS.pendingAgentMemoryDraft;

type MaybePromise<Value> = Promise<Value> | Value;

type AgentMemoriesStorageKey = `local:${string}`;

export interface AgentMemoriesStorageArea {
  getItem(key: AgentMemoriesStorageKey): MaybePromise<unknown>;
  setItem(key: AgentMemoriesStorageKey, value: unknown): MaybePromise<void>;
  removeItem(key: AgentMemoriesStorageKey): MaybePromise<void>;
}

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

export class AgentMemoryStoreFullError extends Error {
  constructor(message = 'Agent memory store is full.') {
    super(message);
    this.name = 'AgentMemoryStoreFullError';
  }
}

export class AgentMemoryScopeChangedError extends Error {
  constructor(message = 'The account scope changed before the memory write completed.') {
    super(message);
    this.name = 'AgentMemoryScopeChangedError';
  }
}

const assertScopeCurrent = (scope: MemoryWriteScope): void => {
  if (!isScopeCurrent(scope)) {
    throw new AgentMemoryScopeChangedError();
  }
};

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

const loadMemoriesWithScope = async (
  storageArea: AgentMemoriesStorageArea,
  scope: MemoryWriteScope
): Promise<AgentMemory[]> => {
  if (!isScopeCurrent(scope)) {
    return [];
  }
  const raw = await storageArea.getItem(scope.memoriesKey);
  if (!isScopeCurrent(scope)) {
    return [];
  }
  return normalizeAgentMemories(raw);
};

export const loadAgentMemories = (storageArea: AgentMemoriesStorageArea): Promise<AgentMemory[]> =>
  loadMemoriesWithScope(storageArea, captureMemoryWriteScope());

export const saveAgentMemories = async (
  storageArea: AgentMemoriesStorageArea,
  memories: readonly AgentMemory[],
  scope: MemoryWriteScope = captureMemoryWriteScope()
): Promise<void> => {
  const normalized = normalizeAgentMemories(memories);
  assertScopeCurrent(scope);
  await storageArea.setItem(scope.memoriesKey, normalized);
  assertScopeCurrent(scope);
};

export const addAgentMemory = async (
  storageArea: AgentMemoriesStorageArea,
  input: AgentMemoryInput,
  scope: MemoryWriteScope = captureMemoryWriteScope()
): Promise<AgentMemory> => {
  assertScopeCurrent(scope);
  const parsedInput = agentMemoryInputSchema.parse(input);
  const memories = await loadMemoriesWithScope(storageArea, scope);
  assertScopeCurrent(scope);

  if (memories.length >= MAX_MEMORY_COUNT) {
    throw new AgentMemoryStoreFullError();
  }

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
  await saveAgentMemories(storageArea, [...memories, memory], scope);
  assertScopeCurrent(scope);
  return memory;
};

export const deleteAgentMemory = async (
  storageArea: AgentMemoriesStorageArea,
  id: string,
  scope: MemoryWriteScope = captureMemoryWriteScope()
): Promise<void> => {
  const memories = await loadMemoriesWithScope(storageArea, scope);
  if (!isScopeCurrent(scope)) {
    return;
  }
  try {
    await saveAgentMemories(
      storageArea,
      memories.filter(memory => memory.id !== id),
      scope
    );
  } catch (error) {
    if (!(error instanceof AgentMemoryScopeChangedError)) {
      throw error;
    }
  }
};

export const savePendingAgentMemoryDraft = async (
  storageArea: AgentMemoriesStorageArea,
  draft: PendingAgentMemoryDraft,
  scope: MemoryWriteScope = captureMemoryWriteScope()
): Promise<void> => {
  const parsed = toPendingDraft(pendingAgentMemoryDraftSchema.parse(draft));
  assertScopeCurrent(scope);
  await storageArea.setItem(scope.pendingDraftKey, parsed);
  assertScopeCurrent(scope);
};

/** Background workers have no mounted panel scope; the caller resolves the account under the stores lock. */
export const savePendingAgentMemoryDraftForAccount = async (
  storageArea: AgentMemoriesStorageArea,
  draft: PendingAgentMemoryDraft,
  subject: string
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
  const scope = captureMemoryWriteScope();
  if (!isScopeCurrent(scope)) {
    return undefined;
  }
  const value = await storageArea.getItem(scope.pendingDraftKey);
  if (!isScopeCurrent(scope)) {
    return undefined;
  }
  if (value === null || value === undefined) {
    return undefined;
  }

  const parsed = pendingAgentMemoryDraftSchema.safeParse(value);
  if (!parsed.success) {
    await storageArea.removeItem(scope.pendingDraftKey);
    return undefined;
  }

  return toPendingDraft(parsed.data);
};

export const clearPendingAgentMemoryDraft = async (
  storageArea: AgentMemoriesStorageArea,
  scope: MemoryWriteScope = captureMemoryWriteScope()
): Promise<void> => {
  assertScopeCurrent(scope);
  await storageArea.removeItem(scope.pendingDraftKey);
  assertScopeCurrent(scope);
};
