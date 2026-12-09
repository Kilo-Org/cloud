import type { WorkerDb } from '@kilocode/db/client';
import { cloud_agent_worktrees } from '@kilocode/db/schema';
import { cloudAgentWorktreeIdSchema } from '@kilocode/session-ingest-contracts';
import { and, eq, isNull, sql, type SQL } from 'drizzle-orm';
import {
  WORKSPACE_HISTORY_PRELOAD_LIMIT,
  workspaceHistorySessionsSchema,
  type WorkspaceHistorySession,
} from '../../shared/control-plane-protocol.js';
import type { RouteRecord } from './routes.js';

/**
 * The workspace membership ledger is the authorization: the route names a workspace, its owner and
 * its tenant, and the workspace's `session_manifest` names every member chat. The anchor chat must
 * be a member, which proves the route's own session belongs to this workspace, and every sibling
 * the reader preloads is another member of the same manifest.
 *
 * Ordering is the manifest's immutable creation time, newest first. The retired session row ordered
 * by mutable activity; a preload of the five most recent chats only needs a stable, recent set.
 */
export function workspaceHistorySessionsStatement(
  db: WorkerDb,
  route: RouteRecord,
  target?: WorkspaceHistorySession
): SQL | null {
  const source = route.credentialSource;
  const worktree = cloudAgentWorktreeIdSchema.safeParse(route.spec.kilo?.scopeId);
  if (!source || !worktree.success || route.state === 'failed') return null;
  const organization = source.orgId;
  return sql`
    SELECT entry->>'cloudAgentSessionId' AS session_id, entry->>'sessionId' AS kilo_session_id
    FROM ${cloud_agent_worktrees},
         jsonb_array_elements(${cloud_agent_worktrees.session_manifest}) AS entry
    WHERE ${and(
      eq(cloud_agent_worktrees.worktree_id, worktree.data),
      eq(cloud_agent_worktrees.kilo_user_id, source.userId),
      organization
        ? eq(cloud_agent_worktrees.organization_id, organization)
        : isNull(cloud_agent_worktrees.organization_id),
      isNull(cloud_agent_worktrees.deletion_started_at),
      sql`EXISTS (
        SELECT 1 FROM jsonb_array_elements(${cloud_agent_worktrees.session_manifest}) AS anchor
        WHERE anchor->>'sessionId' = ${route.spec.kiloSessionId}
          AND anchor->>'cloudAgentSessionId' = ${route.sessionId}
      )`,
      sql`entry->>'cloudAgentSessionId' IS NOT NULL`,
      target === undefined
        ? undefined
        : sql`entry->>'cloudAgentSessionId' = ${target.sessionId} AND entry->>'sessionId' = ${target.kiloSessionId}`
    )}
    ORDER BY entry->>'createdAt' DESC, entry->>'sessionId' DESC
    LIMIT ${target === undefined ? WORKSPACE_HISTORY_PRELOAD_LIMIT : 1}
  `;
}

export async function readWorkspaceHistorySessions(
  db: WorkerDb,
  route: RouteRecord,
  target?: WorkspaceHistorySession
): Promise<WorkspaceHistorySession[]> {
  const statement = workspaceHistorySessionsStatement(db, route, target);
  if (statement === null) return [];
  const result = await db.execute<{ session_id: string; kilo_session_id: string }>(statement);
  return workspaceHistorySessionsSchema.parse(
    result.rows.map(row => ({
      sessionId: row.session_id,
      kiloSessionId: row.kilo_session_id,
    }))
  );
}

/** Reuse discovery authorization only for its ten-second preload, never across sockets. */
export function createWorkspaceHistoryReader(
  read: (
    route: RouteRecord,
    target?: WorkspaceHistorySession
  ) => Promise<WorkspaceHistorySession[]>,
  now: () => number = Date.now
) {
  let discovery:
    | { key: string; sessions: WorkspaceHistorySession[]; expiresAt: number }
    | undefined;
  const key = (route: RouteRecord) =>
    JSON.stringify([
      route.sessionId,
      route.attemptId,
      route.spec.kiloSessionId,
      route.spec.kilo?.scopeId,
      route.credentialSource?.userId,
      route.credentialSource?.orgId,
    ]);
  return {
    async readRecent(route: RouteRecord): Promise<WorkspaceHistorySession[]> {
      const expiresAt = now() + 10_000;
      const sessions = await read(route);
      discovery = { key: key(route), sessions, expiresAt };
      return sessions;
    },
    async authorize(route: RouteRecord, target: WorkspaceHistorySession): Promise<boolean> {
      if (route.state === 'failed') return false;
      if (
        discovery &&
        discovery.expiresAt > now() &&
        discovery.key === key(route) &&
        discovery.sessions.some(
          session =>
            session.sessionId === target.sessionId && session.kiloSessionId === target.kiloSessionId
        )
      )
        return true;
      return (await read(route, target)).length === 1;
    },
  };
}
