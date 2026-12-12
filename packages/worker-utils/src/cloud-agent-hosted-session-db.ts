import type { WorkerDb } from '@kilocode/db/client';
import {
  cli_session_retirements,
  cli_sessions_v2,
  cloud_agent_worktrees,
  operation_ledgers,
} from '@kilocode/db/schema';
import {
  PERSONAL_SESSION_TENANT_CONFLICT,
  WORKSPACE_DELETING,
  WORKSPACE_IDENTITY_CONFLICT,
  WORKSPACE_REQUIRES_ROOT_SESSION,
  type AssertHostedWorkspaceSessionDeletableParams,
  type CloudAgentWorktreeId,
  type DeleteHostedWorkspaceSessionParams,
  type ManagedPersonalSessionDeleteParams,
} from '@kilocode/session-ingest-contracts';
import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm';
import {
  canCreateCliSessionForUser,
  hostedDeleteOperationKey,
  insertSessionRetirements,
  isSessionRetired,
  lockSessionRetirement,
  lockWorktreeManifests,
  readWorktreeSessionManifest,
  recordHostedDeleteBindings,
  removeDeletedSessionsFromManifests,
  removeWorkspaceSessionTabs,
  revokeSessionShareGenerations,
  runSessionDeleteTransaction,
  SessionDeleteRaceError,
  type DeletedSessionRow,
  type HostedTransaction,
} from './cloud-agent-hosted-common';

/**
 * PostgreSQL ownership of one hosted chat in a workspace after the Session Ingest write cutover.
 * A chat is a workspace manifest entry; its legacy `cli_sessions_v2` row may still exist for a
 * historical session and is deleted with it.
 */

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
  tx: Pick<HostedTransaction, 'select'>,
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

/**
 * The workspace identity of a chat being deleted, resolved from its legacy row or its manifest
 * entry. `null` means the chat has no workspace.
 */
async function findChatWorkspace(
  tx: Pick<HostedTransaction, 'select'>,
  kiloUserId: string,
  sessionId: string,
  workspaceId?: CloudAgentWorktreeId
): Promise<{
  worktreeId: CloudAgentWorktreeId | null;
  cloudAgentSessionId: string | null;
  organizationId: string | null;
  legacy: boolean;
}> {
  const [row] = await tx
    .select({
      worktreeId: cli_sessions_v2.cloud_agent_worktree_id,
      cloudAgentSessionId: cli_sessions_v2.cloud_agent_session_id,
      organizationId: cli_sessions_v2.organization_id,
      parentSessionId: cli_sessions_v2.parent_session_id,
    })
    .from(cli_sessions_v2)
    .where(
      and(eq(cli_sessions_v2.kilo_user_id, kiloUserId), eq(cli_sessions_v2.session_id, sessionId))
    )
    .limit(1);
  if (row) {
    return {
      worktreeId: row.worktreeId === null ? null : (row.worktreeId as CloudAgentWorktreeId),
      cloudAgentSessionId: row.cloudAgentSessionId,
      organizationId: row.organizationId,
      legacy: true,
    };
  }
  const [workspace] = await tx
    .select({
      worktreeId: cloud_agent_worktrees.worktree_id,
      sessionManifest: cloud_agent_worktrees.session_manifest,
      organizationId: cloud_agent_worktrees.organization_id,
      version: cloud_agent_worktrees.version,
      deletionStartedAt: cloud_agent_worktrees.deletion_started_at,
    })
    .from(cloud_agent_worktrees)
    .where(
      workspaceId === undefined
        ? and(
            eq(cloud_agent_worktrees.kilo_user_id, kiloUserId),
            sql`EXISTS (
              SELECT 1 FROM jsonb_array_elements(${cloud_agent_worktrees.session_manifest}) AS entry
              WHERE entry->>'sessionId' = ${sessionId}
            )`
          )
        : and(
            eq(cloud_agent_worktrees.worktree_id, workspaceId),
            eq(cloud_agent_worktrees.kilo_user_id, kiloUserId)
          )
    )
    .limit(1);
  if (!workspace)
    return { worktreeId: null, cloudAgentSessionId: null, organizationId: null, legacy: false };
  const entry = readWorktreeSessionManifest(workspace.sessionManifest).entries.find(
    item => item.sessionId === sessionId
  );
  if (!entry)
    return { worktreeId: null, cloudAgentSessionId: null, organizationId: null, legacy: false };
  return {
    worktreeId: workspace.worktreeId as CloudAgentWorktreeId,
    cloudAgentSessionId: entry.cloudAgentSessionId,
    organizationId: workspace.organizationId,
    legacy: false,
  };
}

