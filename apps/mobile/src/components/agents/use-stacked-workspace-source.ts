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
const STACKED_WORKSPACE_CANDIDATES_INPUT = {
  limit: STACKED_WORKSPACE_CANDIDATE_LIMIT,
  orderBy: 'updated_at',
  includeChildren: false,
  organizationId: null,
} as const;
// Uses the tRPC query-key shape with the `cliSessionsV2.list` path prefix so
// session mutations reconcile these candidates alongside the history list
// (see lib/agent-session-cache.ts).
const STACKED_WORKSPACE_CANDIDATES_QUERY_KEY = [
  ['cliSessionsV2', 'list'],
  { input: STACKED_WORKSPACE_CANDIDATES_INPUT, type: 'query' },
] as const;

function selectStackedWorkspaceCandidates(
  result: Awaited<ReturnType<typeof trpcClient.cliSessionsV2.list.query>>
) {
  return buildStackedWorkspaceCandidates(result.cliSessions);
}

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
    retryable: error !== null && classified.retryable,
    ipAllowListMessage: classified.ipAllowListMessage,
    refusalMessage: classified.refusalMessage,
    refetch: query.refetch,
  };
}

/**
 * The personal session history reduced to recent workspaces. Only the personal
 * scope stacks in this slice; organization sessions never read a stacked
 * source.
 */
export function useRecentStackedWorkspaces({ enabled }: { enabled: boolean }) {
  const query = useQuery({
    queryKey: STACKED_WORKSPACE_CANDIDATES_QUERY_KEY,
    queryFn: () => trpcClient.cliSessionsV2.list.query(STACKED_WORKSPACE_CANDIDATES_INPUT),
    select: selectStackedWorkspaceCandidates,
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
