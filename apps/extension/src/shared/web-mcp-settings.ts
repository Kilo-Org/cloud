import { z } from 'zod';
import { ACCOUNT_STORE_KEYS, accountScopeGeneration, scopedStoreKey } from './account-scope';

export const WEB_MCP_SETTINGS_STORAGE_KEY = ACCOUNT_STORE_KEYS.webMcpSettings;

// eslint-disable-next-line typescript-eslint/consistent-type-definitions -- AGENTS.md prefers type
export type WebMcpSettings = {
  allowWebMcpInSafeMode: boolean;
};

/**
 * Off by default: safe mode exposes page WebMCP tools only after the user opts
 * in. Dangerous mode enables page tools without this setting.
 */
export const DEFAULT_WEB_MCP_SETTINGS: WebMcpSettings = {
  allowWebMcpInSafeMode: false,
};

export const webMcpSettingsSchema = z
  .object({
    allowWebMcpInSafeMode: z.boolean().default(DEFAULT_WEB_MCP_SETTINGS.allowWebMcpInSafeMode),
  })
  .strip();

type MaybePromise<Value> = Promise<Value> | Value;

type WebMcpSettingsStorageKey = `local:${string}`;

export interface WebMcpSettingsStorageArea {
  getItem(key: WebMcpSettingsStorageKey): MaybePromise<unknown>;
  setItem(key: WebMcpSettingsStorageKey, value: unknown): MaybePromise<void>;
}

export const loadWebMcpSettings = async (
  storageArea: WebMcpSettingsStorageArea
): Promise<WebMcpSettings> => {
  const key = scopedStoreKey(WEB_MCP_SETTINGS_STORAGE_KEY);
  const generation = accountScopeGeneration();
  const value = await storageArea.getItem(key);
  if (accountScopeGeneration() !== generation) {
    return DEFAULT_WEB_MCP_SETTINGS;
  }
  const parsed = webMcpSettingsSchema.safeParse(value);
  return parsed.success ? parsed.data : DEFAULT_WEB_MCP_SETTINGS;
};

export const saveWebMcpSettings = async (
  storageArea: WebMcpSettingsStorageArea,
  settings: WebMcpSettings
): Promise<void> => {
  const parsed = webMcpSettingsSchema.parse(settings);
  await storageArea.setItem(scopedStoreKey(WEB_MCP_SETTINGS_STORAGE_KEY), parsed);
};
