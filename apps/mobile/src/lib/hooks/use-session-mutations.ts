import { hashKey, type QueryKey, useMutation, useQueryClient } from '@tanstack/react-query';
import { useCallback } from 'react';

import {
  forgetPendingUserSessionTitle,
  rememberPendingUserSessionTitle,
  rememberUserSessionTitle,
} from '@/components/agents/session-detail-rename-state';
import { i18n } from '@/i18n';
import { invalidateAgentSessionQueries } from '@/lib/agent-session-cache';
import { applyActiveSessionTitle, type CachedActiveSessionsData } from '@/lib/active-sessions-live';
import { announcingToast } from '@/lib/a11y/announcing-toast';
import { currentAuthEpoch } from '@/lib/auth/auth-epoch';
import {
  assertCurrentMutationEpoch,
  getMutationEpoch,
  isCurrentMutationEpoch,
  recordMutationEpoch,
  withMutationAuthFence,
} from '@/lib/hooks/mutation-auth-fence';
import {
  isLatestMutationGeneration,
  nextMutationGeneration,
} from '@/lib/hooks/mutation-generations';
import { chainSave } from '@/lib/hooks/save-chain';
import { scheduleCacheMaintenance } from '@/lib/query/schedule-cache-maintenance';
import { knownServerErrorMessage } from '@/lib/server-error-copy';
import {
  mapStoredSessions,
  removeStoredSession,
  type SessionsListData,
} from '@/lib/session-list-cache';
import { useTRPC } from '@/lib/trpc';
import { readTrpcErrorField } from '@/lib/trpc-error';

type SessionsListSnapshot = [QueryKey, SessionsListData | undefined][];

// NOT_FOUND means the session is already gone (deleted on another device, or
// a stale row the user deleted twice). The delete reached its goal, so it
// resolves with `deleted` and the row stays removed.
async function treatMissingAsDeleted<T>(deletion: Promise<T>, deleted: T): Promise<T> {
  try {
    return await deletion;
  } catch (error) {
    if (readTrpcErrorField(error, 'code') === 'NOT_FOUND') {
      return deleted;
    }
    throw error;
  }
}

const onError = (error: unknown) => {
  announcingToast.error(knownServerErrorMessage(error) ?? i18n.t('common.somethingWentWrong'));
};

