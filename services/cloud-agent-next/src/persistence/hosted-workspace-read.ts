import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import type { WorkerDb } from '@kilocode/db/client';
import { cli_sessions_v2, cloud_agent_worktrees } from '@kilocode/db/schema';
import {
  cloudAgentWorktreeDeletionManifestSchema,
  cloudAgentWorktreeIdSchema,
  cloudAgentWorktreeLocationSchema,
  decodeCloudAgentWorkspacesCursor,
  encodeCloudAgentRootSessionsCursor,
  encodeCloudAgentWorkspacesCursor,
  type CloudAgentRootSessionSummary,
  type CloudAgentWorkspaceSummary,
  type CloudAgentWorkspacesPage,
  type GetCloudAgentWorkspaceStatusResult,
  type ListCloudAgentWorkspacesParams,
} from '@kilocode/session-ingest-contracts';
import { activeOrganizationAccessSql } from '@kilocode/worker-utils/organization-membership';
import { readWorktreeSessionManifest } from '@kilocode/worker-utils/cloud-agent-hosted-common';
import { and, desc, eq, isNull, or, sql } from 'drizzle-orm';
import { getPgDb } from '../db/pg.js';
import {
  HOSTED_ROOT_SESSION_ROW_CAP,
  listHostedRootSessions,
  readHostedSummaryRows,
} from '../session-sync-root-sessions.js';
import type { Env } from '../types.js';

/**
 * The hosted workspace catalog over Cloud Agent Next's own PostgreSQL connection: the workspace
 * row and its membership manifest, with the per-session summaries read from Session Sync.
 */

const ACTIVE_STATUSES = new Set(['busy', 'question', 'permission', 'retry']);

type WorkspaceRow = typeof cloud_agent_worktrees.$inferSelect;

function deletionStateOf(row: WorkspaceRow): 'active' | 'deleting' | 'deleted' {
  if (row.deletion_completed_at !== null) return 'deleted';
  return row.deletion_started_at !== null ? 'deleting' : 'active';
}

function repositoryProviderOf(
  gitUrl: string | null
): CloudAgentWorkspaceSummary['repositoryProvider'] {
  if (!gitUrl) return null;
  try {
    const host = new URL(gitUrl).hostname.toLowerCase();
    if (host === 'github.com' || host.endsWith('.github.com')) return 'github';
    if (host === 'gitlab.com' || host.endsWith('.gitlab.com')) return 'gitlab';
    if (host === 'bitbucket.org' || host.endsWith('.bitbucket.org')) return 'bitbucket';
    return 'git';
  } catch {
    return null;
  }
}

function runtimeLocationsOf(row: WorkspaceRow) {
  const values = Array.isArray(row.runtime_locations) ? row.runtime_locations : [];
  return values.flatMap(location => {
    const parsed = cloudAgentWorktreeLocationSchema.safeParse(location);
    return parsed.success ? [parsed.data] : [];
  });
}

function workspaceSummary(
  row: WorkspaceRow,
  sessions: CloudAgentWorkspaceSummary['sessions'],
  nextSessionCursor: string | null
): CloudAgentWorkspaceSummary {
  const created = Date.parse(row.created_at);
  const updated = Date.parse(row.updated_at);
  const lastActivity = row.last_activity_at === null ? updated : Date.parse(row.last_activity_at);
  return {
    workspaceId: cloudAgentWorktreeIdSchema.parse(row.worktree_id),
    userId: row.kilo_user_id,
    organizationId: row.organization_id,
    name: row.name,
    repositoryProvider: repositoryProviderOf(row.git_url),
    gitUrl: row.git_url,
    gitBranch: row.git_branch,
    // The per-session profile is no longer copied into a legacy row; the workspace does not store
    // one independently.
    profileId: null,
    deletionState: deletionStateOf(row),
    created: Number.isFinite(created) ? created : 0,
    updated: Number.isFinite(updated) ? updated : 0,
    lastActivity: Number.isFinite(lastActivity) ? lastActivity : 0,
    sessions,
    nextSessionCursor,
    // A version-2 workspace is prepared by the Sandbox v1 API; the preview resolver needs the
    // marker to reach that sandbox instead of the chat runtime.
    ...(row.version === 2 ? { sandboxV1: true as const } : {}),
  };
}

