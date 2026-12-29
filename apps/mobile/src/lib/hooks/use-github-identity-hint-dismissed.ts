import { useSyncExternalStore } from 'react';

import { createSecureStorePreference } from '@/lib/hooks/secure-store-preference';
import { GITHUB_IDENTITY_HINT_DISMISSED_KEY } from '@/lib/storage-keys';

/**
 * Parses the stored hint-dismissal flag. Only the exact string `'true'` marks
 * the hint dismissed; missing, unreadable, or malformed values leave it
 * visible for the next eligible GitHub repository selection.
 */
export function parseGitHubIdentityHintDismissed(raw: string | null): boolean {
  return raw === 'true';
}

const store = createSecureStorePreference<boolean>({
  key: GITHUB_IDENTITY_HINT_DISMISSED_KEY,
  defaultValue: false,
  parse: parseGitHubIdentityHintDismissed,
  serialize: value => (value ? 'true' : 'false'),
});

export function useGitHubIdentityHintDismissed() {
  const isDismissed = useSyncExternalStore(store.subscribe, store.get);
  const hasLoaded = useSyncExternalStore(store.subscribe, store.getHasLoaded);
  return { isDismissed, hasLoaded };
}

export function markGitHubIdentityHintDismissed(): void {
  store.set(true);
}

export function clearGitHubIdentityHintDismissed(): void {
  store.clear();
}
