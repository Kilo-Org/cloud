import type { z } from 'zod';
import { ACCOUNT_STORES_LOCK, readOwner, readPendingCleanup } from './account-lifecycle';
import type { MarkerStorageArea } from './account-lifecycle';
import {
  ACCOUNT_STORE_KEYS,
  AccountScopeChangedError,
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

const loadMemoriesFromKey = async (
  storageArea: AgentMemoriesStorageArea,
  key: AgentMemoriesStorageKey,
  generation: number
): Promise<AgentMemory[]> => {
  const raw = await storageArea.getItem(key);
  return accountScopeGeneration() === generation ? normalizeAgentMemories(raw) : [];
};

// eslint-disable-next-line max-params -- storage area, key, generation fence and memories stay explicit.
const saveMemoriesToKey = async (
  storageArea: AgentMemoriesStorageArea,
  key: AgentMemoriesStorageKey,
  generation: number,
  memories: readonly AgentMemory[]
): Promise<boolean> => {
  if (accountScopeGeneration() !== generation) {
    return false;
  }
  await storageArea.setItem(key, normalizeAgentMemories(memories));
  if (accountScopeGeneration() !== generation) {
    try {
      await storageArea.removeItem(key);
    } catch {
      // Best effort: the account's cleanup also removes this key.
    }
    return false;
  }
  return true;
};

export const loadAgentMemories = (
  storageArea: AgentMemoriesStorageArea
): Promise<AgentMemory[]> => {
  const key = scopedStoreKey(AGENT_MEMORIES_STORAGE_KEY);
  const generation = accountScopeGeneration();
  return loadMemoriesFromKey(storageArea, key, generation);
};

export const saveAgentMemories = async (
  storageArea: AgentMemoriesStorageArea,
  memories: readonly AgentMemory[]
): Promise<void> => {
  const key = scopedStoreKey(AGENT_MEMORIES_STORAGE_KEY);
  const generation = accountScopeGeneration();
  await saveMemoriesToKey(storageArea, key, generation, memories);
};

export const addAgentMemory = async (
  storageArea: AgentMemoriesStorageArea,
  input: AgentMemoryInput
): Promise<AgentMemory> => {
  const key = scopedStoreKey(AGENT_MEMORIES_STORAGE_KEY);
  const generation = accountScopeGeneration();
  const parsedInput = agentMemoryInputSchema.parse(input);
  const memories = await loadMemoriesFromKey(storageArea, key, generation);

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
  const persisted = await saveMemoriesToKey(storageArea, key, generation, [...memories, memory]);
  if (!persisted) {
    throw new AccountScopeChangedError();
  }
  return memory;
};

export const deleteAgentMemory = async (
  storageArea: AgentMemoriesStorageArea,
  id: string
): Promise<void> => {
  const key = scopedStoreKey(AGENT_MEMORIES_STORAGE_KEY);
  const generation = accountScopeGeneration();
  const memories = await loadMemoriesFromKey(storageArea, key, generation);
  await saveMemoriesToKey(
    storageArea,
    key,
    generation,
    memories.filter(memory => memory.id !== id)
  );
};

export const savePendingAgentMemoryDraft = async (
  storageArea: AgentMemoriesStorageArea,
  draft: PendingAgentMemoryDraft
): Promise<void> => {
  const key = scopedStoreKey(PENDING_AGENT_MEMORY_DRAFT_STORAGE_KEY);
  const generation = accountScopeGeneration();
  const parsed = toPendingDraft(pendingAgentMemoryDraftSchema.parse(draft));
  if (accountScopeGeneration() !== generation) {
    return;
  }
  await storageArea.setItem(key, parsed);
};

/** Write a pending draft directly under one account's key, for background contexts. */
export const savePendingAgentMemoryDraftForAccount = async (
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

/**
 * Write a pending draft for the account that was active when the capture began.
 * The owner check and write share the account-stores lock with cleanup, so a
 * sign-out or switch cannot delete the draft and have this write recreate it.
 */
export const savePendingAgentMemoryDraftForActiveOwner = async (
  storageArea: AgentMemoriesStorageArea & MarkerStorageArea,
  draft: PendingAgentMemoryDraft
): Promise<boolean> => {
  const owner = await readOwner(storageArea);
  if (owner === null) {
    return false;
  }
  return navigator.locks.request(ACCOUNT_STORES_LOCK, async () => {
    const [currentOwner, pendingCleanup] = await Promise.all([
      readOwner(storageArea),
      readPendingCleanup(storageArea),
    ]);
    if (
      pendingCleanup !== null ||
      currentOwner === null ||
      currentOwner.grantId !== owner.grantId ||
      currentOwner.subject !== owner.subject
    ) {
      return false;
    }
    await savePendingAgentMemoryDraftForAccount(storageArea, owner.subject, draft);
    return true;
  });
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
    if (accountScopeGeneration() === generation) {
      await storageArea.removeItem(key);
    }
    return undefined;
  }

  return toPendingDraft(parsed.data);
};

export const clearPendingAgentMemoryDraft = async (
  storageArea: AgentMemoriesStorageArea
): Promise<void> => {
  const key = scopedStoreKey(PENDING_AGENT_MEMORY_DRAFT_STORAGE_KEY);
  const generation = accountScopeGeneration();
  if (accountScopeGeneration() !== generation) {
    return;
  }
  await storageArea.removeItem(key);
};
