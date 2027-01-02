import { useCallback, useSyncExternalStore } from 'react';

import {
  sessionTransfersSnapshot,
  type SshTransfer,
  subscribeSessionTransfers,
} from './transfers-state';

/** The transfers of this session, newest first. */
export function useSessionTransfers(sessionId: string): readonly SshTransfer[] {
  const subscribe = useCallback(
    (listener: () => void) => subscribeSessionTransfers(sessionId, listener),
    [sessionId]
  );
  const getSnapshot = useCallback(() => sessionTransfersSnapshot(sessionId), [sessionId]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
