import type { db } from '@kilocode/web-shared/lib/drizzle';
import { worktreeHasRootChatMember } from '@/lib/cloud-agent/worktree-session-manifest';

/**
 * Whether a caller may reach the preview of a workspace. The shared membership helper enforces
 * live workspace ownership and tenant access, treats a non-empty manifest as authoritative, and
 * falls back to a legacy root row only for a missing or empty-manifest workspace.
 */
function verifyWorktreeAccess(
  fromDb: typeof db,
  worktreeId: string,
  userId: string,
  organizationId: string | null
): Promise<boolean> {
  return worktreeHasRootChatMember(fromDb, { userId, organizationId }, worktreeId);
}

export function verifyUserOwnsPreviewWorktree(
  fromDb: typeof db,
  userId: string,
  worktreeId: string
): Promise<boolean> {
  return verifyWorktreeAccess(fromDb, worktreeId, userId, null);
}

export function verifyOrgOwnsPreviewWorktree(
  fromDb: typeof db,
  organizationId: string,
  userId: string,
  worktreeId: string
): Promise<boolean> {
  return verifyWorktreeAccess(fromDb, worktreeId, userId, organizationId);
}
