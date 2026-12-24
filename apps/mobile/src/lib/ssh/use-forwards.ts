import { useMutation, useQuery, type UseQueryResult } from '@tanstack/react-query';
import { useSyncExternalStore } from 'react';
import { toast } from 'sonner-native';

import { useAuth } from '@/lib/auth/auth-context';

import {
  createForward,
  deleteForward,
  listForwardsForHost,
  type SshForward,
  SshForwardConflictError,
  type SshForwardInput,
  updateForward,
} from './forwards';
import {
  forwardsSnapshot,
  type ForwardStatus,
  stopForwardEverywhere,
  subscribeForwards,
} from './forwards-runtime';
import { sshDatabase } from './store';
import { SSH_KEY, useSshInvalidation } from './use-ssh';

const EMPTY: ReadonlyMap<string, ForwardStatus> = new Map();

/** What each of the session's forwards is doing right now. */
export function useForwardStatuses(sessionId: string): ReadonlyMap<string, ForwardStatus> {
  const all = useSyncExternalStore(subscribeForwards, forwardsSnapshot, forwardsSnapshot);
  return all.get(sessionId) ?? EMPTY;
}

/** The forwards stored for one host. A null host reads nothing. */
export type SshForwardsQuery = UseQueryResult<SshForward[]>;

export function useSshForwards(hostId: string | null): SshForwardsQuery {
  const { utsUserId } = useAuth();
  const trimmed = utsUserId?.trim();
  const userId = trimmed !== undefined && trimmed.length > 0 ? trimmed : null;
  return useQuery({
    queryKey: [...SSH_KEY, userId, 'forwards', hostId],
    networkMode: 'always',
    enabled: userId !== null && hostId !== null,
    queryFn: async () =>
      hostId === null ? [] : listForwardsForHost(await sshDatabase(userId), hostId),
  });
}

type SaveForwardInput = Readonly<{ id: string | null; forward: SshForwardInput }>;

export function useSshForwardMutations() {
  const invalidate = useSshInvalidation();
  const { utsUserId } = useAuth();
  const trimmed = utsUserId?.trim();
  const userId = trimmed !== undefined && trimmed.length > 0 ? trimmed : null;
  const save = useMutation({
    mutationFn: async (input: SaveForwardInput): Promise<SshForward> => {
      const db = await sshDatabase(userId);
      return input.id === null
        ? createForward(db, input.forward)
        : updateForward(db, input.id, input.forward);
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
      const db = await sshDatabase(userId);
      await stopForwardEverywhere(id);
      deleteForward(db, id);
    },
    onSuccess: () => void invalidate(),
    onError: error => toast.error(error.message),
  });
  return { save, remove };
}
