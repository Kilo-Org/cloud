import { useCallback } from 'react';
import { useQuery } from '@tanstack/react-query';
import { cloudAgentWorktreeIdSchema } from '@kilocode/session-ingest-contracts';

import { trpcClient } from '@/lib/trpc';

import {
  resolveStackedWorkspaceState,
  type StackedWorkspaceState,
  type StackedWorkspaceTarget,
} from './stacked-workspace-state';

type UseStackedWorkspaceSourceInput = {
  target: StackedWorkspaceTarget | null;
  /** Only personal sessions are supported for stacking in this slice. */
  organizationId: string | undefined;
  enabled: boolean;
};

type UseStackedWorkspaceSourceResult = {
  state: StackedWorkspaceState;
  isFetching: boolean;
  retry: () => void;
};

/**
 * Read the authoritative parent branch/repository for a stacked new session.
 * Personal sessions only; the organization router is not routed by mobile.
 */
export function useStackedWorkspaceSource({
  target,
  organizationId,
  enabled,
}: UseStackedWorkspaceSourceInput): UseStackedWorkspaceSourceResult {
  const parsedWorktreeId = target ? cloudAgentWorktreeIdSchema.safeParse(target.worktreeId) : null;
  const validWorktreeId = parsedWorktreeId?.success === true ? parsedWorktreeId.data : null;
  const queryEnabled =
    enabled && organizationId === undefined && target !== null && validWorktreeId !== null;

  const query = useQuery({
    queryKey: ['stacked-workspace-source', organizationId ?? null, validWorktreeId],
    queryFn: () => {
      if (validWorktreeId === null) {
        throw new Error('Stacked workspace source requires a worktree id.');
      }
      return trpcClient.cloudAgentNext.getStackedWorkspaceSource.query({
        worktreeId: validWorktreeId,
      });
    },
    enabled: queryEnabled,
    staleTime: 15_000,
    retry: false,
  });

  const resolvedTarget = queryEnabled ? target : null;
  const state = resolveStackedWorkspaceState({
    target: resolvedTarget,
    data: queryEnabled ? query.data : undefined,
    error: queryEnabled ? query.error : null,
    isPending: query.isPending,
  });

  const refetch = query.refetch;
  const retry = useCallback(() => {
    void refetch();
  }, [refetch]);

  return {
    state,
    isFetching: queryEnabled && query.isFetching,
    retry,
  };
}
