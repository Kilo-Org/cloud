import type { WorkerDb } from '@kilocode/db/client';
import {
  cli_sessions_v2,
  cloud_agent_pr_watch_activity,
  cloud_agent_pr_watches,
  cloud_agent_worktrees,
  operation_ledgers,
  type CloudAgentWorktree,
} from '@kilocode/db/schema';
import {
  WORKTREE_CHILD_LINEAGE_CONFLICT,
  WORKTREE_MEMBERSHIP_CHANGED,
  WORKTREE_RUNTIME_HISTORY_UNAVAILABLE,
  WORKTREE_UNREGISTERED_CHILD_SESSIONS,
  cloudAgentWorktreeDeletionManifestSchema,
  cloudAgentWorktreeIdSchema,
  cloudAgentWorktreeLocationSchema,
  isControlPlaneSessionId,
  registerCloudAgentWorkspaceSchema,
  sessionIdSchema,
  workspaceAnchorSessionId,
  type BeginCloudAgentWorktreeDeletionParams,
  type CanDestroyCloudAgentWorktreeSandboxParams,
  type CanDestroyCloudAgentWorktreeSandboxResult,
  type CloudAgentWorktreeDeletionParams,
  type CloudAgentWorktreeDeletionState,
  type CloudAgentWorktreeLocation,
  type CreateSessionForCloudAgentParams,
  type RecordCloudAgentWorktreeCleanupParams,
  type RegisterCloudAgentWorkspaceParams,
  type RegisterCloudAgentWorkspaceResult,
  type UnresolvedCloudAgentSandboxOwner,
} from '@kilocode/session-ingest-contracts';
import { and, eq, inArray, isNotNull, isNull, notInArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  appendWorktreeSessionManifestEntry,
  readWorktreeSessionManifest,
  revokeSessionShareGenerations,
  type DeletedSessionRecord,
  type DeletedSessionRow,
  type HostedTransaction,
} from './cloud-agent-hosted-common';
import { hasOrganizationAccess } from './organization-membership';
import { normalizeGitUrl } from './normalize-git-url';

/**
 * PostgreSQL ownership of one hosted Cloud Agent workspace: registration, the durable deletion
 * journal and the sandbox-ownership verdict. Moved out of the Session Ingest service so Cloud
 * Agent Next writes these rows over its own Hyperdrive connection.
 */

export const WORKTREE_ACCESS_DENIED = 'worktree_access_denied';
export const WORKTREE_DELETING = 'worktree_deleting';
export const WORKTREE_PARENT_SELF = 'worktree_parent_self';
export const WORKTREE_PARENT_UNAVAILABLE = 'worktree_parent_unavailable';
export const WORKTREE_PARENT_DELETING = 'worktree_parent_deleting';
export const WORKTREE_PARENT_REPOSITORY_REQUIRED = 'worktree_parent_repository_required';
export const WORKTREE_PARENT_REPOSITORY_MISMATCH = 'worktree_parent_repository_mismatch';

type WorktreeDb = Pick<
  WorkerDb,
  'select' | 'insert' | 'update' | 'delete' | 'execute' | 'transaction'
>;

export function locations(row: CloudAgentWorktree): CloudAgentWorktreeLocation[] {
  return z.array(cloudAgentWorktreeLocationSchema).parse(row.runtime_locations);
}

