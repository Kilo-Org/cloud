import { hashKey } from '@tanstack/react-query';

import { currentAuthEpoch } from '@/lib/auth/auth-epoch';
import { chainAccountSave } from '@/lib/hooks/account-save-chain';
import { nextMutationGeneration } from '@/lib/hooks/mutation-generations';

export const NOTIFICATION_PREFERENCES_CHAIN_KEY = 'notification-preferences';

export type NotificationPreferencesWriteStamp = Readonly<{
  generation: number;
  authEpoch: number;
}>;

/**
 * Serializes every notification-preferences mutation through one shared queue
 * and stamps its generation once the queue slot is owned. Both the settings
 * service and the Notifications screen write through this function, so server
 * commit order, generation order, and cache publication order agree across
 * all writers.
 */
export function runNotificationPreferencesWrite<T>(
  queryKey: readonly unknown[],
  write: (stamp: NotificationPreferencesWriteStamp) => Promise<T>
): Promise<T> {
  const authEpoch = currentAuthEpoch();
  return chainAccountSave(NOTIFICATION_PREFERENCES_CHAIN_KEY, () => {
    const stamp: NotificationPreferencesWriteStamp = {
      generation: nextMutationGeneration(hashKey(queryKey)),
      authEpoch,
    };
    return write(stamp);
  });
}
