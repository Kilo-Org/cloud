import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm';
import type { WorkerDb } from '@kilocode/db/client';
import { cli_sessions_v2, cloud_agent_worktrees } from '@kilocode/db/schema';
import {
  PERSONAL_SESSION_TENANT_CONFLICT,
  WORKSPACE_DELETING,
  WORKSPACE_IDENTITY_CONFLICT,
  WORKSPACE_REQUIRES_ROOT_SESSION,
  type CloudAgentWorktreeId,
  type DeleteHostedWorkspaceSessionParams,
  type DeletePersonalSessionTreeForCloudAgentParams,
} from '@kilocode/session-ingest-contracts';

type SessionTransaction = Parameters<Parameters<WorkerDb['transaction']>[0]>[0];

export type SessionDeleteRow = {
  session_id: string;
  parent_session_id: string | null;
  organization_id: string | null;
  git_url: string | null;
  git_branch: string | null;
  created_on_platform: string;
};

type LockedSessionRow = SessionDeleteRow & { depth: number };

export type PersonalSessionTreeDeleteResult = {
  deletedSessionIds: string[];
  rows: SessionDeleteRow[];
};

/** PostgreSQL race classes that abort a session-tree delete without any partial effect. */
const SERIALIZATION_FAILURE = '40001';
const DEADLOCK_DETECTED = '40P01';
const FOREIGN_KEY_VIOLATION = '23503';
const SESSION_TREE_PARENT_CONSTRAINT = 'cli_sessions_v2_parent_session_id_kilo_user_id_fk';

export type WorkspaceRootRow = {
  session_id: string;
  cloud_agent_session_id: string | null;
  cloud_agent_worktree_id: string | null;
  parent_session_id: string | null;
};

export class HostedWorkspaceSessionDeleteError extends Error {
  readonly code:
    | typeof WORKSPACE_REQUIRES_ROOT_SESSION
    | typeof WORKSPACE_DELETING
    | typeof WORKSPACE_IDENTITY_CONFLICT
    | typeof PERSONAL_SESSION_TENANT_CONFLICT;

  constructor(code: HostedWorkspaceSessionDeleteError['code']) {
    super(code);
    this.name = 'HostedWorkspaceSessionDeleteError';
    this.code = code;
  }
}

function driverField(error: unknown, read: (value: object) => unknown): string | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 4; depth += 1) {
    if (typeof current !== 'object' || current === null) return undefined;
    const value = read(current);
    if (typeof value === 'string') return value;
    current =
      'cause' in current ? current.cause : 'originalError' in current ? current.originalError : undefined;
  }
  return undefined;
}

/** A concurrent insert under the locked tree or a repeatable-read conflict, both safe to refuse. */
function isSessionTreeRace(error: unknown): boolean {
  const code = driverField(error, value => ('code' in value ? value.code : undefined));
  if (code === SERIALIZATION_FAILURE || code === DEADLOCK_DETECTED) return true;
  return (
    code === FOREIGN_KEY_VIOLATION &&
    driverField(error, value => ('constraint' in value ? value.constraint : undefined)) ===
      SESSION_TREE_PARENT_CONSTRAINT
  );
}

/**
 * Locks one workspace and its hosted roots, then rejects a destructive delete
 * that would leave an active workspace without a root session.
 *
 * Roots are locked in a deterministic order so two concurrent final-root
 * deletes serialize: the second transaction observes the first delete and is
 * rejected instead of leaving the workspace rootless. A root without a
 * workspace identity is not a workspace root and is not guarded.
 */
