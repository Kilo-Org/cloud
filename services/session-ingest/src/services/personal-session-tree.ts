import type { WorkerDb } from '@kilocode/db/client';
import { cli_session_retirements, cli_sessions_v2, operation_ledgers } from '@kilocode/db/schema';
import {
  WORKSPACE_IDENTITY_CONFLICT,
  type AssertHostedWorkspaceSessionDeletableParams,
  type ManagedPersonalSessionDeleteParams,
} from '@kilocode/session-ingest-contracts';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import {
  MANAGED_PERSONAL_SESSION_DELETE_INTENT,
  OPERATION_NON_TERMINAL_STATUSES,
  OPERATION_STATUS_ADMITTED,
  OPERATION_STATUS_COMPLETED,
  OPERATION_STATUS_RECONCILE_PENDING,
  SESSION_DELETE_CANONICAL_KEYS,
  canonicalResultKeySql,
  ledgerRetentionExpiresAtSql,
  mergeHostedDeleteCanonicalResult,
  sessionDeleteLeaseExpiresAtSql,
  type HostedDeleteBinding,
} from '@kilocode/db/operation-ledger';
import {
  runSessionDeleteTransaction,
  SessionDeleteRaceError,
  type SessionDeleteTransaction,
} from './session-delete-serialization';
import { removeWorkspaceSessionTabsBatch } from './hosted-workspace-session';
import { revokeSessionShareGenerations } from './session-share-token';
import { lockSessionRetirement } from './session-row';
import {
  lockWorktreeManifests,
  removeDeletedSessionsFromManifests,
} from './worktree-session-manifest';
import { canCreateCliSessionForUser } from './user-session-admission';
import { readHostedBindings } from './hosted-delete-ledger';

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
    !(await canCreateCliSessionForUser(tx, kiloUserId))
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
  // A reservation does not delete the catalog rows, so it cannot rely on a
  // foreign-key failure at DELETE to detect a child committed during discovery.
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

export async function prepareManagedPersonalSessionDelete(
  db: WorkerDb,
  { kiloUserId, sessionId, cloudAgentSessionId, generation }: ManagedPersonalSessionDeleteParams
): Promise<Pick<ManagedPersonalSessionDeleteParams, 'generation'>> {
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
      const [inserted] = await tx
        .insert(operation_ledgers)
        .values({
          kilo_user_id: kiloUserId,
          domain: 'session',
          intent: MANAGED_PERSONAL_SESSION_DELETE_INTENT,
          operation_key: sessionId,
          resource_key: cloudAgentSessionId,
          taxonomy: 'safe-retry',
          canonical_result: {
            [SESSION_DELETE_CANONICAL_KEYS.kiloSessionId]: sessionId,
            [SESSION_DELETE_CANONICAL_KEYS.generation]: generation,
          },
          lease_expires_at: sessionDeleteLeaseExpiresAtSql(),
          expires_at: ledgerRetentionExpiresAtSql(),
        })
        .onConflictDoNothing()
        .returning({
          id: operation_ledgers.id,
          status: operation_ledgers.status,
          canonical_result: operation_ledgers.canonical_result,
        });
      const saved = inserted ?? (await findManagedDelete(tx, identity));
      return pinnedManagedGeneration(saved, generation);
    },
    { isolationLevel: 'read committed' }
  );
}

function pinnedManagedGeneration(
  row: { canonical_result: Record<string, unknown> | null; status: string } | undefined,
  offered: string | null
) {
  const pinned = row?.canonical_result?.[SESSION_DELETE_CANONICAL_KEYS.generation];
  const replayableStatuses: readonly string[] = [
    OPERATION_STATUS_ADMITTED,
    OPERATION_STATUS_RECONCILE_PENDING,
    OPERATION_STATUS_COMPLETED,
  ];
  if (!row || (pinned !== null && pinned !== offered) || !replayableStatuses.includes(row.status)) {
    throw new Error(WORKSPACE_IDENTITY_CONFLICT);
  }
  return { generation: pinned === null ? null : offered };
}

