import { useSyncExternalStore } from 'react';

import { getActiveSshAccountUserId, subscribeActiveSshAccountUserId } from './session/owner';

/** The active SSH account id, re-rendering when sign-in or sign-out changes it. */
export function useActiveSshAccountUserId(): string | null {
  return useSyncExternalStore(
    subscribeActiveSshAccountUserId,
    getActiveSshAccountUserId,
    getActiveSshAccountUserId
  );
}
