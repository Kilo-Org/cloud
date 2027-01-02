import type { WorkerDb } from '@kilocode/db/client';
import { cli_sessions_v2, cloud_agent_worktrees } from '@kilocode/db/schema';
import {
  appendWorktreeSessionManifestEntry,
  parseWorktreeSessionManifest as readWorktreeSessionManifest,
  removeWorktreeSessionManifestSessions,
} from '@kilocode/session-ingest-contracts';
import { and, asc, eq, inArray, isNotNull, isNull, sql, type SQL } from 'drizzle-orm';

import type { WorktreeTransaction } from './worktree-deletion.js';

/**
 * The complete ordered chat membership of one workspace, read from
 * `cloud_agent_worktrees.session_manifest`. An entry is immutable once written: creating a chat
 * appends exactly one entry, and only deleting that chat or the workspace removes it.
 */
/**
 * Reads a stored manifest defensively. A value this code did not write is reported empty rather
 * than failing the session operation it guards, and the caller logs the repair it then performs.
 */
export {
  appendWorktreeSessionManifestEntry,
  readWorktreeSessionManifest,
  removeWorktreeSessionManifestSessions,
};

/**
 * Whether a live workspace manifest carries a chat with the given field value. Written as JSONB
 * containment so the partial GIN index on session_manifest serves the lookup. A manifest that is
 * empty or not an array simply does not contain the probe and evaluates to false.
 */
export function sessionManifestContainsSession(
  field: 'sessionId' | 'cloudAgentSessionId',
  value: string
): SQL {
  // PostgreSQL rejects lone UTF-16 surrogates and NUL escapes when casting to jsonb; no stored
  // manifest value can carry either, so such an id matches nothing instead of raising a DB error.
  if (!value.isWellFormed() || value.includes('\0')) return sql`false`;
  const probe = JSON.stringify([{ [field]: value }]);
  return sql`${cloud_agent_worktrees.session_manifest} @> ${probe}::jsonb`;
}

/** One row an ownership delete removed, named by its session and workspace. */
export type DeletedManifestSession = {
  session_id: string;
  cloud_agent_worktree_id: string | null;
};

function worktreesBySession(rows: readonly DeletedManifestSession[]): Map<string, string[]> {
  const byWorktree = new Map<string, string[]>();
  for (const row of rows) {
    if (row.cloud_agent_worktree_id == null) continue;
    const sessions = byWorktree.get(row.cloud_agent_worktree_id);
    if (sessions === undefined) byWorktree.set(row.cloud_agent_worktree_id, [row.session_id]);
    else sessions.push(row.session_id);
  }
  return byWorktree;
}

/**
 * Locks the workspace rows a delete will update, in a stable order, before the caller locks or
 * deletes any session row. Create, delete and full-workspace deletion all take the same workspace
 * lock first, so a same-id create and a delete cannot deadlock.
 */
export async function lockWorktreeManifests(
  tx: WorktreeTransaction,
  worktreeIds: readonly string[]
): Promise<Map<string, unknown>> {
  const ids = [...new Set(worktreeIds)].sort();
  if (ids.length === 0) return new Map();
  const rows = await tx
    .select({
      worktreeId: cloud_agent_worktrees.worktree_id,
      sessionManifest: cloud_agent_worktrees.session_manifest,
    })
    .from(cloud_agent_worktrees)
    .where(inArray(cloud_agent_worktrees.worktree_id, ids))
    .orderBy(asc(cloud_agent_worktrees.worktree_id))
    .for('update');
  return new Map(rows.map(row => [row.worktreeId, row.sessionManifest]));
}

/**
 * Removes deleted chats from every workspace manifest they belong to, inside the caller's
 * transaction. The caller already holds the workspace locks from `lockWorktreeManifests`, so a
 * concurrent append cannot lose this removal. A workspace that disappeared is ignored.
 */
