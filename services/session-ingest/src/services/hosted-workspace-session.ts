import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm';
import type { WorkerDb } from '@kilocode/db/client';
import {
  cli_session_retirements,
  cli_sessions_v2,
  cloud_agent_worktrees,
} from '@kilocode/db/schema';
import {
  PERSONAL_SESSION_TENANT_CONFLICT,
  WORKSPACE_DELETING,
  WORKSPACE_IDENTITY_CONFLICT,
  WORKSPACE_REQUIRES_ROOT_SESSION,
  type CloudAgentWorktreeId,
  type DeleteHostedWorkspaceSessionParams,
} from '@kilocode/session-ingest-contracts';
import { hasOrganizationAccess } from '@kilocode/worker-utils';
import { removeDeletedSessionsFromManifests } from './worktree-session-manifest';
import { recordHostedDeleteBindings } from './hosted-delete-ledger';
import { revokeSessionShareGenerations } from './session-share-token';
import { lockSessionRetirement } from './session-row';
import { SessionDeleteRaceError } from './session-delete-serialization';

type SessionTransaction = Parameters<Parameters<WorkerDb['transaction']>[0]>[0];

type SessionDeleteRow = {
  session_id: string;
  cloud_agent_worktree_id: string | null;
  parent_session_id: string | null;
  organization_id: string | null;
  cloud_agent_session_id: string | null;
  git_url: string | null;
  git_branch: string | null;
  created_on_platform: string;
};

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

export async function lockSessionWorkspaces(
  tx: SessionTransaction,
  kiloUserId: string,
  rows: readonly Pick<SessionDeleteRow, 'cloud_agent_worktree_id'>[]
): Promise<void> {
  const worktreeIds = rows.flatMap(row =>
    row.cloud_agent_worktree_id == null ? [] : [row.cloud_agent_worktree_id]
  );
  if (worktreeIds.length === 0) return;
  await tx
    .select({ worktreeId: cloud_agent_worktrees.worktree_id })
    .from(cloud_agent_worktrees)
    .where(
      and(
        inArray(cloud_agent_worktrees.worktree_id, [...new Set(worktreeIds)]),
        eq(cloud_agent_worktrees.kilo_user_id, kiloUserId)
      )
    )
    .orderBy(asc(cloud_agent_worktrees.worktree_id))
    .for('update');
}

export async function removeWorkspaceSessionTabs(
  tx: SessionTransaction,
  kiloUserId: string,
  row: Pick<SessionDeleteRow, 'session_id' | 'cloud_agent_worktree_id'>
): Promise<void> {
  if (row.cloud_agent_worktree_id == null) return;
  await tx
    .update(cloud_agent_worktrees)
    .set({
      closed_session_ids: sql`array_remove(${cloud_agent_worktrees.closed_session_ids}, ${row.session_id})`,
      tab_order: sql`array_remove(${cloud_agent_worktrees.tab_order}, ${row.session_id})`,
    })
    .where(
      and(
        eq(cloud_agent_worktrees.worktree_id, row.cloud_agent_worktree_id),
        eq(cloud_agent_worktrees.kilo_user_id, kiloUserId),
        sql`${row.session_id} = ANY(${cloud_agent_worktrees.closed_session_ids} || ${cloud_agent_worktrees.tab_order})`
      )
    );
}

