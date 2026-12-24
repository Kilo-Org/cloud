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
import { TRPCError } from '@trpc/server';
import { and, asc, desc, eq, inArray, isNotNull, isNull, or, sql, type SQL } from 'drizzle-orm';

/**
 * The workspace registry half of the Cloud Agent read model: a workspace is a
 * `cloud_agent_worktrees` row and its chat membership is `session_manifest`, with live
 * `cli_sessions_v2` root rows covering chats a partially backfilled manifest does not carry yet.
 * Titles, statuses and activity come from Session Sync's summary index.
 */

type Database = Pick<WorkerDb, 'select' | 'selectDistinctOn'>;
type SelectDatabase = Pick<WorkerDb, 'select'>;

export type WorkspaceScope = { userId: string; organizationId: string | null };

/**
 * Reads stored manifest entries one by one, matching the canonical access path in worker-utils:
 * a legacy entry the strict shape rejects is ignored without voiding the valid members beside it.
 */
export function readWorktreeSessionManifest(value: unknown): WorktreeSessionManifestEntry[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap(entry => {
    const parsed = worktreeSessionManifestEntrySchema.safeParse(entry);
    return parsed.success ? [parsed.data] : [];
  });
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

/** Mirrors `z.iso.datetime()` so SQL and `readWorktreeSessionManifest` validate the same strings. */
const ISO_DATETIME_SQL_PATTERN =
  '^((\\d\\d[2468][048]|\\d\\d[13579][26]|\\d\\d0[48]|[02468][048]00|[13579][26]00)-02-29|\\d{4}-((0[13578]|1[02])-(0[1-9]|[12]\\d|3[01])|(0[469]|11)-(0[1-9]|[12]\\d|30)|(02)-(0[1-9]|1\\d|2[0-8])))T([01]\\d|2[0-3]):[0-5]\\d:[0-5]\\d(\\.\\d+)?Z$';

/** Whether one stored manifest element passes `worktreeSessionManifestEntrySchema`. */
function manifestEntryIsValidSql(entry: SQL): SQL {
  return sql`(case when jsonb_typeof(${entry}) = 'object'
    then (
      jsonb_exists(${entry}, 'sessionId')
      and jsonb_exists(${entry}, 'cloudAgentSessionId')
      and jsonb_exists(${entry}, 'createdAt')
      and ${entry} - array['sessionId', 'cloudAgentSessionId', 'createdAt']::text[] = '{}'::jsonb
      and jsonb_typeof(${entry}->'sessionId') = 'string'
      and length(${entry}->>'sessionId') = ${KILO_SESSION_ID_LENGTH}
      and starts_with(${entry}->>'sessionId', ${KILO_SESSION_ID_PREFIX})
      and jsonb_typeof(${entry}->'cloudAgentSessionId') = 'string'
      and length(${entry}->>'cloudAgentSessionId') > 0
      and jsonb_typeof(${entry}->'createdAt') = 'string'
      and (${entry}->>'createdAt') ~ ${ISO_DATETIME_SQL_PATTERN}
    )
    else false end)`;
}

/** Stored manifest elements as a jsonb array; a non-array value has no entries. */
function manifestArraySql(): SQL {
  return sql`case when jsonb_typeof(${cloud_agent_worktrees.session_manifest}) = 'array'
    then ${cloud_agent_worktrees.session_manifest} else '[]'::jsonb end`;
}

function manifestContainsSessionValue(
  key: 'sessionId' | 'cloudAgentSessionId',
  value: string | SQL
): SQL {
  if (typeof value === 'string') {
    // JSONB containment so the partial GIN index on session_manifest serves the lookup, then the
    // per-entry validity check keeps SQL aligned with `readWorktreeSessionManifest`. PostgreSQL
    // rejects lone UTF-16 surrogates and NUL escapes when casting to jsonb; no stored manifest
    // value can carry either, so such an id matches nothing instead of raising a DB error.
    if (!isJsonbSafeId(value)) return sql`false`;
    const probe = JSON.stringify([{ [key]: value }]);
    return sql`(${cloud_agent_worktrees.session_manifest} @> ${probe}::jsonb and exists (
      select 1 from jsonb_array_elements(${manifestArraySql()}) as manifest_entry
      where ${manifestEntryIsValidSql(sql`manifest_entry`)}
        and manifest_entry->>'${sql.raw(key)}' = ${value}
    ))`;
  }
  return sql`exists (
    select 1 from jsonb_array_elements(${manifestArraySql()}) as manifest_entry
    where ${manifestEntryIsValidSql(sql`manifest_entry`)}
      and manifest_entry->>'${sql.raw(key)}' = ${value}
  )`;
}

function isJsonbSafeId(value: string): boolean {
  return value.isWellFormed() && !value.includes('\0');
}

/**
 * Matches one manifest entry on every provided id so a session id from one entry can never pair
 * with a runtime id from another entry.
 */
function manifestContainsEntryMatch(match: {
  sessionId: string | SQL;
  cloudAgentSessionId?: string;
}): SQL {
  if (match.cloudAgentSessionId === undefined) {
    return manifestContainsSessionValue('sessionId', match.sessionId);
  }
  if (typeof match.sessionId === 'string') {
    if (!isJsonbSafeId(match.sessionId) || !isJsonbSafeId(match.cloudAgentSessionId)) {
      return sql`false`;
    }
    const probe = JSON.stringify([
      { sessionId: match.sessionId, cloudAgentSessionId: match.cloudAgentSessionId },
    ]);
    return sql`(${cloud_agent_worktrees.session_manifest} @> ${probe}::jsonb and exists (
      select 1 from jsonb_array_elements(${manifestArraySql()}) as manifest_entry
      where ${manifestEntryIsValidSql(sql`manifest_entry`)}
        and manifest_entry->>'sessionId' = ${match.sessionId}
        and manifest_entry->>'cloudAgentSessionId' = ${match.cloudAgentSessionId}
    ))`;
  }
  return sql`exists (
    select 1 from jsonb_array_elements(${manifestArraySql()}) as manifest_entry
    where ${manifestEntryIsValidSql(sql`manifest_entry`)}
      and manifest_entry->>'sessionId' = ${match.sessionId}
      and manifest_entry->>'cloudAgentSessionId' = ${match.cloudAgentSessionId}
  )`;
}

function workspaceOwnerScopeConditions(scope: WorkspaceScope): SQL[] {
  return [
    eq(cloud_agent_worktrees.kilo_user_id, scope.userId),
    scope.organizationId === null
      ? isNull(cloud_agent_worktrees.organization_id)
      : (and(
          eq(cloud_agent_worktrees.organization_id, scope.organizationId),
          // PostgreSQL stays the authority on live organization membership.
          activeOrganizationAccessSql(cloud_agent_worktrees.organization_id, scope.userId) as SQL
        ) as SQL),
  ];
}

function scopeConditions(scope: WorkspaceScope): SQL[] {
  return [
    ...workspaceOwnerScopeConditions(scope),
    isNull(cloud_agent_worktrees.deletion_started_at),
    isNull(cloud_agent_worktrees.deletion_completed_at),
  ];
}

/** The exact live-workspace ownership, tenant and deletion scope shared by all membership checks. */
export function workspaceScopeCondition(scope: WorkspaceScope): SQL {
  return and(...scopeConditions(scope)) as SQL;
}

function cliSessionScopeConditions(scope: WorkspaceScope): SQL[] {
  return [
    eq(cli_sessions_v2.kilo_user_id, scope.userId),
    scope.organizationId === null
      ? isNull(cli_sessions_v2.organization_id)
      : eq(cli_sessions_v2.organization_id, scope.organizationId),
    activeOrganizationAccessSql(cli_sessions_v2.organization_id, scope.userId) as SQL,
  ];
}

/**
 * A retired `cli_sessions_v2` row cannot stand in for a deleted workspace. A live workspace may be
 * partially backfilled, so its older chats still fall back to the legacy row; manifest entries win
 * for the chats the manifest actually carries.
 */
function legacyWorkspaceFallbackSql(): SQL {
  return sql`not exists (
    select 1 from ${cloud_agent_worktrees}
    where ${cloud_agent_worktrees.worktree_id} = ${cli_sessions_v2.cloud_agent_worktree_id}
      and (
        ${cloud_agent_worktrees.deletion_started_at} is not null
        or ${cloud_agent_worktrees.deletion_completed_at} is not null
      )
  )`;
}

/**
 * Root chat membership SQL against the outer `cloud_agent_worktrees` row. A manifest entry matches
 * directly; a comparable legacy root row covers pre-manifest chats the backfill has not reached
 * yet, unless the manifest carries that session (then its entry is authoritative).
 */
export function workspaceRootMembershipSql(
  scope: WorkspaceScope,
  sessionId: string | SQL,
  cloudAgentSessionId?: string
): SQL {
  return worktreeChatMembershipSql(scope, { sessionId, cloudAgentSessionId, rootOnly: true });
}

function worktreeChatMembershipSql(
  scope: WorkspaceScope,
  match: {
    sessionId: string | SQL;
    cloudAgentSessionId?: string;
    rootOnly?: boolean;
    requireCloudAgentSessionId?: boolean;
  }
): SQL {
  const manifestMember = manifestContainsEntryMatch({
    sessionId: match.sessionId,
    cloudAgentSessionId: match.cloudAgentSessionId,
  });
  const legacyConditions: (SQL | undefined)[] = [
    ...cliSessionScopeConditions(scope),
    sql`${cli_sessions_v2.cloud_agent_worktree_id} = ${cloud_agent_worktrees.worktree_id}`,
    sql`${cli_sessions_v2.session_id} = ${match.sessionId}`,
    match.cloudAgentSessionId === undefined
      ? undefined
      : eq(cli_sessions_v2.cloud_agent_session_id, match.cloudAgentSessionId),
    match.rootOnly ? isNull(cli_sessions_v2.parent_session_id) : undefined,
    match.requireCloudAgentSessionId
      ? isNotNull(cli_sessions_v2.cloud_agent_session_id)
      : undefined,
    legacyWorkspaceFallbackSql(),
  ].filter((condition): condition is SQL => condition !== undefined);
  const legacyMember = sql`exists (
    select 1 from ${cli_sessions_v2}
    where ${and(...legacyConditions)}
  )`;
  if (match.cloudAgentSessionId === undefined) {
    return sql`(${manifestMember} or ${legacyMember})`;
  }
  const manifestCarriesSession = manifestContainsSessionValue('sessionId', match.sessionId);
  return sql`(${manifestMember} or (${legacyMember} and not ${manifestCarriesSession}))`;
}

/**
 * Open root chats in display order: explicit tab order first, then chat creation order, unioning
 * the manifest's entries with live legacy root chats the manifest does not carry.
 */
export function workspaceOpenTabOrderSql(scope: WorkspaceScope): SQL<string[]> {
  const storedManifest = manifestArraySql();
  const manifestTabs = sql`select manifest_entry->>'sessionId' as session_id,
      array_position(${cloud_agent_worktrees.tab_order}, manifest_entry->>'sessionId') as tab_position,
      ((
        select count(*) from jsonb_array_elements(${storedManifest}) with ordinality as valid_tab(valid_entry, valid_ordinal)
        where valid_ordinal <= manifest_tab.ordinal
          and ${manifestEntryIsValidSql(sql`valid_tab.valid_entry`)}
      ) * 2)::bigint as order_key,
      case when ${manifestEntryIsValidSql(sql`manifest_tab.manifest_entry`)}
        then (manifest_entry->>'createdAt')::timestamptz end as created_at
    from jsonb_array_elements(${storedManifest}) with ordinality as manifest_tab(manifest_entry, ordinal)
    where ${manifestEntryIsValidSql(sql`manifest_tab.manifest_entry`)}`;
  const legacyTabs = sql`select ${cli_sessions_v2.session_id} as session_id,
      array_position(${cloud_agent_worktrees.tab_order}, ${cli_sessions_v2.session_id}) as tab_position,
      ((
        select count(*) from jsonb_array_elements(${storedManifest}) as manifest_before(manifest_entry)
        where case when ${manifestEntryIsValidSql(sql`manifest_before.manifest_entry`)}
          then (manifest_before.manifest_entry->>'createdAt')::timestamptz <= ${cli_sessions_v2.created_at}
          else false end
      ) * 2 + 1)::bigint as order_key,
      ${cli_sessions_v2.created_at} as created_at
    from ${cli_sessions_v2}
    where ${and(...cliSessionScopeConditions(scope))}
      and ${cli_sessions_v2.cloud_agent_worktree_id} = ${cloud_agent_worktrees.worktree_id}
      and ${cli_sessions_v2.parent_session_id} is null
      and ${legacyWorkspaceFallbackSql()}
      and not exists (
        select 1 from jsonb_array_elements(${storedManifest}) as manifest_existing(manifest_entry)
        where ${manifestEntryIsValidSql(sql`manifest_existing.manifest_entry`)}
          and manifest_existing.manifest_entry->>'sessionId' = ${cli_sessions_v2.session_id}
      )`;
  return sql<string[]>`array(
    select workspace_tabs.session_id from (
      select * from (${manifestTabs}) as manifest_source
      union all
      select * from (${legacyTabs}) as legacy_source
    ) as workspace_tabs
    where not (workspace_tabs.session_id = any(${cloud_agent_worktrees.closed_session_ids}))
    order by workspace_tabs.tab_position nulls last,
      workspace_tabs.order_key,
      workspace_tabs.created_at nulls last,
      workspace_tabs.session_id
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
  const urls = [...new Set(pairs.flatMap(pair => (pair.gitUrl ? [pair.gitUrl] : [])))];
  if (urls.length === 0) return new Map();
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
        inArray(github_branch_pull_requests.git_url, urls),
        displayablePullRequestCacheRowSql(),
        workspacePullRequestScopeSql(scope)
      )
    )
    .orderBy(
      asc(github_branch_pull_requests.git_url),
      asc(github_branch_pull_requests.git_branch),
      workspacePullRequestPriorityOrderSql()
    );

  const wanted = new Set(
    pairs.flatMap(pair =>
      pair.gitUrl && pair.gitBranch ? [workspacePullRequestKey(pair.gitUrl, pair.gitBranch)] : []
    )
  );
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

type WorkspaceMembershipRow = {
  worktreeId: string;
  kiloUserId: string;
  organizationId: string | null;
  deletionStartedAt: string | null;
  deletionCompletedAt: string | null;
  organizationAccessible: boolean | undefined;
  manifest: WorktreeSessionManifestEntry[];
};

function workspaceOrganizationAccessSql(scope?: WorkspaceScope): SQL<boolean> {
  return scope === undefined
    ? activeOrganizationAccessSql(
        cloud_agent_worktrees.organization_id,
        cloud_agent_worktrees.kilo_user_id
      )
    : activeOrganizationAccessSql(cloud_agent_worktrees.organization_id, scope.userId);
}

async function readWorkspaceMembershipRow(
  database: SelectDatabase,
  worktreeId: string,
  scope?: WorkspaceScope
): Promise<WorkspaceMembershipRow | undefined> {
  const [row] = await database
    .select({
      worktreeId: cloud_agent_worktrees.worktree_id,
      kiloUserId: cloud_agent_worktrees.kilo_user_id,
      organizationId: cloud_agent_worktrees.organization_id,
      deletionStartedAt: cloud_agent_worktrees.deletion_started_at,
      deletionCompletedAt: cloud_agent_worktrees.deletion_completed_at,
      sessionManifest: cloud_agent_worktrees.session_manifest,
      organizationAccessible: workspaceOrganizationAccessSql(scope),
    })
    .from(cloud_agent_worktrees)
    .where(
      and(
        eq(cloud_agent_worktrees.worktree_id, worktreeId),
        scope === undefined ? undefined : and(...workspaceOwnerScopeConditions(scope))
      )
    )
    .limit(1);
  if (row === undefined) return undefined;
  return {
    worktreeId: row.worktreeId,
    kiloUserId: row.kiloUserId,
    organizationId: row.organizationId,
    deletionStartedAt: row.deletionStartedAt,
    deletionCompletedAt: row.deletionCompletedAt,
    organizationAccessible: row.organizationAccessible,
    manifest: readWorktreeSessionManifest(row.sessionManifest),
  };
}

type LegacyWorktreeChatMemberRow = {
  sessionId: string;
  cloudAgentSessionId: string | null;
  worktreeId: string | null;
  organizationId: string | null;
};

async function findLegacyWorktreeChatMember(
  database: SelectDatabase,
  input: {
    worktreeId: string;
    scope?: WorkspaceScope;
    sessionId?: string;
    cloudAgentSessionId?: string;
    rootOnly?: boolean;
    requireCloudAgentSessionId?: boolean;
  }
): Promise<LegacyWorktreeChatMemberRow | null> {
  const { sessionId } = input;
  const [row] = await database
    .select({
      sessionId: cli_sessions_v2.session_id,
      cloudAgentSessionId: cli_sessions_v2.cloud_agent_session_id,
      worktreeId: cli_sessions_v2.cloud_agent_worktree_id,
      organizationId: cli_sessions_v2.organization_id,
    })
    .from(cli_sessions_v2)
    .where(
      and(
        eq(cli_sessions_v2.cloud_agent_worktree_id, input.worktreeId),
        input.scope === undefined
          ? (activeOrganizationAccessSql(
              cli_sessions_v2.organization_id,
              cli_sessions_v2.kilo_user_id
            ) as SQL)
          : and(...cliSessionScopeConditions(input.scope)),
        sessionId === undefined ? undefined : eq(cli_sessions_v2.session_id, sessionId),
        input.cloudAgentSessionId === undefined
          ? undefined
          : eq(cli_sessions_v2.cloud_agent_session_id, input.cloudAgentSessionId),
        input.rootOnly ? isNull(cli_sessions_v2.parent_session_id) : undefined,
        input.requireCloudAgentSessionId
          ? isNotNull(cli_sessions_v2.cloud_agent_session_id)
          : undefined,
        legacyWorkspaceFallbackSql(),
        sessionId === undefined
          ? undefined
          : sql`not exists (
              select 1 from ${cloud_agent_worktrees}
              where ${cloud_agent_worktrees.worktree_id} = ${cli_sessions_v2.cloud_agent_worktree_id}
                and ${manifestContainsSessionValue('sessionId', sessionId)}
            )`
      )
    )
    .limit(1);
  return row ?? null;
}

export type WorktreeChatMember = {
  worktreeId: string;
  sessionId: string;
  cloudAgentSessionId: string | null;
  source: 'manifest' | 'legacy';
};

/**
 * Resolves one chat's membership in a workspace. A manifest entry wins for a chat it carries; a
 * live workspace that has not backfilled the chat (or predates the registry) falls back to the
 * retired row.
 */
export async function findWorktreeChatMember(
  database: SelectDatabase,
  input: {
    worktreeId: string;
    scope?: WorkspaceScope;
    sessionId: string;
    cloudAgentSessionId?: string;
    rootOnly?: boolean;
    requireCloudAgentSessionId?: boolean;
  }
): Promise<WorktreeChatMember | null> {
  const workspace = await readWorkspaceMembershipRow(database, input.worktreeId, input.scope);
  if (workspace !== undefined) {
    if (
      workspace.deletionStartedAt !== null ||
      workspace.deletionCompletedAt !== null ||
      workspace.organizationAccessible === false
    ) {
      return null;
    }
    const member = workspace.manifest.find(entry => entry.sessionId === input.sessionId);
    if (member !== undefined) {
      if (
        input.cloudAgentSessionId !== undefined &&
        member.cloudAgentSessionId !== input.cloudAgentSessionId
      ) {
        return null;
      }
      return {
        worktreeId: workspace.worktreeId,
        sessionId: member.sessionId,
        cloudAgentSessionId: member.cloudAgentSessionId,
        source: 'manifest',
      };
    }
  }
  const legacy = await findLegacyWorktreeChatMember(database, {
    worktreeId: input.worktreeId,
    scope:
      input.scope ??
      (workspace === undefined
        ? undefined
        : { userId: workspace.kiloUserId, organizationId: workspace.organizationId }),
    sessionId: input.sessionId,
    cloudAgentSessionId: input.cloudAgentSessionId,
    rootOnly: input.rootOnly,
    requireCloudAgentSessionId: input.requireCloudAgentSessionId,
  });
  return legacy
    ? {
        worktreeId: input.worktreeId,
        sessionId: legacy.sessionId,
        cloudAgentSessionId: legacy.cloudAgentSessionId,
        source: 'legacy',
      }
    : null;
}

/** Whether a workspace still has at least one reachable root chat. */
export async function worktreeHasRootChatMember(
  database: SelectDatabase,
  scope: WorkspaceScope,
  worktreeId: string
): Promise<boolean> {
  const workspace = await readWorkspaceMembershipRow(database, worktreeId, scope);
  if (workspace !== undefined) {
    if (
      workspace.deletionStartedAt !== null ||
      workspace.deletionCompletedAt !== null ||
      workspace.organizationAccessible === false
    ) {
      return false;
    }
    if (workspace.manifest.length > 0) return true;
  }
  const legacy = await findLegacyWorktreeChatMember(database, {
    worktreeId,
    scope,
    rootOnly: true,
    requireCloudAgentSessionId: true,
  });
  return legacy !== null;
}

/**
 * Asserts that a destination chat is a member of the expected workspace. The guard lives here so
 * every review path enforces manifest authority, workspace deletion, tenant ownership, and legacy
 * fallback identically.
 */
export async function assertWorktreeChatMembership(
  database: SelectDatabase,
  input: {
    kiloSessionId: string;
    cloudAgentSessionId: string;
    expectedWorktreeId: string;
    scope?: WorkspaceScope;
  }
): Promise<void> {
  const denied = () => {
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'The destination chat is no longer in this worktree',
    });
  };
  if (input.scope !== undefined) {
    const [member] = await database
      .select({ worktreeId: cloud_agent_worktrees.worktree_id })
      .from(cloud_agent_worktrees)
      .where(
        and(
          ...workspaceOwnerScopeConditions(input.scope),
          isNull(cloud_agent_worktrees.deletion_started_at),
          isNull(cloud_agent_worktrees.deletion_completed_at),
          eq(cloud_agent_worktrees.worktree_id, input.expectedWorktreeId),
          workspaceRootMembershipSql(input.scope, input.kiloSessionId, input.cloudAgentSessionId)
        )
      )
      .limit(1);
    if (member !== undefined) return;
    // A workspace row that predates the registry has no manifest; the legacy row remains its proof,
    // and the helper still rejects a deleted workspace or a session the manifest already carries.
    const legacy = await findLegacyWorktreeChatMember(database, {
      worktreeId: input.expectedWorktreeId,
      scope: input.scope,
      sessionId: input.kiloSessionId,
      cloudAgentSessionId: input.cloudAgentSessionId,
      rootOnly: true,
    });
    if (legacy === null) denied();
    return;
  }

  const [workspace] = await database
    .select({
      kiloUserId: cloud_agent_worktrees.kilo_user_id,
      organizationId: cloud_agent_worktrees.organization_id,
    })
    .from(cloud_agent_worktrees)
    .where(eq(cloud_agent_worktrees.worktree_id, input.expectedWorktreeId))
    .limit(1);
  if (workspace === undefined) {
    const legacy = await findLegacyWorktreeChatMember(database, {
      worktreeId: input.expectedWorktreeId,
      sessionId: input.kiloSessionId,
      cloudAgentSessionId: input.cloudAgentSessionId,
      rootOnly: true,
    });
    if (legacy === null) denied();
    return;
  }
  const scope = { userId: workspace.kiloUserId, organizationId: workspace.organizationId };
  const [member] = await database
    .select({ worktreeId: cloud_agent_worktrees.worktree_id })
    .from(cloud_agent_worktrees)
    .where(
      and(
        ...workspaceOwnerScopeConditions(scope),
        isNull(cloud_agent_worktrees.deletion_started_at),
        isNull(cloud_agent_worktrees.deletion_completed_at),
        eq(cloud_agent_worktrees.worktree_id, input.expectedWorktreeId),
        workspaceRootMembershipSql(scope, input.kiloSessionId, input.cloudAgentSessionId)
      )
    )
    .limit(1);
  if (member === undefined) denied();
}

export type WorkspaceChatPlacement = {
  worktreeId: string | null;
  sessionId: string;
  cloudAgentSessionId: string | null;
  organizationId: string | null;
  source: 'manifest' | 'legacy';
  /** Every valid entry of the owning workspace's manifest; empty for a legacy-only placement. */
  manifest: WorktreeSessionManifestEntry[];
};

type WorkspaceChatLookup =
  | { sessionId: string; cloudAgentSessionId?: undefined }
  | { cloudAgentSessionId: string; sessionId?: undefined };

/**
 * Resolves the workspace placement of a chat for source authorization and billing. Manifest
 * membership wins; the retired row is consulted when the manifest does not carry the chat.
 */
export async function findWorkspaceChatPlacement(
  database: SelectDatabase,
  scope: WorkspaceScope,
  query: WorkspaceChatLookup
): Promise<WorkspaceChatPlacement | null> {
  if (query.sessionId !== undefined) {
    const placement = await findManifestWorkspaceForSession(database, scope, query.sessionId);
    if (placement !== null) {
      return {
        worktreeId: placement.worktreeId,
        sessionId: query.sessionId,
        cloudAgentSessionId: placement.cloudAgentSessionId,
        organizationId: scope.organizationId,
        source: 'manifest',
        manifest: placement.workspace.manifest,
      };
    }
  } else if (query.cloudAgentSessionId !== undefined) {
    const placement = await findManifestWorkspaceForCloudAgentSession(
      database,
      scope,
      query.cloudAgentSessionId
    );
    if (placement !== null) {
      return {
        worktreeId: placement.worktreeId,
        sessionId: placement.sessionId,
        cloudAgentSessionId: query.cloudAgentSessionId,
        organizationId: scope.organizationId,
        source: 'manifest',
        manifest: placement.manifest,
      };
    }
  }
  const legacySessionCondition =
    query.sessionId !== undefined
      ? eq(cli_sessions_v2.session_id, query.sessionId)
      : eq(cli_sessions_v2.cloud_agent_session_id, query.cloudAgentSessionId ?? '');
  const [legacy] = await database
    .select({
      kiloSessionId: cli_sessions_v2.session_id,
      cloudAgentSessionId: cli_sessions_v2.cloud_agent_session_id,
      worktreeId: cli_sessions_v2.cloud_agent_worktree_id,
      organizationId: cli_sessions_v2.organization_id,
    })
    .from(cli_sessions_v2)
    .where(
      and(...cliSessionScopeConditions(scope), legacySessionCondition, legacyWorkspaceFallbackSql())
    )
    .limit(1);
  if (legacy === undefined) return null;
  return {
    worktreeId: legacy.worktreeId,
    sessionId: legacy.kiloSessionId,
    cloudAgentSessionId: legacy.cloudAgentSessionId,
    organizationId: legacy.organizationId,
    source: 'legacy',
    manifest: [],
  };
}

function textArraySql(values: readonly string[]): SQL<string[]> {
  return sql`array[${sql.join(
    values.map(value => sql`${value}`),
    sql`, `
  )}]::text[]`;
}

/** Maps the requested root session ids to the live scoped workspace that owns each one. */
export async function findWorkspaceRootMemberships(
  database: SelectDatabase,
  scope: WorkspaceScope,
  sessionIds: readonly string[]
): Promise<Map<string, string>> {
  const ids = [...new Set(sessionIds)];
  const result = new Map<string, string>();
  if (ids.length === 0) return result;
  const wanted = new Set(ids);
  const idsArray = textArraySql(ids);
  const manifestRows = await database
    .select({
      worktreeId: cloud_agent_worktrees.worktree_id,
      sessionManifest: cloud_agent_worktrees.session_manifest,
    })
    .from(cloud_agent_worktrees)
    .where(
      and(
        ...scopeConditions(scope),
        sql`exists (
          select 1 from jsonb_array_elements(${manifestArraySql()}) as manifest_entry
          where ${manifestEntryIsValidSql(sql`manifest_entry`)}
            and manifest_entry->>'sessionId' = any(${idsArray})
        )`
      )
    )
    .orderBy(asc(cloud_agent_worktrees.worktree_id));
  for (const row of manifestRows) {
    for (const entry of readWorktreeSessionManifest(row.sessionManifest)) {
      if (wanted.has(entry.sessionId)) result.set(entry.sessionId, row.worktreeId);
    }
  }
  const legacyRows = await database
    .select({
      sessionId: cli_sessions_v2.session_id,
      worktreeId: cloud_agent_worktrees.worktree_id,
    })
    .from(cli_sessions_v2)
    .innerJoin(
      cloud_agent_worktrees,
      eq(cloud_agent_worktrees.worktree_id, cli_sessions_v2.cloud_agent_worktree_id)
    )
    .where(
      and(
        ...scopeConditions(scope),
        ...cliSessionScopeConditions(scope),
        isNull(cli_sessions_v2.parent_session_id),
        inArray(cli_sessions_v2.session_id, ids)
      )
    )
    .orderBy(asc(cloud_agent_worktrees.worktree_id));
  for (const row of legacyRows) {
    if (!result.has(row.sessionId)) result.set(row.sessionId, row.worktreeId);
  }
  return result;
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
  manifest: WorktreeSessionManifestEntry[];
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
  const manifest = readWorktreeSessionManifest(row.sessionManifest);
  const entry = manifest.find(item => item.cloudAgentSessionId === cloudAgentSessionId);
  return entry === undefined
    ? null
    : {
        worktreeId: row.worktreeId,
        sessionId: entry.sessionId,
        gitUrl: row.gitUrl,
        gitBranch: row.gitBranch,
        manifest,
      };
}