function tenantCondition(organizationId: string | null | undefined) {
  if (organizationId === undefined) return undefined;
  if (organizationId === null) return isNull(cloud_agent_worktrees.organization_id);
  return eq(cloud_agent_worktrees.organization_id, organizationId);
}

function ownerCondition(kiloUserId: string, organizationId: string | null | undefined) {
  // Same rule as the retired root-row read: the caller must own the workspace and, for an
  // organization workspace, still be a live member of that organization. An organization-bound
  // credential does not widen the list to another member's workspaces.
  const owned = eq(cloud_agent_worktrees.kilo_user_id, kiloUserId);
  if (organizationId === undefined) {
    return and(
      owned,
      or(
        isNull(cloud_agent_worktrees.organization_id),
        activeOrganizationAccessSql(cloud_agent_worktrees.organization_id, kiloUserId)
      )
    );
  }
  if (organizationId === null) {
    return and(owned, isNull(cloud_agent_worktrees.organization_id));
  }
  return and(
    owned,
    eq(cloud_agent_worktrees.organization_id, organizationId),
    activeOrganizationAccessSql(cloud_agent_worktrees.organization_id, kiloUserId)
  );
}

function workspaceConditions(
  kiloUserId: string,
  organizationId: string | null | undefined,
  workspaceId?: string
) {
  return and(
    ownerCondition(kiloUserId, organizationId),
    workspaceId === undefined ? undefined : eq(cloud_agent_worktrees.worktree_id, workspaceId)
  );
}

/** One page of workspace rows, newest activity first, with each workspace's root page attached. */
export async function listHostedWorkspaces(
  env: Env,
  ctx: SecretsExecutionContext | undefined,
  params: ListCloudAgentWorkspacesParams,
  organizationId: string | null | undefined
): Promise<CloudAgentWorkspacesPage> {
  const kiloUserId = params.kiloUserId;
  const limit = params.limit ?? 50;
  const sessionLimit = params.sessionLimit ?? 10;
  const cursor =
    params.cursor === undefined ? undefined : decodeCloudAgentWorkspacesCursor(params.cursor);
  const db = getPgDb(env);
  const rows = await db
    .select()
    .from(cloud_agent_worktrees)
    .where(
      and(
        workspaceConditions(kiloUserId, organizationId, params.workspaceId),
        // A completed deletion keeps its tombstone for direct lookup, not for the catalog.
        isNull(cloud_agent_worktrees.deletion_completed_at),
        cursor === undefined
          ? undefined
          : or(
              sql`${cloud_agent_worktrees.updated_at} < ${cursor.updatedAt}`,
              and(
                eq(cloud_agent_worktrees.updated_at, cursor.updatedAt),
                sql`${cloud_agent_worktrees.worktree_id} < ${cursor.workspaceId}`
              )
            ),
        params.repositoryUrl === undefined
          ? undefined
          : eq(cloud_agent_worktrees.git_url, params.repositoryUrl)
      )
    )
    .orderBy(desc(cloud_agent_worktrees.updated_at), desc(cloud_agent_worktrees.worktree_id))
    .limit(limit + 1);
  const pageRows = rows.slice(0, limit);
  // One bounded root read serves the page: a workspace that loses a global page position to an
  // unrelated newer chat still keeps its own first sessions and its own continuation cursor.
  const sessionRows = await listHostedRootSessions(env, ctx, {
    userId: kiloUserId,
    organizationId,
    limit: HOSTED_ROOT_SESSION_ROW_CAP,
  });
  const byWorkspace = new Map<string, CloudAgentRootSessionSummary[]>();
  for (const session of sessionRows?.items ?? []) {
    if (session.workspaceId === null) continue;
    const list = byWorkspace.get(session.workspaceId);
    if (list === undefined) byWorkspace.set(session.workspaceId, [session]);
    else list.push(session);
  }
  const items = pageRows.map(row => {
    const sessions = byWorkspace.get(row.worktree_id) ?? [];
    const page = sessions.slice(0, sessionLimit);
    const last = page.at(-1);
    return workspaceSummary(
      row,
      page,
      sessions.length > page.length && last !== undefined
        ? encodeCloudAgentRootSessionsCursor({
            updatedAt: new Date(last.updated).toISOString(),
            sessionId: last.kiloSessionId,
          })
        : null
    );
  });
  const last = pageRows.at(-1);
  return {
    items,
    nextCursor:
      rows.length > limit && last
        ? encodeCloudAgentWorkspacesCursor({
            updatedAt: last.updated_at,
            workspaceId: cloudAgentWorktreeIdSchema.parse(last.worktree_id),
          })
        : null,
  };
}