export async function removeWorkspaceSessionTabsBatch(
  tx: SessionTransaction,
  kiloUserId: string,
  rows: readonly Pick<SessionDeleteRow, 'session_id' | 'cloud_agent_worktree_id'>[]
): Promise<void> {
  const sessionsByWorktree = new Map<string, Set<string>>();
  for (const row of rows) {
    if (row.cloud_agent_worktree_id == null) continue;
    let sessionIds = sessionsByWorktree.get(row.cloud_agent_worktree_id);
    if (sessionIds === undefined) {
      sessionIds = new Set();
      sessionsByWorktree.set(row.cloud_agent_worktree_id, sessionIds);
    }
    sessionIds.add(row.session_id);
  }

  for (const worktreeId of [...sessionsByWorktree.keys()].sort()) {
    const sessionIds = [...(sessionsByWorktree.get(worktreeId) ?? [])].sort();
    if (sessionIds.length === 0) continue;
    await tx
      .update(cloud_agent_worktrees)
      .set({
        closed_session_ids: sql`COALESCE(ARRAY(SELECT tab FROM unnest(${cloud_agent_worktrees.closed_session_ids}) WITH ORDINALITY AS tabs(tab, ord) WHERE tab <> ALL(${sql.param(sessionIds)}::text[]) ORDER BY ord), '{}'::text[])`,
        tab_order: sql`COALESCE(ARRAY(SELECT tab FROM unnest(${cloud_agent_worktrees.tab_order}) WITH ORDINALITY AS tabs(tab, ord) WHERE tab <> ALL(${sql.param(sessionIds)}::text[]) ORDER BY ord), '{}'::text[])`,
      })
      .where(
        and(
          eq(cloud_agent_worktrees.worktree_id, worktreeId),
          eq(cloud_agent_worktrees.kilo_user_id, kiloUserId),
          sql`(${cloud_agent_worktrees.closed_session_ids} && ${sql.param(sessionIds)}::text[] OR ${cloud_agent_worktrees.tab_order} && ${sql.param(sessionIds)}::text[])`
        )
      );
  }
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
    requirePersonalSubtree?: true;
    organizationId?: string | null;
  }
): Promise<CloudAgentWorktreeId | null> {
  const workspaceId = (params.row.cloud_agent_worktree_id ?? null) as CloudAgentWorktreeId | null;
  if (workspaceId === null || params.row.parent_session_id !== null) return null;

  const expectedOrganizationId = params.requirePersonalSubtree
    ? null
    : (params.organizationId ?? null);
  const [worktree] = await tx
    .select({
      deletionStartedAt: cloud_agent_worktrees.deletion_started_at,
      organizationId: cloud_agent_worktrees.organization_id,
      ownerId: cloud_agent_worktrees.kilo_user_id,
      version: cloud_agent_worktrees.version,
    })
    .from(cloud_agent_worktrees)
    .where(eq(cloud_agent_worktrees.worktree_id, workspaceId))
    .limit(1)
    .for('update');
  if (worktree?.deletionStartedAt != null) {
    throw new HostedWorkspaceSessionDeleteError(WORKSPACE_DELETING);
  }
  if (params.requirePersonalSubtree) {
    if (worktree?.ownerId !== params.kiloUserId || worktree.organizationId !== null) {
      throw new HostedWorkspaceSessionDeleteError(PERSONAL_SESSION_TENANT_CONFLICT);
    }
  } else if (
    worktree?.ownerId !== params.kiloUserId ||
    worktree.organizationId !== expectedOrganizationId
  ) {
    throw new HostedWorkspaceSessionDeleteError(WORKSPACE_IDENTITY_CONFLICT);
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
  if (roots.length < 2 && (worktree?.version ?? 1) < 2) {
    // A version 2 workspace exists before its first chat and outlives its last
    // one; deleting the last chat keeps the workspace and its compute. Legacy
    // chat workspaces keep the confirmation-and-delete behavior unchanged.
    throw new HostedWorkspaceSessionDeleteError(WORKSPACE_REQUIRES_ROOT_SESSION);
  }
  return workspaceId;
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
        organization_id: cli_sessions_v2.organization_id,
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
    return {
      workspaceId: await lockAndAssertWorkspaceRootSurvives(tx, {
        ...params,
        row,
        organizationId: row.organization_id,
      }),
    };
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
  return db.transaction(async tx => {
    const expectedOrganizationId = params.requirePersonalSubtree
      ? null
      : (params.organizationId ?? null);
    if (params.requirePersonalSubtree && params.organizationId != null) {
      throw new HostedWorkspaceSessionDeleteError(PERSONAL_SESSION_TENANT_CONFLICT);
    }
    if (expectedOrganizationId !== null) {
      const authorized = await hasOrganizationAccess(tx, {
        kiloUserId: params.kiloUserId,
        organizationId: expectedOrganizationId,
      });
      if (!authorized) throw new HostedWorkspaceSessionDeleteError(WORKSPACE_IDENTITY_CONFLICT);
    }
    // Read the immutable workspace identity without taking a row lock. The
    // guard below locks worktree -> roots (including this target) in the same
    // order as every other workspace deletion path.
    const [row] = await tx
      .select({
        session_id: cli_sessions_v2.session_id,
        cloud_agent_session_id: cli_sessions_v2.cloud_agent_session_id,
        cloud_agent_worktree_id: cli_sessions_v2.cloud_agent_worktree_id,
        parent_session_id: cli_sessions_v2.parent_session_id,
        organization_id: cli_sessions_v2.organization_id,
      })
      .from(cli_sessions_v2)
      .where(
        and(
          eq(cli_sessions_v2.kilo_user_id, params.kiloUserId),
          eq(cli_sessions_v2.session_id, params.sessionId)
        )
      )
      .limit(1);
    if (!row) {
      if (params.requirePersonalSubtree) {
        const [retired] = await tx
          .select({ id: cli_session_retirements.session_id })
          .from(cli_session_retirements)
          .where(
            and(
              eq(cli_session_retirements.kilo_user_id, params.kiloUserId),
              eq(cli_session_retirements.session_id, params.sessionId),
              eq(cli_session_retirements.erase_root_session_id, params.sessionId)
            )
          )
          .limit(1);
        if (!retired) throw new HostedWorkspaceSessionDeleteError(WORKSPACE_IDENTITY_CONFLICT);
      }
      return { deleted: false, deletedSessionIds: [], rows: [] };
    }
    if (
      row.cloud_agent_session_id !== params.cloudAgentSessionId ||
      row.cloud_agent_worktree_id !== params.workspaceId ||
      row.parent_session_id !== null
    ) {
      throw new HostedWorkspaceSessionDeleteError(WORKSPACE_IDENTITY_CONFLICT);
    }
    if (params.requirePersonalSubtree) {
      if (row.organization_id !== null) {
        throw new HostedWorkspaceSessionDeleteError(PERSONAL_SESSION_TENANT_CONFLICT);
      }
    } else if (row.organization_id !== expectedOrganizationId) {
      throw new HostedWorkspaceSessionDeleteError(WORKSPACE_IDENTITY_CONFLICT);
    }
    if (!params.requirePersonalSubtree) {
      await lockAndAssertWorkspaceRootSurvives(tx, {
        ...params,
        row,
        organizationId: expectedOrganizationId,
      });
    }

    const readTree = () =>
      tx.execute<{ session_id: string; depth: number }>(sql`
      WITH RECURSIVE tree AS (
        SELECT session_id, parent_session_id, 0 AS depth, ARRAY[session_id] AS path
        FROM ${cli_sessions_v2}
        WHERE session_id = ${params.sessionId} AND kilo_user_id = ${params.kiloUserId}
        UNION ALL
        SELECT child.session_id, child.parent_session_id, tree.depth + 1, tree.path || child.session_id
        FROM ${cli_sessions_v2} child
        INNER JOIN tree ON child.parent_session_id = tree.session_id
          AND child.kilo_user_id = ${params.kiloUserId}
        WHERE NOT (child.session_id = ANY(tree.path)) AND tree.depth < 10
      )
      SELECT session_id, depth FROM tree ORDER BY depth DESC ${params.requirePersonalSubtree ? sql`, session_id` : sql``}
    `);
    const tree = await readTree();
    const orderedSessionIds = tree.rows.map(entry => entry.session_id);
    if (!orderedSessionIds.includes(params.sessionId)) {
      if (params.requirePersonalSubtree) throw new SessionDeleteRaceError();
      throw new HostedWorkspaceSessionDeleteError(WORKSPACE_IDENTITY_CONFLICT);
    }
    if (params.requirePersonalSubtree) {
      await lockSessionRetirement(tx, params.kiloUserId, orderedSessionIds);
      await lockAndAssertWorkspaceRootSurvives(tx, { ...params, row });
    }

    const selected = tx
      .select({
        session_id: cli_sessions_v2.session_id,
        parent_session_id: cli_sessions_v2.parent_session_id,
        cloud_agent_worktree_id: cli_sessions_v2.cloud_agent_worktree_id,
        organization_id: cli_sessions_v2.organization_id,
        cloud_agent_session_id: cli_sessions_v2.cloud_agent_session_id,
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
    const rows = await selected.orderBy(asc(cli_sessions_v2.session_id)).for('update');
    if (params.requirePersonalSubtree) {
      if (rows.some(candidate => candidate.organization_id !== null)) {
        throw new HostedWorkspaceSessionDeleteError(PERSONAL_SESSION_TENANT_CONFLICT);
      }
      const current = await readTree();
      if (
        rows.length !== orderedSessionIds.length ||
        current.rows.length !== orderedSessionIds.length ||
        current.rows.some((candidate, index) => candidate.session_id !== orderedSessionIds[index])
      ) {
        throw new SessionDeleteRaceError();
      }
    } else if (
      rows.length !== orderedSessionIds.length ||
      rows.some(candidate => candidate.organization_id !== expectedOrganizationId)
    ) {
      throw new HostedWorkspaceSessionDeleteError(WORKSPACE_IDENTITY_CONFLICT);
    }

    await removeWorkspaceSessionTabsBatch(tx, params.kiloUserId, rows);
    const tenantCondition =
      expectedOrganizationId === null
        ? isNull(cli_sessions_v2.organization_id)
        : eq(cli_sessions_v2.organization_id, expectedOrganizationId);
    await tx
      .delete(cli_sessions_v2)
      .where(
        and(
          eq(cli_sessions_v2.kilo_user_id, params.kiloUserId),
          tenantCondition,
          sql`${cli_sessions_v2.session_id} = ANY(${sql.param(orderedSessionIds)}::text[])`
        )
      );
    await revokeSessionShareGenerations(tx, {
      kiloUserId: params.kiloUserId,
      sessionIds: orderedSessionIds,
    });
    if (params.requirePersonalSubtree) {
      await tx.execute(sql`
        INSERT INTO ${cli_session_retirements}
          (kilo_user_id, session_id, erase_root_session_id, erase_after)
        SELECT ${params.kiloUserId}, id, ${params.sessionId}, now()
        FROM unnest(${sql.param(orderedSessionIds)}::text[]) AS sessions(id)
      `);
    }
    await removeDeletedSessionsFromManifests(
      tx,
      orderedSessionIds.map(sessionId => ({
        session_id: sessionId,
        cloud_agent_worktree_id: params.workspaceId,
      }))
    );
    await recordHostedDeleteBindings(tx, {
      kiloUserId: params.kiloUserId,
      sessionId: params.sessionId,
      organizationId: expectedOrganizationId,
      bindings: [
        {
          kiloSessionId: params.sessionId,
          organizationId: expectedOrganizationId,
          cloudAgentSessionId: params.cloudAgentSessionId,
        },
      ],
    });

    return { deleted: true, deletedSessionIds: orderedSessionIds, rows };
  });
}
