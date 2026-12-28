import 'server-only';
import { TRPCError } from '@trpc/server';
import type { db } from '@kilocode/web-shared/lib/drizzle';
import { isWorkspaceSessionMember } from '@/lib/cloud-agent/worktree-session-manifest';

/**
 * Proves that a destination chat is a member of the expected workspace before a review action
 * targets it. The shared resolver treats the workspace manifest as the membership authority,
 * keeps the legacy session-row proof for pre-registry or unbackfilled workspaces, and denies
 * deleting or deleted workspaces without falling back.
 */
export async function assertSessionWorktree(
  fromDb: typeof db,
  input: { kiloSessionId: string; cloudAgentSessionId: string; expectedWorktreeId: string }
): Promise<void> {
  const member = await isWorkspaceSessionMember(fromDb, {
    worktreeId: input.expectedWorktreeId,
    sessionId: input.kiloSessionId,
    cloudAgentSessionId: input.cloudAgentSessionId,
  });
  if (member) return;

  throw new TRPCError({
    code: 'PRECONDITION_FAILED',
    message: 'The destination chat is no longer in this worktree',
  });
}