export function useSessionMutations() {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const listKey = trpc.cliSessionsV2.list.infiniteQueryKey();
  const activeListFilter = trpc.activeSessions.list.pathFilter();

  const invalidateSessions = (epoch: number | undefined, scope: 'full' | 'search' = 'full') => {
    if (!isCurrentMutationEpoch(epoch)) {
      return;
    }
    scheduleCacheMaintenance(() => {
      if (isCurrentMutationEpoch(epoch)) {
        void (scope === 'search'
          ? invalidateAgentSessionQueries(queryClient, trpc, { scope })
          : invalidateAgentSessionQueries(queryClient, trpc));
      }
    });
  };

  const snapshotAndUpdate = async (
    update: (data: SessionsListData) => SessionsListData,
    epoch: number | undefined
  ): Promise<{ previous: SessionsListSnapshot; generation: number; epoch: number }> => {
    assertCurrentMutationEpoch(epoch);
    await queryClient.cancelQueries({ queryKey: listKey });
    assertCurrentMutationEpoch(epoch);
    const generation = nextMutationGeneration(hashKey(listKey));
    const previous = queryClient.getQueriesData<SessionsListData>({ queryKey: listKey });
    queryClient.setQueriesData<SessionsListData>({ queryKey: listKey }, old =>
      old && isCurrentMutationEpoch(epoch) ? update(old) : old
    );
    return { previous, generation, epoch };
  };

  /** Retitle every cached tray without changing its context or cache envelope. */
  const snapshotAndUpdateActive = async (sessionId: string, title: string, epoch: number) => {
    assertCurrentMutationEpoch(epoch);
    await queryClient.cancelQueries(activeListFilter);
    assertCurrentMutationEpoch(epoch);
    const previousActive = queryClient.getQueriesData<CachedActiveSessionsData>(activeListFilter);
    queryClient.setQueriesData<CachedActiveSessionsData>(activeListFilter, old =>
      old && isCurrentMutationEpoch(epoch)
        ? { sessions: applyActiveSessionTitle(old.sessions, sessionId, title) }
        : old
    );
    return previousActive;
  };

  const rollback = (previous: [QueryKey, unknown][] | undefined, epoch: number) => {
    for (const [key, data] of previous ?? []) {
      if (!isCurrentMutationEpoch(epoch)) {
        return;
      }
      queryClient.setQueryData(key, data);
    }
  };

  const deleteOptions = trpc.cliSessionsV2.delete.mutationOptions({
    onMutate: async input => {
      const snapshot = await snapshotAndUpdate(
        data => removeStoredSession(data, input.session_id),
        getMutationEpoch(input)
      );
      return snapshot;
    },
    onError: (error, input, context) => {
      if (!isCurrentMutationEpoch(getMutationEpoch(input))) {
        return;
      }
      if (context && isLatestMutationGeneration(hashKey(listKey), context.generation)) {
        rollback(context.previous, context.epoch);
      }
      onError(error);
    },
    onSettled: (_data, _error, input) => {
      invalidateSessions(getMutationEpoch(input));
    },
  });
  const deleteSessionMutation = useMutation({
    ...deleteOptions,
    mutationFn: (input, context) =>
      withMutationAuthFence(input, context, {
        mutationFn: deleteOptions.mutationFn,
        transform: operation =>
          treatMissingAsDeleted(operation, {
            success: true,
            session_id: input.session_id,
            cleanup: 'pending' as const,
          }),
      }),
  });

  const renameOptions = trpc.cliSessionsV2.rename.mutationOptions({
    onMutate: async input => {
      const snapshot = await snapshotAndUpdate(
        data =>
          mapStoredSessions(data, input.session_id, session => ({
            ...session,
            title: input.title,
          })),
        getMutationEpoch(input)
      );
      const previousActive = await snapshotAndUpdateActive(
        input.session_id,
        input.title,
        snapshot.epoch
      );
      return { ...snapshot, previousActive };
    },
    onError: (error, input, context) => {
      if (!isCurrentMutationEpoch(getMutationEpoch(input))) {
        return;
      }
      if (context && isLatestMutationGeneration(hashKey(listKey), context.generation)) {
        rollback(context.previous, context.epoch);
        rollback(context.previousActive, context.epoch);
      }
      onError(error);
    },
    onSettled: (_data, _error, input) => {
      invalidateSessions(getMutationEpoch(input), 'search');
    },
  });
  const renameSessionMutation = useMutation({
    ...renameOptions,
    mutationFn: (input, context) =>
      withMutationAuthFence(input, context, { mutationFn: renameOptions.mutationFn }),
  });

  // The mutation result object is rebuilt every render, so depend on the
  // observer-bound `mutateAsync` (stable for the hook's lifetime) instead.
  // Callers list these callbacks in their own dependency arrays; an unstable
  // identity there would re-render every visible row on unrelated updates.
  const deleteSessionAsync = deleteSessionMutation.mutateAsync;
  const renameSessionMutationAsync = renameSessionMutation.mutateAsync;

  // Preserve per-session sequencing and the detail caller's rejection contract.
  const renameSessionAsync = useCallback(
    async (sessionId: string, title: string) => {
      const epoch = currentAuthEpoch();
      const input = { session_id: sessionId, title };
      recordMutationEpoch(input, epoch);
      await chainSave(sessionId, async () => {
        assertCurrentMutationEpoch(epoch);
        // Keep a placeholder-shaped title visible over the optimistic cache
        // update while the request is in flight, without persisting it.
        rememberPendingUserSessionTitle(sessionId, title);
        try {
          await renameSessionMutationAsync(input);
          assertCurrentMutationEpoch(epoch);
          // Record the user's own title once the write is confirmed so the
          // render paths never hide it as the backend's unnamed placeholder
          // (the rename API accepts any nonblank title, including one that
          // looks like the placeholder). Recording only after success keeps
          // rejected attempts out of the durable store, while the epoch check
          // prevents a stale success from repopulating titles after an account
          // boundary.
          rememberUserSessionTitle(sessionId, title);
        } finally {
          forgetPendingUserSessionTitle(sessionId, title);
        }
      });
    },
    [renameSessionMutationAsync]
  );

  const deleteSession = useCallback(
    (sessionId: string, onDeleted?: () => void) => {
      const epoch = currentAuthEpoch();
      const input = { session_id: sessionId };
      recordMutationEpoch(input, epoch);
      void (async () => {
        try {
          await chainSave(sessionId, async () => {
            assertCurrentMutationEpoch(epoch);
            await deleteSessionAsync(input);
          });
          assertCurrentMutationEpoch(epoch);
          announcingToast.success(i18n.t('agents.sessionRow.sessionDeleted'));
          onDeleted?.();
        } catch {
          // Current-account failures use onError; stale outcomes stay silent.
        }
      })();
    },
    [deleteSessionAsync]
  );

  const renameSession = useCallback(
    (sessionId: string, title: string) => {
      void (async () => {
        try {
          await renameSessionAsync(sessionId, title);
        } catch {
          // Current-account failures use onError; stale outcomes stay silent.
        }
      })();
    },
    [renameSessionAsync]
  );

  return {
    deleteSession,
    renameSession,
    renameSessionAsync,
  };
}