export async function lockAndAssertWorkspaceRootSurvives(
  tx: SessionTransaction,
  params: {
    kiloUserId: string;
    row: WorkspaceRootRow;
  }
): Promise<CloudAgentWorktreeId | null> {
  const workspaceId = (params.row.cloud_agent_worktree_id ?? null) as CloudAgentWorktreeId | null;
  if (workspaceId === null || params.row.parent_session_id !== null) return null;

  const [worktree] = await tx
    .select({ deletionStartedAt: cloud_agent_worktrees.deletion_started_at })
    .from(cloud_agent_worktrees)
    .where(eq(cloud_agent_worktrees.worktree_id, workspaceId))
    .limit(1)
    .for('update');
  if (worktree?.deletionStartedAt != null) {
    throw new HostedWorkspaceSessionDeleteError(WORKSPACE_DELETING);
  }

  const roots = await tx
    .select({
      sessionId: cli_sessions_v2.session_id,
      cloudAgentSessionId: cli_sessions_v2.cloud_agent_session_id,
      worktreeId: cli_sessions_v2.cloud_agent_worktree_id,
      parentSessionId: cli_sessions_v2.parent_session_id,
    })
    .from(cli_sessions_v2)
    .where(
      and(
        eq(cli_sessions_v2.kilo_user_id, params.kiloUserId),
        eq(cli_sessions_v2.cloud_agent_worktree_id, workspaceId),
        isNull(cli_sessions_v2.parent_session_id)
      )
    )
    .orderBy(asc(cli_sessions_v2.session_id))
    .for('update');

  const target = roots.find(root => root.sessionId === params.row.session_id);
  if (
    target === undefined ||
    target.cloudAgentSessionId !== params.row.cloud_agent_session_id ||
    target.worktreeId !== workspaceId
  ) {
    throw new HostedWorkspaceSessionDeleteError(WORKSPACE_IDENTITY_CONFLICT);
  }
  if (roots.length < 2) {
    throw new HostedWorkspaceSessionDeleteError(WORKSPACE_REQUIRES_ROOT_SESSION);
  }
  return workspaceId;
}

/** The owned tree rooted at one session, bounded to the same owner and depth 10. */
function ownedSessionTree(kiloUserId: string, sessionId: string) {
  return sql`
    WITH RECURSIVE tree AS (
      SELECT
        session_id,
        parent_session_id,
        kilo_user_id,
        organization_id,
        git_url,
        git_branch,
        created_on_platform,
        0 AS depth,
        ARRAY[session_id] AS path
      FROM ${cli_sessions_v2}
      WHERE session_id = ${sessionId} AND kilo_user_id = ${kiloUserId}
      UNION ALL
      SELECT
        c.session_id,
        c.parent_session_id,
        c.kilo_user_id,
        c.organization_id,
        c.git_url,
        c.git_branch,
        c.created_on_platform,
        t.depth + 1,
        t.path || c.session_id
      FROM ${cli_sessions_v2} c
      INNER JOIN tree t ON c.parent_session_id = t.session_id AND c.kilo_user_id = t.kilo_user_id
      WHERE NOT (c.session_id = ANY(t.path)) AND t.depth < 10
    )
  `;
}

/**
 * Locks every row of one owned session subtree and refuses the whole delete when any row belongs
 * to an organization. `FOR UPDATE` serializes concurrent delete/reparent writers, and a child
 * inserted after discovery aborts the transaction on the parent foreign key instead of leaving a
 * partial delete.
 */
async function lockOwnedPersonalSubtree(
  tx: SessionTransaction,
  params: { kiloUserId: string; sessionId: string }
): Promise<LockedSessionRow[]> {
  const tree = await tx.execute<{ session_id: string; depth: number }>(sql`
    ${ownedSessionTree(params.kiloUserId, params.sessionId)}
    SELECT session_id, depth FROM tree ORDER BY depth DESC, session_id
  `);
  if (tree.rows.length === 0) return [];
  const depthById = new Map(tree.rows.map(entry => [entry.session_id, entry.depth]));
  const ids = tree.rows.map(entry => entry.session_id);
  const rows = await tx
    .select({
      session_id: cli_sessions_v2.session_id,
      parent_session_id: cli_sessions_v2.parent_session_id,
      organization_id: cli_sessions_v2.organization_id,
      git_url: cli_sessions_v2.git_url,
      git_branch: cli_sessions_v2.git_branch,
      created_on_platform: cli_sessions_v2.created_on_platform,
    })
    .from(cli_sessions_v2)
    .where(
      and(
        eq(cli_sessions_v2.kilo_user_id, params.kiloUserId),
        inArray(cli_sessions_v2.session_id, ids)
      )
    )
    .orderBy(asc(cli_sessions_v2.session_id))
    .for('update');
  if (rows.length !== ids.length) {
    throw new HostedWorkspaceSessionDeleteError(WORKSPACE_IDENTITY_CONFLICT);
  }
  if (rows.some(row => row.organization_id !== null)) {
    throw new HostedWorkspaceSessionDeleteError(PERSONAL_SESSION_TENANT_CONFLICT);
  }
  return rows
    .map(row => ({ ...row, depth: depthById.get(row.session_id) ?? 0 }))
    .sort((a, b) => b.depth - a.depth || a.session_id.localeCompare(b.session_id));
}

