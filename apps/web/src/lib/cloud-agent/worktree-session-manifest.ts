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
  KILO_SESSION_ID_LENGTH,
  KILO_SESSION_ID_PREFIX,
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

/**
 * The workspace registry half of the Cloud Agent read model: a workspace is a
 * `cloud_agent_worktrees` row and its manifest names its chats. A workspace the backfill has only
 * partly reached also keeps pre-manifest root rows that exist only in `cli_sessions_v2`. Titles,
 * statuses and activity come from Session Sync's summary index.
 */

type Database = Pick<WorkerDb, 'select' | 'selectDistinctOn'>;
type SelectDatabase = Pick<WorkerDb, 'select'>;

export type WorkspaceScope = { userId: string; organizationId: string | null };

/**
 * Parse entries one by one: a single malformed entry must not void the rest of the membership.
 * A stored manifest value that is not an array is treated as empty rather than failing the read.
 */
export function readWorktreeSessionManifest(value: unknown): WorktreeSessionManifestEntry[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap(entry => {
    const parsed = worktreeSessionManifestEntrySchema.safeParse(entry);
    return parsed.success ? [parsed.data] : [];
  });
}

const MANIFEST_PROBE_CHUNK_SIZE = 200;
// Mirrors `z.iso.datetime()` in `worktreeSessionManifestEntrySchema`: UTC `Z` only, and real
// calendar dates (including leap days) so the SQL validity test agrees with the reader.
const MANIFEST_ENTRY_CREATED_AT_PATTERN =
  '^(?:(?:\\d\\d[2468][048]|\\d\\d[13579][26]|\\d\\d0[48]|[02468][048]00|[13579][26]00)-02-29|\\d{4}-(?:(?:0[13578]|1[02])-(?:0[1-9]|[12]\\d|3[01])|(?:0[469]|11)-(?:0[1-9]|[12]\\d|30)|(?:02)-(?:0[1-9]|1\\d|2[0-8])))T(?:(?:[01]\\d|2[0-3]):[0-5]\\d:[0-5]\\d(?:\\.\\d+)?(?:Z))$';

export type ManifestProbeKey = 'sessionId' | 'cloudAgentSessionId';

