import 'server-only';
import type { db } from '@kilocode/web-shared/lib/drizzle';
import { assertWorktreeChatMembership } from '@/lib/cloud-agent/worktree-session-manifest';

export { assertWorktreeChatMembership };

/**
 * Proves that a destination chat is a member of the expected workspace before a review action
 * targets it. Membership, workspace deletion, tenant access, and legacy fallback rules live in
 * the shared manifest-first helper.
 */
export function assertSessionWorktree(
  fromDb: typeof db,
  input: { kiloSessionId: string; cloudAgentSessionId: string; expectedWorktreeId: string }
): Promise<void> {
  return assertWorktreeChatMembership(fromDb, input);
}
