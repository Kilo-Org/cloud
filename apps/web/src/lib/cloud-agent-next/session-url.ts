import { APP_URL } from '@kilocode/web-shared/lib/constants';
import { db } from '@kilocode/web-shared/lib/drizzle';
import type { Owner } from '@/lib/integrations/core/types';
import { cli_sessions_v2, cloud_agent_worktrees } from '@kilocode/db/schema';
import { eq, sql } from 'drizzle-orm';
import { readWorktreeSessionManifest } from '@/lib/cloud-agent/worktree-session-manifest';

/**
 * Build the browser URL for a cloud agent session based on the owner type.
 * @param dbSessionId - The database UUID (session_id from cli_sessions table)
 * @param owner - The owner of the installation (user or org)
 */
export function buildSessionUrl(dbSessionId: string, owner: Owner): string {
  const basePath = owner.type === 'org' ? `/organizations/${owner.id}/cloud` : '/cloud';
  return `${APP_URL}${basePath}/chat?sessionId=${dbSessionId}`;
}

/**
 * The Kilo session of a Cloud Agent runtime id. The workspace manifest names it without a
 * `cli_sessions_v2` row; the legacy lookup remains for a chat whose workspace row was never
 * registered.
 */
export async function getDbSessionIdFromCloudAgentId(
  cloudAgentSessionId: string
): Promise<string | null> {
  const [workspace] = await db
    .select({ sessionManifest: cloud_agent_worktrees.session_manifest })
    .from(cloud_agent_worktrees)
    .where(
      sql`EXISTS (
        SELECT 1 FROM jsonb_array_elements(${cloud_agent_worktrees.session_manifest}) AS entry
        WHERE entry->>'cloudAgentSessionId' = ${cloudAgentSessionId}
      )`
    )
    .limit(1);
  if (workspace !== undefined) {
    const entry = readWorktreeSessionManifest(workspace.sessionManifest).find(
      item => item.cloudAgentSessionId === cloudAgentSessionId
    );
    if (entry !== undefined) return entry.sessionId;
  }

  const [session] = await db
    .select({ session_id: cli_sessions_v2.session_id })
    .from(cli_sessions_v2)
    .where(eq(cli_sessions_v2.cloud_agent_session_id, cloudAgentSessionId))
    .limit(1);

  return session?.session_id ?? null;
}
