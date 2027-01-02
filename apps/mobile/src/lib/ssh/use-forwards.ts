import { useMutation, useQuery, type UseQueryResult } from '@tanstack/react-query';
import { useCallback, useSyncExternalStore } from 'react';
import { toast } from 'sonner-native';

import {
  createForward,
  deleteForward,
  getForward,
  listForwardsForHost,
  type SshForward,
  SshForwardConflictError,
  type SshForwardInput,
  updateForward,
} from './forwards';
import {
  type ForwardStatus,
  sessionForwardsSnapshot,
  stopForwardEverywhere,
  subscribeSessionForwards,
} from './forwards-runtime';
import { sshDatabase } from './store';
import { SSH_KEY, useSshAccountScope, useSshInvalidation } from './use-ssh';

/** What each of the session's forwards is doing right now. */
export function useForwardStatuses(sessionId: string): ReadonlyMap<string, ForwardStatus> {
  const subscribe = useCallback(
    (listener: () => void) => subscribeSessionForwards(sessionId, listener),
    [sessionId]
  );
  const getSnapshot = useCallback(() => sessionForwardsSnapshot(sessionId), [sessionId]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/** The forwards stored for one host. A null host reads nothing. */
export type SshForwardsQuery = UseQueryResult<SshForward[]>;

export function useSshForwards(hostId: string | null): SshForwardsQuery {
  const { accountId, enabled } = useSshAccountScope();
  return useQuery({
    queryKey: [...SSH_KEY, 'forwards', accountId, hostId],
    networkMode: 'always',
    enabled: hostId !== null && enabled,
    queryFn: async () =>
      hostId === null ? [] : listForwardsForHost(await sshDatabase(accountId), hostId),
  });
}

type SaveForwardInput = Readonly<{ id: string | null; forward: SshForwardInput }>;

function listenerChanged(previous: SshForward, updated: SshForward): boolean {
  return (
    previous.hostId !== updated.hostId ||
    previous.direction !== updated.direction ||
    previous.bindHost !== updated.bindHost ||
    previous.bindPort !== updated.bindPort ||
    previous.destinationHost !== updated.destinationHost ||
    previous.destinationPort !== updated.destinationPort
  );
}

export function useSshForwardMutations() {
  const invalidate = useSshInvalidation('forwards', 'backup');
  const { accountId } = useSshAccountScope();
  const save = useMutation({
    mutationFn: async (input: SaveForwardInput): Promise<SshForward> => {
      const db = await sshDatabase(accountId);
      if (input.id === null) {
        return createForward(db, input.forward);
      }
      const previous = getForward(db, input.id);
      const updated = updateForward(db, input.id, input.forward);
      if (previous === null || listenerChanged(previous, updated)) {
        // Status is published synchronously and native teardown stays tracked
        // for account teardown, so saving must not wait on the old listener.
        void stopForwardEverywhere(updated.id);
      }
      return updated;
    },
    onSuccess: () => void invalidate(),
    // A duplicate bind address is answered on the field that holds it, so the
    // sheet shows it inline rather than as a toast over the same form.
    onError: error => {
      if (!(error instanceof SshForwardConflictError)) {
        toast.error(error.message);
      }
    },
  });
  const remove = useMutation({
    mutationFn: async (id: string) => {
      const db = await sshDatabase(accountId);
      // Status is published synchronously by stopForward, and in-flight native
      // stops stay tracked for account teardown, so deletion must not wait on
      // native listener teardown.
      void stopForwardEverywhere(id);
      deleteForward(db, id);
    },
    onSuccess: () => void invalidate(),
    onError: error => toast.error(error.message),
  });
  return { save, remove };
}
