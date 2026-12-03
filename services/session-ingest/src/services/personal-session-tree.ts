import type { WorkerDb } from '@kilocode/db/client';
import { cli_session_retirements, cli_sessions_v2 } from '@kilocode/db/schema';
import {
  WORKSPACE_IDENTITY_CONFLICT,
  type AssertHostedWorkspaceSessionDeletableParams,
} from '@kilocode/session-ingest-contracts';
import { and, eq, sql } from 'drizzle-orm';
import {
  SessionDeleteRaceError,
  type SessionDeleteTransaction,
} from './session-delete-serialization';
import { lockSessionRetirement } from './session-row';
import { canCreateCliSessionForUser } from './user-session-admission';

function readPersonalSessionTree(
  tx: SessionDeleteTransaction,
  kiloUserId: string,
  sessionId: string
) {
  return tx.execute<{ session_id: string; parent_session_id: string | null }>(sql`
    WITH RECURSIVE tree AS (
      SELECT session_id, parent_session_id, kilo_user_id, 0 AS depth
      FROM ${cli_sessions_v2}
      WHERE session_id = ${sessionId} AND kilo_user_id = ${kiloUserId}
      UNION ALL
      SELECT c.session_id, c.parent_session_id, c.kilo_user_id, t.depth + 1
      FROM ${cli_sessions_v2} c
      JOIN tree t ON c.parent_session_id = t.session_id AND c.kilo_user_id = t.kilo_user_id
      WHERE c.session_id <> ${sessionId}
    )
    SELECT session_id, parent_session_id FROM tree ORDER BY depth DESC, session_id
  `);
}

export async function loadPersonalSessionTree(
  tx: SessionDeleteTransaction,
  kiloUserId: string,
  sessionId: string,
  expectedCloudSessionId?: string,
  reserving = false
): Promise<{ kind: 'not_found' } | { kind: 'workspace_conflict' } | { kind: 'ok'; ids: string[] }> {
  const tree = await readPersonalSessionTree(tx, kiloUserId, sessionId);
  if (tree.rows.length === 0) return { kind: 'not_found' };
  const rootParent = tree.rows.find(row => row.session_id === sessionId)?.parent_session_id ?? null;
  if (rootParent !== null && tree.rows.some(row => row.session_id === rootParent)) {
    return { kind: 'not_found' };
  }
  const ids = tree.rows.map(row => row.session_id);
  await lockSessionRetirement(tx, kiloUserId, ids);
  if (!(await canCreateCliSessionForUser(tx, kiloUserId, 'share'))) return { kind: 'not_found' };
  const rows = await tx
    .select({
      session_id: cli_sessions_v2.session_id,
      organization_id: cli_sessions_v2.organization_id,
      cloud_agent_session_id: cli_sessions_v2.cloud_agent_session_id,
      cloud_agent_worktree_id: cli_sessions_v2.cloud_agent_worktree_id,
      cloud_agent_session_scope_id: cli_sessions_v2.cloud_agent_session_scope_id,
    })
    .from(cli_sessions_v2)
    .where(
      and(
        eq(cli_sessions_v2.kilo_user_id, kiloUserId),
        sql`${cli_sessions_v2.session_id} = ANY(${sql.param(ids)}::text[])`
      )
    )
    .orderBy(cli_sessions_v2.session_id)
    .for('update');
  if (rows.length !== ids.length && expectedCloudSessionId !== undefined)
    throw new SessionDeleteRaceError();
  if (rows.length !== ids.length || rows.some(row => row.organization_id !== null)) {
    return { kind: expectedCloudSessionId === undefined ? 'not_found' : 'workspace_conflict' };
  }
  if (expectedCloudSessionId !== undefined) {
    const root = rows.find(row => row.session_id === sessionId);
    if (
      root?.cloud_agent_session_id !== expectedCloudSessionId ||
      (root.cloud_agent_worktree_id !== null && rootParent === null)
    ) {
      return { kind: 'workspace_conflict' };
    }
  } else if (
    rows.some(
      row =>
        row.cloud_agent_session_id !== null ||
        row.cloud_agent_worktree_id !== null ||
        row.cloud_agent_session_scope_id !== null
    )
  ) {
    return { kind: 'workspace_conflict' };
  }
  // A reservation does not delete the catalog rows, so it cannot rely on a
  // foreign-key failure at DELETE to detect a child committed during discovery.
  if (reserving) {
    const locked = await readPersonalSessionTree(tx, kiloUserId, sessionId);
    if (
      locked.rows.length !== ids.length ||
      locked.rows.some(
        (row, index) =>
          row.session_id !== ids[index] ||
          row.parent_session_id !== tree.rows[index]?.parent_session_id
      )
    )
      throw new SessionDeleteRaceError();
  }
  return { kind: 'ok', ids };
}

export async function prepareManagedPersonalSessionDelete(
  db: WorkerDb,
  { kiloUserId, sessionId, cloudAgentSessionId }: AssertHostedWorkspaceSessionDeletableParams
): Promise<void> {
  await db.transaction(
    async tx => {
      const tree = await loadPersonalSessionTree(
        tx,
        kiloUserId,
        sessionId,
        cloudAgentSessionId,
        true
      );
      if (tree.kind !== 'ok') throw new Error(WORKSPACE_IDENTITY_CONFLICT);

      // Before runtime acknowledgment the retirement rows fence writers, but
      // erase_after remains null so the Ingest sweeper has no work to run.
      const booked = await tx.execute(sql`
      INSERT INTO ${cli_session_retirements}
        (kilo_user_id, session_id, erase_root_session_id)
      SELECT ${kiloUserId}, id, ${sessionId}
      FROM unnest(${sql.param(tree.ids)}::text[]) AS sessions(id)
      ON CONFLICT (kilo_user_id, session_id) DO UPDATE
      SET erase_root_session_id = excluded.erase_root_session_id
      WHERE ${cli_session_retirements.erase_root_session_id} = excluded.erase_root_session_id
        AND ${cli_session_retirements.erase_after} IS NULL
      RETURNING session_id
    `);
      if (booked.rows.length !== tree.ids.length) throw new Error(WORKSPACE_IDENTITY_CONFLICT);
    },
    { isolationLevel: 'read committed' }
  );
}