export async function removeDeletedSessionsFromManifests(
  tx: WorktreeTransaction,
  rows: readonly DeletedManifestSession[],
  lockedManifests?: ReadonlyMap<string, unknown>
): Promise<void> {
  const byWorktree = worktreesBySession(rows);
  if (byWorktree.size === 0) return;

  const manifests = new Map<string, unknown>();
  const missingIds: string[] = [];
  for (const worktreeId of byWorktree.keys()) {
    if (lockedManifests?.has(worktreeId)) {
      manifests.set(worktreeId, lockedManifests.get(worktreeId));
    } else {
      missingIds.push(worktreeId);
    }
  }
  if (missingIds.length > 0) {
    missingIds.sort();
    const fetched = await tx
      .select({
        worktreeId: cloud_agent_worktrees.worktree_id,
        sessionManifest: cloud_agent_worktrees.session_manifest,
      })
      .from(cloud_agent_worktrees)
      .where(inArray(cloud_agent_worktrees.worktree_id, missingIds))
      .orderBy(asc(cloud_agent_worktrees.worktree_id))
      .for('update');
    for (const row of fetched) manifests.set(row.worktreeId, row.sessionManifest);
  }

  const updates: { worktree_id: string; session_manifest: unknown }[] = [];
  for (const [worktreeId, sessionIds] of byWorktree) {
    if (!manifests.has(worktreeId)) continue;
    const current = readWorktreeSessionManifest(manifests.get(worktreeId));
    if (!current.valid) {
      console.warn(JSON.stringify({ event: 'worktree_session_manifest_invalid', worktreeId }));
    }
    const next = removeWorktreeSessionManifestSessions(current.entries, sessionIds);
    if (next.length === current.entries.length) continue;
    updates.push({ worktree_id: worktreeId, session_manifest: next });
  }
  if (updates.length === 0) return;
  await tx.execute(sql`
    UPDATE ${cloud_agent_worktrees} AS worktree
    SET session_manifest = update_values.session_manifest,
        updated_at = now()
    FROM jsonb_to_recordset(${JSON.stringify(updates)}::jsonb) AS update_values(
      worktree_id text,
      session_manifest jsonb
    )
    WHERE worktree.worktree_id = update_values.worktree_id
  `);
}

/**
 * The hosted identity of a chat, for the share routes. The workspace manifest is the authority; a
 * chat the manifest does not carry (a standalone hosted chat, or a workspace row that predates the
 * registry) keeps its Cloud Agent runtime id from the legacy row.
 */
export async function findHostedShareIdentity(
  db: Pick<WorkerDb, 'select'>,
  params: { kiloUserId: string; kiloSessionId: string }
): Promise<{
  cloudAgentSessionId: string;
  organizationId: string | null;
  /** The manifest workspace that names the chat, or null when only a legacy row carried it. */
  worktreeId: string | null;
} | null> {
  const [worktree] = await db
    .select({
      worktreeId: cloud_agent_worktrees.worktree_id,
      organizationId: cloud_agent_worktrees.organization_id,
      sessionManifest: cloud_agent_worktrees.session_manifest,
    })
    .from(cloud_agent_worktrees)
    .where(
      and(
        eq(cloud_agent_worktrees.kilo_user_id, params.kiloUserId),
        isNull(cloud_agent_worktrees.deletion_started_at),
        isNull(cloud_agent_worktrees.deletion_completed_at),
        sessionManifestContainsSession('sessionId', params.kiloSessionId)
      )
    )
    .limit(1);
  if (worktree !== undefined) {
    const entry = readWorktreeSessionManifest(worktree.sessionManifest).entries.find(
      item => item.sessionId === params.kiloSessionId
    );
    if (entry !== undefined) {
      return {
        cloudAgentSessionId: entry.cloudAgentSessionId,
        organizationId: worktree.organizationId,
        worktreeId: worktree.worktreeId,
      };
    }
  }
  const [row] = await db
    .select({
      cloudAgentSessionId: cli_sessions_v2.cloud_agent_session_id,
      organizationId: cli_sessions_v2.organization_id,
    })
    .from(cli_sessions_v2)
    .where(
      and(
        eq(cli_sessions_v2.session_id, params.kiloSessionId),
        eq(cli_sessions_v2.kilo_user_id, params.kiloUserId),
        isNotNull(cli_sessions_v2.cloud_agent_session_id)
      )
    )
    .limit(1);
  return row?.cloudAgentSessionId
    ? {
        cloudAgentSessionId: row.cloudAgentSessionId,
        organizationId: row.organizationId,
        worktreeId: null,
      }
    : null;
}

/** The repository a hosted session's workspace has checked out, for public share metadata. */
export async function findHostedSessionRepository(
  db: Pick<WorkerDb, 'select'>,
  params: { kiloUserId: string; cloudAgentSessionId: string }
): Promise<{ gitUrl: string | null; gitBranch: string | null } | null> {
  const [row] = await db
    .select({
      gitUrl: cloud_agent_worktrees.git_url,
      gitBranch: cloud_agent_worktrees.git_branch,
      sessionManifest: cloud_agent_worktrees.session_manifest,
    })
    .from(cloud_agent_worktrees)
    .where(
      and(
        eq(cloud_agent_worktrees.kilo_user_id, params.kiloUserId),
        isNull(cloud_agent_worktrees.deletion_started_at),
        sessionManifestContainsSession('cloudAgentSessionId', params.cloudAgentSessionId)
      )
    )
    .limit(1);
  return row === undefined ? null : { gitUrl: row.gitUrl, gitBranch: row.gitBranch };
}
