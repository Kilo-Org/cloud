import { useQuery } from '@tanstack/react-query';
import {
  cloudAgentSessionIdSchema,
  cloudAgentWorktreeIdSchema,
} from '@kilocode/session-ingest-contracts';

import { readTrpcErrorField } from '@/lib/trpc-error';
import { trpcClient } from '@/lib/trpc';

import {
  resolveStackedWorkspacePreflight,
  type StackedWorkspaceSource,
} from './stacked-workspace-preflight';
import {
  buildWorkspaceOperationTargets,
  type StackedWorkspaceActionsState,
} from './stacked-workspace-operations';

function errorMessage(error: unknown): string | null {
  if (error instanceof Error) {
    return error.message;
  }
  return null;
}

/**
 * The stacking preflight for the new-session form: resolves the selected
 * workspace's branch, repository and whether its base is pushed. The query
 * stays disabled until a workspace is chosen, and every scope change keys its
 * own cache entry so a stale answer for another organization never publishes.
 */
export function useStackedWorkspaceSource({
  worktreeId,
  organizationId,
  enabled,
}: {
  worktreeId: string | null | undefined;
  organizationId?: string | null;
  enabled: boolean;
}) {
  const parsed = cloudAgentWorktreeIdSchema.safeParse(worktreeId);
  const worktreeIdValue = parsed.success ? parsed.data : null;
  const active = enabled && worktreeIdValue !== null;
  const query = useQuery({
    queryKey: ['stacked-workspace-source', organizationId ?? null, worktreeIdValue] as const,
    queryFn: () => {
      if (worktreeIdValue === null) {
        return Promise.reject(new Error('No workspace selected'));
      }
      return organizationId
        ? trpcClient.organizations.cloudAgentNext.getStackedWorkspaceSource.query({
            organizationId,
            worktreeId: worktreeIdValue,
          })
        : trpcClient.cloudAgentNext.getStackedWorkspaceSource.query({
            worktreeId: worktreeIdValue,
          });
    },
    enabled: active,
    staleTime: 15_000,
    retry: false,
  });

  const source: StackedWorkspaceSource | null = query.data ?? null;
  const preflight = resolveStackedWorkspacePreflight({
    worktreeId: active ? (worktreeId ?? null) : null,
    isPending: query.isPending,
    isError: query.isError,
    errorMessage: errorMessage(query.error),
    errorCode: readTrpcErrorField(query.error, 'code'),
    source,
  });

  return {
    preflight,
    source,
    isFetching: query.isFetching,
    refetch: () => {
      void query.refetch();
    },
  };
}

/**
 * The stacked-workspace actions sheet's data read: the session's worktree id,
 * then the workspace summaries for that stack with ancestors. The sheet only
 * mounts while the sheet is open, so a long-lived session screen pays nothing
 * for these reads until someone opens branch operations.
 */
export function useStackedWorkspaceActionsData({
  cloudAgentSessionId,
  organizationId,
  enabled = true,
}: {
  cloudAgentSessionId: string;
  organizationId?: string;
  enabled?: boolean;
}) {
  const parsedSession = cloudAgentSessionIdSchema.safeParse(cloudAgentSessionId);
  const sessionIdValue = parsedSession.success ? parsedSession.data : null;
  const sessionQuery = useQuery({
    queryKey: [
      'stacked-workspace-actions',
      'session',
      organizationId ?? null,
      cloudAgentSessionId,
    ] as const,
    queryFn: () => {
      if (sessionIdValue === null) {
        return Promise.reject(new Error('Invalid session id'));
      }
      return organizationId
        ? trpcClient.organizations.cloudAgentNext.getSession.query({
            organizationId,
            cloudAgentSessionId: sessionIdValue,
          })
        : trpcClient.cloudAgentNext.getSession.query({ cloudAgentSessionId: sessionIdValue });
    },
    enabled: enabled && sessionIdValue !== null,
    staleTime: 15_000,
    retry: false,
  });

  const worktreeIdRaw = sessionQuery.data?.worktreeId ?? null;
  const parsedWorktree = cloudAgentWorktreeIdSchema.safeParse(worktreeIdRaw);
  const worktreeIdValue = parsedWorktree.success ? parsedWorktree.data : null;
  const summaryQuery = useQuery({
    queryKey: [
      'stacked-workspace-actions',
      'summaries',
      organizationId ?? null,
      worktreeIdValue,
    ] as const,
    queryFn: () => {
      if (worktreeIdValue === null) {
        return Promise.reject(new Error('No worktree id'));
      }
      return trpcClient.cliSessionsV2.workspaceSummaries.query({
        organizationId: organizationId ?? null,
        worktreeIds: [worktreeIdValue],
        includeAncestors: true,
      });
    },
    enabled: enabled && worktreeIdValue !== null,
    staleTime: 15_000,
    retry: false,
  });

  const isRetrying = sessionQuery.isFetching || summaryQuery.isFetching;
  const retry = (): void => {
    if (sessionQuery.isError) {
      void sessionQuery.refetch();
      return;
    }
    void summaryQuery.refetch();
  };

  let state: StackedWorkspaceActionsState = { status: 'empty' };
  if (!enabled || sessionIdValue === null) {
    state = { status: 'empty' };
  } else if (sessionQuery.isPending) {
    state = { status: 'loading' };
  } else if (sessionQuery.isError) {
    state = { status: 'error', message: errorMessage(sessionQuery.error) ?? '' };
  } else if (worktreeIdValue === null) {
    state = { status: 'empty' };
  } else if (summaryQuery.isPending) {
    state = { status: 'loading' };
  } else if (summaryQuery.isError) {
    state = { status: 'error', message: errorMessage(summaryQuery.error) ?? '' };
  } else {
    const rows = summaryQuery.data.workspaces;
    if (rows.length === 0) {
      state = { status: 'empty' };
    } else {
      const stack = buildWorkspaceOperationTargets(rows, {
        currentWorktreeId: worktreeIdValue,
        currentCloudAgentSessionId: cloudAgentSessionId,
      });
      const current = stack.find(target => target.worktreeId === worktreeIdValue);
      const currentSessionId = current?.cloudAgentSessionId;
      state = {
        status: 'ready',
        worktreeId: worktreeIdValue,
        cloudAgentSessionId:
          currentSessionId && currentSessionId.length > 0 ? currentSessionId : cloudAgentSessionId,
        branch: current?.branch ?? sessionQuery.data.branchName ?? null,
        baseBranch: current?.baseBranch ?? null,
        stack,
        currentWorktreeId: worktreeIdValue,
      };
    }
  }

  return { state, isRetrying, retry };
}