/**
 * Locks one workspace and its hosted roots, then rejects a destructive delete that would leave an
 * active workspace without a root session. Roots are locked in a deterministic order so two
 * concurrent final-root deletes serialize.
 */
export async function lockAndAssertWorkspaceRootSurvives(
  tx: Pick<HostedTransaction, 'select'>,
  params: {
    kiloUserId: string;
    sessionId: string;
    cloudAgentSessionId: string;
    worktreeId: CloudAgentWorktreeId;
    requirePersonalSubtree?: true;
  }
): Promise<CloudAgentWorktreeId> {
  const workspaceId = params.worktreeId;
  const [worktree] = await tx
    .select({
      deletionStartedAt: cloud_agent_worktrees.deletion_started_at,
      organizationId: cloud_agent_worktrees.organization_id,
      ownerId: cloud_agent_worktrees.kilo_user_id,
      version: cloud_agent_worktrees.version,
      sessionManifest: cloud_agent_worktrees.session_manifest,
    })
    .from(cloud_agent_worktrees)
    .where(eq(cloud_agent_worktrees.worktree_id, workspaceId))
    .limit(1)
    .for('update');
  if (!worktree || worktree.ownerId !== params.kiloUserId) {
    throw new HostedWorkspaceSessionDeleteError(WORKSPACE_IDENTITY_CONFLICT);
  }
  if (worktree.deletionStartedAt != null) {
    throw new HostedWorkspaceSessionDeleteError(WORKSPACE_DELETING);
  }
  if (params.requirePersonalSubtree && worktree.organizationId !== null)
    throw new HostedWorkspaceSessionDeleteError(PERSONAL_SESSION_TENANT_CONFLICT);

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

  const vanifestRoots = readWorktreeSessionManifest(worktree.sessionManifest).entries;
  const targetInLegacy = roots.some(root => root.sessionId === params.sessionId);
  const targetInManifest = vanifestRoots.some(entry => entry.sessionId === params.sessionId);
  if (!targetInLegacy && !targetInManifest) {
    throw new HostedWorkspaceSessionDeleteError(WORKSPACE_IDENTITY_CONFLICT);
  }
  const otherRoots =
    roots.filter(root => root.sessionId !== params.sessionId).length +
    vanifestRoots.filter(entry => entry.sessionId !== params.sessionId).length;
  if (otherRoots < 1 && (worktree.version ?? 1) < 2) {
    // A version 2 workspace exists before its first chat and outlives its last one.
    throw new HostedWorkspaceSessionDeleteError(WORKSPACE_REQUIRES_ROOT_SESSION);
  }
  return workspaceId;
}

/**
 * Checks whether a session delete would remove the final hosted root. The caller owns
 * authorization; this only answers the workspace invariant.
 */
export async function assertHostedWorkspaceSessionDeletableRows(
  db: Pick<WorkerDb, 'transaction'>,
  params: AssertHostedWorkspaceSessionDeletableParams
): Promise<{ workspaceId: CloudAgentWorktreeId | null }> {
  return db.transaction(async tx => {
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
    if (row) {
      if (row.cloud_agent_session_id !== params.cloudAgentSessionId) {
        throw new HostedWorkspaceSessionDeleteError(WORKSPACE_IDENTITY_CONFLICT);
      }
      if (row.cloud_agent_worktree_id === null) return { workspaceId: null };
      return {
        workspaceId: await lockAndAssertWorkspaceRootSurvives(tx, {
          ...params,
          worktreeId: row.cloud_agent_worktree_id as CloudAgentWorktreeId,
        }),
      };
    }
    const chat = await findChatWorkspace(tx, params.kiloUserId, params.sessionId);
    if (chat.worktreeId === null) return { workspaceId: null };
    if (chat.cloudAgentSessionId !== params.cloudAgentSessionId) {
      throw new HostedWorkspaceSessionDeleteError(WORKSPACE_IDENTITY_CONFLICT);
    }
    return {
      workspaceId: await lockAndAssertWorkspaceRootSurvives(tx, {
        ...params,
        worktreeId: chat.worktreeId,
      }),
    };
  });
}