async function findManagedDelete(
  tx: SessionDeleteTransaction,
  identity: AssertHostedWorkspaceSessionDeletableParams
) {
  const ledger = operation_ledgers;
  const [row] = await tx
    .select({ id: ledger.id, status: ledger.status, canonical_result: ledger.canonical_result })
    .from(ledger)
    .where(
      and(
        eq(ledger.kilo_user_id, identity.kiloUserId),
        eq(ledger.domain, 'session'),
        eq(ledger.intent, MANAGED_PERSONAL_SESSION_DELETE_INTENT),
        isNull(ledger.organization_id),
        eq(ledger.operation_key, identity.sessionId),
        eq(ledger.resource_key, identity.cloudAgentSessionId)
      )
    )
    .limit(1);
  return row;
}

export async function confirmManagedPersonalSessionTeardown(
  db: WorkerDb,
  identity: ManagedPersonalSessionDeleteParams
): Promise<void> {
  const ledger = operation_ledgers;
  const acknowledged = await db
    .update(ledger)
    .set({
      canonical_result: sql`${ledger.canonical_result} || ${JSON.stringify({
        [SESSION_DELETE_CANONICAL_KEYS.runtimeAcknowledged]: true,
      })}::jsonb`,
    })
    .where(
      and(
        eq(ledger.kilo_user_id, identity.kiloUserId),
        eq(ledger.domain, 'session'),
        eq(ledger.intent, MANAGED_PERSONAL_SESSION_DELETE_INTENT),
        isNull(ledger.organization_id),
        eq(ledger.operation_key, identity.sessionId),
        eq(ledger.resource_key, identity.cloudAgentSessionId),
        sql`${ledger.canonical_result}->${canonicalResultKeySql(SESSION_DELETE_CANONICAL_KEYS.generation)} = ${JSON.stringify(identity.generation)}::jsonb`,
        inArray(ledger.status, [
          OPERATION_STATUS_ADMITTED,
          OPERATION_STATUS_RECONCILE_PENDING,
          OPERATION_STATUS_COMPLETED,
        ])
      )
    )
    .returning({ id: ledger.id });
  if (acknowledged.length === 0) throw new Error(WORKSPACE_IDENTITY_CONFLICT);
}

type DeletedSessionRow = Pick<
  typeof cli_sessions_v2.$inferSelect,
  | 'session_id'
  | 'cloud_agent_worktree_id'
  | 'parent_session_id'
  | 'organization_id'
  | 'cloud_agent_session_id'
  | 'git_url'
  | 'git_branch'
  | 'created_on_platform'
>;
export type PersonalSessionEraseOutcome =
  | { kind: 'not_found' }
  | { kind: 'workspace_conflict' }
  | {
      kind: 'deleted';
      ids: string[];
      rows: DeletedSessionRow[];
      /** The bindings the committed delete recorded; a retry reads them from the ledger. */
      bindings: HostedDeleteBinding[];
    };