/** One workspace row plus the caller's sessions in it. Another tenant's row reads as absent. */
export async function getHostedWorkspace(
  env: Env,
  ctx: SecretsExecutionContext | undefined,
  params: { kiloUserId: string; workspaceId: string; sessionLimit: number; sessionCursor?: string },
  organizationId: string | null | undefined
): Promise<CloudAgentWorkspaceSummary | null> {
  const db = getPgDb(env);
  const [row] = await db
    .select()
    .from(cloud_agent_worktrees)
    .where(workspaceConditions(params.kiloUserId, organizationId, params.workspaceId))
    .limit(1);
  if (row === undefined) return null;
  if (params.sessionCursor !== undefined) {
    const sessions = await listHostedRootSessions(env, ctx, {
      userId: params.kiloUserId,
      organizationId,
      workspaceId: params.workspaceId,
      limit: params.sessionLimit,
      cursor: params.sessionCursor,
    });
    return workspaceSummary(row, sessions?.items ?? [], sessions?.nextCursor ?? null);
  }
  const sessions = await listHostedRootSessions(env, ctx, {
    userId: params.kiloUserId,
    organizationId,
    workspaceId: params.workspaceId,
    limit: params.sessionLimit,
  });
  return workspaceSummary(row, sessions?.items ?? [], sessions?.nextCursor ?? null);
}

/**
 * Passive workspace lifecycle status: the stored journal plus the non-idle stored turn status of
 * the workspace's root sessions. It allocates no compute and opens no billing interval.
 */