/**
 * Deletes one hosted root, its legacy descendants and its manifest membership in one transaction.
 * Refuses the final root of a legacy workspace. Returns the deleted rows so the caller can
 * tombstone Session Sync and publish deletion events after the commit.
 */
export async function deleteHostedWorkspaceSessionRows(
  db: Pick<WorkerDb, 'transaction'>,
  params: DeleteHostedWorkspaceSessionParams
): Promise<{
  deleted: boolean;
  deletedSessionIds: string[];
  rows: DeletedSessionRow[];
}> {
  return db.transaction(async tx => {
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
      const chat = await findChatWorkspace(
        tx,
        params.kiloUserId,
        params.sessionId,
        params.workspaceId
      );
      if (chat.worktreeId === null || chat.legacy) {
        if (params.requirePersonalSubtree) {
          const retired = await isSessionRetired(tx, params.kiloUserId, params.sessionId);
          if (!retired) throw new HostedWorkspaceSessionDeleteError(WORKSPACE_IDENTITY_CONFLICT);
        }
        return { deleted: false, deletedSessionIds: [], rows: [] };
      }
      if (chat.cloudAgentSessionId !== params.cloudAgentSessionId) {
        throw new HostedWorkspaceSessionDeleteError(WORKSPACE_IDENTITY_CONFLICT);
      }
      // The create fence takes the same retirement lock before its isSessionRetired check, so a
      // delete that writes a retirement row must hold it first or a concurrent same-id create can
      // pass the check and revive the retired session.
      if (params.requirePersonalSubtree) {
        await lockSessionRetirement(tx, params.kiloUserId, [params.sessionId]);
      }
      const workspaceId = await lockAndAssertWorkspaceRootSurvives(tx, {
        kiloUserId: params.kiloUserId,
        sessionId: params.sessionId,
        cloudAgentSessionId: params.cloudAgentSessionId,
        worktreeId: params.workspaceId,
        ...(params.requirePersonalSubtree ? { requirePersonalSubtree: true } : {}),
      });
      await lockWorktreeManifests(tx, [workspaceId]);
      await removeDeletedSessionsFromManifests(tx, [
        { session_id: params.sessionId, cloud_agent_worktree_id: workspaceId },
      ]);
      await removeWorkspaceSessionTabs(tx, params.kiloUserId, {
        session_id: params.sessionId,
        cloud_agent_worktree_id: workspaceId,
      });
      await revokeSessionShareGenerations(tx, {
        kiloUserId: params.kiloUserId,
        sessionIds: [params.sessionId],
      });
      if (params.requirePersonalSubtree) {
        await insertSessionRetirements(tx, {
          kiloUserId: params.kiloUserId,
          rootSessionId: params.sessionId,
          sessionIds: [params.sessionId],
        });
      }
      // The workspace row is the tenant authority when the caller omits it.
      const organizationId = params.organizationId ?? chat.organizationId;
      await recordHostedDeleteBindings(tx, {
        kiloUserId: params.kiloUserId,
        sessionId: params.sessionId,
        organizationId,
        bindings: [
          {
            kiloSessionId: params.sessionId,
            organizationId,
            cloudAgentSessionId: params.cloudAgentSessionId,
          },
        ],
      });
      return { deleted: true, deletedSessionIds: [params.sessionId], rows: [] };
    }

    if (
      row.cloud_agent_session_id !== params.cloudAgentSessionId ||
      row.cloud_agent_worktree_id !== (params.workspaceId ?? null) ||
      row.parent_session_id !== null
    ) {
      throw new HostedWorkspaceSessionDeleteError(WORKSPACE_IDENTITY_CONFLICT);
    }
    if (row.cloud_agent_worktree_id !== null && !params.requirePersonalSubtree) {
      await lockAndAssertWorkspaceRootSurvives(tx, {
        kiloUserId: params.kiloUserId,
        sessionId: params.sessionId,
        cloudAgentSessionId: params.cloudAgentSessionId,
        worktreeId: row.cloud_agent_worktree_id,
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
      // Retirement first, then the workspace row: the same order the create fence takes, so a
      // same-id create cannot pass its check while this delete commits the retirement.
      await lockSessionRetirement(tx, params.kiloUserId, orderedSessionIds);
      if (row.cloud_agent_worktree_id !== null) {
        await lockAndAssertWorkspaceRootSurvives(tx, {
          kiloUserId: params.kiloUserId,
          sessionId: params.sessionId,
          cloudAgentSessionId: params.cloudAgentSessionId,
          worktreeId: row.cloud_agent_worktree_id,
          requirePersonalSubtree: true,
        });
      }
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
    const rows = params.requirePersonalSubtree
      ? await selected.orderBy(asc(cli_sessions_v2.session_id)).for('update')
      : await selected;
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
    }

    for (const deletedRow of rows) {
      await removeWorkspaceSessionTabs(tx, params.kiloUserId, deletedRow);
    }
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
    await revokeSessionShareGenerations(tx, {
      kiloUserId: params.kiloUserId,
      sessionIds: orderedSessionIds,
    });
    if (params.requirePersonalSubtree) {
      await insertSessionRetirements(tx, {
        kiloUserId: params.kiloUserId,
        rootSessionId: params.sessionId,
        sessionIds: orderedSessionIds,
      });
    }
    await removeDeletedSessionsFromManifests(
      tx,
      orderedSessionIds.map(sessionId => ({
        session_id: sessionId,
        cloud_agent_worktree_id: params.workspaceId,
      }))
    );
    const organizationId = params.organizationId ?? row.organization_id;
    await recordHostedDeleteBindings(tx, {
      kiloUserId: params.kiloUserId,
      sessionId: params.sessionId,
      organizationId,
      bindings: [
        {
          kiloSessionId: params.sessionId,
          organizationId,
          cloudAgentSessionId: params.cloudAgentSessionId,
        },
      ],
    });

    return { deleted: true, deletedSessionIds: orderedSessionIds, rows };
  });
}

/* ------------------------------------------------------- managed personal session delete/erase */

function readPersonalSessionTree(tx: HostedTransaction, kiloUserId: string, sessionId: string) {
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
  tx: HostedTransaction,
  kiloUserId: string,
  sessionId: string,
  expectedCloudSessionId?: string,
  phase: 'reserve' | 'erase' = 'erase'
): Promise<{ kind: 'not_found' } | { kind: 'workspace_conflict' } | { kind: 'ok'; ids: string[] }> {
  const tree = await readPersonalSessionTree(tx, kiloUserId, sessionId);
  if (tree.rows.length === 0) return { kind: 'not_found' };
  const rootParent = tree.rows.find(row => row.session_id === sessionId)?.parent_session_id ?? null;
  if (rootParent !== null && tree.rows.some(row => row.session_id === rootParent)) {
    return { kind: 'not_found' };
  }
  const ids = tree.rows.map(row => row.session_id);
  await lockSessionRetirement(tx, kiloUserId, ids);
  if (
    (expectedCloudSessionId === undefined || phase === 'reserve') &&
    !(await canCreateCliSessionForUser(tx, kiloUserId, 'share'))
  )
    return { kind: 'not_found' };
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
  if (phase === 'reserve') {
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

export async function prepareManagedPersonalSessionDeleteRows(
  db: Pick<WorkerDb, 'transaction'>,
  params: ManagedPersonalSessionDeleteParams
): Promise<Pick<ManagedPersonalSessionDeleteParams, 'generation'>> {
  const { kiloUserId, sessionId, cloudAgentSessionId, generation } = params;
  return db.transaction(
    async tx => {
      const identity = { kiloUserId, sessionId, cloudAgentSessionId };
      const recorded = await findManagedDelete(tx, identity);
      if (recorded !== undefined) return pinnedManagedGeneration(recorded, generation);
      const tree = await loadPersonalSessionTree(
        tx,
        kiloUserId,
        sessionId,
        cloudAgentSessionId,
        'reserve'
      );
      const ids = tree.kind === 'ok' ? tree.ids : await rowlessPersonalDeleteIds(tx, params);
      if (ids === null) throw new Error(WORKSPACE_IDENTITY_CONFLICT);
      await lockSessionRetirement(tx, kiloUserId, ids);
      if (!(await canCreateCliSessionForUser(tx, kiloUserId, 'share')))
        throw new Error(WORKSPACE_IDENTITY_CONFLICT);

      const booked = await tx.execute(sql`
        INSERT INTO ${cli_session_retirements}
          (kilo_user_id, session_id, erase_root_session_id)
        SELECT ${kiloUserId}, id, ${sessionId}
        FROM unnest(${sql.param(ids)}::text[]) AS sessions(id)
        ON CONFLICT (kilo_user_id, session_id) DO UPDATE
        SET erase_root_session_id = excluded.erase_root_session_id
        WHERE ${cli_session_retirements.erase_root_session_id} = excluded.erase_root_session_id
          AND ${cli_session_retirements.erase_after} IS NULL
        RETURNING session_id
      `);
      if (booked.rows.length !== ids.length) throw new Error(WORKSPACE_IDENTITY_CONFLICT);
      await tx
        .insert(operation_ledgers)
        .values({
          kilo_user_id: kiloUserId,
          domain: 'session',
          intent: 'delete_managed_personal_session',
          operation_key: sessionId,
          resource_key: cloudAgentSessionId,
          taxonomy: 'safe-retry',
          canonical_result: { kiloSessionId: sessionId, generation },
          lease_expires_at: sql`now() + interval '2 minutes'`,
          expires_at: sql`now() + interval '30 days'`,
        })
        .onConflictDoNothing();
      const saved = await findManagedDelete(tx, identity);
      return pinnedManagedGeneration(saved, generation);
    },
    { isolationLevel: 'read committed' }
  );
}

/**
 * The session IDs a managed personal delete covers when no legacy row exists. A rowless hosted
 * session is a single node, and only when its workspace manifest does not carry it (a workspace
 * chat is not personal).
 */
async function rowlessPersonalDeleteIds(
  tx: HostedTransaction,
  params: ManagedPersonalSessionDeleteParams
): Promise<string[] | null> {
  const [row] = await tx
    .select({ sessionId: cli_sessions_v2.session_id })
    .from(cli_sessions_v2)
    .where(
      and(
        eq(cli_sessions_v2.kilo_user_id, params.kiloUserId),
        eq(cli_sessions_v2.session_id, params.sessionId)
      )
    )
    .limit(1);
  if (row) return [params.sessionId];
  const [workspace] = await tx
    .select({ worktreeId: cloud_agent_worktrees.worktree_id })
    .from(cloud_agent_worktrees)
    .where(
      and(
        eq(cloud_agent_worktrees.kilo_user_id, params.kiloUserId),
        sql`EXISTS (
          SELECT 1 FROM jsonb_array_elements(${cloud_agent_worktrees.session_manifest}) AS entry
          WHERE entry->>'sessionId' = ${params.sessionId}
        )`
      )
    )
    .limit(1);
  if (workspace) return null;
  return [params.sessionId];
}

function pinnedManagedGeneration(
  row: { canonical_result: Record<string, unknown> | null; status: string } | undefined,
  offered: string | null
) {
  const pinned = row?.canonical_result?.generation;
  if (
    !row ||
    (pinned !== null && pinned !== offered) ||
    !['admitted', 'reconcile_pending', 'completed'].includes(row.status)
  ) {
    throw new Error(WORKSPACE_IDENTITY_CONFLICT);
  }
  return { generation: pinned === null ? null : offered };
}

async function findManagedDelete(
  tx: Pick<HostedTransaction, 'select'>,
  identity: { kiloUserId: string; sessionId: string; cloudAgentSessionId: string }
) {
  const ledger = operation_ledgers;
  const [row] = await tx
    .select({ id: ledger.id, status: ledger.status, canonical_result: ledger.canonical_result })
    .from(ledger)
    .where(
      and(
        eq(ledger.kilo_user_id, identity.kiloUserId),
        eq(ledger.domain, 'session'),
        eq(ledger.intent, 'delete_managed_personal_session'),
        isNull(ledger.organization_id),
        eq(ledger.operation_key, identity.sessionId),
        eq(ledger.resource_key, identity.cloudAgentSessionId)
      )
    )
    .limit(1);
  return row;
}

export async function confirmManagedPersonalSessionTeardownRows(
  db: Pick<WorkerDb, 'update'>,
  identity: ManagedPersonalSessionDeleteParams
): Promise<void> {
  const ledger = operation_ledgers;
  const acknowledged = await db
    .update(ledger)
    .set({
      canonical_result: sql`${ledger.canonical_result} || '{"runtimeAcknowledged":true}'::jsonb`,
    })
    .where(
      and(
        eq(ledger.kilo_user_id, identity.kiloUserId),
        eq(ledger.domain, 'session'),
        eq(ledger.intent, 'delete_managed_personal_session'),
        isNull(ledger.organization_id),
        eq(ledger.operation_key, identity.sessionId),
        eq(ledger.resource_key, identity.cloudAgentSessionId),
        sql`${ledger.canonical_result}->'generation' = ${JSON.stringify(identity.generation)}::jsonb`,
        inArray(ledger.status, ['admitted', 'reconcile_pending', 'completed'])
      )
    )
    .returning({ id: ledger.id });
  if (acknowledged.length === 0) throw new Error(WORKSPACE_IDENTITY_CONFLICT);
}

/** One hosted session a committed managed delete still has to tombstone. */
export type HostedDeleteBinding = {
  kiloSessionId: string;
  organizationId: string | null;
  cloudAgentSessionId: string;
};

export type PersonalSessionEraseOutcome =
  | { kind: 'not_found' }
  | { kind: 'workspace_conflict' }
  | {
      kind: 'deleted';
      ids: string[];
      rows: DeletedSessionRow[];
      bindings: HostedDeleteBinding[];
    };

function readHostedBindings(canonical: Record<string, unknown> | null): HostedDeleteBinding[] {
  const raw = canonical?.hostedBindings;
  if (!Array.isArray(raw)) return [];
  return raw.flatMap(value => {
    if (typeof value !== 'object' || value === null) return [];
    const { kiloSessionId, organizationId, cloudAgentSessionId } = value as Record<string, unknown>;
    if (
      typeof kiloSessionId !== 'string' ||
      typeof cloudAgentSessionId !== 'string' ||
      !(organizationId === null || typeof organizationId === 'string')
    ) {
      return [];
    }
    return [{ kiloSessionId, organizationId: organizationId ?? null, cloudAgentSessionId }];
  });
}

export function commitPersonalSessionEraseRows(
  db: Pick<WorkerDb, 'transaction'>,
  kiloUserId: string,
  sessionId: string,
  expectedCloudSessionId?: string
): Promise<PersonalSessionEraseOutcome> {
  return runSessionDeleteTransaction(db, async tx => {
    const tree = await loadPersonalSessionTree(tx, kiloUserId, sessionId, expectedCloudSessionId);
    if (tree.kind === 'workspace_conflict') return tree;

    let managedIntent: Awaited<ReturnType<typeof findManagedDelete>> | undefined = undefined;
    if (expectedCloudSessionId !== undefined) {
      const intent = await findManagedDelete(tx, {
        kiloUserId,
        sessionId,
        cloudAgentSessionId: expectedCloudSessionId,
      });
      managedIntent = intent;
      if (tree.kind === 'not_found') {
        if (intent === undefined || intent.status === 'completed') return tree;
        if (
          intent.canonical_result?.runtimeAcknowledged !== true ||
          (intent.status !== 'admitted' && intent.status !== 'reconcile_pending')
        ) {
          return { kind: 'workspace_conflict' } as const;
        }
        const recorded = readHostedBindings(intent.canonical_result);
        const bindings: HostedDeleteBinding[] =
          recorded.length > 0
            ? recorded
            : [
                {
                  kiloSessionId: sessionId,
                  organizationId: null,
                  cloudAgentSessionId: expectedCloudSessionId,
                },
              ];
        await tx
          .update(operation_ledgers)
          .set({
            canonical_result: sql`coalesce(${operation_ledgers.canonical_result}, '{}'::jsonb) || ${JSON.stringify(
              { eraseCommitted: true, hostedBindings: bindings }
            )}::jsonb`,
          })
          .where(eq(operation_ledgers.id, intent.id));
        await tx.execute(sql`
          UPDATE ${cli_session_retirements} SET erase_after = now()
          WHERE kilo_user_id = ${kiloUserId} AND erase_root_session_id = ${sessionId}
            AND erase_after IS NULL
        `);
        return { kind: 'deleted', ids: [], rows: [], bindings };
      }
      if (
        intent?.canonical_result?.runtimeAcknowledged !== true ||
        (intent.status !== 'admitted' && intent.status !== 'reconcile_pending')
      ) {
        return { kind: 'workspace_conflict' } as const;
      }
      const erase = await tx.execute<{ session_id: string }>(sql`
        UPDATE ${cli_session_retirements} SET erase_after = now()
        WHERE kilo_user_id = ${kiloUserId} AND erase_root_session_id = ${sessionId} AND erase_after IS NULL
        RETURNING session_id
      `);
      const reservedIds = new Set(erase.rows.map(row => row.session_id));
      if (reservedIds.size !== tree.ids.length || tree.ids.some(id => !reservedIds.has(id))) {
        throw new SessionDeleteRaceError();
      }
    }
    if (tree.kind === 'not_found') return { kind: 'deleted', ids: [], rows: [], bindings: [] };
    await revokeSessionShareGenerations(tx, { kiloUserId, sessionIds: tree.ids });
    const owned = and(
      eq(cli_sessions_v2.kilo_user_id, kiloUserId),
      sql`${cli_sessions_v2.session_id} = ANY(${sql.param(tree.ids)}::text[])`
    );
    const worktrees = await tx
      .select({ worktreeId: cli_sessions_v2.cloud_agent_worktree_id })
      .from(cli_sessions_v2)
      .where(owned);
    await lockWorktreeManifests(
      tx,
      worktrees.flatMap(row => (row.worktreeId == null ? [] : [row.worktreeId]))
    );
    const rows = await tx.delete(cli_sessions_v2).where(owned).returning({
      session_id: cli_sessions_v2.session_id,
      parent_session_id: cli_sessions_v2.parent_session_id,
      organization_id: cli_sessions_v2.organization_id,
      cloud_agent_session_id: cli_sessions_v2.cloud_agent_session_id,
      cloud_agent_worktree_id: cli_sessions_v2.cloud_agent_worktree_id,
      git_url: cli_sessions_v2.git_url,
      git_branch: cli_sessions_v2.git_branch,
      created_on_platform: cli_sessions_v2.created_on_platform,
    });
    for (const row of rows) await removeWorkspaceSessionTabs(tx, kiloUserId, row);
    await removeDeletedSessionsFromManifests(tx, rows);
    await insertSessionRetirements(tx, {
      kiloUserId,
      rootSessionId: sessionId,
      sessionIds: tree.ids,
    });
    const bindings: HostedDeleteBinding[] = rows.flatMap(row =>
      row.cloud_agent_session_id === null
        ? []
        : [
            {
              kiloSessionId: row.session_id,
              organizationId: row.organization_id,
              cloudAgentSessionId: row.cloud_agent_session_id,
            },
          ]
    );
    if (managedIntent !== undefined) {
      await tx
        .update(operation_ledgers)
        .set({
          canonical_result: sql`coalesce(${operation_ledgers.canonical_result}, '{}'::jsonb) || ${JSON.stringify(
            { eraseCommitted: true, hostedBindings: bindings }
          )}::jsonb`,
        })
        .where(eq(operation_ledgers.id, managedIntent.id));
    }
    return { kind: 'deleted', ids: tree.ids, rows, bindings } as const;
  });
}

/**
 * Settles a managed personal delete after Session Sync accepted the tombstone. The commit leaves
 * the ledger open on purpose: a failed tombstone keeps the row eligible for reconciliation.
 */
export async function settleManagedPersonalSessionEraseRows(
  db: Pick<WorkerDb, 'update' | 'select'>,
  identity: { kiloUserId: string; sessionId: string; cloudAgentSessionId: string }
): Promise<void> {
  const ledger = operation_ledgers;
  const owned = and(
    eq(ledger.kilo_user_id, identity.kiloUserId),
    eq(ledger.domain, 'session'),
    eq(ledger.intent, 'delete_managed_personal_session'),
    isNull(ledger.organization_id),
    eq(ledger.operation_key, identity.sessionId),
    eq(ledger.resource_key, identity.cloudAgentSessionId)
  );
  const completed = await db
    .update(ledger)
    .set({ status: 'completed', outcome_code: 'ok', settled_at: sql`now()` })
    .where(and(owned, inArray(ledger.status, ['admitted', 'reconcile_pending'])))
    .returning({ id: ledger.id });
  if (completed.length > 0) return;
  const [existing] = await db.select({ status: ledger.status }).from(ledger).where(owned).limit(1);
  if (existing?.status === 'completed') return;
  throw new SessionDeleteRaceError();
}

export { hostedDeleteOperationKey };
