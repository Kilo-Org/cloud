import { useQuery } from '@tanstack/react-query';
import { cloudAgentWorktreeIdSchema } from '@kilocode/session-ingest-contracts';

import { trpcClient } from '@/lib/trpc';
import { readTrpcErrorField } from '@/lib/trpc-error';

/** The tRPC refusal codes whose server message is written for the reader. */
const USER_REFUSAL_CODES: ReadonlySet<string> = new Set([
  'BAD_REQUEST',
  'FORBIDDEN',
  'NOT_FOUND',
  'PRECONDITION_FAILED',
]);

/**
 * Preflight for starting a session stacked on a personal workspace. The server
 * resolves the parent branch and repository; the client never guesses them.
 */
export function useStackedWorkspaceSource({
  worktreeId,
  enabled,
}: {
  worktreeId: string | null | undefined;
  enabled: boolean;
}) {
  const parsedWorktreeId = cloudAgentWorktreeIdSchema.safeParse(worktreeId);
  const query = useQuery({
    queryKey: ['stacked-workspace-source', worktreeId ?? null] as const,
    queryFn: () => {
      if (!parsedWorktreeId.success) {
        return Promise.resolve(undefined);
      }
      return trpcClient.cloudAgentNext.getStackedWorkspaceSource.query({
        worktreeId: parsedWorktreeId.data,
      });
    },
    enabled: enabled && parsedWorktreeId.success,
    staleTime: 15_000,
    retry: false,
  });
  const { error } = query;
  const code = error == null ? undefined : readTrpcErrorField(error, 'code');
  const refusalMessage =
    code !== undefined && USER_REFUSAL_CODES.has(code)
      ? (readTrpcErrorField(error, 'message') ?? null)
      : null;
  return {
    ...query,
    source: query.data,
    refusalMessage,
  };
}