export function commitPersonalSessionErase(
  db: WorkerDb,
  kiloUserId: string,
  sessionId: string,
  expectedCloudSessionId?: AssertHostedWorkspaceSessionDeletableParams['cloudAgentSessionId']
): Promise<PersonalSessionEraseOutcome> {
  return runSessionDeleteTransaction(db, async tx => {
    const tree = await loadPersonalSessionTree(tx, kiloUserId, sessionId, expectedCloudSessionId);
    if (
      tree.kind === 'workspace_conflict' ||
      (tree.kind === 'not_found' && expectedCloudSessionId === undefined)
    )
      return tree;
    let managedIntent: Awaited<ReturnType<typeof findManagedDelete>> | undefined = undefined;
    if (expectedCloudSessionId !== undefined) {
      const intent = await findManagedDelete(tx, {
        kiloUserId,
        sessionId,
        cloudAgentSessionId: expectedCloudSessionId,
      });
      managedIntent = intent;
      if (tree.kind === 'not_found') {
        if (intent === undefined || intent.status === OPERATION_STATUS_COMPLETED) return tree;
        if (
          intent.canonical_result?.[SESSION_DELETE_CANONICAL_KEYS.runtimeAcknowledged] !== true ||
          (intent.status !== OPERATION_STATUS_ADMITTED &&
            intent.status !== OPERATION_STATUS_RECONCILE_PENDING)
        ) {
          return { kind: 'workspace_conflict' } as const;
        }
        // The committed erase recorded (or now records) its exact hosted bindings. A retry reads
        // them from the ledger, so pending local cleanup (a non-null `erase_after`) cannot block
        // the tombstone.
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
            canonical_result: mergeHostedDeleteCanonicalResult(intent.canonical_result, bindings),
          })
          .where(eq(operation_ledgers.id, intent.id));
        // Arm the local cleanup worklist; it no longer gates the hosted retry.
        await tx.execute(sql`
          UPDATE ${cli_session_retirements} SET erase_after = now()
          WHERE kilo_user_id = ${kiloUserId} AND erase_root_session_id = ${sessionId}
            AND erase_after IS NULL
        `);
        return { kind: 'deleted', ids: [], rows: [], bindings };
      }
      if (
        intent?.canonical_result?.[SESSION_DELETE_CANONICAL_KEYS.runtimeAcknowledged] !== true ||
        (intent.status !== OPERATION_STATUS_ADMITTED &&
          intent.status !== OPERATION_STATUS_RECONCILE_PENDING)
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
      // The ledger settles only after Session Sync accepts the tombstone, so a retry or the
      // background reconciliation can still finish a hosted transcript the commit did not reach.
    }
    if (tree.kind === 'not_found') return { kind: 'deleted', ids: [], rows: [], bindings: [] };
    // A public link must stop resolving as soon as its session's deletion commits.
    await revokeSessionShareGenerations(tx, { kiloUserId, sessionIds: tree.ids });
    const owned = and(
      eq(cli_sessions_v2.kilo_user_id, kiloUserId),
      sql`${cli_sessions_v2.session_id} = ANY(${sql.param(tree.ids)}::text[])`
    );
    // The workspace manifest is written under the workspace row lock. Take it before any
    // ownership row lock, the order every create and delete path uses.
    const worktrees = await tx
      .select({
        worktreeId: cli_sessions_v2.cloud_agent_worktree_id,
      })
      .from(cli_sessions_v2)
      .where(owned);
    const lockedManifests = await lockWorktreeManifests(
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
    await removeWorkspaceSessionTabsBatch(tx, kiloUserId, rows);
    await removeDeletedSessionsFromManifests(tx, rows, lockedManifests);
    await tx.execute(sql`
      INSERT INTO ${cli_session_retirements}
        (kilo_user_id, session_id, erase_root_session_id, erase_after)
      SELECT ${kiloUserId}, id, ${sessionId}, now()
      FROM unnest(${sql.param(tree.ids)}::text[]) AS sessions(id)
      ON CONFLICT (kilo_user_id, session_id) DO UPDATE
      SET erase_root_session_id = excluded.erase_root_session_id,
          erase_after = excluded.erase_after
    `);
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
      // Record the committed phase and every remaining binding in the same transaction that
      // removed the rows, so a tombstone retry never depends on the local cleanup worklist.
      await tx
        .update(operation_ledgers)
        .set({
          canonical_result: mergeHostedDeleteCanonicalResult(
            managedIntent.canonical_result,
            bindings
          ),
        })
        .where(eq(operation_ledgers.id, managedIntent.id));
    }
    return { kind: 'deleted', ids: tree.ids, rows, bindings } as const;
  });
}

/**
 * Settles a managed personal delete after Session Sync accepted the tombstone. The commit leaves
 * the ledger open on purpose: a failed tombstone keeps the row eligible for the background
 * reconciliation, which re-runs the erase and finishes the hosted delete.
 */
export async function settleManagedPersonalSessionErase(
  db: WorkerDb,
  identity: {
    kiloUserId: string;
    sessionId: string;
    cloudAgentSessionId: string;
  }
): Promise<void> {
  const ledger = operation_ledgers;
  const owned = and(
    eq(ledger.kilo_user_id, identity.kiloUserId),
    eq(ledger.domain, 'session'),
    eq(ledger.intent, MANAGED_PERSONAL_SESSION_DELETE_INTENT),
    isNull(ledger.organization_id),
    eq(ledger.operation_key, identity.sessionId),
    eq(ledger.resource_key, identity.cloudAgentSessionId)
  );
  const completed = await db
    .update(ledger)
    .set({ status: OPERATION_STATUS_COMPLETED, outcome_code: 'ok', settled_at: sql`now()` })
    .where(and(owned, inArray(ledger.status, OPERATION_NON_TERMINAL_STATUSES)))
    .returning({ id: ledger.id });
  if (completed.length > 0) return;
  // A repeated authorized erase after the first settle is a no-op, not a race.
  const [existing] = await db.select({ status: ledger.status }).from(ledger).where(owned).limit(1);
  if (existing?.status === OPERATION_STATUS_COMPLETED) return;
  throw new SessionDeleteRaceError();
}