function isBindableSessionId(value: string): boolean {
  return value !== '' && value.isWellFormed() && !value.includes('\0');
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

function manifestContainsSessionValue(key: string, value: string): SQL {
  // JSONB containment so the partial GIN index on session_manifest serves the lookup. A manifest
  // that is empty or not an array does not contain the probe and evaluates to false.
  // PostgreSQL rejects lone UTF-16 surrogates and NUL escapes when casting to jsonb; no stored
  // manifest value can carry either, so such an id matches nothing instead of raising a DB error.
  if (!isBindableSessionId(value)) return sql`false`;
  const probe = JSON.stringify([{ [key]: value }]);
  return sql`${cloud_agent_worktrees.session_manifest} @> ${probe}::jsonb`;
}

/**
 * SQL mirror of the entry-by-entry validation in `readWorktreeSessionManifest`: entries the reader
 * drops never count as membership or tab order.
 */
function manifestEntryIsValidSql(entry: SQL): SQL {
  return sql`(
    jsonb_typeof(${entry}) = 'object'
    and jsonb_typeof(${entry}->'sessionId') = 'string'
    and length(${entry}->>'sessionId') = ${KILO_SESSION_ID_LENGTH}
    and left(${entry}->>'sessionId', ${KILO_SESSION_ID_PREFIX.length}) = ${KILO_SESSION_ID_PREFIX}
    and jsonb_typeof(${entry}->'cloudAgentSessionId') = 'string'
    and ${entry}->>'cloudAgentSessionId' <> ''
    and jsonb_typeof(${entry}->'createdAt') = 'string'
    and ${entry}->>'createdAt' ~ ${MANIFEST_ENTRY_CREATED_AT_PATTERN}
    and (${entry} - 'sessionId' - 'cloudAgentSessionId' - 'createdAt') = '{}'::jsonb
  )`;
}

function manifestEntriesSql(): SQL {
  return sql`case
    when jsonb_typeof(${cloud_agent_worktrees.session_manifest}) = 'array'
      then ${cloud_agent_worktrees.session_manifest}
    else '[]'::jsonb
  end`;
}

function organizationScopeSql(
  table: typeof cloud_agent_worktrees | typeof cli_sessions_v2,
  scope: WorkspaceScope
): SQL {
  return (
    scope.organizationId === null
      ? isNull(table.organization_id)
      : and(
          eq(table.organization_id, scope.organizationId),
          // PostgreSQL stays the authority on live organization membership.
          activeOrganizationAccessSql(table.organization_id, scope.userId) as SQL
        )
  ) as SQL;
}

function ownerScopeSql(
  table: typeof cloud_agent_worktrees | typeof cli_sessions_v2,
  scope: WorkspaceScope
): SQL {
  return and(eq(table.kilo_user_id, scope.userId), organizationScopeSql(table, scope)) as SQL;
}

/** Owner, tenant, and live membership scope for a workspace row, without the deletion guard. */
export function workspaceOwnerScopeSql(scope: WorkspaceScope): SQL {
  return ownerScopeSql(cloud_agent_worktrees, scope);
}

/** Owner, tenant, live membership, and not-deleting scope for a workspace row. */
export function workspaceScopeSql(scope: WorkspaceScope, worktreeId?: string): SQL {
  return and(
    workspaceOwnerScopeSql(scope),
    isNull(cloud_agent_worktrees.deletion_started_at),
    isNull(cloud_agent_worktrees.deletion_completed_at),
    worktreeId === undefined ? undefined : eq(cloud_agent_worktrees.worktree_id, worktreeId)
  ) as SQL;
}

function scopeConditions(scope: WorkspaceScope): SQL[] {
  return [
    eq(cloud_agent_worktrees.kilo_user_id, scope.userId),
    organizationScopeSql(cloud_agent_worktrees, scope),
    isNull(cloud_agent_worktrees.deletion_started_at),
    isNull(cloud_agent_worktrees.deletion_completed_at),
  ];
}

/** True when a valid manifest entry matches the given Kilo session id. */
export function workspaceManifestHasSessionSql(sessionId: string | SQL): SQL {
  if (typeof sessionId === 'string' && !isBindableSessionId(sessionId)) return sql`false`;
  return sql<boolean>`exists (
    select 1 from jsonb_array_elements(${manifestEntriesSql()}) as manifest_entry
    where manifest_entry->>'sessionId' = ${sessionId}
      and ${manifestEntryIsValidSql(sql`manifest_entry`)}
  )`;
}

/**
 * Legacy rows may prove workspace membership for a live workspace whose registry row is absent or
 * agrees on owner, tenant, and active organization access. A partially backfilled workspace keeps
 * its pre-manifest chats, so a non-empty manifest does not block the legacy rows.
 */
export function legacyWorkspaceFallbackAllowedSql(): SQL {
  return sql`(
    ${activeOrganizationAccessSql(cli_sessions_v2.organization_id, cli_sessions_v2.kilo_user_id) as SQL}
    and not exists (
      select 1 from ${cloud_agent_worktrees}
      where ${cloud_agent_worktrees.worktree_id} = ${cli_sessions_v2.cloud_agent_worktree_id}
        and (
          ${cloud_agent_worktrees.deletion_started_at} is not null
          or ${cloud_agent_worktrees.deletion_completed_at} is not null
          or ${cloud_agent_worktrees.kilo_user_id} is distinct from ${cli_sessions_v2.kilo_user_id}
          or ${cloud_agent_worktrees.organization_id} is distinct from ${cli_sessions_v2.organization_id}
          or not ${
            activeOrganizationAccessSql(
              cloud_agent_worktrees.organization_id,
              cloud_agent_worktrees.kilo_user_id
            ) as SQL
          }
        )
    )
  )`;
}

/** Scope predicates for a legacy chat row, including the live-workspace deletion guard. */
export function legacyWorkspaceSessionScopeSql(scope: WorkspaceScope): SQL {
  return and(ownerScopeSql(cli_sessions_v2, scope), legacyWorkspaceFallbackAllowedSql()) as SQL;
}

function legacyRootExistsSql(scope: WorkspaceScope, sessionId: string | SQL): SQL {
  if (typeof sessionId === 'string' && !isBindableSessionId(sessionId)) return sql`false`;
  return sql`exists (
    select 1 from ${cli_sessions_v2}
    where ${cli_sessions_v2.session_id} = ${sessionId}
      and ${cli_sessions_v2.cloud_agent_worktree_id} = ${cloud_agent_worktrees.worktree_id}
      and ${ownerScopeSql(cli_sessions_v2, scope)}
      and ${cli_sessions_v2.parent_session_id} is null
  )`;
}

/**
 * Root chat membership of the workspace row in scope: a valid manifest entry or a legacy root row
 * in the same live workspace. Unioning both keeps pre-manifest chats mutable in a partially
 * backfilled workspace.
 */
export function workspaceRootMembershipSql(scope: WorkspaceScope, sessionId: string | SQL): SQL {
  return sql`(
    ${workspaceScopeSql(scope)}
    and (${workspaceManifestHasSessionSql(sessionId)} or ${legacyRootExistsSql(scope, sessionId)})
  )`;
}

/**
 * The open tab order of the workspace row in scope: valid manifest entries unioned with legacy
 * root chats outside the manifest, ordered by the stored tab order, then creation time and id.
 */
export function workspaceOpenTabOrderSql(scope: WorkspaceScope): SQL<string[]> {
  return sql<string[]>`array(
    select tab.session_id
    from (
      select manifest_entry->>'sessionId' as session_id,
        manifest_entry->>'createdAt' as created_at
      from jsonb_array_elements(${manifestEntriesSql()}) as manifest_entry
      where ${manifestEntryIsValidSql(sql`manifest_entry`)}
      union all
      select ${cli_sessions_v2.session_id},
        to_char(
          ${cli_sessions_v2.created_at} at time zone 'UTC',
          'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'
        ) as created_at
      from ${cli_sessions_v2}
      where ${ownerScopeSql(cli_sessions_v2, scope)}
        and ${cli_sessions_v2.cloud_agent_worktree_id} = ${cloud_agent_worktrees.worktree_id}
        and ${cli_sessions_v2.parent_session_id} is null
        and not exists (
          select 1 from jsonb_array_elements(${manifestEntriesSql()}) as manifest_entry
          where manifest_entry->>'sessionId' = ${cli_sessions_v2.session_id}
            and ${manifestEntryIsValidSql(sql`manifest_entry`)}
        )
    ) as tab
    where not (tab.session_id = any(${cloud_agent_worktrees.closed_session_ids}))
    order by array_position(${cloud_agent_worktrees.tab_order}, tab.session_id) nulls last,
      tab.created_at nulls last, tab.session_id
  )`;
}

/**
 * Every live organization the caller can reach, directly or through a permitted parent role. A
 * multi-tenant read addresses one Session Sync tenant per organization, so this bounds that fan-out.
 */
export async function readAccessibleOrganizationIds(
  database: Database,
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
 * Probes JSONB containment so the partial manifest GIN index serves the lookup, chunking the
 * probes so a large import stays well under the driver and PostgreSQL parameter limits, and
 * projects only the workspace placement fields.
 */
export async function readManifestWorkspacesForSessions(
  database: SelectDatabase,
  scope: WorkspaceScope,
  ids: readonly string[],
  options: { keys?: readonly ManifestProbeKey[] } = {}
): Promise<ManifestWorkspaceRow[]> {
  const keys = options.keys ?? ['sessionId', 'cloudAgentSessionId'];
  const probes = [...new Set(ids.filter(isBindableSessionId))];
  if (probes.length === 0 || keys.length === 0) return [];
  const byWorktree = new Map<string, ManifestWorkspaceRow>();
  for (let offset = 0; offset < probes.length; offset += MANIFEST_PROBE_CHUNK_SIZE) {
    const chunk = probes.slice(offset, offset + MANIFEST_PROBE_CHUNK_SIZE);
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
          or(...chunk.flatMap(value => keys.map(key => manifestContainsSessionValue(key, value))))
        )
      )
      .orderBy(asc(cloud_agent_worktrees.worktree_id));
    for (const row of rows) {
      if (byWorktree.has(row.worktreeId)) continue;
      byWorktree.set(row.worktreeId, {
        worktreeId: row.worktreeId,
        gitUrl: row.gitUrl,
        gitBranch: row.gitBranch,
        manifest: readWorktreeSessionManifest(row.sessionManifest),
      });
    }
  }
  return [...byWorktree.values()].sort((left, right) =>
    left.worktreeId < right.worktreeId ? -1 : left.worktreeId > right.worktreeId ? 1 : 0
  );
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
  database: Database,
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

export type WorkspaceChatSource = {
  kiloSessionId: string;
  cloudAgentSessionId: string | null;
  worktreeId: string | null;
  manifest: WorktreeSessionManifestEntry[] | null;
};

async function findLegacyWorkspaceChatSource(
  database: Database,
  scope: WorkspaceScope,
  match: { sessionId: string } | { cloudAgentSessionId: string }
): Promise<WorkspaceChatSource | null> {
  const matchId = 'sessionId' in match ? match.sessionId : match.cloudAgentSessionId;
  if (!isBindableSessionId(matchId)) return null;
  const [row] = await database
    .select({
      kiloSessionId: cli_sessions_v2.session_id,
      cloudAgentSessionId: cli_sessions_v2.cloud_agent_session_id,
      worktreeId: cli_sessions_v2.cloud_agent_worktree_id,
    })
    .from(cli_sessions_v2)
    .where(
      and(
        legacyWorkspaceSessionScopeSql(scope),
        'sessionId' in match
          ? eq(cli_sessions_v2.session_id, match.sessionId)
          : eq(cli_sessions_v2.cloud_agent_session_id, match.cloudAgentSessionId)
      )
    )
    .limit(1);
  return row === undefined ? null : { ...row, manifest: null };
}

/**
 * Manifest-first lookup of a chat by Kilo session id, with legacy fallback for pre-manifest chats
 * that still live only in `cli_sessions_v2`.
 */
export async function findWorkspaceChatForSession(
  database: Database,
  scope: WorkspaceScope,
  sessionId: string
): Promise<WorkspaceChatSource | null> {
  const placement = await findManifestWorkspaceForSession(database, scope, sessionId);
  if (placement !== null) {
    return {
      kiloSessionId: sessionId,
      cloudAgentSessionId: placement.cloudAgentSessionId,
      worktreeId: placement.worktreeId,
      manifest: placement.workspace.manifest,
    };
  }
  return findLegacyWorkspaceChatSource(database, scope, { sessionId });
}

/** Manifest-first lookup of a chat by Cloud Agent runtime id, with legacy fallback. */
export async function findWorkspaceChatForCloudAgentSession(
  database: Database,
  scope: WorkspaceScope,
  cloudAgentSessionId: string
): Promise<WorkspaceChatSource | null> {
  const placement = await findManifestWorkspaceForCloudAgentSession(
    database,
    scope,
    cloudAgentSessionId
  );
  if (placement !== null) {
    return {
      kiloSessionId: placement.sessionId,
      cloudAgentSessionId,
      worktreeId: placement.worktreeId,
      manifest: null,
    };
  }
  return findLegacyWorkspaceChatSource(database, scope, { cloudAgentSessionId });
}

/**
 * Map each requested root session id to its workspace using manifest membership plus legacy root
 * rows outside the manifest. Session ids only: the caller never has runtime ids to probe.
 */
export async function readWorkspaceRootMemberships(
  database: SelectDatabase,
  scope: WorkspaceScope,
  sessionIds: readonly string[]
): Promise<Map<string, string>> {
  const ids = [...new Set(sessionIds.filter(isBindableSessionId))];
  if (ids.length === 0) return new Map();
  const wanted = new Set(ids);
  const memberships = new Map<string, string>();
  const manifestWorkspaces = await readManifestWorkspacesForSessions(database, scope, ids, {
    keys: ['sessionId'],
  });
  for (const workspace of manifestWorkspaces) {
    for (const entry of workspace.manifest) {
      if (wanted.has(entry.sessionId)) memberships.set(entry.sessionId, workspace.worktreeId);
    }
  }
  const remaining = ids.filter(id => !memberships.has(id));
  if (remaining.length === 0) return memberships;
  const legacyRows = await database
    .select({
      sessionId: cli_sessions_v2.session_id,
      worktreeId: cli_sessions_v2.cloud_agent_worktree_id,
    })
    .from(cli_sessions_v2)
    .where(
      and(
        legacyWorkspaceSessionScopeSql(scope),
        isNull(cli_sessions_v2.parent_session_id),
        isNotNull(cli_sessions_v2.cloud_agent_worktree_id),
        inArray(cli_sessions_v2.session_id, remaining)
      )
    );
  for (const row of legacyRows) {
    if (row.worktreeId !== null && !memberships.has(row.sessionId)) {
      memberships.set(row.sessionId, row.worktreeId);
    }
  }
  return memberships;
}

/** The workspace that owns a Cloud Agent runtime id. */
export async function findManifestWorkspaceForCloudAgentSession(
  database: Database,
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
