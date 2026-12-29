import { skipToken, useQuery } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useState } from 'react';

import { buildAgentSessionListInput } from '@/lib/agent-session-input';
import { useTRPC } from '@/lib/trpc';

import {
  buildStackedWorkspaceCandidates,
  resolveStackedWorkspaceSelectionState,
  type StackedWorkspaceCandidate,
  type StackedWorkspaceSelectionState,
} from './stacked-workspace-state';

const LIST_STALE_MS = 30_000;
const PREFLIGHT_STALE_MS = 15_000;
const IDLE_PREFLIGHT_KEY: [string[]] = [['stacked-workspace-source', 'idle']];
const EMPTY_CANDIDATES: StackedWorkspaceCandidate[] = [];

/**
 * The personal new-session form's stacked-workspace flow: recent personal
 * workspaces from `cliSessionsV2.list`, one selected candidate whose parent
 * source is preflighted through `cloudAgentNext.getStackedWorkspaceSource`, and
 * a discriminated selection state that clears when the form leaves personal
 * Cloud Agent creates (organization switch or remote target).
 */
export function useStackedWorkspace({
  organizationId,
  enabled,
}: {
  organizationId: string | undefined;
  enabled: boolean;
}) {
  const trpc = useTRPC();
  const available = enabled && organizationId === undefined;
  const [selectedCandidate, setSelectedCandidate] = useState<StackedWorkspaceCandidate | null>(
    null
  );

  useEffect(() => {
    if (!available) {
      setSelectedCandidate(null);
    }
  }, [available]);

  const listQuery = useQuery({
    ...trpc.cliSessionsV2.list.queryOptions(buildAgentSessionListInput({ organizationId: null }), {
      enabled: available,
      staleTime: LIST_STALE_MS,
    }),
  });

  const candidates = useMemo(
    () =>
      available
        ? buildStackedWorkspaceCandidates(listQuery.data?.cliSessions ?? [])
        : EMPTY_CANDIDATES,
    [available, listQuery.data]
  );

  const preflight = useQuery(
    available && selectedCandidate !== null
      ? trpc.cloudAgentNext.getStackedWorkspaceSource.queryOptions(
          { worktreeId: selectedCandidate.worktreeId },
          { staleTime: PREFLIGHT_STALE_MS, retry: false }
        )
      : {
          queryKey: IDLE_PREFLIGHT_KEY,
          queryFn: skipToken,
          staleTime: PREFLIGHT_STALE_MS,
          retry: false,
        }
  );

  const selection = useMemo<StackedWorkspaceSelectionState>(() => {
    if (!available || selectedCandidate === null) {
      return { status: 'idle' };
    }
    if (preflight.isError) {
      return resolveStackedWorkspaceSelectionState({
        candidate: selectedCandidate,
        phase: 'error',
        error: preflight.error,
      });
    }
    if (preflight.data !== undefined) {
      return resolveStackedWorkspaceSelectionState({
        candidate: selectedCandidate,
        phase: 'success',
        source: preflight.data,
      });
    }
    return resolveStackedWorkspaceSelectionState({
      candidate: selectedCandidate,
      phase: 'loading',
    });
  }, [available, preflight.data, preflight.error, preflight.isError, selectedCandidate]);

  const select = useCallback((candidate: StackedWorkspaceCandidate) => {
    setSelectedCandidate(candidate);
  }, []);
  const clear = useCallback(() => {
    setSelectedCandidate(null);
  }, []);
  const refetchList = useCallback(() => {
    void listQuery.refetch();
  }, [listQuery]);

  return {
    candidates,
    list: {
      isLoading: listQuery.isLoading,
      isError: listQuery.isError,
      isFetching: listQuery.isFetching,
      refetch: refetchList,
    },
    selection,
    select,
    clear,
  };
}