/** Runs one session-tree delete transaction, turning a tree race into a stable conflict. */
async function inTreeTransaction<T>(
  db: WorkerDb,
  run: (tx: SessionTransaction) => Promise<T>
): Promise<T> {
  try {
    return await db.transaction(run);
  } catch (error) {
    if (isSessionTreeRace(error)) {
      throw new HostedWorkspaceSessionDeleteError(WORKSPACE_IDENTITY_CONFLICT);
    }
    throw error;
  }
}

/**
 * Checks whether a session delete would remove the final hosted root. The
 * caller owns authorization; this only answers the workspace invariant.
 */
export async function assertHostedWorkspaceSessionDeletable(
  db: WorkerDb,
  params: {
    kiloUserId: string;
    sessionId: string;
    cloudAgentSessionId: string;
  }
): Promise<{ workspaceId: CloudAgentWorktreeId | null }> {
  return db.transaction(async tx => {
    // Read the immutable workspace identity without taking a row lock. The
    // guard below locks worktree -> roots (including this target) in the same
    // order as HTTP deletes and whole-workspace deletion.
    const [row] = await tx
      .select({
        session_id: cli_sessions_v2.session_id,
        cloud_agent_session_id: cli_sessions_v2.cloud_agent_session_id,
        cloud_agent_worktree_id: cli_sessions_v2.cloud_agent_worktree_id,
        parent_session_id: cli_sessions_v2.parent_session_id,
      })
      .from(cli_sessions_v2)
      .where(
        and(
          eq(cli_sessions_v2.kilo_user_id, params.kiloUserId),
          eq(cli_sessions_v2.session_id, params.sessionId)
        )
      )
      .limit(1);
    if (!row) return { workspaceId: null };
    if (row.cloud_agent_session_id !== params.cloudAgentSessionId) {
      throw new HostedWorkspaceSessionDeleteError(WORKSPACE_IDENTITY_CONFLICT);
    }
    return { workspaceId: await lockAndAssertWorkspaceRootSurvives(tx, { ...params, row }) };
  });
}

/**
 * Deletes one hosted root, its descendants, and the ownership rows in one
 * transaction. Refuses the final root of an active workspace. Returns the
 * deleted rows so the caller can clear ingest storage and publish deletion
 * events after the commit.
 */
export async function deleteHostedWorkspaceSessionRows(
  db: WorkerDb,
  params: DeleteHostedWorkspaceSessionParams
): Promise<{
  deleted: boolean;
  deletedSessionIds: string[];
  rows: SessionDeleteRow[];
}> {
  return inTreeTransaction(db, async tx => {
    // Read the immutable workspace identity without taking a row lock. The
    // guard below locks worktree -> roots (including this target) in the same
    // order as every other workspace deletion path.
    const [row] = await tx
      .select({
        session_id: cli_sessions_v2.session_id,
        cloud_agent_session_id: cli_sessions_v2.cloud_agent_session_id,
        cloud_agent_worktree_id: cli_sessions_v2.cloud_agent_worktree_id,
        parent_session_id: cli_sessions_v2.parent_session_id,
      })
      .from(cli_sessions_v2)
      .where(
        and(
          eq(cli_sessions_v2.kilo_user_id, params.kiloUserId),
          eq(cli_sessions_v2.session_id, params.sessionId)
        )
      )
      .limit(1);
    if (!row) return { deleted: false, deletedSessionIds: [], rows: [] };
    if (
      row.cloud_agent_session_id !== params.cloudAgentSessionId ||
      row.cloud_agent_worktree_id !== params.workspaceId ||
      row.parent_session_id !== null
    ) {
      throw new HostedWorkspaceSessionDeleteError(WORKSPACE_IDENTITY_CONFLICT);
    }
    await lockAndAssertWorkspaceRootSurvives(tx, { ...params, row });

    let orderedSessionIds: string[];
    if (params.requirePersonalSubtree === true) {
      // The personal arm locks and validates the whole erased subtree before any delete, so a
      // same-owner organization descendant refuses the request unchanged.
      const locked = await lockOwnedPersonalSubtree(tx, {
        kiloUserId: params.kiloUserId,
        sessionId: params.sessionId,
      });
      if (locked.length === 0) {
        throw new HostedWorkspaceSessionDeleteError(WORKSPACE_IDENTITY_CONFLICT);
      }
      orderedSessionIds = locked.map(entry => entry.session_id);
    } else {
      const tree = await tx.execute<{ session_id: string; depth: number }>(sql`
        ${ownedSessionTree(params.kiloUserId, params.sessionId)}
        SELECT session_id, depth FROM tree ORDER BY depth DESC, session_id
      `);
      orderedSessionIds = tree.rows.map(entry => entry.session_id);
      if (!orderedSessionIds.includes(params.sessionId)) {
        throw new HostedWorkspaceSessionDeleteError(WORKSPACE_IDENTITY_CONFLICT);
      }
    }

    const rows = await tx
      .select({
        session_id: cli_sessions_v2.session_id,
        parent_session_id: cli_sessions_v2.parent_session_id,
        organization_id: cli_sessions_v2.organization_id,
        git_url: cli_sessions_v2.git_url,
        git_branch: cli_sessions_v2.git_branch,
        created_on_platform: cli_sessions_v2.created_on_platform,
      })
      .from(cli_sessions_v2)
      .where(
        and(
          eq(cli_sessions_v2.kilo_user_id, params.kiloUserId),
          inArray(cli_sessions_v2.session_id, orderedSessionIds)
        )
      );

    for (const sessionId of orderedSessionIds) {
      await tx
        .delete(cli_sessions_v2)
        .where(
          and(
            eq(cli_sessions_v2.session_id, sessionId),
            eq(cli_sessions_v2.kilo_user_id, params.kiloUserId)
          )
        );
    }

    return { deleted: true, deletedSessionIds: orderedSessionIds, rows };
  });
}

