/* eslint-disable typescript-eslint/consistent-type-definitions -- AGENTS.md prefers type over interface */
import { saveLocalAgentSettings } from '@/src/shared/local-agents/settings';
import type { LocalAgentStorageArea } from '@/src/shared/local-agents/storage';

/*
 * Enabling asks for the optional local-agent permissions before the switch is
 * persisted, so the first connect that follows the write already has the
 * grants. A refusal is not an error: the switch still saves, the native
 * endpoint reports `host_missing`, and the settings section offers to allow
 * pairing links when a new loopback pairing needs `webNavigation`.
 */
export const setLocalAgentsEnabled = async ({
  next,
  requestPermission,
  storage,
}: {
  next: boolean;
  requestPermission: () => Promise<void>;
  storage: LocalAgentStorageArea;
}): Promise<void> => {
  if (next) {
    await requestPermission();
  }

  await saveLocalAgentSettings(storage, { enabled: next });
};
