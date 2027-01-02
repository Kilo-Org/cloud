import { createSecureStorePreference } from '@/lib/hooks/secure-store-preference';
import { SETTINGS_TOOLS_ENABLED_KEY } from '@/lib/storage-keys';

/**
 * The one group switch for the agent-callable settings tools.
 *
 * It is the single source of truth: the settings row that draws it and the
 * tool list an agent is given both read this store, so a manual change and an
 * agent change write one value and neither can disagree with the other. Off by
 * default so external web or MCP content cannot reach local settings without
 * an explicit opt-in; only a stored 'true' enables it.
 *
 * The account boundary drops it: `clearSessionScopedState`, which both the
 * sign-out body and a direct account switch call, resets memory and deletes the
 * persisted value, so the next account starts from the default.
 */
const store = createSecureStorePreference<boolean>({
  key: SETTINGS_TOOLS_ENABLED_KEY,
  defaultValue: false,
  parse: raw => raw === 'true',
  serialize: value => (value ? 'true' : 'false'),
});

export function isSettingsToolsEnabled(): boolean {
  return store.getRequested();
}

export function setSettingsToolsEnabled(enabled: boolean): void {
  store.set(enabled);
}

export function subscribeSettingsToolsEnabled(listener: () => void): () => void {
  return store.subscribe(listener);
}

export function clearSettingsToolsEnabled(): void {
  store.clear();
}

/** Wait for the durable settings-tools delete scheduled by clearSettingsToolsEnabled. */
export async function waitForSettingsToolsClear(): Promise<void> {
  await store.whenClearedStrict();
}
