import { useQuery } from '@tanstack/react-query';

import {
  buildStackedWorkspaceCandidates,
  classifyStackedWorkspacePreflightError,
  parseStackedWorktreeId,
  type StackedWorkspaceSource,
} from '@/components/agents/stacked-workspace-state';
import { trpcClient } from '@/lib/trpc';

const STACKED_WORKSPACE_SOURCE_STALE_TIME_MS = 15_000;
const STACKED_WORKSPACE_CANDIDATES_STALE_TIME_MS = 60_000;
const STACKED_WORKSPACE_CANDIDATE_LIMIT = 50;

/**
 * Preflight for one stacked-workspace target: resolves the parent workspace's
 * branch and repository before the form locks either selection. A refusal is
 * returned inline and is never retried automatically.
 */
export function useStackedWorkspaceSource({
  worktreeId,
  enabled,
}: {
  worktreeId: string | null | undefined;
  enabled: boolean;
}) {
  const parsedWorktreeId = parseStackedWorktreeId(worktreeId);
  const query = useQuery({
    queryKey: ['stacked-workspace-source', parsedWorktreeId] as const,
    queryFn: (): Promise<StackedWorkspaceSource> => {
      if (parsedWorktreeId === null) {
        return Promise.reject(new Error('Invalid worktree id'));
      }
      return trpcClient.cloudAgentNext.getStackedWorkspaceSource.query({
        worktreeId: parsedWorktreeId,
      });
    },
    enabled: enabled && parsedWorktreeId !== null,
    staleTime: STACKED_WORKSPACE_SOURCE_STALE_TIME_MS,
    retry: false,
  });
  const error = query.error ?? null;
  const classified = classifyStackedWorkspacePreflightError(error);
  return {
    source: query.data ?? null,
    isPending: query.isPending,
    isError: query.isError,
    ipAllowListMessage: classified.ipAllowListMessage,
    refusalMessage: classified.refusalMessage,
  };
}

/**
 * The personal session history reduced to recent workspaces. Only the personal
 * scope stacks in this slice; organization sessions never read a stacked
 * source.
 */
export function useRecentStackedWorkspaces({ enabled }: { enabled: boolean }) {
  const query = useQuery({
    queryKey: ['stacked-workspace-candidates'] as const,
    queryFn: async () => {
      const result = await trpcClient.cliSessionsV2.list.query({
        limit: STACKED_WORKSPACE_CANDIDATE_LIMIT,
        orderBy: 'updated_at',
        includeChildren: false,
        organizationId: null,
      });
      return buildStackedWorkspaceCandidates(result.cliSessions);
    },
    enabled,
    staleTime: STACKED_WORKSPACE_CANDIDATES_STALE_TIME_MS,
    retry: false,
  });
  return {
    candidates: query.data ?? [],
    isLoading: query.isPending,
    isError: query.isError,
    refetch: query.refetch,
  };
}
