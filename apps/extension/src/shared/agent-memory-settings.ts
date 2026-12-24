import { z } from 'zod';
import { ACCOUNT_STORE_KEYS, accountScopeGeneration, scopedStoreKey } from './account-scope';

export const MEMORY_SETTINGS_STORAGE_KEY = ACCOUNT_STORE_KEYS.memorySettings;

// eslint-disable-next-line typescript-eslint/consistent-type-definitions -- AGENTS.md prefers type
export type AgentMemorySettings = {
  autoApproveMemorySaves: boolean;
};

/**
 * Off by default: `save_memory` shows the approval card until the user opts out.
 * Kept in its own storage key so the Memories settings section never writes the
 * workflow settings blob — both sections are mounted at once and would clobber
 * each other's toggles.
 */
export const DEFAULT_MEMORY_SETTINGS: AgentMemorySettings = {
  autoApproveMemorySaves: false,
};

export const agentMemorySettingsSchema = z
  .object({
    autoApproveMemorySaves: z.boolean().default(false),
  })
  .strip();

type MaybePromise<Value> = Promise<Value> | Value;

export interface AgentMemorySettingsStorageArea {
  getItem(key: `local:${string}`): MaybePromise<unknown>;
  setItem(key: `local:${string}`, value: unknown): MaybePromise<void>;
}

export interface MemorySettingsWriteScope {
  readonly generation: number;
  readonly settingsKey: `local:${string}`;
}

export const captureMemorySettingsWriteScope = (): MemorySettingsWriteScope => ({
  generation: accountScopeGeneration(),
  settingsKey: scopedStoreKey(MEMORY_SETTINGS_STORAGE_KEY),
});

const isScopeCurrent = (scope: MemorySettingsWriteScope): boolean =>
  accountScopeGeneration() === scope.generation;

export const loadMemorySettings = async (
  storageArea: AgentMemorySettingsStorageArea
): Promise<AgentMemorySettings> => {
  const key = scopedStoreKey(MEMORY_SETTINGS_STORAGE_KEY);
  const generation = accountScopeGeneration();
  const value = await storageArea.getItem(key);
  if (accountScopeGeneration() !== generation) {
    return DEFAULT_MEMORY_SETTINGS;
  }
  const parsed = agentMemorySettingsSchema.safeParse(value);
  return parsed.success ? parsed.data : DEFAULT_MEMORY_SETTINGS;
};

export const saveMemorySettings = async (
  storageArea: AgentMemorySettingsStorageArea,
  settings: AgentMemorySettings,
  scope: MemorySettingsWriteScope = captureMemorySettingsWriteScope()
): Promise<void> => {
  const parsed = agentMemorySettingsSchema.parse(settings);
  if (!isScopeCurrent(scope)) {
    return;
  }
  await storageArea.setItem(scope.settingsKey, parsed);
};
