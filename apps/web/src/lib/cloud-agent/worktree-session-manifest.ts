import type { WorkerDb } from '@kilocode/db/client';
import {
  compactPrObservationsSql,
  displayablePullRequestCacheRowSql,
  workspacePullRequestPriorityOrderSql,
  workspacePullRequestScopeSql,
} from '@kilocode/db';
import {
  cli_sessions_v2,
  cloud_agent_session_runs,
  cloud_agent_worktrees,
  github_branch_pull_requests,
  organization_memberships,
  organizations,
  type CloudAgentSessionRunStatus,
} from '@kilocode/db/schema';
import {
  classifyLatestRunFailureKind,
  worktreeSessionManifestEntrySchema,
  type LatestRunFailureKind,
  type WorktreeSessionManifestEntry,
} from '@kilocode/session-ingest-contracts';
import {
  activeOrganizationAccessSql,
  organizationMembershipJoinCondition,
  parentOrganizationJoinCondition,
  parentOrganizationMembershipJoinCondition,
  parentOrganizationsTable,
  parentOrganizationMembershipsTable,
} from '@kilocode/worker-utils/organization-membership';
import { and, asc, desc, eq, inArray, isNotNull, isNull, or, sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';

/**
 * The workspace registry half of the Cloud Agent read model: a workspace is a
 * `cloud_agent_worktrees` row and its complete chat membership is `session_manifest`. Titles,
 * statuses and activity come from Session Sync's summary index; nothing here reads
 * `cli_sessions_v2`.
 */

type Database = Pick<WorkerDb, 'select' | 'selectDistinctOn'>;
type SelectDatabase = Pick<WorkerDb, 'select'>;

export type WorkspaceScope = { userId: string; organizationId: string | null };

const manifestSchema = z.array(worktreeSessionManifestEntrySchema);

/** A stored manifest this code did not write is treated as empty rather than failing the read. */
export function readWorktreeSessionManifest(value: unknown): WorktreeSessionManifestEntry[] {
  const parsed = manifestSchema.safeParse(value);
  return parsed.success ? parsed.data : [];
}

export type WorkspaceRegistryRow = {
  worktreeId: string;
  name: string | null;
  gitUrl: string | null;
  gitBranch: string | null;
  folderId: string | null;
  sidebarPosition: string | null;
  parentWorktreeId: string | null;
  baseBranch: string | null;
  baseSha: string | null;
  createdAt: string;
  lastActivityAt: string | null;
  tabOrder: string[];
  closedSessionIds: string[];
  manifest: WorktreeSessionManifestEntry[];
};

/**
 * JSONB containment so the partial GIN index on `session_manifest` serves workspace lookups. A
 * manifest that is empty or not an array does not contain the probe and evaluates to false.
 * PostgreSQL rejects lone UTF-16 surrogates and NUL escapes when casting to jsonb; no stored
 * manifest value can carry either, so such an id matches nothing instead of raising a DB error.
 */
export function manifestContainsSessionValue(key: string, value: string | SQL): SQL {
  if (typeof value !== 'string') {
    return sql`${cloud_agent_worktrees.session_manifest} @> jsonb_build_array(jsonb_build_object(${key}::text, ${value}::text))`;
  }
  if (!value.isWellFormed() || value.includes('\0')) return sql`false`;
  const probe = JSON.stringify([{ [key]: value }]);
  return sql`${cloud_agent_worktrees.session_manifest} @> ${probe}::jsonb`;
}

function scopeConditions(scope: WorkspaceScope): SQL[] {
  return [
    eq(cloud_agent_worktrees.kilo_user_id, scope.userId),
    scope.organizationId === null
      ? isNull(cloud_agent_worktrees.organization_id)
      : (and(
          eq(cloud_agent_worktrees.organization_id, scope.organizationId),
          // PostgreSQL stays the authority on live organization membership.
          activeOrganizationAccessSql(cloud_agent_worktrees.organization_id, scope.userId) as SQL
        ) as SQL),
    isNull(cloud_agent_worktrees.deletion_started_at),
    isNull(cloud_agent_worktrees.deletion_completed_at),
  ];
}

/** SQL scope for the live `cloud_agent_worktrees` row being read or mutated. */
export function liveWorkspaceScopeSql(scope: WorkspaceScope): SQL {
  return and(...scopeConditions(scope)) as SQL;
}

/**
 * SQL scope for a `cli_sessions_v2` row: exact owner and tenant plus live organization access for
 * organization-scoped reads. This mirrors the workspace registry's scope rules so legacy fallback
 * queries enforce the same boundaries as manifest queries.
 */
export function legacySessionScopeSql(scope: WorkspaceScope): SQL {
  const organization =
    scope.organizationId === null
      ? isNull(cli_sessions_v2.organization_id)
      : and(
          eq(cli_sessions_v2.organization_id, scope.organizationId),
          activeOrganizationAccessSql(cli_sessions_v2.organization_id, scope.userId)
        );
  return and(eq(cli_sessions_v2.kilo_user_id, scope.userId), organization) as SQL;
}

/**
 * The retired `cli_sessions_v2` row's workspace is not being deleted. Manifest lookups skip
 * deleting workspaces, so legacy fallbacks must as well.
 */
export function legacySessionWorkspaceIsLiveSql(): SQL {
  return sql`not exists (
    select 1 from ${cloud_agent_worktrees}
    where ${cloud_agent_worktrees.worktree_id} = ${cli_sessions_v2.cloud_agent_worktree_id}
      and (${cloud_agent_worktrees.deletion_started_at} is not null
        or ${cloud_agent_worktrees.deletion_completed_at} is not null)
  )`;
}

/**
 * Root chat session ids of the current workspace row, combining canonical manifest membership with
 * live legacy rows the backfill has not reached. Manifest entries win when both exist.
 */
export function workspaceRootChatSessionIdsSql(scope: WorkspaceScope): SQL<string[]> {
  const manifestMembers = sql`select entry->>'sessionId' as session_id,
      nullif(entry->>'createdAt', '') as created_at
    from jsonb_array_elements(
      case
        when jsonb_typeof(${cloud_agent_worktrees.session_manifest}) = 'array'
          then ${cloud_agent_worktrees.session_manifest}
        else '[]'::jsonb
      end
    ) as entry
    where jsonb_typeof(entry->'sessionId') = 'string'`;
  const legacyMembers = sql`select ${cli_sessions_v2.session_id} as session_id,
      to_char(
        ${cli_sessions_v2.created_at} at time zone 'UTC',
        'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'
      ) as created_at
    from ${cli_sessions_v2}
    where ${legacySessionScopeSql(scope)}
      and ${cli_sessions_v2.cloud_agent_worktree_id} = ${cloud_agent_worktrees.worktree_id}
      and ${cli_sessions_v2.parent_session_id} is null
      and not ${manifestContainsSessionValue('sessionId', sql`${cli_sessions_v2.session_id}`)}`;
  return sql<string[]>`array(
    select session_id from lateral (${manifestMembers} union all ${legacyMembers}) as members
    where not (session_id = any(${cloud_agent_worktrees.closed_session_ids}))
    order by array_position(${cloud_agent_worktrees.tab_order}, session_id) nulls last,
      created_at nulls last, session_id
  )`;
}

/**
 * Every live organization the caller can reach, directly or through a permitted parent role. A
 * multi-tenant read addresses one Session Sync tenant per organization, so this bounds that fan-out.
 */
export async function readAccessibleOrganizationIds(
  database: SelectDatabase,
  userId: string
): Promise<string[]> {
  const rows = await database
    .select({ id: organizations.id })
    .from(organizations)
    .leftJoin(
      organization_memberships,
      organizationMembershipJoinCondition({
        kiloUserId: userId,
        organizationIdColumn: organizations.id,
      })
    )
    .leftJoin(parentOrganizationsTable, parentOrganizationJoinCondition())
    .leftJoin(parentOrganizationMembershipsTable, parentOrganizationMembershipJoinCondition(userId))
    .where(
      and(
        isNull(organizations.deleted_at),
        or(isNotNull(organization_memberships.id), isNotNull(parentOrganizationMembershipsTable.id))
      )
    );
  return [...new Set(rows.map(row => row.id))];
}

/** Every live workspace of one scope, with its manifest and tab state. */
export async function readWorkspaceRegistryRows(
  database: Database,
  scope: WorkspaceScope,
  worktreeIds?: readonly string[]
): Promise<WorkspaceRegistryRow[]> {
  const rows = await database
    .select({
      worktreeId: cloud_agent_worktrees.worktree_id,
      name: cloud_agent_worktrees.name,
      gitUrl: cloud_agent_worktrees.git_url,
      gitBranch: cloud_agent_worktrees.git_branch,
      folderId: cloud_agent_worktrees.folder_id,
      sidebarPosition: cloud_agent_worktrees.sidebar_position,
      parentWorktreeId: cloud_agent_worktrees.parent_worktree_id,
      baseBranch: cloud_agent_worktrees.base_branch,
      baseSha: cloud_agent_worktrees.base_sha,
      createdAt: cloud_agent_worktrees.created_at,
      lastActivityAt: cloud_agent_worktrees.last_activity_at,
      tabOrder: cloud_agent_worktrees.tab_order,
      closedSessionIds: cloud_agent_worktrees.closed_session_ids,
      sessionManifest: cloud_agent_worktrees.session_manifest,
    })
    .from(cloud_agent_worktrees)
    .where(
      and(
        ...scopeConditions(scope),
        worktreeIds === undefined || worktreeIds.length === 0
          ? undefined
          : inArray(cloud_agent_worktrees.worktree_id, [...worktreeIds])
      )
    )
    .orderBy(asc(cloud_agent_worktrees.worktree_id));

  return rows.map(row => ({
    worktreeId: row.worktreeId,
    name: row.name,
    gitUrl: row.gitUrl,
    gitBranch: row.gitBranch,
    folderId: row.folderId,
    sidebarPosition: row.sidebarPosition,
    parentWorktreeId: row.parentWorktreeId,
    baseBranch: row.baseBranch,
    baseSha: row.baseSha,
    createdAt: new Date(row.createdAt).toISOString(),
    lastActivityAt: row.lastActivityAt === null ? null : new Date(row.lastActivityAt).toISOString(),
    tabOrder: Array.isArray(row.tabOrder) ? row.tabOrder : [],
    closedSessionIds: Array.isArray(row.closedSessionIds) ? row.closedSessionIds : [],
    manifest: readWorktreeSessionManifest(row.sessionManifest),
  }));
}

export type ManifestWorkspaceRow = Pick<
  WorkspaceRegistryRow,
  'worktreeId' | 'gitUrl' | 'gitBranch' | 'manifest'
>;

/**
 * Live workspaces of one scope whose manifest contains any of the given session or runtime ids.
 * Probes JSONB containment so the partial manifest GIN index serves the lookup, and projects only
 * the workspace placement fields.
 */
export async function readManifestWorkspacesForSessions(
  database: SelectDatabase,
  scope: WorkspaceScope,
  ids: readonly string[]
): Promise<ManifestWorkspaceRow[]> {
  const probes = [
    ...new Set(ids.filter(id => id !== '' && id.isWellFormed() && !id.includes('\0'))),
  ];
  if (probes.length === 0) return [];
  const rows = await database
    .select({
      worktreeId: cloud_agent_worktrees.worktree_id,
      gitUrl: cloud_agent_worktrees.git_url,
      gitBranch: cloud_agent_worktrees.git_branch,
      sessionManifest: cloud_agent_worktrees.session_manifest,
    })
    .from(cloud_agent_worktrees)
    .where(
      and(
        ...scopeConditions(scope),
        or(
          ...probes.flatMap(value => [
            manifestContainsSessionValue('sessionId', value),
            manifestContainsSessionValue('cloudAgentSessionId', value),
          ])
        )
      )
    )
    .orderBy(asc(cloud_agent_worktrees.worktree_id));

  return rows.map(row => ({
    worktreeId: row.worktreeId,
    gitUrl: row.gitUrl,
    gitBranch: row.gitBranch,
    manifest: readWorktreeSessionManifest(row.sessionManifest),
  }));
}

export type WorkspacePullRequest = {
  gitUrl: string;
  gitBranch: string;
  prUrl: string | null;
  prNumber: number | null;
  prState: string | null;
  prTitle: string | null;
  prHeadSha: string | null;
  prObservations: unknown;
  prLastSyncedAt: string;
  prReviewDecision: string | null;
  reviewDecisionPending: boolean;
  prBaseRef: string | null;
  stackNumber: number | null;
  stackPosition: number | null;
  stackSize: number | null;
  updatedAt: string;
};

export function workspacePullRequestKey(gitUrl: string | null, gitBranch: string | null): string {
  return `${gitUrl ?? ''}\u0000${gitBranch ?? ''}`;
}

/**
 * The pull request of each workspace checkout. The cache row is strictly tenant scoped; one row
 * per `(git_url, git_branch)`: an open or draft PR wins, then the newest PR number.
 */
export async function readWorkspacePullRequests(
  database: Database,
  scope: WorkspaceScope,
  pairs: readonly { gitUrl: string | null; gitBranch: string | null }[]
): Promise<Map<string, WorkspacePullRequest>> {
  const wantedPairs = new Map<string, { gitUrl: string; gitBranch: string }>();
  for (const pair of pairs) {
    if (!pair.gitUrl || !pair.gitBranch) continue;
    const key = workspacePullRequestKey(pair.gitUrl, pair.gitBranch);
    if (!wantedPairs.has(key)) {
      wantedPairs.set(key, { gitUrl: pair.gitUrl, gitBranch: pair.gitBranch });
    }
  }
  if (wantedPairs.size === 0) return new Map();
  const branchFilters = [...wantedPairs.values()].flatMap(pair => {
    const filter = and(
      eq(github_branch_pull_requests.git_url, pair.gitUrl),
      eq(github_branch_pull_requests.git_branch, pair.gitBranch)
    );
    return filter === undefined ? [] : [filter];
  });
  const rows = await database
    .selectDistinctOn(
      [github_branch_pull_requests.git_url, github_branch_pull_requests.git_branch],
      {
        gitUrl: github_branch_pull_requests.git_url,
        gitBranch: github_branch_pull_requests.git_branch,
        prUrl: github_branch_pull_requests.pr_url,
        prNumber: github_branch_pull_requests.pr_number,
        prState: github_branch_pull_requests.pr_state,
        prTitle: github_branch_pull_requests.pr_title,
        prHeadSha: github_branch_pull_requests.pr_head_sha,
        prObservations: compactPrObservationsSql().as('prObservations'),
        prLastSyncedAt: github_branch_pull_requests.pr_last_synced_at,
        prReviewDecision: github_branch_pull_requests.pr_review_decision,
        reviewDecisionPending: github_branch_pull_requests.review_decision_pending,
        prBaseRef: github_branch_pull_requests.pr_base_ref,
        stackNumber: github_branch_pull_requests.stack_number,
        stackPosition: github_branch_pull_requests.stack_position,
        stackSize: github_branch_pull_requests.stack_size,
        updatedAt: github_branch_pull_requests.updated_at,
      }
    )
    .from(github_branch_pull_requests)
    .where(
      and(
        or(...branchFilters),
        displayablePullRequestCacheRowSql(),
        workspacePullRequestScopeSql(scope)
      )
    )
    .orderBy(
      asc(github_branch_pull_requests.git_url),
      asc(github_branch_pull_requests.git_branch),
      workspacePullRequestPriorityOrderSql()
    );

  const wanted = new Set(wantedPairs.keys());
  const byBranch = new Map<string, WorkspacePullRequest>();
  for (const row of rows) {
    const key = workspacePullRequestKey(row.gitUrl, row.gitBranch);
    if (!wanted.has(key) || byBranch.has(key)) continue;
    byBranch.set(key, {
      ...row,
      prLastSyncedAt: new Date(row.prLastSyncedAt).toISOString(),
      updatedAt: new Date(row.updatedAt).toISOString(),
    });
  }
  return byBranch;
}

export type SessionRunOutcome = {
  latestRunStatus: CloudAgentSessionRunStatus;
  latestRunFailureKind: LatestRunFailureKind | null;
  latestRunTerminalAt: string | null;
  queuedAt: string | null;
};

/** The newest run of each Cloud Agent session. */
export async function readLatestSessionRuns(
  database: Database,
  cloudAgentSessionIds: readonly string[]
): Promise<Map<string, SessionRunOutcome>> {
  const ids = [...new Set(cloudAgentSessionIds)];
  if (ids.length === 0) return new Map();
  const rows = await database
    .selectDistinctOn([cloud_agent_session_runs.cloud_agent_session_id], {
      cloudAgentSessionId: cloud_agent_session_runs.cloud_agent_session_id,
      status: cloud_agent_session_runs.status,
      failureCode: cloud_agent_session_runs.failure_code,
      terminalAt: cloud_agent_session_runs.terminal_at,
      queuedAt: cloud_agent_session_runs.queued_at,
    })
    .from(cloud_agent_session_runs)
    .where(inArray(cloud_agent_session_runs.cloud_agent_session_id, ids))
    .orderBy(
      asc(cloud_agent_session_runs.cloud_agent_session_id),
      sql`${cloud_agent_session_runs.queued_at} DESC NULLS LAST`,
      desc(cloud_agent_session_runs.message_id)
    );

  return new Map(
    rows.map(row => [
      row.cloudAgentSessionId,
      {
        latestRunStatus: row.status,
        latestRunFailureKind: classifyLatestRunFailureKind(row.status, row.failureCode),
        latestRunTerminalAt:
          row.terminalAt === null ? null : new Date(row.terminalAt).toISOString(),
        queuedAt: row.queuedAt === null ? null : new Date(row.queuedAt).toISOString(),
      },
    ])
  );
}

/** The workspace that owns a Kilo session and its Cloud Agent runtime id. */
export async function findManifestWorkspaceForSession(
  database: SelectDatabase,
  scope: WorkspaceScope,
  sessionId: string
): Promise<{
  worktreeId: string;
  cloudAgentSessionId: string;
  workspace: Pick<
    WorkspaceRegistryRow,
    'gitUrl' | 'gitBranch' | 'baseBranch' | 'baseSha' | 'manifest'
  >;
} | null> {
  const [row] = await database
    .select({
      worktreeId: cloud_agent_worktrees.worktree_id,
      gitUrl: cloud_agent_worktrees.git_url,
      gitBranch: cloud_agent_worktrees.git_branch,
      baseBranch: cloud_agent_worktrees.base_branch,
      baseSha: cloud_agent_worktrees.base_sha,
      sessionManifest: cloud_agent_worktrees.session_manifest,
    })
    .from(cloud_agent_worktrees)
    .where(and(...scopeConditions(scope), manifestContainsSessionValue('sessionId', sessionId)))
    .limit(1);
  if (row === undefined) return null;
  const manifest = readWorktreeSessionManifest(row.sessionManifest);
  const entry = manifest.find(item => item.sessionId === sessionId);
  if (entry === undefined) return null;
  return {
    worktreeId: row.worktreeId,
    cloudAgentSessionId: entry.cloudAgentSessionId,
    workspace: {
      gitUrl: row.gitUrl,
      gitBranch: row.gitBranch,
      baseBranch: row.baseBranch,
      baseSha: row.baseSha,
      manifest,
    },
  };
}

/** The workspace that owns a Cloud Agent runtime id. */
export async function findManifestWorkspaceForCloudAgentSession(
  database: SelectDatabase,
  scope: WorkspaceScope,
  cloudAgentSessionId: string
): Promise<{
  worktreeId: string;
  sessionId: string;
  gitUrl: string | null;
  gitBranch: string | null;
} | null> {
  const [row] = await database
    .select({
      worktreeId: cloud_agent_worktrees.worktree_id,
      gitUrl: cloud_agent_worktrees.git_url,
      gitBranch: cloud_agent_worktrees.git_branch,
      sessionManifest: cloud_agent_worktrees.session_manifest,
    })
    .from(cloud_agent_worktrees)
    .where(
      and(
        ...scopeConditions(scope),
        manifestContainsSessionValue('cloudAgentSessionId', cloudAgentSessionId)
      )
    )
    .limit(1);
  if (row === undefined) return null;
  const entry = readWorktreeSessionManifest(row.sessionManifest).find(
    item => item.cloudAgentSessionId === cloudAgentSessionId
  );
  return entry === undefined
    ? null
    : {
        worktreeId: row.worktreeId,
        sessionId: entry.sessionId,
        gitUrl: row.gitUrl,
        gitBranch: row.gitBranch,
      };
}

export type WorkspaceSessionPlacement = {
  source: 'manifest' | 'legacy';
  worktreeId: string | null;
  sessionId: string;
  cloudAgentSessionId: string | null;
  gitUrl: string | null;
  gitBranch: string | null;
  baseBranch: string | null;
  baseSha: string | null;
  manifest: WorktreeSessionManifestEntry[];
};

/**
 * Manifest-first placement of a chat within the caller's owner and tenant scope, with a live
 * legacy `cli_sessions_v2` fallback for workspaces the manifest backfill has not reached.
 */
export async function findWorkspaceSessionPlacement(
  database: SelectDatabase,
  scope: WorkspaceScope,
  query: { sessionId: string } | { cloudAgentSessionId: string }
): Promise<WorkspaceSessionPlacement | null> {
  const probeKey = 'sessionId' in query ? 'sessionId' : 'cloudAgentSessionId';
  const probeValue = 'sessionId' in query ? query.sessionId : query.cloudAgentSessionId;

  const [row] = await database
    .select({
      worktreeId: cloud_agent_worktrees.worktree_id,
      gitUrl: cloud_agent_worktrees.git_url,
      gitBranch: cloud_agent_worktrees.git_branch,
      baseBranch: cloud_agent_worktrees.base_branch,
      baseSha: cloud_agent_worktrees.base_sha,
      sessionManifest: cloud_agent_worktrees.session_manifest,
    })
    .from(cloud_agent_worktrees)
    .where(and(...scopeConditions(scope), manifestContainsSessionValue(probeKey, probeValue)))
    .limit(1);
  if (row !== undefined) {
    const manifest = readWorktreeSessionManifest(row.sessionManifest);
    const entry = manifest.find(item =>
      probeKey === 'sessionId'
        ? item.sessionId === probeValue
        : item.cloudAgentSessionId === probeValue
    );
    if (entry !== undefined) {
      return {
        source: 'manifest',
        worktreeId: row.worktreeId,
        sessionId: entry.sessionId,
        cloudAgentSessionId: entry.cloudAgentSessionId,
        gitUrl: row.gitUrl,
        gitBranch: row.gitBranch,
        baseBranch: row.baseBranch,
        baseSha: row.baseSha,
        manifest,
      };
    }
  }

  const [legacy] = await database
    .select({
      sessionId: cli_sessions_v2.session_id,
      cloudAgentSessionId: cli_sessions_v2.cloud_agent_session_id,
      worktreeId: cli_sessions_v2.cloud_agent_worktree_id,
    })
    .from(cli_sessions_v2)
    .where(
      and(
        probeKey === 'sessionId'
          ? eq(cli_sessions_v2.session_id, probeValue)
          : eq(cli_sessions_v2.cloud_agent_session_id, probeValue),
        legacySessionScopeSql(scope),
        legacySessionWorkspaceIsLiveSql()
      )
    )
    .limit(1);
  if (legacy === undefined) return null;
  return {
    source: 'legacy',
    worktreeId: legacy.worktreeId,
    sessionId: legacy.sessionId,
    cloudAgentSessionId: legacy.cloudAgentSessionId,
    gitUrl: null,
    gitBranch: null,
    baseBranch: null,
    baseSha: null,
    manifest: [],
  };
}

/**
 * Proves a chat belongs to a live workspace without a caller scope. Manifest membership wins; a
 * pre-registry or unbackfilled workspace falls back to its live legacy session row. A deleting or
 * deleted workspace is always denied and never falls back.
 */
export async function isWorkspaceSessionMember(
  database: SelectDatabase,
  input: { worktreeId: string; sessionId: string; cloudAgentSessionId: string }
): Promise<boolean> {
  const [worktree] = await database
    .select({
      sessionManifest: cloud_agent_worktrees.session_manifest,
      deletionStartedAt: cloud_agent_worktrees.deletion_started_at,
      deletionCompletedAt: cloud_agent_worktrees.deletion_completed_at,
    })
    .from(cloud_agent_worktrees)
    .where(eq(cloud_agent_worktrees.worktree_id, input.worktreeId))
    .limit(1);
  if (worktree !== undefined) {
    if (worktree.deletionStartedAt !== null || worktree.deletionCompletedAt !== null) return false;
    if (
      readWorktreeSessionManifest(worktree.sessionManifest).some(
        entry =>
          entry.sessionId === input.sessionId &&
          entry.cloudAgentSessionId === input.cloudAgentSessionId
      )
    ) {
      return true;
    }
  }

  const [legacy] = await database
    .select({ sessionId: cli_sessions_v2.session_id })
    .from(cli_sessions_v2)
    .where(
      and(
        eq(cli_sessions_v2.session_id, input.sessionId),
        eq(cli_sessions_v2.cloud_agent_session_id, input.cloudAgentSessionId),
        eq(cli_sessions_v2.cloud_agent_worktree_id, input.worktreeId),
        legacySessionWorkspaceIsLiveSql()
      )
    )
    .limit(1);
  return legacy !== undefined;
}
