import type { WorkerDb } from '@kilocode/db/client';
import { cloud_agent_worktrees } from '@kilocode/db/schema';
import { cloudAgentWorktreeIdSchema } from '@kilocode/session-ingest-contracts';
import { activeOrganizationAccessSql } from '@kilocode/worker-utils/organization-membership';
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
 * A workspace created before the manifest migration can still have pre-manifest chats that exist
 * only in `cli_sessions_v2`; one new manifest entry must not hide them. The ledger therefore reads
 * the manifest and the live legacy root rows of the same workspace, deduplicated by Kilo session id
 * with the manifest entry taking precedence.
 *
 * Ordering is newest activity first. The manifest keeps its immutable creation time; a legacy row
 * uses its last recorded activity so an older chat sorts by when it actually ran.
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
    WITH workspace AS (
      SELECT worktree_id, kilo_user_id, organization_id, session_manifest
      FROM ${cloud_agent_worktrees}
      WHERE ${and(
        eq(cloud_agent_worktrees.worktree_id, worktree.data),
        eq(cloud_agent_worktrees.kilo_user_id, source.userId),
        organization
          ? and(
              eq(cloud_agent_worktrees.organization_id, organization),
              activeOrganizationAccessSql(cloud_agent_worktrees.organization_id, source.userId)
            )
          : isNull(cloud_agent_worktrees.organization_id),
        isNull(cloud_agent_worktrees.deletion_started_at),
        sql`(
          EXISTS (
            SELECT 1
            FROM jsonb_array_elements(${cloud_agent_worktrees.session_manifest}) AS anchor
            WHERE anchor->>'sessionId' = ${route.spec.kiloSessionId}
              AND anchor->>'cloudAgentSessionId' = ${route.sessionId}
          )
          OR EXISTS (
            SELECT 1 FROM cli_sessions_v2 AS anchor
            WHERE anchor.kilo_user_id = ${cloud_agent_worktrees.kilo_user_id}
              AND anchor.cloud_agent_worktree_id = ${cloud_agent_worktrees.worktree_id}
              AND anchor.organization_id IS NOT DISTINCT FROM ${cloud_agent_worktrees.organization_id}
              AND anchor.parent_session_id IS NULL
              AND anchor.session_id = ${route.spec.kiloSessionId}
              AND anchor.cloud_agent_session_id = ${route.sessionId}
          )
        )`
      )}
    ),
    manifest AS (
      SELECT entry->>'cloudAgentSessionId' AS session_id,
             entry->>'sessionId' AS kilo_session_id,
             (entry->>'createdAt')::timestamptz AS sort_at
      FROM workspace AS w
      CROSS JOIN LATERAL jsonb_array_elements(w.session_manifest) AS entry
      WHERE entry->>'cloudAgentSessionId' IS NOT NULL
      ${target === undefined ? sql`` : sql`AND entry->>'sessionId' = ${target.kiloSessionId}`}
    ),
    sessions AS (
      SELECT session_id, kilo_session_id, sort_at
      FROM manifest
      UNION ALL
      SELECT legacy.cloud_agent_session_id AS session_id,
             legacy.session_id AS kilo_session_id,
             coalesce(legacy.last_activity_at, legacy.updated_at, legacy.created_at) AS sort_at
      FROM workspace AS w
      CROSS JOIN cli_sessions_v2 AS legacy
      WHERE legacy.kilo_user_id = ${source.userId}
        AND legacy.cloud_agent_worktree_id = ${worktree.data}
        AND legacy.organization_id ${organization ? sql`= ${organization}` : sql`IS NULL`}
        AND legacy.parent_session_id IS NULL
        AND legacy.cloud_agent_session_id IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM manifest WHERE manifest.kilo_session_id = legacy.session_id
        )
        ${target === undefined ? sql`` : sql`AND legacy.session_id = ${target.kiloSessionId}`}
    )
    SELECT session_id, kilo_session_id
    FROM sessions
    ${
      target === undefined
        ? sql`ORDER BY sort_at DESC, kilo_session_id DESC
               LIMIT ${WORKSPACE_HISTORY_PRELOAD_LIMIT}`
        : sql`WHERE session_id = ${target.sessionId}`
    }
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