export function deletionState(row: CloudAgentWorktree): CloudAgentWorktreeDeletionState {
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
  db: Pick<WorkerDb, 'select'>,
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
 * journal, or its sessions would never be tombstoned.
 */
export function authorizeStartedJournal(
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
export async function lockWorktree(
  tx: Pick<WorkerDb, 'select'>,
  params: CloudAgentWorktreeDeletionParams
): Promise<CloudAgentWorktree> {
  const [row] = await tx
    .select()
    .from(cloud_agent_worktrees)
    .where(eq(cloud_agent_worktrees.worktree_id, params.worktreeId))
    .for('update');
  return authorizeLive(tx, row, params);
}

/**
 * Locks a workspace for a journal step. A workspace whose journal has started continues with
 * `authorizeStartedJournal`; a not-yet-started one is still a new action and needs live membership.
 */
export async function lockWorktreeForJournalStep(
  tx: Pick<WorkerDb, 'select'>,
  params: CloudAgentWorktreeDeletionParams
): Promise<CloudAgentWorktree> {
  const [row] = await tx
    .select()
    .from(cloud_agent_worktrees)
    .where(eq(cloud_agent_worktrees.worktree_id, params.worktreeId))
    .for('update');
  return row !== undefined && row.deletion_started_at !== null
    ? authorizeStartedJournal(row, params)
    : authorizeLive(tx, row, params);
}

/**
 * Adds the created chat to the workspace membership manifest. It runs in the same transaction as
 * the ownership write and after every identity conflict check, so a refused create writes nothing.
 */
export async function appendCloudAgentWorktreeSession(
  tx: HostedTransaction,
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

/** Registers the workspace row (idempotently) and records the chat's checkout and runtime. */
export async function registerCloudAgentWorktree(
  db: WorktreeDb,
  params: CreateSessionForCloudAgentParams
): Promise<void> {
  await db.transaction(tx => registerCloudAgentWorktreeInTransaction(tx, params));
}

/**
 * Registers one workspace-first sandbox row (`version` 2). A repeat with the same identity is a
 * no-op that reports the row it found; a different identity in the same scope is a conflict.
 */
export async function registerCloudAgentWorkspace(
  db: WorktreeDb,
  params: RegisterCloudAgentWorkspaceParams
): Promise<RegisterCloudAgentWorkspaceResult> {
  const input = registerCloudAgentWorkspaceSchema.parse(params);
  if (
    input.organizationId !== undefined &&
    !(await hasOrganizationAccess(db, {
      kiloUserId: input.kiloUserId,
      organizationId: input.organizationId,
    }))
  ) {
    return { status: 'rejected', code: 'organization_access_denied' };
  }

  const location = { sandboxId: input.sandboxId, provider: input.sandboxProvider };
  const gitUrl = input.gitUrl === undefined ? null : normalizeGitUrl(input.gitUrl);
  const gitBranch =
    gitUrl !== null && input.gitBranch !== input.baseBranch ? (input.gitBranch ?? null) : null;
  const organizationId = input.organizationId ?? null;
  const parentWorktreeId = input.parentWorktreeId ?? null;

  return db.transaction(async tx => {
    if (!(await isUsableStackParent(tx, input, gitUrl))) {
      return { status: 'rejected', code: 'workspace_identity_conflict' } as const;
    }
    const [inserted] = await tx
      .insert(cloud_agent_worktrees)
      .values({
        worktree_id: input.worktreeId,
        kilo_user_id: input.kiloUserId,
        organization_id: organizationId,
        version: 2,
        runtime_locations: [location],
        name: input.name ?? null,
        git_url: gitUrl,
        git_branch: gitBranch,
        base_branch: input.baseBranch ?? null,
        base_sha: input.baseSha ?? null,
        parent_worktree_id: parentWorktreeId,
      })
      .onConflictDoNothing({ target: cloud_agent_worktrees.worktree_id })
      .returning({ worktreeId: cloud_agent_worktrees.worktree_id });
    if (inserted) return { status: 'ready', created: true } as const;

    const [row] = await tx
      .select()
      .from(cloud_agent_worktrees)
      .where(eq(cloud_agent_worktrees.worktree_id, input.worktreeId))
      .for('update');
    if (
      !row ||
      row.kilo_user_id !== input.kiloUserId ||
      row.organization_id !== organizationId ||
      row.version !== 2
    ) {
      return { status: 'rejected', code: 'workspace_identity_conflict' } as const;
    }
    if (row.deletion_started_at !== null) {
      return { status: 'rejected', code: 'workspace_deleting' } as const;
    }
    const [initialLocation] = locations(row);
    // Sync and Restack may change the base fields after registration.
    if (
      initialLocation?.sandboxId !== location.sandboxId ||
      initialLocation.provider !== location.provider ||
      row.git_url !== gitUrl ||
      row.git_branch !== gitBranch ||
      row.parent_worktree_id !== parentWorktreeId
    ) {
      return { status: 'rejected', code: 'workspace_identity_conflict' } as const;
    }
    return { status: 'ready', created: false } as const;
  });
}

/**
 * A stack parent is only usable when it is in the same owner scope, is not being deleted, and
 * points at the same canonical repository as the child.
 */
async function isUsableStackParent(
  tx: HostedTransaction,
  input: RegisterCloudAgentWorkspaceParams,
  gitUrl: string | null
): Promise<boolean> {
  const parentWorktreeId = input.parentWorktreeId;
  if (parentWorktreeId === undefined) return true;
  if (parentWorktreeId === input.worktreeId || gitUrl === null) return false;
  const [parent] = await tx
    .select({ gitUrl: cloud_agent_worktrees.git_url })
    .from(cloud_agent_worktrees)
    .where(
      and(
        eq(cloud_agent_worktrees.worktree_id, parentWorktreeId),
        eq(cloud_agent_worktrees.kilo_user_id, input.kiloUserId),
        input.organizationId === undefined
          ? isNull(cloud_agent_worktrees.organization_id)
          : eq(cloud_agent_worktrees.organization_id, input.organizationId),
        isNull(cloud_agent_worktrees.deletion_started_at),
        isNull(cloud_agent_worktrees.deletion_completed_at)
      )
    )
    .limit(1);
  return parent?.gitUrl != null && normalizeGitUrl(parent.gitUrl) === gitUrl;
}

/** The registration body, for a caller that already owns the transaction. */
export async function registerCloudAgentWorktreeInTransaction(
  tx: HostedTransaction,
  params: CreateSessionForCloudAgentParams
): Promise<void> {
  if (!params.cloudAgentWorktreeId) return;
  const worktreeId = params.cloudAgentWorktreeId;
  // Match legacy checkout reports: the base branch is not the workspace's work.
  const checkout =
    params.gitUrl && params.gitBranch && params.gitBranch !== params.baseBranch
      ? { git_url: normalizeGitUrl(params.gitUrl), git_branch: params.gitBranch }
      : undefined;
  {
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
  }
}

/**
 * A stack parent is only usable when it is in the same owner scope, is not being deleted, and
 * points at the same canonical repository as the child.
 */
async function assertStackParent(
  tx: HostedTransaction,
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
      gitUrl: cloud_agent_worktrees.git_url,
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

  // The parent's repository is the workspace's own checkout record. A legacy row is the fallback
  // for a workspace registered before the checkout column was filled.
  const [parentSession] = parent.gitUrl
    ? [{ gitUrl: parent.gitUrl }]
    : await tx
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

const memberSchema = cloudAgentWorktreeDeletionManifestSchema.shape.sessions.element.extend({
  userId: z.string(),
  organizationId: z.uuid().nullable(),
  worktreeId: cloudAgentWorktreeIdSchema.nullable(),
  cloudAgentSessionScopeId: z.string().nullable(),
});

/**
 * The complete membership of a workspace being deleted: legacy rows still present, plus every chat
 * the workspace manifest names. The manifest is the membership authority after the write cutover.
 */
export async function discoverMembers(
  db: Pick<WorkerDb, 'select' | 'execute'>,
  params: CloudAgentWorktreeDeletionParams
) {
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

async function lockRoots(
  tx: Pick<WorkerDb, 'select'>,
  params: CloudAgentWorktreeDeletionParams
): Promise<void> {
  await tx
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

export async function assertNoUnregisteredChildren(
  db: Pick<WorkerDb, 'select'>,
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
 * The begin guard's single owner: the worktree must still have exactly one root session and it
 * must be `onlyIfSoleSessionId`. Descendants carry a null `cloudAgentSessionId`.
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

/** The pure `begin` transaction body. Every snapshot is re-read under the worktree lock. */
export async function prepareWorktreeDeletion(
  tx: WorktreeDb,
  params: BeginCloudAgentWorktreeDeletionParams,
  inspect: boolean
) {
  const row = await lockWorktreeForJournalStep(tx, params);
  if (row.deletion_completed_at !== null) {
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

export async function inspectWorktreeDeletionRows(
  db: WorktreeDb,
  params: BeginCloudAgentWorktreeDeletionParams
): Promise<CloudAgentWorktreeDeletionState> {
  return db.transaction(async tx => (await prepareWorktreeDeletion(tx, params, true)).state);
}

/** The pure `begin` transaction body: commits the journal and finishes the workspace PR watches. */
export async function beginWorktreeDeletionOn(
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

/** The pure `record_cleanup` transaction body. */
export async function recordWorktreeCleanupOn(
  tx: WorktreeDb,
  params: RecordCloudAgentWorktreeCleanupParams
): Promise<CloudAgentWorktreeDeletionState> {
  const row = await lockWorktreeForJournalStep(tx, params);
  const state = deletionState(row);
  if (state.completed) return state;
  await lockRoots(tx, params);
  const sessions = new Map(state.manifest.sessions.map(session => [session.sessionId, session]));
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
  // Runtime children discovered after the content commit join the committed deletion list. The
  // sweep selects a pending deletion only when every manifest member is in that list, so leaving
  // them out would exclude the row forever.
  const deletedSessionIds =
    extraIds.length === 0
      ? undefined
      : [...new Set([...(row.deleted_session_ids ?? []), ...extraIds])];
  await tx
    .update(cloud_agent_worktrees)
    .set({
      runtime_locations: runtimeLocations,
      deletion_manifest: manifest,
      ...(deletedSessionIds === undefined ? {} : { deleted_session_ids: deletedSessionIds }),
    })
    .where(eq(cloud_agent_worktrees.worktree_id, params.worktreeId));
  return { completed: false, manifest, runtimeLocations };
}

export type WorktreeContentDeletion = {
  deletedSessionIds: string[];
  deletedSessions: DeletedSessionRow[];
};

/**
 * The content-deletion transaction: delete every journaled legacy session row, revoke its public
 * shares, and clear the legacy tab arrays while keeping the journal for runtime cleanup.
 */
export async function deleteWorktreeContentRows(
  tx: WorktreeDb,
  params: CloudAgentWorktreeDeletionParams,
  sessionIds: readonly string[]
): Promise<WorktreeContentDeletion> {
  const current = await lockWorktreeForJournalStep(tx, params);
  if (current.deletion_completed_at !== null)
    return { deletedSessionIds: current.deleted_session_ids, deletedSessions: [] };
  const currentIds = deletionState(current).manifest.sessions.map(session => session.sessionId);
  const cleaned = new Set(sessionIds);
  if (currentIds.some(id => !cleaned.has(id))) throw new Error('worktree_cleanup_manifest_changed');
  await lockRoots(tx, params);
  if ((await discoverMembers(tx, params)).some(session => !cleaned.has(session.sessionId))) {
    throw new Error('worktree_cleanup_manifest_changed');
  }
  await assertNoUnregisteredChildren(tx, params, [...sessionIds]);
  const deletedSessions =
    sessionIds.length > 0
      ? await tx
          .delete(cli_sessions_v2)
          .where(
            and(
              eq(cli_sessions_v2.kilo_user_id, params.kiloUserId),
              inArray(cli_sessions_v2.session_id, [...sessionIds])
            )
          )
          .returning({
            session_id: cli_sessions_v2.session_id,
            parent_session_id: cli_sessions_v2.parent_session_id,
            organization_id: cli_sessions_v2.organization_id,
            cloud_agent_session_id: cli_sessions_v2.cloud_agent_session_id,
            cloud_agent_worktree_id: cli_sessions_v2.cloud_agent_worktree_id,
            git_url: cli_sessions_v2.git_url,
            git_branch: cli_sessions_v2.git_branch,
            created_on_platform: cli_sessions_v2.created_on_platform,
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
      deleted_session_ids: [...sessionIds],
    })
    .where(eq(cloud_agent_worktrees.worktree_id, params.worktreeId));
  return { deletedSessionIds: [...sessionIds], deletedSessions };
}

/**
 * Write the completed tombstone after content deletion. Only this step clears the manifest and
 * runtime locations and sets `deletion_completed_at`.
 */
export async function finalizeWorktreeDeletionOn(
  tx: WorktreeDb,
  params: CloudAgentWorktreeDeletionParams,
  sessionIds: string[]
): Promise<string[]> {
  const current = await lockWorktreeForJournalStep(tx, params);
  if (current.deletion_completed_at !== null) return current.deleted_session_ids;
  const currentIds = deletionState(current).manifest.sessions.map(session => session.sessionId);
  const cleaned = new Set(sessionIds);
  if (currentIds.some(id => !cleaned.has(id))) throw new Error('worktree_cleanup_manifest_changed');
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
      session_manifest: [],
      deletion_completed_at: new Date().toISOString(),
      deleted_session_ids: sessionIds,
    })
    .where(eq(cloud_agent_worktrees.worktree_id, params.worktreeId));
  return sessionIds;
}

/** The deletion journal's session list, or the committed tombstone's list. */
export async function readWorktreeDeletionManifest(
  db: Pick<WorkerDb, 'select'>,
  params: CloudAgentWorktreeDeletionParams
): Promise<CloudAgentWorktreeDeletionState> {
  const [row] = await db
    .select()
    .from(cloud_agent_worktrees)
    .where(eq(cloud_agent_worktrees.worktree_id, params.worktreeId));
  return deletionState(authorizeStartedJournal(row, params));
}

/* ----------------------------------------------------------- sandbox ownership reconciliation */

const allocationSchema = z.object({
  cloudAgentSessionId: z.string().min(1),
  kiloSessionId: sessionIdSchema,
  sandboxId: cloudAgentWorktreeLocationSchema.shape.sandboxId,
  sandboxProvider: cloudAgentWorktreeLocationSchema.shape.provider,
});

type SessionAllocation = z.infer<typeof allocationSchema> & { organizationId: string | null };

export function firstWorktreeSessionId(worktreeId: string): `workspace_${string}` {
  const anchor = workspaceAnchorSessionId(cloudAgentWorktreeIdSchema.parse(worktreeId));
  if (anchor === undefined) throw new Error('invalid_cloud_agent_worktree_id');
  return anchor as `workspace_${string}`;
}

async function readSessionAllocations(
  db: Pick<WorkerDb, 'select'>,
  kiloUserId: string,
  cloudAgentSessionIds: string[]
): Promise<SessionAllocation[]> {
  if (cloudAgentSessionIds.length === 0) return [];
  const ids = [...new Set(cloudAgentSessionIds)];
  const rows = await db
    .select({
      kilo_user_id: operation_ledgers.kilo_user_id,
      organization_id: operation_ledgers.organization_id,
      intent: operation_ledgers.intent,
      resource_key: operation_ledgers.resource_key,
      canonical_result: operation_ledgers.canonical_result,
    })
    .from(operation_ledgers)
    .where(
      and(
        eq(operation_ledgers.kilo_user_id, kiloUserId),
        eq(operation_ledgers.domain, 'session'),
        eq(operation_ledgers.intent, 'create_cloud'),
        inArray(sql<string>`${operation_ledgers.canonical_result}->>'cloudAgentSessionId'`, ids)
      )
    );
  return rows.flatMap(row => {
    if (
      row.kilo_user_id !== kiloUserId ||
      row.intent !== 'create_cloud' ||
      row.resource_key !== null
    )
      return [];
    const parsed = allocationSchema.safeParse(row.canonical_result);
    if (!parsed.success || !ids.includes(parsed.data.cloudAgentSessionId)) return [];
    return [{ ...parsed.data, organizationId: row.organization_id }];
  });
}

function allocationLocation(
  allocations: SessionAllocation[],
  identity: { cloudAgentSessionId: string; sessionId: string | null; organizationId: string | null }
): CloudAgentWorktreeLocation | undefined {
  const matches = allocations.filter(
    allocation =>
      allocation.cloudAgentSessionId === identity.cloudAgentSessionId &&
      allocation.organizationId === identity.organizationId
  );
  const first = matches[0];
  if (!first) return undefined;
  if (
    matches.some(
      allocation =>
        (identity.sessionId !== null && allocation.kiloSessionId !== identity.sessionId) ||
        allocation.kiloSessionId !== first.kiloSessionId ||
        allocation.sandboxId !== first.sandboxId ||
        allocation.sandboxProvider !== first.sandboxProvider
    )
  )
    throw new Error(WORKTREE_RUNTIME_HISTORY_UNAVAILABLE);
  return { sandboxId: first.sandboxId, provider: first.sandboxProvider };
}

/**
 * Whether the named target sandbox is used only by the workspace being deleted. A workspace chat's
 * identity is its workspace manifest entry; a standalone chat keeps its legacy row.
 */
export async function canDestroyWorktreeSandboxRows(
  db: Pick<WorkerDb, 'select'>,
  params: CanDestroyCloudAgentWorktreeSandboxParams
): Promise<CanDestroyCloudAgentWorktreeSandboxResult> {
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

/** One journaled session's Session Sync identity. */
export type WorktreeSessionIdentity = {
  kiloSessionId: string;
  cloudAgentSessionId: string;
};

/** The sessions whose Session Sync transcripts a deletion journal must tombstone. */
export function journaledSessionIdentities(
  state: CloudAgentWorktreeDeletionState
): WorktreeSessionIdentity[] {
  return state.manifest.sessions.flatMap(session =>
    session.cloudAgentSessionId === null
      ? []
      : [{ kiloSessionId: session.sessionId, cloudAgentSessionId: session.cloudAgentSessionId }]
  );
}

export type { DeletedSessionRecord };
