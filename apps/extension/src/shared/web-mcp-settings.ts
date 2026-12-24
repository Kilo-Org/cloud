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
    allowWebMcpInSafeMode: z.boolean().default(false),
  })
  .strip();

type MaybePromise<Value> = Promise<Value> | Value;

export interface WebMcpSettingsStorageArea {
  getItem(key: `local:${string}`): MaybePromise<unknown>;
  setItem(key: `local:${string}`, value: unknown): MaybePromise<void>;
}

export interface WebMcpSettingsWriteScope {
  readonly generation: number;
  readonly settingsKey: `local:${string}`;
}

export const captureWebMcpSettingsWriteScope = (): WebMcpSettingsWriteScope => ({
  generation: accountScopeGeneration(),
  settingsKey: scopedStoreKey(WEB_MCP_SETTINGS_STORAGE_KEY),
});

const isScopeCurrent = (scope: WebMcpSettingsWriteScope): boolean =>
  accountScopeGeneration() === scope.generation;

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
  settings: WebMcpSettings,
  scope: WebMcpSettingsWriteScope = captureWebMcpSettingsWriteScope()
): Promise<void> => {
  const parsed = webMcpSettingsSchema.parse(settings);
  if (!isScopeCurrent(scope)) {
    return;
  }
  await storageArea.setItem(scope.settingsKey, parsed);
};
