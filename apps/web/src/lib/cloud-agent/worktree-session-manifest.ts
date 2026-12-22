import type { WorkerDb } from '@kilocode/db/client';
import {
  cloud_agent_session_runs,
  cloud_agent_worktrees,
  github_branch_pull_requests,
  organization_memberships,
  organizations,
  type CloudAgentSessionRunStatus,
} from '@kilocode/db/schema';
import {
  worktreeSessionManifestEntrySchema,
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
import {
  and,
  asc,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  or,
  sql,
  StringChunk,
  type SQL,
  type SQLChunk,
} from 'drizzle-orm';
import { z } from 'zod';

/**
 * The workspace registry half of the Cloud Agent read model: a workspace is a
 * `cloud_agent_worktrees` row and its complete chat membership is `session_manifest`. Titles,
 * statuses and activity come from Session Sync's summary index; nothing here reads
 * `cli_sessions_v2`.
 */

type Database = Pick<WorkerDb, 'select' | 'selectDistinctOn'>;

const pullRequestColumn = {
  gitUrl: sql.identifier(github_branch_pull_requests.git_url.name),
  gitBranch: sql.identifier(github_branch_pull_requests.git_branch.name),
  prNumber: sql.identifier(github_branch_pull_requests.pr_number.name),
  ownedByUserId: sql.identifier(github_branch_pull_requests.owned_by_user_id.name),
  ownedByOrganizationId: sql.identifier(github_branch_pull_requests.owned_by_organization_id.name),
} as const;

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
  const branchesByUrl = new Map<string, Set<string>>();
  for (const pair of pairs) {
    if (!pair.gitUrl || !pair.gitBranch) continue;
    let branches = branchesByUrl.get(pair.gitUrl);
    if (!branches) {
      branches = new Set();
      branchesByUrl.set(pair.gitUrl, branches);
    }
    branches.add(pair.gitBranch);
  }
  if (branchesByUrl.size === 0) return new Map();
  // Build one flat SQL chunk list so Drizzle resolves the predicate once instead of walking a
  // deeply nested tree of per-repository expressions. Primitive chunks are bound as parameters by
  // Drizzle's query builder without the per-value encoder checks of an explicit `Param`.
  const chunks: (SQLChunk | string)[] = [];
  let hasRepository = false;
  chunks.push(new StringChunk('('));
  for (const [gitUrl, branches] of branchesByUrl) {
    if (hasRepository) chunks.push(new StringChunk(' or '));
    hasRepository = true;
    chunks.push(
      new StringChunk('('),
      pullRequestColumn.gitUrl,
      new StringChunk(' = '),
      gitUrl,
      new StringChunk(' and '),
      pullRequestColumn.gitBranch
    );
    if (branches.size === 1) {
      chunks.push(new StringChunk(' = '), branches.values().next().value as string);
    } else {
      chunks.push(new StringChunk(' in ('));
      let hasBranch = false;
      for (const branch of branches) {
        if (hasBranch) chunks.push(new StringChunk(', '));
        hasBranch = true;
        chunks.push(branch);
      }
      chunks.push(new StringChunk(')'));
    }
    chunks.push(new StringChunk(')'));
  }
  chunks.push(new StringChunk(')'));
  const ownerColumn =
    scope.organizationId === null
      ? pullRequestColumn.ownedByUserId
      : pullRequestColumn.ownedByOrganizationId;
  const ownerId = scope.organizationId === null ? scope.userId : scope.organizationId;
  chunks.push(
    new StringChunk(' and '),
    pullRequestColumn.prNumber,
    new StringChunk(' is not null and '),
    ownerColumn,
    new StringChunk(' = '),
    ownerId
  );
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
        prObservations: github_branch_pull_requests.pr_observations,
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
    .where(sql.join(chunks as SQLChunk[]))
    .orderBy(
      asc(github_branch_pull_requests.git_url),
      asc(github_branch_pull_requests.git_branch),
      sql`${github_branch_pull_requests.pr_state} IN ('open', 'draft') DESC`,
      desc(github_branch_pull_requests.pr_number)
    );

  const byBranch = new Map<string, WorkspacePullRequest>();
  for (const row of rows) {
    if (!branchesByUrl.get(row.gitUrl)?.has(row.gitBranch)) continue;
    const key = workspacePullRequestKey(row.gitUrl, row.gitBranch);
    if (byBranch.has(key)) continue;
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
  latestRunFailureKind: 'failed' | 'system_interrupted' | null;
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
        latestRunFailureKind:
          row.status === 'failed'
            ? ('failed' as const)
            : row.status === 'interrupted' &&
                (row.failureCode === 'system_interrupt' || row.failureCode === 'container_shutdown')
              ? ('system_interrupted' as const)
              : null,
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
    .where(
      and(
        ...scopeConditions(scope),
        sql`EXISTS (
          SELECT 1 FROM jsonb_array_elements(${cloud_agent_worktrees.session_manifest}) AS entry
          WHERE entry->>'sessionId' = ${sessionId}
        )`
      )
    )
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
        sql`EXISTS (
          SELECT 1 FROM jsonb_array_elements(${cloud_agent_worktrees.session_manifest}) AS entry
          WHERE entry->>'cloudAgentSessionId' = ${cloudAgentSessionId}
        )`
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
