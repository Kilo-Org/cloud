import { skipToken, useQuery } from '@tanstack/react-query';
import { TRPCClientError } from '@trpc/client';
import { cloudAgentWorktreeIdSchema } from '@kilocode/session-ingest-contracts';
import { GITHUB_IP_ALLOW_LIST_ERROR } from '@/lib/cloud-agent/github-branch-errors';
import { useRawTRPCClient } from '@/lib/trpc/utils';

/**
 * Menu-open preflight for stacking. The provider resolves the parent branch and
 * repository head, so the menu never guesses from a truncated workspace list.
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
  const trpcClient = useRawTRPCClient();
  const parsedWorktreeId = cloudAgentWorktreeIdSchema.safeParse(worktreeId);
  const query = useQuery({
    queryKey: ['stacked-workspace-source', organizationId ?? null, worktreeId ?? null] as const,
    queryFn:
      enabled && parsedWorktreeId.success
        ? () =>
            organizationId
              ? trpcClient.organizations.cloudAgentNext.getStackedWorkspaceSource.query({
                  organizationId,
                  worktreeId: parsedWorktreeId.data,
                })
              : trpcClient.cloudAgentNext.getStackedWorkspaceSource.query({
                  worktreeId: parsedWorktreeId.data,
                })
        : skipToken,
    enabled: enabled && parsedWorktreeId.success,
    staleTime: 15_000,
    retry: false,
  });
  const { error } = query;
  return {
    ...query,
    source: query.data,
    ipAllowListMessage:
      error instanceof TRPCClientError && error.data?.upstreamCode === GITHUB_IP_ALLOW_LIST_ERROR
        ? error.message
        : null,
    /** The server's own sentence for a refusal the user can act on; null for a server fault. */
    refusalMessage:
      error instanceof TRPCClientError && USER_REFUSAL_CODES.has(error.data?.code)
        ? error.message
        : null,
  };
}

/** The tRPC codes whose message the stacking preflight writes for the user. */
const USER_REFUSAL_CODES = new Set<unknown>([
  'BAD_REQUEST',
  'FORBIDDEN',
  'NOT_FOUND',
  'PRECONDITION_FAILED',
]);
