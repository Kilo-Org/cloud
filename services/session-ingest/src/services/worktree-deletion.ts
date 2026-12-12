import { and, eq, inArray, isNotNull, isNull, notInArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import { getWorkerDb, type WorkerDb } from '@kilocode/db/client';
import {
  cli_sessions_v2,
  cloud_agent_pr_watch_activity,
  cloud_agent_pr_watches,
  cloud_agent_worktrees,
  type CloudAgentWorktree,
} from '@kilocode/db/schema';
import {
  cloudAgentWorktreeDeletionManifestSchema,
  cloudAgentWorktreeLocationSchema,
  cloudAgentWorktreeIdSchema,
  isControlPlaneSessionId,
  WORKTREE_RUNTIME_HISTORY_UNAVAILABLE,
  WORKTREE_UNREGISTERED_CHILD_SESSIONS,
  WORKTREE_CHILD_LINEAGE_CONFLICT,
  WORKTREE_MEMBERSHIP_CHANGED,
  type CanDestroyCloudAgentWorktreeSandboxResult,
  type UnresolvedCloudAgentSandboxOwner,
  type BeginCloudAgentWorktreeDeletionParams,
  type CloudAgentWorktreeDeletionParams,
  type CloudAgentWorktreeDeletionResult,
  type CloudAgentWorktreeDeletionState,
  type RetireCloudAgentWorktreeIfSoleMemberParams,
  type RetireCloudAgentWorktreeIfSoleMemberResult,
  type CloudAgentWorktreeLocation,
  type CreateSessionForCloudAgentParams,
  type RecordCloudAgentWorktreeCleanupParams,
  type CanDestroyCloudAgentWorktreeSandboxParams,
} from '@kilocode/session-ingest-contracts';
import { hasOrganizationAccess, normalizeGitUrl } from '@kilocode/worker-utils';
import type { Env } from '../env';
import { errorClass } from '../util/error-class';
import { getSessionIngestDO } from '../dos/SessionIngestDO';
import { getSessionAccessCacheDO } from '../dos/SessionAccessCacheDO';
import { getUserConnectionDO } from '../dos/UserConnectionDO';
import { notifyUserSessionEvent, type SessionEventExecutionContext } from '../session-events';
import {
  allocationLocation,
  firstWorktreeSessionId,
  readSessionAllocations,
} from './worktree-allocation';
import {
  assertTombstoneSettled,
  tombstoneSessionSyncSession,
} from './session-sync-hosted-lifecycle';
import {
  appendWorktreeSessionManifestEntry,
  readWorktreeSessionManifest,
} from './worktree-session-manifest';
import { revokeSessionShareGenerations } from './session-share-token';

type WorktreeDb = Pick<
  WorkerDb,
  'select' | 'insert' | 'update' | 'delete' | 'execute' | 'transaction'
>;
export type WorktreeTransaction = Parameters<Parameters<WorkerDb['transaction']>[0]>[0];

type DeletedSessionRecord = {
  sessionId: string;
  parentSessionId: string | null;
  organizationId: string | null;
  gitUrl: string | null;
  gitBranch: string | null;
  createdOnPlatform: string | null;
};

type WorktreeContentDeletion = {
  result: CloudAgentWorktreeDeletionResult;
  deletedSessions: DeletedSessionRecord[];
};

export const WORKTREE_ACCESS_DENIED = 'worktree_access_denied';
export const WORKTREE_DELETING = 'worktree_deleting';
export const WORKTREE_PARENT_SELF = 'worktree_parent_self';
export const WORKTREE_PARENT_UNAVAILABLE = 'worktree_parent_unavailable';
export const WORKTREE_PARENT_DELETING = 'worktree_parent_deleting';
export const WORKTREE_PARENT_REPOSITORY_REQUIRED = 'worktree_parent_repository_required';
export const WORKTREE_PARENT_REPOSITORY_MISMATCH = 'worktree_parent_repository_mismatch';

async function deletionDiagnostic<T>(
  operation: 'begin' | 'record_cleanup' | 'delete_content' | 'complete',
  params: CloudAgentWorktreeDeletionParams,
  run: (timing: { setStage: (stage: string) => void; sessionCount?: number }) => Promise<T>
): Promise<T> {
  const startedAt = Date.now();
  let stage = 'initialization';
  let stageStartedAt = startedAt;
  let ok = false;
  const durations: Record<string, number> = {};
  const timing: { sessionCount?: number; setStage: (next: string) => void } = {
    setStage(next: string) {
      const now = Date.now();
      durations[`${stage}Ms`] = (durations[`${stage}Ms`] ?? 0) + Math.max(0, now - stageStartedAt);
      stageStartedAt = now;
      stage = next;
    },
  };
  try {
    const result = await run(timing);
    ok = true;
    return result;
  } finally {
    timing.setStage(stage);
    const fields = {
      event: 'worktree_deletion',
      operation,
      worktreeId: params.worktreeId,
      stage,
      ok,
      sessionCount: timing.sessionCount,
      durationMs: Math.max(0, Date.now() - startedAt),
      ...durations,
    };
    if (ok) console.log(fields);
    else console.warn(fields);
  }
}

function locations(row: CloudAgentWorktree): CloudAgentWorktreeLocation[] {
  return z.array(cloudAgentWorktreeLocationSchema).parse(row.runtime_locations);
}

function deletionState(row: CloudAgentWorktree): CloudAgentWorktreeDeletionState {
  if (row.deletion_completed_at !== null) {
    return {
      completed: true,
      manifest: {
        version: 1,
        sessions: row.deleted_session_ids.map(sessionId => ({
          sessionId,
          cloudAgentSessionId: null,
        })),
      },
      runtimeLocations: [],
    };
  }
  return {
    completed: false,
    manifest: cloudAgentWorktreeDeletionManifestSchema.parse(row.deletion_manifest),
    runtimeLocations: locations(row),
  };
}

/**
 * Live authorization for an initiated action: exact owner and tenant, and a current organization
 * membership when the workspace is organization-owned. This is the only place membership is read.
 */
async function authorizeLive(
  db: WorktreeDb,
  row: CloudAgentWorktree | undefined,
  params: CloudAgentWorktreeDeletionParams
): Promise<CloudAgentWorktree> {
  if (
    !row ||
    row.kilo_user_id !== params.kiloUserId ||
    row.organization_id !== (params.organizationId ?? null) ||
    (row.organization_id !== null &&
      !(await hasOrganizationAccess(db, {
        kiloUserId: params.kiloUserId,
        organizationId: row.organization_id,
      })))
  ) {
    throw new Error(WORKTREE_ACCESS_DENIED);
  }
  return row;
}

/**
 * Authorization for a step that continues an already-started deletion journal. The membership was
 * checked when the deletion was initiated; a membership that ended since then must not stop the
 * journal, or its sessions would never be tombstoned. The exact owner, tenant and a started
 * journal (with its manifest unless the tombstone is already complete) prove the same workspace.
 */
function authorizeStartedJournal(
  row: CloudAgentWorktree | undefined,
  params: CloudAgentWorktreeDeletionParams
): CloudAgentWorktree {
  if (
    !row ||
    row.kilo_user_id !== params.kiloUserId ||
    row.organization_id !== (params.organizationId ?? null) ||
    row.deletion_started_at === null ||
    (row.deletion_completed_at === null &&
      !cloudAgentWorktreeDeletionManifestSchema.safeParse(row.deletion_manifest).success)
  ) {
    throw new Error(WORKTREE_ACCESS_DENIED);
  }
  return row;
}

/** Locks a workspace for an initiated action and authorizes it live. */
async function lockWorktree(db: WorktreeDb, params: CloudAgentWorktreeDeletionParams) {
  const [row] = await db
    .select()
    .from(cloud_agent_worktrees)
    .where(eq(cloud_agent_worktrees.worktree_id, params.worktreeId))
    .for('update');
  return authorizeLive(db, row, params);
}

/**
 * Locks a workspace for a journal step. A workspace whose journal has started continues with
 * `authorizeStartedJournal`; a not-yet-started one is still a new action and needs live membership.
 */
async function lockWorktreeForJournalStep(
  db: WorktreeDb,
  params: CloudAgentWorktreeDeletionParams
) {
  const [row] = await db
    .select()
    .from(cloud_agent_worktrees)
    .where(eq(cloud_agent_worktrees.worktree_id, params.worktreeId))
    .for('update');
  return row !== undefined && row.deletion_started_at !== null
    ? authorizeStartedJournal(row, params)
    : authorizeLive(db, row, params);
}

/**
 * Adds the created chat to the workspace membership manifest. It runs in the same transaction as
 * the ownership row and after every identity conflict check, so a refused create writes nothing.
 * An entry is immutable: a replay keeps the first creation time, and a chat that left the
 * manifest through a deletion stays out until it is created again.
 */
export async function appendCloudAgentWorktreeSession(
  tx: WorktreeTransaction,
  params: CreateSessionForCloudAgentParams
): Promise<void> {
  const worktreeId = params.cloudAgentWorktreeId;
  if (!worktreeId) return;
  const [row] = await tx
    .select({ session_manifest: cloud_agent_worktrees.session_manifest })
    .from(cloud_agent_worktrees)
    .where(eq(cloud_agent_worktrees.worktree_id, worktreeId))
    .limit(1)
    .for('update');
  if (!row) throw new Error(WORKTREE_ACCESS_DENIED);
  const manifest = readWorktreeSessionManifest(row.session_manifest);
  if (!manifest.valid) {
    console.warn(JSON.stringify({ event: 'worktree_session_manifest_invalid', worktreeId }));
  }
  const appended = appendWorktreeSessionManifestEntry(manifest.entries, {
    sessionId: params.sessionId,
    cloudAgentSessionId: params.cloudAgentSessionId,
    createdAt: new Date().toISOString(),
  });
  if (appended.length === manifest.entries.length) return;
  await tx
    .update(cloud_agent_worktrees)
    .set({ session_manifest: appended })
    .where(eq(cloud_agent_worktrees.worktree_id, worktreeId));
}

export async function registerCloudAgentWorktree(
  db: WorktreeDb,
  params: CreateSessionForCloudAgentParams
): Promise<CloudAgentWorktree | undefined> {
  if (!params.cloudAgentWorktreeId) return;
  const worktreeId = params.cloudAgentWorktreeId;
  // Match legacy checkout reports: the base branch is not the workspace's work.
  const checkout =
    params.gitUrl && params.gitBranch && params.gitBranch !== params.baseBranch
      ? { git_url: normalizeGitUrl(params.gitUrl), git_branch: params.gitBranch }
      : undefined;
  return db.transaction(async tx => {
    await assertStackParent(tx, params, worktreeId);
    await tx
      .insert(cloud_agent_worktrees)
      .values({
        worktree_id: worktreeId,
        kilo_user_id: params.kiloUserId,
        organization_id: params.organizationId ?? null,
        last_activity_at: new Date().toISOString(),
        ...(params.parentWorktreeId !== undefined
          ? { parent_worktree_id: params.parentWorktreeId }
          : {}),
        ...(params.baseBranch !== undefined ? { base_branch: params.baseBranch } : {}),
        ...(params.baseSha !== undefined ? { base_sha: params.baseSha } : {}),
        ...checkout,
      })
      .onConflictDoNothing({ target: cloud_agent_worktrees.worktree_id });
    const row = await lockWorktree(tx, {
      worktreeId,
      kiloUserId: params.kiloUserId,
      organizationId: params.organizationId,
    });
    if (row.deletion_started_at !== null) throw new Error(WORKTREE_DELETING);
    if (checkout && row.git_url === null && row.git_branch === null) {
      await tx
        .update(cloud_agent_worktrees)
        .set(checkout)
        .where(eq(cloud_agent_worktrees.worktree_id, worktreeId));
    }
    if (params.cloudAgentWorktreeLocation) {
      const current = locations(row);
      const incoming = params.cloudAgentWorktreeLocation;
      if (
        !current.some(
          item => item.sandboxId === incoming.sandboxId && item.provider === incoming.provider
        )
      ) {
        await tx
          .update(cloud_agent_worktrees)
          .set({ runtime_locations: [...current, incoming] })
          .where(eq(cloud_agent_worktrees.worktree_id, worktreeId));
      }
    }
    return row;
  });
}

/**
 * A stack parent is only usable when it is in the same owner scope, is not
 * being deleted, and points at the same canonical repository as the child.
 * The registration omits `gitUrl` on old callers, so a stack link fails
 * closed rather than skipping the repository check.
 */
async function assertStackParent(
  tx: WorktreeTransaction,
  params: CreateSessionForCloudAgentParams,
  worktreeId: string
): Promise<void> {
  if (params.parentWorktreeId === undefined) return;
  if (params.parentWorktreeId === worktreeId) throw new Error(WORKTREE_PARENT_SELF);
  if (params.gitUrl === undefined) throw new Error(WORKTREE_PARENT_REPOSITORY_REQUIRED);

  const [parent] = await tx
    .select({
      kiloUserId: cloud_agent_worktrees.kilo_user_id,
      organizationId: cloud_agent_worktrees.organization_id,
      deletionStartedAt: cloud_agent_worktrees.deletion_started_at,
      deletionCompletedAt: cloud_agent_worktrees.deletion_completed_at,
    })
    .from(cloud_agent_worktrees)
    .where(eq(cloud_agent_worktrees.worktree_id, params.parentWorktreeId))
    .limit(1);

  if (
    !parent ||
    parent.kiloUserId !== params.kiloUserId ||
    parent.organizationId !== (params.organizationId ?? null)
  ) {
    throw new Error(WORKTREE_PARENT_UNAVAILABLE);
  }
  if (parent.deletionStartedAt !== null || parent.deletionCompletedAt !== null) {
    throw new Error(WORKTREE_PARENT_DELETING);
  }

  const [parentSession] = await tx
    .select({ gitUrl: cli_sessions_v2.git_url })
    .from(cli_sessions_v2)
    .where(
      and(
        eq(cli_sessions_v2.kilo_user_id, params.kiloUserId),
        eq(cli_sessions_v2.cloud_agent_worktree_id, params.parentWorktreeId),
        isNotNull(cli_sessions_v2.git_url)
      )
    )
    .orderBy(cli_sessions_v2.created_at)
    .limit(1);
  if (!parentSession?.gitUrl) throw new Error(WORKTREE_PARENT_REPOSITORY_MISMATCH);
  if (normalizeGitUrl(parentSession.gitUrl) !== normalizeGitUrl(params.gitUrl)) {
    throw new Error(WORKTREE_PARENT_REPOSITORY_MISMATCH);
  }
}

export async function isWorktreeDeleting(
  db: Pick<WorkerDb, 'select'>,
  worktreeId: string
): Promise<boolean> {
  const [row] = await db
    .select({ started: cloud_agent_worktrees.deletion_started_at })
    .from(cloud_agent_worktrees)
    .where(eq(cloud_agent_worktrees.worktree_id, worktreeId));
  return row?.started != null;
}

export async function isWorktreeSessionDeleting(
  db: Pick<WorkerDb, 'select'>,
  kiloUserId: string,
  sessionId: string
): Promise<boolean> {
  const [session] = await db
    .select({
      worktreeId: cli_sessions_v2.cloud_agent_worktree_id,
      scopeId: cli_sessions_v2.cloud_agent_session_scope_id,
    })
    .from(cli_sessions_v2)
    .where(
      and(eq(cli_sessions_v2.kilo_user_id, kiloUserId), eq(cli_sessions_v2.session_id, sessionId))
    );
  if (!session) return false;
  if (session.worktreeId) return isWorktreeDeleting(db, session.worktreeId);
  if (!session.scopeId) return false;
  const [root] = await db
    .select({ worktreeId: cli_sessions_v2.cloud_agent_worktree_id })
    .from(cli_sessions_v2)
    .where(
      and(
        eq(cli_sessions_v2.kilo_user_id, kiloUserId),
        eq(cli_sessions_v2.cloud_agent_session_id, session.scopeId)
      )
    );
  return root?.worktreeId ? isWorktreeDeleting(db, root.worktreeId) : false;
}

const memberSchema = cloudAgentWorktreeDeletionManifestSchema.shape.sessions.element.extend({
  userId: z.string(),
  organizationId: z.uuid().nullable(),
  worktreeId: cloudAgentWorktreeIdSchema.nullable(),
  cloudAgentSessionScopeId: z.string().nullable(),
});

async function discoverMembers(db: WorktreeDb, params: CloudAgentWorktreeDeletionParams) {
  const result = await db.execute(sql`
    SELECT session_id AS "sessionId", cloud_agent_session_id AS "cloudAgentSessionId",
      kilo_user_id AS "userId",
      organization_id AS "organizationId", cloud_agent_worktree_id AS "worktreeId",
      cloud_agent_session_scope_id AS "cloudAgentSessionScopeId"
    FROM ${cli_sessions_v2}
    WHERE kilo_user_id = ${params.kiloUserId} AND cloud_agent_worktree_id = ${params.worktreeId}
    ORDER BY session_id
  `);
  const legacyRows = z.array(memberSchema).parse(result.rows);

  // A chat can exist only in the workspace manifest and Session Sync. The manifest is the
  // membership authority, so every member it names joins the deletion journal even without a
  // legacy row; the worktree row's owner and tenant were already authorized for this deletion.
  const [worktree] = await db
    .select({ sessionManifest: cloud_agent_worktrees.session_manifest })
    .from(cloud_agent_worktrees)
    .where(eq(cloud_agent_worktrees.worktree_id, params.worktreeId))
    .limit(1);
  const members = new Map(legacyRows.map(row => [row.sessionId, row] as const));
  for (const entry of readWorktreeSessionManifest(worktree?.sessionManifest).entries) {
    if (members.has(entry.sessionId)) continue;
    members.set(entry.sessionId, {
      sessionId: entry.sessionId,
      cloudAgentSessionId: entry.cloudAgentSessionId,
      userId: params.kiloUserId,
      organizationId: params.organizationId ?? null,
      worktreeId: params.worktreeId,
      cloudAgentSessionScopeId: entry.cloudAgentSessionId,
    });
  }
  const rows = [...members.values()].sort((left, right) =>
    left.sessionId.localeCompare(right.sessionId)
  );
  const rootScopes = new Set<string>(
    rows.flatMap(row =>
      row.worktreeId === params.worktreeId && row.cloudAgentSessionId
        ? [row.cloudAgentSessionId]
        : []
    )
  );
  if (
    rows.some(
      row =>
        row.userId !== params.kiloUserId ||
        row.organizationId !== (params.organizationId ?? null) ||
        row.worktreeId !== params.worktreeId ||
        (row.cloudAgentSessionId === null && row.cloudAgentSessionScopeId === null) ||
        (row.cloudAgentSessionScopeId !== null && !rootScopes.has(row.cloudAgentSessionScopeId)) ||
        (row.cloudAgentSessionId !== null && !rootScopes.has(row.cloudAgentSessionId))
    )
  ) {
    throw new Error(WORKTREE_ACCESS_DENIED);
  }
  return rows.map(({ sessionId, cloudAgentSessionId }) => ({ sessionId, cloudAgentSessionId }));
}

async function lockRoots(db: WorktreeDb, params: CloudAgentWorktreeDeletionParams): Promise<void> {
  await db
    .select({ sessionId: cli_sessions_v2.session_id })
    .from(cli_sessions_v2)
    .where(
      and(
        eq(cli_sessions_v2.kilo_user_id, params.kiloUserId),
        eq(cli_sessions_v2.cloud_agent_worktree_id, params.worktreeId),
        isNull(cli_sessions_v2.parent_session_id)
      )
    )
    .orderBy(cli_sessions_v2.session_id)
    .for('update');
}

async function assertNoUnregisteredChildren(
  db: WorktreeDb,
  params: CloudAgentWorktreeDeletionParams,
  sessionIds: string[]
): Promise<void> {
  if (sessionIds.length === 0) return;
  const [child] = await db
    .select({ sessionId: cli_sessions_v2.session_id })
    .from(cli_sessions_v2)
    .where(
      and(
        eq(cli_sessions_v2.kilo_user_id, params.kiloUserId),
        inArray(cli_sessions_v2.parent_session_id, sessionIds),
        notInArray(cli_sessions_v2.session_id, sessionIds)
      )
    )
    .limit(1);
  if (child) throw new Error(WORKTREE_UNREGISTERED_CHILD_SESSIONS);
}

/**
 * The begin guard's single owner: the worktree must still have exactly one
 * root session and it must be `onlyIfSoleSessionId`. Descendants carry a null
 * `cloudAgentSessionId`, belong to their root, and never satisfy or block the
 * guard. Any other shape means a competing root was admitted and the caller
 * must re-resolve membership before deleting.
 */
function assertSoleRootSession(
  sessions: readonly { sessionId: string; cloudAgentSessionId: string | null }[],
  onlyIfSoleSessionId: string
): void {
  const roots = sessions.filter(session => session.cloudAgentSessionId !== null);
  if (roots.length !== 1 || roots[0].sessionId !== onlyIfSoleSessionId) {
    throw new Error(WORKTREE_MEMBERSHIP_CHANGED);
  }
}

// Every snapshot is re-read under the worktree lock when the deletion journal starts.
async function prepareWorktreeDeletion(
  tx: WorktreeDb,
  params: BeginCloudAgentWorktreeDeletionParams,
  inspect: boolean
) {
  const row = await lockWorktreeForJournalStep(tx, params);
  if (row.deletion_completed_at !== null) {
    // Only the server-derived scoped replay must prove this tombstone was the
    // same sole root. A legacy caller's retry against a pre-migration tombstone
    // (no stored root) keeps replaying success, as before.
    if (params.requireSoleRootProof === true) {
      if (
        params.onlyIfSoleSessionId === undefined ||
        row.deletion_sole_root_session_id !== params.onlyIfSoleSessionId
      ) {
        throw new Error(WORKTREE_MEMBERSHIP_CHANGED);
      }
    }
    return { row, state: deletionState(row) };
  }
  await lockRoots(tx, params);
  let manifest: CloudAgentWorktreeDeletionState['manifest'];
  if (row.deletion_started_at !== null) {
    manifest = cloudAgentWorktreeDeletionManifestSchema.parse(row.deletion_manifest);
    if (params.onlyIfSoleSessionId !== undefined) {
      assertSoleRootSession(manifest.sessions, params.onlyIfSoleSessionId);
    }
  } else {
    const members = await discoverMembers(tx, params);
    if (params.onlyIfSoleSessionId !== undefined) {
      assertSoleRootSession(members, params.onlyIfSoleSessionId);
    }
    manifest = cloudAgentWorktreeDeletionManifestSchema.parse({
      version: 1,
      sessions: members,
    });
  }
  await assertNoUnregisteredChildren(
    tx,
    params,
    manifest.sessions.map(session => session.sessionId)
  );
  const runtimeLocations = locations(row);
  if (
    runtimeLocations.length === 0 &&
    manifest.sessions.some(
      ({ cloudAgentSessionId }) =>
        cloudAgentSessionId !== null && !isControlPlaneSessionId(cloudAgentSessionId)
    )
  ) {
    const controlRoots = new Map<string, string>();
    for (const session of manifest.sessions) {
      if (
        session.cloudAgentSessionId !== null &&
        isControlPlaneSessionId(session.cloudAgentSessionId)
      ) {
        controlRoots.set(session.sessionId, session.cloudAgentSessionId);
      }
    }
    if (controlRoots.size === 0) throw new Error(WORKTREE_RUNTIME_HISTORY_UNAVAILABLE);
    if (!inspect) {
      for (const entry of params.inspectedRuntimeLocations ?? []) {
        if (controlRoots.get(entry.sessionId) !== entry.cloudAgentSessionId) continue;
        if (
          !runtimeLocations.some(
            location =>
              location.sandboxId === entry.location.sandboxId &&
              location.provider === entry.location.provider
          )
        )
          runtimeLocations.push(entry.location);
      }
      if (runtimeLocations.length === 0) throw new Error(WORKTREE_RUNTIME_HISTORY_UNAVAILABLE);
    }
  }
  return { row, state: { completed: false, manifest, runtimeLocations } };
}

export async function inspectWorktreeDeletion(
  env: Env,
  params: BeginCloudAgentWorktreeDeletionParams
) {
  return getWorkerDb(env.HYPERDRIVE.connectionString).transaction(
    async tx => (await prepareWorktreeDeletion(tx, params, true)).state
  );
}

async function beginWorktreeDeletionOn(
  tx: WorktreeDb,
  params: BeginCloudAgentWorktreeDeletionParams
): Promise<CloudAgentWorktreeDeletionState> {
  const { row, state } = await prepareWorktreeDeletion(tx, params, false);
  if (state.completed) return state;
  const { manifest, runtimeLocations } = state;
  const [updated] = await tx
    .update(cloud_agent_worktrees)
    .set({
      deletion_started_at: row.deletion_started_at ?? new Date().toISOString(),
      deletion_manifest: manifest,
      ...(params.inspectedRuntimeLocations?.length && { runtime_locations: runtimeLocations }),
      ...(params.onlyIfSoleSessionId !== undefined
        ? { deletion_sole_root_session_id: params.onlyIfSoleSessionId }
        : {}),
    })
    .where(eq(cloud_agent_worktrees.worktree_id, params.worktreeId))
    .returning();
  if (!updated) throw new Error(WORKTREE_DELETING);
  const finishedWatches = await tx
    .update(cloud_agent_pr_watches)
    .set({
      status: 'finished',
      lifecycle_reason: 'source_worktree_deleted',
      generation: sql`${cloud_agent_pr_watches.generation} + 1`,
      projection: sql`jsonb_set(jsonb_set(${cloud_agent_pr_watches.projection}, '{pending}', '[]'::jsonb), '{needsAttention}', 'false'::jsonb)`,
      updated_at: new Date().toISOString(),
    })
    .where(
      and(
        eq(cloud_agent_pr_watches.worktree_id, params.worktreeId),
        eq(cloud_agent_pr_watches.kilo_user_id, params.kiloUserId),
        params.organizationId
          ? eq(cloud_agent_pr_watches.organization_id, params.organizationId)
          : isNull(cloud_agent_pr_watches.organization_id),
        sql`${cloud_agent_pr_watches.status} != 'finished'`
      )
    )
    .returning();
  if (finishedWatches.length) {
    await tx.insert(cloud_agent_pr_watch_activity).values(
      finishedWatches.map(watch => ({
        watch_id: watch.id,
        generation: watch.generation,
        kind: 'finished',
        reason: 'source_worktree_deleted',
      }))
    );
  }
  return deletionState(updated);
}

export async function beginWorktreeDeletion(
  env: Env,
  params: BeginCloudAgentWorktreeDeletionParams
) {
  return deletionDiagnostic('begin', params, async timing => {
    const db = getWorkerDb(env.HYPERDRIVE.connectionString);
    timing.setStage('sqlTransaction');
    const state = await db.transaction(tx => beginWorktreeDeletionOn(tx, params));
    timing.sessionCount = state.manifest.sessions.length;
    return state;
  });
}

/**
 * True only when exactly one entry owns the worktree: exactly one session
 * carries a non-null `cloudAgentSessionId` (a non-null id on a row carrying
 * this worktree id is a root, since `discoverMembers` throws
 * `WORKTREE_ACCESS_DENIED` for any other) and it equals
 * `cloudAgentSessionId`. Descendants carry a null `cloudAgentSessionId` and
 * belong to their root, so they neither count as owners nor block retirement.
 * Zero owners is not exclusive.
 *
 * The single owner of the "exact sole member" test, used by both the marker and
 * the fresh-membership branch of `retireWorktreeIfSoleMember`.
 */
function exactSoleMember(
  sessions: readonly { cloudAgentSessionId: string | null }[],
  cloudAgentSessionId: string
): boolean {
  const owners = sessions.flatMap(session =>
    session.cloudAgentSessionId === null ? [] : [session.cloudAgentSessionId]
  );
  return owners.length === 1 && owners[0] === cloudAgentSessionId;
}

/**
 * Retire a worktree when the deleting session is its only member, so the
 * caller may stop the sandbox allocation.
 *
 * The whole body runs in one transaction under the same worktree row lock
 * `registerCloudAgentWorktree` takes: a competing sibling registration either
 * commits first (then it is visible as another member -> `shared`) or loses
 * after the retirement marker is committed (`registerCloudAgentWorktree` then
 * throws `WORKTREE_DELETING`). The marker is written as the FULL deletion state
 * by `beginWorktreeDeletionOn`, never `deletion_started_at` alone.
 *
 * `lockWorktree` and `discoverMembers` throw `WORKTREE_ACCESS_DENIED` on an
 * owner/organization mismatch; those propagate so the caller maps any throw to
 * `unresolved`.
 */
export async function retireWorktreeIfSoleMember(
  env: Env,
  params: RetireCloudAgentWorktreeIfSoleMemberParams
): Promise<RetireCloudAgentWorktreeIfSoleMemberResult> {
  const db = getWorkerDb(env.HYPERDRIVE.connectionString);
  return db.transaction(async (tx): Promise<RetireCloudAgentWorktreeIfSoleMemberResult> => {
    const row = await lockWorktree(tx, params);
    if (row.deletion_completed_at !== null) return { kind: 'unresolved' };
    if (row.deletion_started_at !== null) {
      const manifest = cloudAgentWorktreeDeletionManifestSchema.safeParse(row.deletion_manifest);
      if (!manifest.success) return { kind: 'unresolved' };
      return exactSoleMember(manifest.data.sessions, params.cloudAgentSessionId)
        ? { kind: 'exclusive' }
        : { kind: 'unresolved' };
    }
    const members = await discoverMembers(tx, params);
    if (members.length === 0) return { kind: 'unresolved' };
    if (!exactSoleMember(members, params.cloudAgentSessionId)) return { kind: 'shared' };
    const state = await beginWorktreeDeletionOn(tx, params);
    if (state.completed) return { kind: 'unresolved' };
    // A competing root can commit between the read above and the manifest write
    // inside `beginWorktreeDeletionOn`, so the committed manifest is authoritative.
    return exactSoleMember(state.manifest.sessions, params.cloudAgentSessionId)
      ? { kind: 'exclusive' }
      : { kind: 'unresolved' };
  });
}

async function journalRuntimeChildSessions(
  db: WorktreeDb,
  params: RecordCloudAgentWorktreeCleanupParams,
  sessions: Map<string, CloudAgentWorktreeDeletionState['manifest']['sessions'][number]>
): Promise<void> {
  if (!params.childSessions?.length) return;
  const roots = new Map(
    [...sessions.values()].flatMap(session =>
      session.cloudAgentSessionId ? [[session.sessionId, session.cloudAgentSessionId] as const] : []
    )
  );
  const rootScopes = new Set<string>(roots.values());
  const pending = new Map<string, (typeof params.childSessions)[number]>();
  for (const child of params.childSessions) {
    const previous = pending.get(child.sessionId);
    if (
      roots.has(child.sessionId) ||
      child.sessionId === child.parentSessionId ||
      !rootScopes.has(child.cloudAgentSessionId) ||
      (previous &&
        (previous.parentSessionId !== child.parentSessionId ||
          previous.cloudAgentSessionId !== child.cloudAgentSessionId))
    )
      throw new Error(WORKTREE_CHILD_LINEAGE_CONFLICT);
    pending.set(child.sessionId, child);
  }
  const rows = await db
    .select({
      sessionId: cli_sessions_v2.session_id,
      userId: cli_sessions_v2.kilo_user_id,
      cloudAgentSessionId: cli_sessions_v2.cloud_agent_session_id,
      cloudAgentSessionScopeId: cli_sessions_v2.cloud_agent_session_scope_id,
      organizationId: cli_sessions_v2.organization_id,
      parentSessionId: cli_sessions_v2.parent_session_id,
      worktreeId: cli_sessions_v2.cloud_agent_worktree_id,
    })
    .from(cli_sessions_v2)
    .where(
      inArray(cli_sessions_v2.session_id, [...new Set([...sessions.keys(), ...pending.keys()])])
    )
    .orderBy(cli_sessions_v2.session_id)
    .for('update');
  if (rows.some(row => pending.has(row.sessionId) && row.userId !== params.kiloUserId))
    throw new Error(WORKTREE_CHILD_LINEAGE_CONFLICT);
  const owned = new Map(
    rows.filter(row => row.userId === params.kiloUserId).map(row => [row.sessionId, row])
  );
  const parents = new Map<string, string>(roots);
  let seeded = true;
  while (seeded) {
    seeded = false;
    for (const row of owned.values()) {
      if (
        !parents.has(row.sessionId) &&
        sessions.has(row.sessionId) &&
        row.organizationId === (params.organizationId ?? null) &&
        row.cloudAgentSessionScopeId &&
        row.worktreeId === params.worktreeId &&
        row.parentSessionId !== null &&
        parents.get(row.parentSessionId) === row.cloudAgentSessionScopeId
      ) {
        parents.set(row.sessionId, row.cloudAgentSessionScopeId);
        seeded = true;
      }
    }
  }
  while (pending.size > 0) {
    let progress = false;
    for (const child of pending.values()) {
      const parentScope = parents.get(child.parentSessionId);
      if (!parentScope) continue;
      const row = owned.get(child.sessionId);
      if (
        parentScope !== child.cloudAgentSessionId ||
        (row &&
          (row.cloudAgentSessionId !== null ||
            row.organizationId !== (params.organizationId ?? null) ||
            row.cloudAgentSessionScopeId !== parentScope ||
            row.worktreeId !== params.worktreeId ||
            row.parentSessionId !== child.parentSessionId))
      )
        throw new Error(WORKTREE_CHILD_LINEAGE_CONFLICT);
      sessions.set(child.sessionId, { sessionId: child.sessionId, cloudAgentSessionId: null });
      parents.set(child.sessionId, parentScope);
      pending.delete(child.sessionId);
      progress = true;
    }
    if (!progress) throw new Error(WORKTREE_CHILD_LINEAGE_CONFLICT);
  }
}

export async function recordWorktreeCleanup(
  env: Env,
  params: RecordCloudAgentWorktreeCleanupParams
) {
  return deletionDiagnostic('record_cleanup', params, async timing => {
    const db = getWorkerDb(env.HYPERDRIVE.connectionString);
    timing.setStage('sqlTransaction');
    const result = await db.transaction(async tx => {
      const row = await lockWorktreeForJournalStep(tx, params);
      const state = deletionState(row);
      if (state.completed) return state;
      await lockRoots(tx, params);
      const sessions = new Map(
        state.manifest.sessions.map(session => [session.sessionId, session])
      );
      const registered = await discoverMembers(tx, params);
      for (const session of registered) sessions.set(session.sessionId, session);
      await journalRuntimeChildSessions(tx, params, sessions);
      const registeredIds = new Set(registered.map(session => session.sessionId));
      const extraIds = [...new Set(params.sessionIds ?? [])].filter(id => !registeredIds.has(id));
      if (extraIds.length > 0) {
        const existing = await tx
          .select({ sessionId: cli_sessions_v2.session_id })
          .from(cli_sessions_v2)
          .where(inArray(cli_sessions_v2.session_id, extraIds));
        if (existing.length > 0) throw new Error('worktree_cleanup_session_conflict');
        for (const sessionId of extraIds)
          if (!sessions.has(sessionId))
            sessions.set(sessionId, { sessionId, cloudAgentSessionId: null });
      }
      await assertNoUnregisteredChildren(tx, params, [...sessions.keys()]);
      const runtimeLocations = state.runtimeLocations;
      for (const location of params.runtimeLocations ?? []) {
        if (
          !runtimeLocations.some(
            item => item.sandboxId === location.sandboxId && item.provider === location.provider
          )
        ) {
          runtimeLocations.push(location);
        }
      }
      const completedRuntimeLocations = [...(state.manifest.completedRuntimeLocations ?? [])];
      if (
        params.completedRuntimeLocation &&
        !completedRuntimeLocations.some(
          item =>
            item.sandboxId === params.completedRuntimeLocation?.sandboxId &&
            item.provider === params.completedRuntimeLocation.provider
        )
      ) {
        completedRuntimeLocations.push(params.completedRuntimeLocation);
      }
      const manifest = {
        version: 1,
        sessions: [...sessions.values()],
        ...(completedRuntimeLocations.length > 0 ? { completedRuntimeLocations } : {}),
      } satisfies typeof state.manifest;
      await tx
        .update(cloud_agent_worktrees)
        .set({ runtime_locations: runtimeLocations, deletion_manifest: manifest })
        .where(eq(cloud_agent_worktrees.worktree_id, params.worktreeId));
      return { completed: false, manifest, runtimeLocations };
    });
    timing.sessionCount = result.manifest.sessions.length;
    return result;
  });
}

export async function canDestroyWorktreeSandbox(
  env: Env,
  params: CanDestroyCloudAgentWorktreeSandboxParams
): Promise<CanDestroyCloudAgentWorktreeSandboxResult> {
  const db = getWorkerDb(env.HYPERDRIVE.connectionString);
  const [row] = await db
    .select()
    .from(cloud_agent_worktrees)
    .where(eq(cloud_agent_worktrees.worktree_id, params.worktreeId));
  const worktree = authorizeStartedJournal(row, params);
  const targetIds = new Set(
    deletionState(worktree).manifest.sessions.map(session => session.sessionId)
  );
  const worktrees = await db
    .select()
    .from(cloud_agent_worktrees)
    .where(
      and(
        eq(cloud_agent_worktrees.kilo_user_id, params.kiloUserId),
        isNull(cloud_agent_worktrees.deletion_completed_at)
      )
    );
  const released = new Set(
    worktrees
      .filter(
        item =>
          item.deletion_started_at !== null &&
          params.releasedWorktreeIds?.includes(cloudAgentWorktreeIdSchema.parse(item.worktree_id))
      )
      .map(item => item.worktree_id)
  );
  // A workspace chat's identity is its workspace manifest entry. A standalone chat (no workspace)
  // is not in any manifest, so its retired row remains its only identity and must stay in this
  // safety check: dropping it could destroy a sandbox another live chat is using.
  const manifestRoots = worktrees.flatMap(item =>
    readWorktreeSessionManifest(item.session_manifest).entries.map(entry => ({
      sessionId: entry.sessionId,
      cloudAgentSessionId: entry.cloudAgentSessionId,
      worktreeId: item.worktree_id,
      organizationId: item.organization_id,
    }))
  );
  const standaloneRoots = await db
    .select({
      sessionId: cli_sessions_v2.session_id,
      cloudAgentSessionId: cli_sessions_v2.cloud_agent_session_id,
      worktreeId: cli_sessions_v2.cloud_agent_worktree_id,
      organizationId: cli_sessions_v2.organization_id,
    })
    .from(cli_sessions_v2)
    .where(
      and(
        eq(cli_sessions_v2.kilo_user_id, params.kiloUserId),
        isNull(cli_sessions_v2.parent_session_id),
        isNotNull(cli_sessions_v2.cloud_agent_session_id),
        isNull(cli_sessions_v2.cloud_agent_worktree_id)
      )
    );
  const roots = [...manifestRoots, ...standaloneRoots];
  const owners = new Map<
    string,
    { owner: UnresolvedCloudAgentSandboxOwner; locations: CloudAgentWorktreeLocation[] }
  >();
  for (const item of worktrees) {
    if (item.worktree_id === params.worktreeId || released.has(item.worktree_id)) continue;
    owners.set(item.worktree_id, {
      owner: {
        worktreeId: cloudAgentWorktreeIdSchema.parse(item.worktree_id),
        organizationId: item.organization_id,
        sessions: [],
      },
      locations: locations(item),
    });
  }
  for (const root of roots) {
    if (targetIds.has(root.sessionId) || (root.worktreeId && released.has(root.worktreeId)))
      continue;
    if (!root.cloudAgentSessionId) throw new Error(WORKTREE_RUNTIME_HISTORY_UNAVAILABLE);
    const key = root.worktreeId ?? root.cloudAgentSessionId;
    const existing = owners.get(key);
    if (existing && existing.owner.organizationId !== root.organizationId)
      throw new Error(WORKTREE_RUNTIME_HISTORY_UNAVAILABLE);
    const candidate = existing ?? {
      owner: {
        worktreeId: root.worktreeId ? cloudAgentWorktreeIdSchema.parse(root.worktreeId) : null,
        organizationId: root.organizationId,
        sessions: [],
      } satisfies UnresolvedCloudAgentSandboxOwner,
      locations: [],
    };
    candidate.owner.sessions.push({
      sessionId: root.sessionId,
      cloudAgentSessionId: root.cloudAgentSessionId,
    });
    owners.set(key, candidate);
  }
  const matches = (location: CloudAgentWorktreeLocation) =>
    location.sandboxId === params.location.sandboxId &&
    location.provider === params.location.provider;
  if ([...owners.values()].some(candidate => candidate.locations.some(matches)))
    return { kind: 'shared' };
  const unknown = [...owners.values()]
    .filter(candidate => candidate.locations.length === 0)
    .map(candidate => candidate.owner);
  const allocations = await readSessionAllocations(
    db,
    params.kiloUserId,
    unknown.flatMap(owner =>
      owner.worktreeId
        ? [firstWorktreeSessionId(owner.worktreeId)]
        : owner.sessions.map(session => session.cloudAgentSessionId)
    )
  );
  const unresolved: UnresolvedCloudAgentSandboxOwner[] = [];
  for (const owner of unknown) {
    const sourceId = owner.worktreeId
      ? firstWorktreeSessionId(owner.worktreeId)
      : owner.sessions[0]?.cloudAgentSessionId;
    if (!sourceId) throw new Error(WORKTREE_RUNTIME_HISTORY_UNAVAILABLE);
    const source = owner.sessions.find(session => session.cloudAgentSessionId === sourceId);
    const location = allocationLocation(allocations, {
      cloudAgentSessionId: sourceId,
      sessionId: source?.sessionId ?? null,
      organizationId: owner.organizationId,
    });
    if (location && owner.worktreeId !== null) {
      if (matches(location)) return { kind: 'shared' };
      continue;
    }
    if (location) owner.allocationLocation = location;
    if (owner.sessions.length === 0)
      owner.sessions.push({ sessionId: null, cloudAgentSessionId: sourceId });
    unresolved.push(owner);
  }
  return unresolved.length > 0 ? { kind: 'unresolved', owners: unresolved } : { kind: 'exclusive' };
}

/**
 * Clear every journaled session's ingest content, access cache, and connection
 * state, then delete those rows. The deletion manifest and runtime locations
 * stay in place so runtime cleanup can finish before the tombstone is written;
 * `deletion_completed_at` stays null. `completeWorktreeDeletion` reuses this
 * body and then finalizes the journal.
 */
async function deleteWorktreeContentCore(
  env: Env,
  params: CloudAgentWorktreeDeletionParams,
  timing: { setStage: (stage: string) => void; sessionCount?: number },
  afterCommit: (deletedSessions: readonly DeletedSessionRecord[]) => void,
  executionContext?: SessionEventExecutionContext
): Promise<WorktreeContentDeletion> {
  const db = getWorkerDb(env.HYPERDRIVE.connectionString);
  timing.setStage('readState');
  const worktree = await db.transaction(async tx => {
    const [row] = await tx
      .select()
      .from(cloud_agent_worktrees)
      .where(eq(cloud_agent_worktrees.worktree_id, params.worktreeId));
    const worktree = authorizeStartedJournal(row, params);
    if (worktree.deletion_started_at !== null && worktree.deletion_completed_at === null)
      await assertNoUnregisteredChildren(
        tx,
        params,
        deletionState(worktree).manifest.sessions.map(session => session.sessionId)
      );
    return worktree;
  });
  if (worktree.deletion_started_at === null) throw new Error('worktree_deletion_not_started');
  const state = deletionState(worktree);
  const sessionIds = state.manifest.sessions.map(session => session.sessionId);
  timing.sessionCount = sessionIds.length;
  if (state.completed) {
    return { result: { success: true, deletedSessionIds: sessionIds }, deletedSessions: [] };
  }
  async function clearAccessCache(sessionId: string): Promise<void> {
    await getSessionAccessCacheDO(env, { kiloUserId: params.kiloUserId }).deleteSession(sessionId);
  }
  for (const sessionId of sessionIds) {
    timing.setStage('ingestCleanup');
    await getSessionIngestDO(env, {
      kiloUserId: params.kiloUserId,
      sessionId,
    }).clearForWorktree(params.kiloUserId, sessionId);
    timing.setStage('accessCacheCleanup');
    await clearAccessCache(sessionId);
    timing.setStage('connectionCleanup');
    await getUserConnectionDO(env, { kiloUserId: params.kiloUserId }).clearSession(sessionId);
  }
  timing.setStage('sqlTransaction');
  const { deletedSessionIds, deletedSessions } = await db.transaction(async tx => {
    const current = await lockWorktreeForJournalStep(tx, params);
    if (current.deletion_completed_at !== null)
      return { deletedSessionIds: current.deleted_session_ids, deletedSessions: [] };
    const currentIds = deletionState(current).manifest.sessions.map(session => session.sessionId);
    const cleaned = new Set(sessionIds);
    if (currentIds.some(id => !cleaned.has(id)))
      throw new Error('worktree_cleanup_manifest_changed');
    await lockRoots(tx, params);
    if ((await discoverMembers(tx, params)).some(session => !cleaned.has(session.sessionId))) {
      throw new Error('worktree_cleanup_manifest_changed');
    }
    await assertNoUnregisteredChildren(tx, params, sessionIds);
    const deletedSessions =
      sessionIds.length > 0
        ? await tx
            .delete(cli_sessions_v2)
            .where(
              and(
                eq(cli_sessions_v2.kilo_user_id, params.kiloUserId),
                inArray(cli_sessions_v2.session_id, sessionIds)
              )
            )
            .returning({
              sessionId: cli_sessions_v2.session_id,
              parentSessionId: cli_sessions_v2.parent_session_id,
              organizationId: cli_sessions_v2.organization_id,
              gitUrl: cli_sessions_v2.git_url,
              gitBranch: cli_sessions_v2.git_branch,
              createdOnPlatform: cli_sessions_v2.created_on_platform,
            })
        : [];
    await revokeSessionShareGenerations(tx, {
      kiloUserId: params.kiloUserId,
      sessionIds,
    });
    await tx
      .update(cloud_agent_worktrees)
      .set({
        name: null,
        closed_session_ids: [],
        tab_order: [],
        deleted_session_ids: sessionIds,
      })
      .where(eq(cloud_agent_worktrees.worktree_id, params.worktreeId));
    return { deletedSessionIds: sessionIds, deletedSessions };
  });
  // The rows are committed, so publish their deletion before any best-effort cache wait: a
  // stalled refresh RPC must not stop the caller from registering the events.
  afterCommit(deletedSessions);
  // Session Sync owns each session's transcript, so the journal tombstones the sessions it just
  // removed. The deletion manifest stays until the final tombstone, so a retry can always repeat
  // this step; a refusal aborts the attempt and the caller retries the same worktree.
  timing.setStage('sessionSyncTombstone');
  for (const session of state.manifest.sessions) {
    if (session.cloudAgentSessionId === null) continue;
    assertTombstoneSettled(
      await tombstoneSessionSyncSession({
        env,
        ctx: executionContext,
        kiloUserId: params.kiloUserId,
        organizationId: params.organizationId ?? null,
        kiloSessionId: session.sessionId,
        cloudAgentSessionId: session.cloudAgentSessionId,
      })
    );
  }
  // The first cache pass ran before this transaction, so its tombstones can lapse while a slow
  // delete is still uncommitted. Re-arm them for the rows just deleted, so the fence always
  // starts after the row is gone. A cache failure here must never reject the deletion.
  if (deletedSessions.length > 0) {
    timing.setStage('accessCacheRearm');
    for (const session of deletedSessions) {
      try {
        await clearAccessCache(session.sessionId);
      } catch (error) {
        console.error('Failed to re-arm the access-cache tombstone after deletion', {
          errorClass: errorClass(error),
        });
      }
    }
  }
  return { result: { success: true, deletedSessionIds }, deletedSessions };
}

function notifyDeletedSessions(
  env: Env,
  params: CloudAgentWorktreeDeletionParams,
  deletedSessions: readonly DeletedSessionRecord[],
  executionContext: SessionEventExecutionContext | undefined
): void {
  const deletedAt = new Date().toISOString();
  for (const session of deletedSessions) {
    notifyUserSessionEvent(
      env,
      params.kiloUserId,
      {
        type: 'session.deleted',
        data: { source: 'v2', ...session, worktreeId: params.worktreeId, deletedAt },
      },
      executionContext
    );
  }
}

/**
 * Write the completed tombstone after content deletion. Only this step clears
 * the manifest and runtime locations and sets `deletion_completed_at`, so a
 * content-only delete can still be resumed by the runtime cleanup caller.
 */
async function finalizeWorktreeDeletion(
  env: Env,
  params: CloudAgentWorktreeDeletionParams,
  sessionIds: string[],
  timing: { setStage: (stage: string) => void }
): Promise<CloudAgentWorktreeDeletionResult> {
  const db = getWorkerDb(env.HYPERDRIVE.connectionString);
  timing.setStage('finalize');
  const deletedSessionIds = await db.transaction(async tx => {
    const current = await lockWorktreeForJournalStep(tx, params);
    if (current.deletion_completed_at !== null) return current.deleted_session_ids;
    const currentIds = deletionState(current).manifest.sessions.map(session => session.sessionId);
    const cleaned = new Set(sessionIds);
    if (currentIds.some(id => !cleaned.has(id)))
      throw new Error('worktree_cleanup_manifest_changed');
    await lockRoots(tx, params);
    if ((await discoverMembers(tx, params)).some(session => !cleaned.has(session.sessionId))) {
      throw new Error('worktree_cleanup_manifest_changed');
    }
    await assertNoUnregisteredChildren(tx, params, sessionIds);
    await tx
      .update(cloud_agent_worktrees)
      .set({
        name: null,
        runtime_locations: [],
        closed_session_ids: [],
        tab_order: [],
        deletion_manifest: null,
        // A completed tombstone proves the workspace has no members left; the check constraint
        // requires the manifest to be empty at the same commit.
        session_manifest: [],
        deletion_completed_at: new Date().toISOString(),
        deleted_session_ids: sessionIds,
      })
      .where(eq(cloud_agent_worktrees.worktree_id, params.worktreeId));
    return sessionIds;
  });
  return { success: true, deletedSessionIds };
}

/**
 * Logical delete: remove session content and rows while retaining the deletion
 * journal and runtime locations for a later runtime cleanup and tombstone.
 */
export async function deleteWorktreeContent(
  env: Env,
  params: CloudAgentWorktreeDeletionParams,
  executionContext?: SessionEventExecutionContext
): Promise<CloudAgentWorktreeDeletionResult> {
  return deletionDiagnostic('delete_content', params, async timing => {
    const { result } = await deleteWorktreeContentCore(
      env,
      params,
      timing,
      deletedSessions => {
        timing.setStage('notifications');
        notifyDeletedSessions(env, params, deletedSessions, executionContext);
      },
      executionContext
    );
    return result;
  });
}

export async function completeWorktreeDeletion(
  env: Env,
  params: CloudAgentWorktreeDeletionParams,
  executionContext?: SessionEventExecutionContext
): Promise<CloudAgentWorktreeDeletionResult> {
  return deletionDiagnostic('complete', params, async timing => {
    const { result } = await deleteWorktreeContentCore(
      env,
      params,
      timing,
      deletedSessions => {
        // Publish as soon as the content transaction commits, before the best-effort cache
        // refresh. The tombstone is a separate transaction that can fail; a lost event would
        // leave clients believing the deleted sessions still exist.
        timing.setStage('notifications');
        notifyDeletedSessions(env, params, deletedSessions, executionContext);
      },
      executionContext
    );
    return finalizeWorktreeDeletion(env, params, result.deletedSessionIds, timing);
  });
}