/**
 * Deletes one exact personal Cloud Agent session's owned subtree under one writer-serialized
 * transaction. The target must be the caller's row and match the bound Cloud Agent session id.
 * Any organization row in the erased tree, or the final-root invariant of a workspace root,
 * refuses the whole request before a row is deleted.
 */
export async function deletePersonalSessionTreeRows(
  db: WorkerDb,
  params: DeletePersonalSessionTreeForCloudAgentParams
): Promise<PersonalSessionTreeDeleteResult> {
  return inTreeTransaction(db, async tx => {
    const [target] = await tx
      .select({
        session_id: cli_sessions_v2.session_id,
        cloud_agent_session_id: cli_sessions_v2.cloud_agent_session_id,
        cloud_agent_worktree_id: cli_sessions_v2.cloud_agent_worktree_id,
        parent_session_id: cli_sessions_v2.parent_session_id,
      })
      .from(cli_sessions_v2)
      .where(
        and(
          eq(cli_sessions_v2.kilo_user_id, params.kiloUserId),
          eq(cli_sessions_v2.session_id, params.sessionId)
        )
      )
      .limit(1);
    if (!target) return { deletedSessionIds: [], rows: [] };
    if (target.cloud_agent_session_id !== params.cloudAgentSessionId) {
      throw new HostedWorkspaceSessionDeleteError(WORKSPACE_IDENTITY_CONFLICT);
    }
    if (target.cloud_agent_worktree_id !== null && target.parent_session_id === null) {
      await lockAndAssertWorkspaceRootSurvives(tx, {
        kiloUserId: params.kiloUserId,
        row: target,
      });
    }
    const locked = await lockOwnedPersonalSubtree(tx, {
      kiloUserId: params.kiloUserId,
      sessionId: params.sessionId,
    });
    if (locked.length === 0) {
      throw new HostedWorkspaceSessionDeleteError(WORKSPACE_IDENTITY_CONFLICT);
    }
    for (const row of locked) {
      await tx
        .delete(cli_sessions_v2)
        .where(
          and(
            eq(cli_sessions_v2.session_id, row.session_id),
            eq(cli_sessions_v2.kilo_user_id, params.kiloUserId)
          )
        );
    }
    return {
      deletedSessionIds: locked.map(row => row.session_id),
      rows: locked.map(row => ({
        session_id: row.session_id,
        parent_session_id: row.parent_session_id,
        organization_id: row.organization_id,
        git_url: row.git_url,
        git_branch: row.git_branch,
        created_on_platform: row.created_on_platform,
      })),
    };
  });
}