export async function getHostedWorkspaceStatus(
  env: Env,
  ctx: SecretsExecutionContext | undefined,
  params: {
    kiloUserId: string;
    workspaceId: string;
    organizationId: string | null;
    authorizedWorkspace?: {
      userId: string;
      organizationId: string | null;
      deletionState: 'active' | 'deleting' | 'deleted';
    };
  }
): Promise<GetCloudAgentWorkspaceStatusResult> {
  const db = getPgDb(env);
  const [row] = await db
    .select()
    .from(cloud_agent_worktrees)
    .where(
      and(
        eq(cloud_agent_worktrees.worktree_id, params.workspaceId),
        params.authorizedWorkspace === undefined
          ? ownerCondition(params.kiloUserId, params.organizationId)
          : tenantCondition(params.authorizedWorkspace.organizationId)
      )
    )
    .limit(1);
  if (row === undefined) return null;
  const deletionState = deletionStateOf(row);
  const completed = row.deletion_completed_at !== null;
  const manifest = row.deletion_manifest
    ? cloudAgentWorktreeDeletionManifestSchema.safeParse(row.deletion_manifest)
    : null;
  const runtimeLocations = runtimeLocationsOf(row);
  const completedRuntimeLocationCount = completed
    ? 0
    : ((manifest?.success ? manifest.data.completedRuntimeLocations?.length : 0) ?? 0);
  const remainingRuntimeLocationCount = completed
    ? 0
    : Math.max(0, runtimeLocations.length - completedRuntimeLocationCount);
  const sessionIds = readWorktreeSessionManifest(row.session_manifest).entries.map(
    entry => entry.cloudAgentSessionId
  );
  let activeSessionCount = 0;
  if (!completed && sessionIds.length > 0) {
    const summaries = await readHostedSummaryRows(env, ctx, {
      userId: params.kiloUserId,
      organizationId: params.authorizedWorkspace?.organizationId ?? params.organizationId,
      limit: sessionIds.length,
    });
    const wanted = new Set(sessionIds);
    activeSessionCount = (summaries ?? []).filter(
      summary =>
        summary.cloudAgentSessionId !== null &&
        wanted.has(summary.cloudAgentSessionId) &&
        summary.status !== null &&
        ACTIVE_STATUSES.has(summary.status)
    ).length;
  }
  return {
    workspaceId: cloudAgentWorktreeIdSchema.parse(row.worktree_id),
    userId: row.kilo_user_id,
    organizationId: row.organization_id,
    deletionState,
    sandboxId: completed ? null : (runtimeLocations[0]?.sandboxId ?? null),
    activeSessionCount,
    deletion: {
      started: row.deletion_started_at !== null,
      completed,
      startedAt: row.deletion_started_at === null ? null : Date.parse(row.deletion_started_at),
      phase: completed
        ? 'completed'
        : row.deletion_started_at === null
          ? 'not_started'
          : remainingRuntimeLocationCount > 0
            ? 'runtime_cleanup'
            : 'finalizing',
      sessionCount: completed
        ? row.deleted_session_ids.length
        : manifest?.success
          ? manifest.data.sessions.length
          : sessionIds.length,
      runtimeLocationCount: runtimeLocations.length,
      completedRuntimeLocationCount,
      remainingRuntimeLocationCount,
      deletedSessionIds: completed ? row.deleted_session_ids : [],
    },
  };
}

/**
 * The Cloud Agent session behind a Kilo session. The workspace manifest is the authority; a
 * historical chat keeps its retired ownership row.
 */
export async function resolveHostedRootSession(
  db: Pick<WorkerDb, 'select'>,
  params: { kiloUserId: string; kiloSessionId: string; organizationId?: string | null }
): Promise<{ cloudAgentSessionId: string } | null> {
  const [legacy] = await db
    .select({
      cloudAgentSessionId: cli_sessions_v2.cloud_agent_session_id,
      organizationId: cli_sessions_v2.organization_id,
    })
    .from(cli_sessions_v2)
    .where(
      and(
        eq(cli_sessions_v2.session_id, params.kiloSessionId),
        eq(cli_sessions_v2.kilo_user_id, params.kiloUserId),
        isNull(cli_sessions_v2.parent_session_id)
      )
    )
    .limit(1);
  if (
    legacy?.cloudAgentSessionId &&
    (params.organizationId === undefined || legacy.organizationId === params.organizationId)
  ) {
    return { cloudAgentSessionId: legacy.cloudAgentSessionId };
  }
  const [worktree] = await db
    .select({
      organizationId: cloud_agent_worktrees.organization_id,
      sessionManifest: cloud_agent_worktrees.session_manifest,
    })
    .from(cloud_agent_worktrees)
    .where(
      and(
        eq(cloud_agent_worktrees.kilo_user_id, params.kiloUserId),
        isNull(cloud_agent_worktrees.deletion_started_at),
        sql`EXISTS (
          SELECT 1 FROM jsonb_array_elements(${cloud_agent_worktrees.session_manifest}) AS entry
          WHERE entry->>'sessionId' = ${params.kiloSessionId}
        )`
      )
    )
    .limit(1);
  if (worktree === undefined) return null;
  if (params.organizationId !== undefined && worktree.organizationId !== params.organizationId) {
    return null;
  }
  const entry = readWorktreeSessionManifest(worktree.sessionManifest).entries.find(
    item => item.sessionId === params.kiloSessionId
  );
  return entry === undefined ? null : { cloudAgentSessionId: entry.cloudAgentSessionId };
}
