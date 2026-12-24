import 'server-only';
import { createHash } from 'node:crypto';
import { sql, type SQL } from 'drizzle-orm';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  compactPrObservationsSql,
  displayablePullRequestCacheRowSql,
  workspacePullRequestPriorityOrderSql,
  workspacePullRequestTenantSql,
} from '@kilocode/db';
import { cloud_agent_worktrees } from '@kilocode/db/schema';
import { activeOrganizationAccessSql } from '@kilocode/worker-utils/organization-membership';
import { KNOWN_PLATFORMS } from '@kilocode/app-shared/platforms';
import { encodePercentEncodedSegments } from '@kilocode/app-shared/percent-encoded-segments';
import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import { normalizeGitUrl } from '@/lib/integrations/platforms/github/normalize-git-url';
import { MAX_STACK_ANCESTRY } from '@/components/cloud-agent-next/workspace-stacks';
import type { SessionSummary } from '@kilocode/worker-utils/session-sync-internal-contract';
import {
  isDefaultSessionTitle,
  latestRunFailureKindSchema,
  latestRunFailureKindSqlCase,
  type LatestRunFailureKind,
} from '@kilocode/session-ingest-contracts';
import {
  isActiveWorkspaceSessionStatus,
  isWorkspaceOpenRunStatus,
  isWorkspaceTimestampFresh,
  WORKSPACE_ACTIVE_STATUSES,
  WORKSPACE_ATTENTION_STATUSES,
  WORKSPACE_OPEN_RUN_STATUSES,
  workspaceStaleStatusCutoffIso,
  workspaceStatusInSql,
} from './workspace-activity';
import { getHostedSessionSummaries, logHostedSummaryFallback } from './session-sync-summaries';
import {
  readLatestSessionRuns,
  readWorkspacePullRequests,
  readWorkspaceRegistryRows,
  workspacePullRequestKey,
  type SessionRunOutcome,
  type WorkspacePullRequest,
  type WorkspaceRegistryRow,
} from './worktree-session-manifest';

export type WorkspaceReadScope = { userId: string; organizationId: string | null };
type WorkspaceDirectoryFilters = {
  createdOnPlatform?: string | string[];
  gitUrl?: string | string[];
};

const timestamp = z.string().transform(value => new Date(value).toISOString());
export const workspaceChatSummarySchema = z.object({
  sessionId: z.string(),
  title: z.string().nullable(),
  createdAt: timestamp,
  updatedAt: timestamp,
  lastActivityAt: timestamp.nullable(),
  cloudAgentSessionId: z.string().nullable(),
  sessionStatus: z.string().nullable(),
  sessionStatusUpdatedAt: timestamp.nullable(),
});

export type WorkspaceChatSummary = z.infer<typeof workspaceChatSummarySchema>;

const workspaceTabChatSchema = workspaceChatSummarySchema.extend({
  tabClosed: z.boolean(),
  tabPosition: z.number().nullable(),
  closedPosition: z.number().nullable(),
});

export type WorkspaceTabChat = z.infer<typeof workspaceTabChatSchema>;

type WorkspaceChatPage = {
  chats: WorkspaceTabChat[];
  nextCursor: { createdAt: string; sessionId: string; tabOrderVersion?: string } | null;
  includedChat?: WorkspaceTabChat | null;
};

const activitySchema = workspaceChatSummarySchema.extend({
  latestRunFailureKind: latestRunFailureKindSchema.nullable(),
  latestRunTerminalAt: timestamp.nullable(),
});

const prSchema = z.object({
  pr_url: z.string().nullable(),
  pr_number: z.number().nullable(),
  pr_state: z.string().nullable(),
  pr_title: z.string().nullable(),
  pr_head_sha: z.string().nullable(),
  pr_last_synced_at: timestamp.nullable(),
  pr_review_decision: z.string().nullable(),
  review_decision_pending: z.boolean().nullable(),
  pr_base_ref: z.string().nullable(),
  stack_number: z.number().nullable(),
  stack_position: z.number().nullable(),
  stack_size: z.number().nullable(),
});

const directoryRowSchema = z.object({
  worktreeId: z.string(),
  name: z.string().nullable(),
  gitUrl: z.string().nullable(),
  branch: z.string().nullable(),
  folderId: z.string().nullable(),
  sidebarPosition: z.string().nullable(),
  parentWorktreeId: z.string().nullable(),
  baseBranch: z.string().nullable(),
  baseSha: z.string().nullable(),
  createdAt: timestamp,
  lastActivityAt: timestamp,
  latest: activitySchema,
  active: z.array(activitySchema),
  pr: prSchema.nullable(),
  searchMatch: z.boolean(),
});

export type WorkspaceDirectoryRow = z.infer<typeof directoryRowSchema>;
const stackDirectoryRowSchema = directoryRowSchema.pick({
  worktreeId: true,
  parentWorktreeId: true,
  branch: true,
  baseBranch: true,
  gitUrl: true,
  pr: true,
});
export type WorkspaceStackDirectoryRow = z.infer<typeof stackDirectoryRowSchema>;

const scopedDirectoryColumns = sql`worktree_id, kilo_user_id, organization_id, folder_id,
  parent_worktree_id, base_branch, base_sha, git_url, git_branch, sidebar_position, name,
  last_activity_at, created_at`;

function scopedDirectory(scope: WorkspaceReadScope, tabState = false): SQL {
  const organizationScope =
    scope.organizationId === null
      ? sql`${cloud_agent_worktrees.organization_id} IS NULL`
      : sql`${cloud_agent_worktrees.organization_id} = ${scope.organizationId}::uuid
          AND ${activeOrganizationAccessSql(cloud_agent_worktrees.organization_id, scope.userId)}`;
  const columns = tabState
    ? sql`${scopedDirectoryColumns}, closed_session_ids, tab_order`
    : scopedDirectoryColumns;
  return sql`SELECT ${columns} FROM ${cloud_agent_worktrees}
    WHERE ${cloud_agent_worktrees.kilo_user_id} = ${scope.userId}
      AND ${organizationScope}
      AND ${cloud_agent_worktrees.deletion_started_at} IS NULL
      AND ${cloud_agent_worktrees.deletion_completed_at} IS NULL`;
}

function directoryCtes(scope: WorkspaceReadScope, worktreeIds?: readonly string[]): SQL {
  if (!worktreeIds)
    return sql`scoped_workspaces AS (${scopedDirectory(scope)}),
    workspace_directory AS (SELECT ${scopedDirectoryColumns} FROM scoped_workspaces)`;
  return sql`scoped_workspaces AS MATERIALIZED (${scopedDirectory(scope)}),
    workspace_seeds AS (
      SELECT w.worktree_id, coalesce(w.git_url, visible.git_url) AS git_url
      FROM scoped_workspaces w
      LEFT JOIN LATERAL (
        SELECT s.git_url FROM cli_sessions_v2 s
        WHERE s.kilo_user_id = w.kilo_user_id AND s.cloud_agent_worktree_id = w.worktree_id
          AND s.organization_id IS NOT DISTINCT FROM w.organization_id
          AND s.parent_session_id IS NULL AND ${visibleChat}
        ORDER BY coalesce(s.last_activity_at, s.created_at) DESC, s.session_id DESC NULLS LAST LIMIT 1
      ) visible ON w.git_url IS NULL
      WHERE w.worktree_id = ANY(${sql.param(worktreeIds)}::text[])
    ),
    workspace_ancestors AS (
      SELECT worktree_id, parent_worktree_id, ARRAY[worktree_id] AS path
      FROM scoped_workspaces
      WHERE worktree_id IN (SELECT worktree_id FROM workspace_seeds)
      UNION ALL
      SELECT parent.worktree_id, parent.parent_worktree_id, ancestors.path || parent.worktree_id
      FROM scoped_workspaces parent
      INNER JOIN workspace_ancestors ancestors ON parent.worktree_id = ancestors.parent_worktree_id
      WHERE cardinality(ancestors.path) < ${MAX_STACK_ANCESTRY}
        AND NOT parent.worktree_id = ANY(ancestors.path)
    ),
    workspace_descendants AS (
      SELECT DISTINCT worktree_id, ARRAY[worktree_id] AS path FROM workspace_ancestors
      UNION ALL
      SELECT child.worktree_id, descendants.path || child.worktree_id
      FROM scoped_workspaces child
      INNER JOIN workspace_descendants descendants ON child.parent_worktree_id = descendants.worktree_id
      WHERE cardinality(descendants.path) < ${MAX_STACK_ANCESTRY}
        AND NOT child.worktree_id = ANY(descendants.path)
    ),
    workspace_family AS (
      SELECT DISTINCT worktree_id FROM workspace_descendants
    ),
    workspace_pr_base_refs AS (
      SELECT git_url, pr_base_ref AS branch FROM github_branch_pull_requests
      WHERE pr_number IS NOT NULL AND pr_base_ref IS NOT NULL
        AND ${scope.organizationId === null ? sql`owned_by_user_id = ${scope.userId}` : sql`owned_by_organization_id = ${scope.organizationId}::uuid`}
        AND git_url IN (SELECT git_url FROM workspace_seeds)
    ),
    workspace_inferred_branches AS (
      SELECT git_url, git_branch AS branch FROM github_branch_pull_requests
      WHERE pr_number IS NOT NULL
        AND ${scope.organizationId === null ? sql`owned_by_user_id = ${scope.userId}` : sql`owned_by_organization_id = ${scope.organizationId}::uuid`}
        AND git_url IN (SELECT git_url FROM workspace_seeds)
      UNION
      SELECT git_url, branch FROM workspace_pr_base_refs
    ),
    workspace_chat_base_candidates AS (
      SELECT DISTINCT s.cloud_agent_worktree_id AS worktree_id
      FROM workspace_pr_base_refs refs
      INNER JOIN cli_sessions_v2 s ON s.git_url = refs.git_url AND s.git_branch = refs.branch
      WHERE s.kilo_user_id = ${scope.userId}
        AND s.organization_id IS NOT DISTINCT FROM ${scope.organizationId}::uuid
        AND s.cloud_agent_worktree_id IS NOT NULL
        AND s.parent_session_id IS NULL AND ${visibleChat}
    ),
    workspace_directory AS (
      SELECT ${scopedDirectoryColumns} FROM scoped_workspaces
      WHERE worktree_id IN (SELECT worktree_id FROM workspace_family)
        OR (git_url IS NULL AND (
          git_branch IN (SELECT branch FROM workspace_pr_base_refs)
          OR worktree_id IN (SELECT worktree_id FROM workspace_chat_base_candidates)
        ))
        OR (git_url IN (
            SELECT git_url FROM scoped_workspaces
            WHERE worktree_id IN (SELECT worktree_id FROM workspace_family)
            UNION SELECT git_url FROM workspace_seeds
          ) AND (
            parent_worktree_id IS NOT NULL
            OR worktree_id IN (SELECT parent_worktree_id FROM scoped_workspaces WHERE parent_worktree_id IS NOT NULL)
            OR (git_url, git_branch) IN (SELECT git_url, branch FROM workspace_inferred_branches)
          )
        )
        OR (git_url IS NULL AND (
          parent_worktree_id IS NOT NULL
          OR worktree_id IN (SELECT parent_worktree_id FROM scoped_workspaces WHERE parent_worktree_id IS NOT NULL)
        ))
    )`;
}

function platformCondition(createdOnPlatform?: string | string[]): SQL {
  if (!createdOnPlatform) return sql`true`;
  const platforms = Array.isArray(createdOnPlatform) ? createdOnPlatform : [createdOnPlatform];
  const concrete = platforms.filter(platform => platform !== 'other');
  // OFFSET keeps PostgreSQL from replacing this bounded probe with a historical-chat semijoin.
  return sql`EXISTS (
    SELECT 1 FROM cli_sessions_v2 platform_session
    WHERE platform_session.kilo_user_id = w.kilo_user_id
      AND platform_session.cloud_agent_worktree_id = w.worktree_id
      AND platform_session.organization_id IS NOT DISTINCT FROM w.organization_id
      AND platform_session.parent_session_id IS NULL
      AND (platform_session.created_on_platform = ANY(${sql.param(concrete)}::text[])
        OR (${platforms.includes('other')} AND NOT platform_session.created_on_platform = ANY(${sql.param([...KNOWN_PLATFORMS])}::text[])))
      AND (platform_session.title IS NOT NULL OR platform_session.status IS NOT NULL
        OR platform_session.created_on_platform != 'unknown' OR platform_session.total_cost_microdollars IS NOT NULL)
    LIMIT 1 OFFSET 0
  )`;
}

const visibleChat = sql`(s.title IS NOT NULL OR s.status IS NOT NULL
  OR s.created_on_platform != 'unknown' OR s.total_cost_microdollars IS NOT NULL)`;

const visibleWorkspaceChat = sql`s.kilo_user_id = w.kilo_user_id
  AND s.cloud_agent_worktree_id = w.worktree_id AND s.cloud_agent_worktree_id IS NOT NULL
  AND s.organization_id IS NOT DISTINCT FROM w.organization_id
  AND s.parent_session_id IS NULL AND ${visibleChat}`;

const chatActivityOrder = sql`coalesce(s.last_activity_at, s.created_at) DESC, s.session_id DESC NULLS LAST`;

const chatJson = sql`jsonb_build_object(
  'sessionId', s.session_id, 'title', s.title,
  'createdAt', s.created_at, 'updatedAt', s.updated_at,
  'lastActivityAt', s.last_activity_at, 'cloudAgentSessionId', s.cloud_agent_session_id,
  'sessionStatus', s.status, 'sessionStatusUpdatedAt', s.status_updated_at
)`;

const latestRun = sql`SELECT status, failure_code, terminal_at
  FROM cloud_agent_session_runs
  WHERE cloud_agent_session_id = s.cloud_agent_session_id
  ORDER BY queued_at DESC NULLS LAST, message_id DESC NULLS LAST LIMIT 1`;

const activityJson = sql`${chatJson} || jsonb_build_object(
  'gitUrl', s.git_url, 'branch', s.git_branch,
  'latestRunFailureKind', ${sql.raw(latestRunFailureKindSqlCase('run.status', 'run.failure_code'))},
  'latestRunTerminalAt', run.terminal_at
)`;

const workspacePrFields = sql`pr_url, pr_number, pr_state, pr_title, pr_head_sha,
  pr_last_synced_at, pr_review_decision, review_decision_pending, pr_base_ref,
  stack_number, stack_position, stack_size`;

const workspacePrObservationsFields = sql`${workspacePrFields},
  ${compactPrObservationsSql()} AS pr_observations`;

function workspacePrQuery(fields: SQL) {
  return sql`SELECT ${fields}
  FROM github_branch_pull_requests
  WHERE git_url = w.git_url AND git_branch = w.git_branch
    AND ${displayablePullRequestCacheRowSql()}
    AND ${workspacePullRequestTenantSql({
      ownedByOrganizationId: sql`owned_by_organization_id`,
      ownedByUserId: sql`owned_by_user_id`,
      organizationId: sql`w.organization_id`,
      userId: sql`w.kilo_user_id`,
    })}
  ORDER BY ${workspacePullRequestPriorityOrderSql()} LIMIT 1`;
}

export function workspaceDirectoryQuery(
  scope: WorkspaceReadScope,
  options: WorkspaceDirectoryFilters & {
    directoryIds?: readonly string[];
    search?: string;
  } = {}
) {
  const urls = options.gitUrl
    ? (Array.isArray(options.gitUrl) ? options.gitUrl : [options.gitUrl]).map(normalizeGitUrl)
    : null;
  const needle = options.search;
  const branch = sql`lower(coalesce(w.git_branch, latest.activity->>'branch', ''))`;
  const searchMatch = needle
    ? sql`(position(${needle} in lower(coalesce(w.name, ''))) > 0
      OR position(${needle} in ${branch}) > 0
      OR position(${encodePercentEncodedSegments(needle).toLowerCase()} in ${branch}) > 0
      OR position(${needle} in lower(w.worktree_id)) > 0
      OR position(${needle} in lower(coalesce(pr.pr_title, ''))) > 0
      OR pr.pr_number::text = ${needle}
      OR EXISTS (SELECT 1 FROM cli_sessions_v2 s
        WHERE s.kilo_user_id = w.kilo_user_id AND s.cloud_agent_worktree_id = w.worktree_id
          AND s.organization_id IS NOT DISTINCT FROM w.organization_id
          AND s.parent_session_id IS NULL AND ${visibleChat}
          AND position(${needle} in lower(coalesce(s.title, ''))) > 0))`
    : sql`true`;
  return sql`WITH RECURSIVE ${directoryCtes(scope)}
    SELECT w.worktree_id AS "worktreeId", w.name,
      coalesce(w.git_url, latest.activity->>'gitUrl') AS "gitUrl",
      coalesce(w.git_branch, latest.activity->>'branch') AS branch,
      w.folder_id AS "folderId", w.sidebar_position AS "sidebarPosition",
      parent.worktree_id AS "parentWorktreeId",
      w.base_branch AS "baseBranch", w.base_sha AS "baseSha", w.created_at::text AS "createdAt",
      greatest(w.last_activity_at, coalesce((latest.activity->>'lastActivityAt')::timestamptz,
        (latest.activity->>'createdAt')::timestamptz, w.created_at))::text AS "lastActivityAt",
      latest.activity AS latest, coalesce(active.sessions, '[]'::jsonb) AS active,
      to_jsonb(pr) AS pr, coalesce(${searchMatch}, false) AS "searchMatch"
    FROM workspace_directory w
    LEFT JOIN cloud_agent_worktrees parent ON parent.worktree_id = w.parent_worktree_id
      AND parent.kilo_user_id = w.kilo_user_id AND parent.organization_id IS NOT DISTINCT FROM w.organization_id
      AND parent.deletion_started_at IS NULL AND parent.deletion_completed_at IS NULL
    INNER JOIN LATERAL (
      SELECT ${activityJson} AS activity FROM (
        SELECT s.session_id, s.title, s.created_at, s.updated_at, s.last_activity_at,
          s.cloud_agent_session_id, s.status, s.status_updated_at, s.git_url, s.git_branch
        FROM cli_sessions_v2 s
        WHERE ${visibleWorkspaceChat}
        ORDER BY ${chatActivityOrder} LIMIT 1
      ) s LEFT JOIN LATERAL (${latestRun}) run ON true
    ) latest ON true
    LEFT JOIN LATERAL (
      SELECT jsonb_agg(${activityJson}) AS sessions FROM cli_sessions_v2 s
      LEFT JOIN LATERAL (${latestRun}) run ON true
      WHERE s.kilo_user_id = w.kilo_user_id AND s.cloud_agent_worktree_id = w.worktree_id
        AND s.organization_id IS NOT DISTINCT FROM w.organization_id
        AND s.parent_session_id IS NULL
          AND s.status IN (${sql.raw(workspaceStatusInSql(WORKSPACE_ACTIVE_STATUSES))})
        AND (s.status IN (${sql.raw(workspaceStatusInSql(WORKSPACE_ATTENTION_STATUSES))})
          OR coalesce(s.status_updated_at, s.updated_at) > ${workspaceStaleStatusCutoffIso()}::timestamptz)
    ) active ON true
    LEFT JOIN LATERAL (${workspacePrQuery(workspacePrFields)}) pr ON true
    WHERE ${platformCondition(options.createdOnPlatform)}
      AND ${urls ? sql`coalesce(w.git_url, latest.activity->>'gitUrl') = ANY(${sql.param(urls)}::text[])` : sql`true`}
      AND ${options.directoryIds ? sql`w.worktree_id = ANY(${sql.param(options.directoryIds)}::text[])` : sql`true`}
    ORDER BY w.worktree_id`;
}

export async function readLegacyWorkspaceDirectory(
  ...args: Parameters<typeof workspaceDirectoryQuery>
): Promise<WorkspaceDirectoryRow[]> {
  const { rows } = await db.execute(workspaceDirectoryQuery(...args));
  return z.array(directoryRowSchema).parse(rows);
}

export function workspaceStackDirectoryQuery(
  scope: WorkspaceReadScope,
  worktreeIds: readonly string[],
  options: WorkspaceDirectoryFilters = {}
) {
  const urls = options.gitUrl
    ? (Array.isArray(options.gitUrl) ? options.gitUrl : [options.gitUrl]).map(normalizeGitUrl)
    : null;
  return sql`WITH RECURSIVE ${directoryCtes(scope, worktreeIds)}
    SELECT w.worktree_id AS "worktreeId",
      coalesce(w.git_url, visible.git_url) AS "gitUrl",
      coalesce(w.git_branch, visible.git_branch) AS branch,
      parent.worktree_id AS "parentWorktreeId",
      w.base_branch AS "baseBranch",
      to_jsonb(pr) AS pr
    FROM workspace_directory w
    LEFT JOIN cloud_agent_worktrees parent ON parent.worktree_id = w.parent_worktree_id
      AND parent.kilo_user_id = w.kilo_user_id AND parent.organization_id IS NOT DISTINCT FROM w.organization_id
      AND parent.deletion_started_at IS NULL AND parent.deletion_completed_at IS NULL
    INNER JOIN LATERAL (SELECT s.git_url, s.git_branch, s.last_activity_at, s.created_at FROM cli_sessions_v2 s
      WHERE s.kilo_user_id = w.kilo_user_id AND s.cloud_agent_worktree_id = w.worktree_id
        AND s.organization_id IS NOT DISTINCT FROM w.organization_id
        AND s.parent_session_id IS NULL AND ${visibleChat}
      ORDER BY coalesce(s.last_activity_at, s.created_at) DESC, s.session_id DESC NULLS LAST LIMIT 1) visible ON true
    LEFT JOIN LATERAL (${workspacePrQuery(workspacePrFields)}) pr ON w.git_url IS NOT NULL
    WHERE ${platformCondition(options.createdOnPlatform)}
      AND (w.git_url IS NOT NULL OR w.worktree_id IN (SELECT worktree_id FROM workspace_family)
        OR w.parent_worktree_id IS NOT NULL
        OR w.worktree_id IN (SELECT parent_worktree_id FROM scoped_workspaces WHERE parent_worktree_id IS NOT NULL)
        OR (visible.git_url, coalesce(w.git_branch, visible.git_branch)) IN (
          SELECT git_url, branch FROM workspace_pr_base_refs
        ))
      AND ${urls ? sql`coalesce(w.git_url, visible.git_url) = ANY(${sql.param(urls)}::text[])` : sql`true`}
    ORDER BY w.worktree_id`;
}

export async function readLegacyWorkspaceStackDirectory(
  scope: WorkspaceReadScope,
  worktreeIds: readonly string[],
  options: WorkspaceDirectoryFilters = {}
) {
  const { rows } = await db.execute(workspaceStackDirectoryQuery(scope, worktreeIds, options));
  return z.array(stackDirectoryRowSchema).parse(rows);
}

const hydratedRowSchema = z.object({
  worktreeId: z.string(),
  rootSessionId: z.string(),
  rootTitle: z.string().nullable(),
  latestOpenSessionId: z.string().nullable(),
  latestOpenCloudAgentSessionId: z.string().nullable(),
  chatCount: z.number(),
  closedChatCount: z.number(),
  chatTabsRevision: z.string(),
  hasOpenRun: z.boolean(),
  observations: z.unknown(),
});

export type WorkspaceHydratedRow = z.infer<typeof hydratedRowSchema>;

// The web and MCP cursor schemas require a 32-hex change token, not a full digest.
const TAB_REVISION_HEX_LENGTH = 32;

function legacyTabRevision(tabState: 'open' | 'closed'): SQL {
  const parts =
    tabState === 'open'
      ? sql`jsonb_build_array(w.worktree_id, w.closed_session_ids, w.tab_order)`
      : sql`jsonb_build_array(w.worktree_id, w.closed_session_ids)`;
  return sql`left(encode(sha384(convert_to(${parts}::text, 'UTF8')), 'hex'), ${TAB_REVISION_HEX_LENGTH})`;
}

function revision(...parts: unknown[]): string {
  return createHash('sha384')
    .update(JSON.stringify(parts))
    .digest('hex')
    .slice(0, TAB_REVISION_HEX_LENGTH);
}

export function workspaceSummaryHydrationQuery(scope: WorkspaceReadScope, worktreeIds: string[]) {
  return sql`WITH scoped_workspaces AS (${scopedDirectory(scope, true)}),
    workspace_open_runs AS (
      SELECT DISTINCT s.cloud_agent_worktree_id AS worktree_id
      FROM cli_sessions_v2 s INNER JOIN cloud_agent_session_runs open_run
        ON open_run.cloud_agent_session_id = s.cloud_agent_session_id
      WHERE s.kilo_user_id = ${scope.userId}
        AND ${scope.organizationId === null ? sql`s.organization_id IS NULL` : sql`s.organization_id = ${scope.organizationId}::uuid`}
        AND s.cloud_agent_worktree_id = ANY(${sql.param(worktreeIds)}::text[])
        AND s.parent_session_id IS NULL AND ${visibleChat}
        AND open_run.status IN (${sql.raw(workspaceStatusInSql(WORKSPACE_OPEN_RUN_STATUSES))})
        AND open_run.queued_at > ${workspaceStaleStatusCutoffIso()}::timestamptz
        AND NOT EXISTS (
          SELECT 1 FROM cloud_agent_session_runs newer
          WHERE newer.cloud_agent_session_id = open_run.cloud_agent_session_id
            AND (newer.queued_at > open_run.queued_at
              OR (newer.queued_at = open_run.queued_at AND newer.message_id > open_run.message_id))
        )
    )
    SELECT w.worktree_id AS "worktreeId", root.session_id AS "rootSessionId", root.title AS "rootTitle",
      latest_open.session_id AS "latestOpenSessionId",
      latest_open.cloud_agent_session_id AS "latestOpenCloudAgentSessionId",
      counts."chatCount", counts."closedChatCount",
      ${legacyTabRevision('open')} AS "chatTabsRevision",
      open_runs.worktree_id IS NOT NULL AS "hasOpenRun",
      pr.pr_observations AS observations
    FROM scoped_workspaces w
    LEFT JOIN workspace_open_runs open_runs ON open_runs.worktree_id = w.worktree_id
    LEFT JOIN LATERAL (${workspacePrQuery(workspacePrObservationsFields)}) pr ON true
    INNER JOIN LATERAL (
      SELECT s.session_id, s.title
      FROM cli_sessions_v2 s
      WHERE ${visibleWorkspaceChat}
      ORDER BY s.created_at, s.session_id LIMIT 1
    ) root ON true
    LEFT JOIN LATERAL (
      SELECT s.session_id, s.cloud_agent_session_id FROM cli_sessions_v2 s
      WHERE ${visibleWorkspaceChat} AND NOT (${chatIsClosed})
      ORDER BY coalesce(s.last_activity_at, s.created_at) DESC, s.session_id DESC LIMIT 1
    ) latest_open ON true
    CROSS JOIN LATERAL (
      SELECT count(*)::int AS "chatCount",
        count(closed.session_id)::int AS "closedChatCount"
      FROM cli_sessions_v2 s
      LEFT JOIN (
        SELECT DISTINCT id AS session_id FROM unnest(w.closed_session_ids) AS id
      ) closed ON closed.session_id = s.session_id
      WHERE ${visibleWorkspaceChat}
    ) counts
    WHERE w.worktree_id = ANY(${sql.param(worktreeIds)}::text[])`;
}

const chatIsClosed = sql`array_position(w.closed_session_ids, s.session_id) IS NOT NULL`;

export async function readLegacyWorkspaceHydration(
  scope: WorkspaceReadScope,
  worktreeIds: string[]
) {
  if (worktreeIds.length === 0) return [];
  const { rows } = await db.execute(workspaceSummaryHydrationQuery(scope, worktreeIds));
  return z.array(hydratedRowSchema).parse(rows);
}

export async function readLegacyWorkspaceChatPage(
  scope: WorkspaceReadScope,
  input: {
    worktreeId: string;
    limit: number;
    cursor?: { createdAt: string; sessionId: string; tabOrderVersion?: string };
    tabState?: 'open' | 'closed';
    sessionId?: string;
    includeSessionId?: string;
  }
): Promise<WorkspaceChatPage> {
  const { cursor, tabState, includeSessionId } = input;
  const tabPosition = (sessionId: SQL) =>
    tabState === 'closed'
      ? sql`coalesce(array_position(w.closed_session_ids, ${sessionId}), 0)`
      : tabState === 'open'
        ? sql`coalesce(array_position(w.tab_order, ${sessionId}), 2147483647)`
        : sql`0`;
  const position = tabPosition(sql`s.session_id`);
  const tabOrderVersion = tabState ? legacyTabRevision(tabState) : sql`NULL::text`;
  const includedChat = (sessionId: SQL) =>
    sql`${chatJson} || jsonb_build_object(
          'tabClosed', ${chatIsClosed},
          'tabPosition', array_position(w.tab_order, ${sessionId}),
          'closedPosition', array_position(w.closed_session_ids, ${sessionId})
        )`;
  const includedSelect =
    includeSessionId === undefined ? sql`NULL::jsonb` : sql`to_jsonb(included.chat)`;
  const includedJoin =
    includeSessionId === undefined
      ? sql``
      : sql`LEFT JOIN LATERAL (
          SELECT ${includedChat(sql`s.session_id`)} AS chat
          FROM cli_sessions_v2 s
          WHERE ${visibleWorkspaceChat}
            AND s.session_id = ${includeSessionId}
          LIMIT 1
        ) included ON true`;
  const { rows } = await db.execute(sql`WITH scoped_workspaces AS (${scopedDirectory(scope, true)})
    SELECT ${tabOrderVersion} AS "tabOrderVersion", to_jsonb(page) AS item,
      ${includedSelect} AS "includedChat"
    FROM scoped_workspaces w
    LEFT JOIN LATERAL (
      SELECT ${includedChat(sql`s.session_id`)} AS chat,
        ${position} AS position, s.created_at, s.session_id,
        to_char(s.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "cursorCreatedAt"
      FROM cli_sessions_v2 s
      WHERE ${visibleWorkspaceChat}
        AND ${tabState === 'closed' ? chatIsClosed : tabState === 'open' ? sql`NOT (${chatIsClosed})` : sql`true`}
        AND ${input.sessionId ? sql`s.session_id = ${input.sessionId}` : sql`true`}
        AND ${cursor ? sql`(${position}, s.created_at, s.session_id) > (${tabPosition(sql`${cursor.sessionId}::text`)}, ${cursor.createdAt}::timestamptz, ${cursor.sessionId})` : sql`true`}
      ORDER BY position, s.created_at, s.session_id LIMIT ${input.limit + 1}
    ) page ON true
    ${includedJoin}
    WHERE w.worktree_id = ${input.worktreeId}
    ORDER BY page.position, page.created_at, page.session_id`);
  const parsedRows = z
    .array(
      z.object({
        tabOrderVersion: z.string().nullable(),
        includedChat: workspaceTabChatSchema.nullable(),
        item: z
          .object({
            chat: workspaceTabChatSchema,
            cursorCreatedAt: z.iso.datetime(),
          })
          .nullable(),
      })
    )
    .parse(rows);
  const version = parsedRows[0]?.tabOrderVersion;
  if (
    tabState &&
    cursor &&
    cursor.tabOrderVersion !== undefined &&
    version &&
    cursor.tabOrderVersion !== version
  ) {
    console.warn({ event: 'workspace_tab_cursor_conflict', tabState });
    throw new TRPCError({
      code: 'CONFLICT',
      message: 'Workspace tabs changed. Start paging again without a cursor.',
    });
  }
  const parsed = parsedRows.flatMap(row => (row.item ? [row.item] : []));
  const hasMore = parsed.length > input.limit;
  const page = hasMore ? parsed.slice(0, input.limit) : parsed;
  const last = page.at(-1);
  return {
    chats: page.map(row => row.chat),
    nextCursor:
      hasMore && last
        ? {
            createdAt: last.cursorCreatedAt,
            sessionId: last.chat.sessionId,
            ...(version ? { tabOrderVersion: version } : {}),
          }
        : null,
    ...(includeSessionId === undefined
      ? {}
      : { includedChat: parsedRows[0]?.includedChat ?? null }),
  };
}

/* ------------------------------------------------------------------- manifest-first read path */

/**
 * The manifest-first half of the workspace read model. A workspace's `session_manifest` is its
 * complete chat membership and Session Sync's summary index carries each chat's title, status and
 * activity. A workspace whose manifest is still empty is read by the legacy SQL above until the
 * backfill reaches it; once a manifest names the chats, this path owns the workspace.
 */

type ManifestChat = WorkspaceChatSummary & {
  createdOnPlatform: string | null;
  rawCreatedAt: string;
  latestRunFailureKind: LatestRunFailureKind | null;
  latestRunTerminalAt: string | null;
  hasOpenRun: boolean;
};

type ManifestWorkspace = {
  row: WorkspaceRegistryRow;
  /** Visible chats, newest activity first. */
  chats: ManifestChat[];
  summariesOk: boolean;
  pr: WorkspacePullRequest | null;
};

/** Request-scoped reuse of the workspace registry and hydrated manifest workspaces. */
export type WorkspaceReadContext = {
  /** Full-scope registry rows; never set from a worktreeIds-filtered read. */
  registry?: WorkspaceRegistryRow[];
  manifestWorkspaces: Map<string, ManifestWorkspace>;
};

export function createWorkspaceReadContext(): WorkspaceReadContext {
  return { manifestWorkspaces: new Map() };
}

function compareCodeUnits(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function hasRecentOpenRun(run: SessionRunOutcome | undefined, now = Date.now()): boolean {
  return (
    run !== undefined &&
    isWorkspaceOpenRunStatus(run.latestRunStatus) &&
    run.queuedAt !== null &&
    isWorkspaceTimestampFresh(run.queuedAt, now)
  );
}

function manifestChatOf(
  sessionId: string,
  manifestCreatedAt: string,
  summary: SessionSummary | undefined,
  run: SessionRunOutcome | undefined
): ManifestChat {
  const openRun = hasRecentOpenRun(run);
  if (summary === undefined) {
    // A pending summary leaves the chat visible: the manifest is the membership authority and a
    // precreated chat may simply not have its summary yet, or the write may retry.
    return {
      sessionId,
      title: null,
      createdAt: manifestCreatedAt,
      updatedAt: manifestCreatedAt,
      lastActivityAt: null,
      cloudAgentSessionId: null,
      sessionStatus: null,
      sessionStatusUpdatedAt: null,
      createdOnPlatform: null,
      rawCreatedAt: manifestCreatedAt,
      latestRunFailureKind: run?.latestRunFailureKind ?? null,
      latestRunTerminalAt: run?.latestRunTerminalAt ?? null,
      hasOpenRun: openRun,
    };
  }
  return {
    sessionId,
    title: summary.title,
    createdAt: new Date(summary.createdAt).toISOString(),
    updatedAt: new Date(summary.updatedAt).toISOString(),
    lastActivityAt:
      summary.lastActivityAt === null ? null : new Date(summary.lastActivityAt).toISOString(),
    cloudAgentSessionId: summary.cloudAgentSessionId,
    sessionStatus: summary.status,
    sessionStatusUpdatedAt:
      summary.statusUpdatedAt === null ? null : new Date(summary.statusUpdatedAt).toISOString(),
    createdOnPlatform: summary.createdOnPlatform,
    rawCreatedAt: new Date(summary.createdAt).toISOString(),
    latestRunFailureKind: run?.latestRunFailureKind ?? null,
    latestRunTerminalAt: run?.latestRunTerminalAt ?? null,
    hasOpenRun: openRun,
  };
}

function manifestActivityTime(chat: Pick<ManifestChat, 'lastActivityAt' | 'createdAt'>): number {
  return new Date(chat.lastActivityAt ?? chat.createdAt).getTime();
}

type LegacyChatRow = WorkspaceChatSummary & { createdOnPlatform: string | null };

type LegacyChatSqlRow = {
  worktreeId?: string;
  sessionId: string;
  title: string | null;
  createdAt: string | Date;
  updatedAt: string | Date;
  lastActivityAt: string | Date | null;
  cloudAgentSessionId: string | null;
  sessionStatus: string | null;
  sessionStatusUpdatedAt: string | Date | null;
  createdOnPlatform: string | null;
};

const legacyChatSelectColumns = sql`s.session_id AS "sessionId", s.title,
  s.created_at AS "createdAt", s.updated_at AS "updatedAt",
  s.last_activity_at AS "lastActivityAt",
  s.cloud_agent_session_id AS "cloudAgentSessionId",
  s.status AS "sessionStatus", s.status_updated_at AS "sessionStatusUpdatedAt",
  s.created_on_platform AS "createdOnPlatform"`;

/** Pre-manifest legacy rows are bounded so a workspace with a long history cannot fan out. */
const LEGACY_EXTRA_CHATS_PER_WORKTREE = 1000;

function toIsoString(value: string | Date): string {
  return new Date(value).toISOString();
}

function legacyChatRowFromSql(row: LegacyChatSqlRow): LegacyChatRow {
  return {
    sessionId: row.sessionId,
    title: row.title,
    createdAt: toIsoString(row.createdAt),
    updatedAt: toIsoString(row.updatedAt),
    lastActivityAt: row.lastActivityAt === null ? null : toIsoString(row.lastActivityAt),
    cloudAgentSessionId: row.cloudAgentSessionId,
    sessionStatus: row.sessionStatus,
    sessionStatusUpdatedAt:
      row.sessionStatusUpdatedAt === null ? null : toIsoString(row.sessionStatusUpdatedAt),
    createdOnPlatform: row.createdOnPlatform,
  };
}

function legacyScopeCondition(scope: WorkspaceReadScope): SQL {
  return scope.organizationId === null
    ? sql`w.organization_id IS NULL`
    : sql`w.organization_id = ${scope.organizationId}::uuid`;
}

function groupLegacyChats(rows: readonly LegacyChatSqlRow[]): Map<string, LegacyChatRow[]> {
  const byWorktree = new Map<string, LegacyChatRow[]>();
  for (const row of rows) {
    if (row.worktreeId === undefined) continue;
    const chats = byWorktree.get(row.worktreeId) ?? [];
    chats.push(legacyChatRowFromSql(row));
    byWorktree.set(row.worktreeId, chats);
  }
  return byWorktree;
}

/**
 * The legacy root rows for exact manifest session ids. Session Sync's summary is authoritative,
 * but an unadopted summary still needs the legacy title, status and platform of these rows.
 */
async function readLegacyWorkspaceChatsBySessionIds(
  scope: WorkspaceReadScope,
  worktreeIds: readonly string[],
  sessionIds: readonly string[]
): Promise<Map<string, LegacyChatRow[]>> {
  if (worktreeIds.length === 0 || sessionIds.length === 0) return new Map();
  const { rows } = await db.execute<LegacyChatSqlRow>(sql`
    SELECT w.worktree_id AS "worktreeId", ${legacyChatSelectColumns}
    FROM ${cloud_agent_worktrees} w
    JOIN cli_sessions_v2 s ON ${visibleWorkspaceChat}
    WHERE w.kilo_user_id = ${scope.userId}
      AND ${legacyScopeCondition(scope)}
      AND w.worktree_id = ANY(${sql.param([...worktreeIds])}::text[])
      AND s.session_id = ANY(${sql.param([...sessionIds])}::text[])
    ORDER BY w.worktree_id, ${chatActivityOrder}
  `);
  return groupLegacyChats(rows);
}

/**
 * The live pre-manifest legacy root rows outside each workspace's manifest, bounded per
 * workspace. A workspace created before the manifest migration can still have chats that exist
 * only in `cli_sessions_v2`; one new manifest entry must not hide them, so the manifest-first
 * readers union both sources.
 */
async function readLegacyWorkspaceChatsOutsideManifest(
  scope: WorkspaceReadScope,
  rows: readonly WorkspaceRegistryRow[]
): Promise<Map<string, LegacyChatRow[]>> {
  if (rows.length === 0) return new Map();
  const worktreeIds = rows.map(row => row.worktreeId);
  const manifestSessionIds = [
    ...new Set(rows.flatMap(row => row.manifest.map(entry => entry.sessionId))),
  ];
  const { rows: sqlRows } = await db.execute<LegacyChatSqlRow>(sql`
    WITH ranked AS (
      SELECT w.worktree_id AS "worktreeId", ${legacyChatSelectColumns},
        row_number() OVER (
          PARTITION BY w.worktree_id ORDER BY ${chatActivityOrder}
        ) AS rn
      FROM ${cloud_agent_worktrees} w
      JOIN cli_sessions_v2 s ON ${visibleWorkspaceChat}
      WHERE w.kilo_user_id = ${scope.userId}
        AND ${legacyScopeCondition(scope)}
        AND w.worktree_id = ANY(${sql.param(worktreeIds)}::text[])
        AND ${
          manifestSessionIds.length === 0
            ? sql`true`
            : sql`NOT (s.session_id = ANY(${sql.param(manifestSessionIds)}::text[]))`
        }
    )
    SELECT * FROM ranked WHERE rn <= ${LEGACY_EXTRA_CHATS_PER_WORKTREE}
    ORDER BY "worktreeId", rn
  `);
  return groupLegacyChats(sqlRows);
}

/**
 * The pre-manifest legacy rows that can still fall on one manifest chat page, bounded to the
 * requested page with the same tab/cursor filter the manifest entries are paged with.
 */
async function readLegacyWorkspaceChatsOutsideManifestPage(
  scope: WorkspaceReadScope,
  row: WorkspaceRegistryRow,
  input: {
    limit: number;
    cursor?: { createdAt: string; sessionId: string; tabOrderVersion?: string };
    tabState?: 'open' | 'closed';
    sessionId?: string;
  }
): Promise<LegacyChatRow[]> {
  const manifestSessionIds = [...new Set(row.manifest.map(entry => entry.sessionId))];
  const tabPosition = (sessionId: SQL) =>
    input.tabState === 'closed'
      ? sql`coalesce(array_position(w.closed_session_ids, ${sessionId}), 0)`
      : input.tabState === 'open'
        ? sql`coalesce(array_position(w.tab_order, ${sessionId}), 2147483647)`
        : sql`0`;
  const position = tabPosition(sql`s.session_id`);
  // Chat cursors carry millisecond timestamps (the wire format), so compare and order on the same
  // precision here. Comparing full-precision timestamps against a truncated cursor would re-match
  // already-seen rows and consume the LIMIT window.
  const createdAtMs = sql`date_trunc('milliseconds', s.created_at)`;
  // PostgreSQL's default collation is not code-unit order, while the JS page comparator is.
  const sessionIdOrder = sql`s.session_id COLLATE "C"`;
  const { rows } = await db.execute<LegacyChatSqlRow>(sql`
    SELECT ${legacyChatSelectColumns}
    FROM ${cloud_agent_worktrees} w
    JOIN cli_sessions_v2 s ON ${visibleWorkspaceChat}
    WHERE w.kilo_user_id = ${scope.userId}
      AND ${legacyScopeCondition(scope)}
      AND w.worktree_id = ${row.worktreeId}
      AND ${
        manifestSessionIds.length === 0
          ? sql`true`
          : sql`NOT (s.session_id = ANY(${sql.param(manifestSessionIds)}::text[]))`
      }
      AND ${input.tabState === 'closed' ? chatIsClosed : input.tabState === 'open' ? sql`NOT (${chatIsClosed})` : sql`true`}
      AND ${input.sessionId ? sql`s.session_id = ${input.sessionId}` : sql`true`}
      AND ${
        input.cursor
          ? sql`(${position}, ${createdAtMs}, ${sessionIdOrder}) > (${tabPosition(sql`${input.cursor.sessionId}::text`)}, date_trunc('milliseconds', ${input.cursor.createdAt}::timestamptz), ${input.cursor.sessionId}::text COLLATE "C")`
          : sql`true`
      }
    ORDER BY ${
      input.tabState === undefined
        ? sql`${createdAtMs}, ${sessionIdOrder}`
        : sql`${position}, ${createdAtMs}, ${sessionIdOrder}`
    }
    LIMIT ${input.limit + 1}
  `);
  return rows.map(legacyChatRowFromSql);
}

/** A legacy root row as a chat, used when Session Sync has no summary for it yet. */
function legacyChatOf(row: LegacyChatRow, run: SessionRunOutcome | undefined): ManifestChat {
  return {
    sessionId: row.sessionId,
    title: row.title,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    lastActivityAt: row.lastActivityAt,
    cloudAgentSessionId: row.cloudAgentSessionId,
    sessionStatus: row.sessionStatus,
    sessionStatusUpdatedAt: row.sessionStatusUpdatedAt,
    createdOnPlatform: row.createdOnPlatform,
    rawCreatedAt: row.createdAt,
    latestRunFailureKind: run?.latestRunFailureKind ?? null,
    latestRunTerminalAt: run?.latestRunTerminalAt ?? null,
    hasOpenRun: hasRecentOpenRun(run),
  };
}

/** A summary-backed chat keeps a runtime id neither source alone carried. */
function chatWithRuntimeId(chat: ManifestChat, cloudAgentSessionId: string | null): ManifestChat {
  return chat.cloudAgentSessionId === null && cloudAgentSessionId !== null
    ? { ...chat, cloudAgentSessionId }
    : chat;
}

/**
 * Prefers Session Sync's effective title when it carries a real title, falling back to the legacy
 * `cli_sessions_v2` row for sessions whose generated title was written before Session Sync
 * received generated titles.
 */
function preferredChatTitle(
  summaryTitle: string | null,
  legacyTitle: string | null
): string | null {
  if (summaryTitle !== null && summaryTitle.trim() !== '' && !isDefaultSessionTitle(summaryTitle)) {
    return summaryTitle;
  }
  if (legacyTitle !== null && legacyTitle.trim() !== '' && !isDefaultSessionTitle(legacyTitle)) {
    return legacyTitle;
  }
  return summaryTitle ?? legacyTitle;
}

/**
 * A summary that Session Sync holds before it adopts the chat reports a null status, title, or
 * platform; the scoped legacy row for the same session still has them. A real value the summary
 * reports always wins, matching the router's `manifestChatStatus`.
 */
function chatWithLegacyFields(chat: ManifestChat, legacy: LegacyChatRow | undefined): ManifestChat {
  if (legacy === undefined) return chat;
  return {
    ...chat,
    title: preferredChatTitle(chat.title, legacy.title),
    sessionStatus: chat.sessionStatus ?? legacy.sessionStatus,
    sessionStatusUpdatedAt: chat.sessionStatusUpdatedAt ?? legacy.sessionStatusUpdatedAt,
    createdOnPlatform: chat.createdOnPlatform ?? legacy.createdOnPlatform,
  };
}

/**
 * One chat a manifest entry names. Membership is the manifest; metadata comes from Session Sync
 * when the summary index knows the chat, otherwise from the scoped legacy row of the same session.
 * The manifest entry's runtime id is kept even when an unadopted summary carries none.
 */
function manifestEntryChat(
  entry: { sessionId: string; cloudAgentSessionId: string | null; createdAt: string },
  summary: SessionSummary | undefined,
  legacy: LegacyChatRow | undefined,
  run: SessionRunOutcome | undefined
): ManifestChat {
  if (summary === undefined) {
    return legacy === undefined
      ? chatWithRuntimeId(
          manifestChatOf(entry.sessionId, entry.createdAt, undefined, run),
          entry.cloudAgentSessionId
        )
      : chatWithRuntimeId(legacyChatOf(legacy, run), entry.cloudAgentSessionId);
  }
  return chatWithLegacyFields(
    chatWithRuntimeId(
      manifestChatOf(entry.sessionId, entry.createdAt, summary, run),
      entry.cloudAgentSessionId
    ),
    legacy
  );
}

function workspacePullRequestPairs(rows: readonly WorkspaceRegistryRow[]) {
  const pairs: { gitUrl: string | null; gitBranch: string | null }[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    if (row.gitUrl === null) continue;
    for (const gitUrl of [row.gitUrl, normalizeGitUrl(row.gitUrl)]) {
      const key = workspacePullRequestKey(gitUrl, row.gitBranch);
      if (seen.has(key)) continue;
      seen.add(key);
      pairs.push({ gitUrl, gitBranch: row.gitBranch });
    }
  }
  return pairs;
}

function workspacePullRequestFor(
  prs: ReadonlyMap<string, WorkspacePullRequest>,
  row: Pick<WorkspaceRegistryRow, 'gitUrl' | 'gitBranch'>
): WorkspacePullRequest | null {
  if (row.gitUrl === null) return null;
  return (
    prs.get(workspacePullRequestKey(row.gitUrl, row.gitBranch)) ??
    prs.get(workspacePullRequestKey(normalizeGitUrl(row.gitUrl), row.gitBranch)) ??
    null
  );
}

/** One extra chat a pre-manifest legacy row adds beyond the manifest membership. */
function legacyEntryChat(
  legacy: LegacyChatRow,
  summary: SessionSummary | undefined,
  run: SessionRunOutcome | undefined
): ManifestChat {
  if (summary === undefined) return legacyChatOf(legacy, run);
  const chat = chatWithRuntimeId(
    manifestChatOf(legacy.sessionId, legacy.createdAt, summary, run),
    legacy.cloudAgentSessionId
  );
  return {
    ...chat,
    title: preferredChatTitle(chat.title, legacy.title),
    createdOnPlatform: chat.createdOnPlatform ?? legacy.createdOnPlatform,
  };
}

async function loadManifestWorkspaces(
  scope: WorkspaceReadScope,
  rows: readonly WorkspaceRegistryRow[],
  preloadedPrs?: ReadonlyMap<string, WorkspacePullRequest>
): Promise<ManifestWorkspace[]> {
  const worktreeIds = rows.map(row => row.worktreeId);
  const manifestSessionIds = [
    ...new Set(rows.flatMap(row => row.manifest.map(entry => entry.sessionId))),
  ];
  const [legacyChatsByRow, legacyFallbackByWorktree, prs] = await Promise.all([
    readLegacyWorkspaceChatsOutsideManifest(scope, rows),
    readLegacyWorkspaceChatsBySessionIds(scope, worktreeIds, manifestSessionIds),
    preloadedPrs === undefined
      ? readWorkspacePullRequests(scopeDb(), scope, workspacePullRequestPairs(rows))
      : Promise.resolve(preloadedPrs),
  ]);
  const legacyByIdByRow = new Map(
    rows.map(
      row =>
        [
          row.worktreeId,
          new Map(
            (legacyFallbackByWorktree.get(row.worktreeId) ?? []).map(
              chat => [chat.sessionId, chat] as const
            )
          ),
        ] as const
    )
  );
  const extraLegacy = [...legacyChatsByRow.values()].flat();
  const sessionIds = [
    ...new Set([...manifestSessionIds, ...extraLegacy.map(chat => chat.sessionId)]),
  ];
  const cloudAgentSessionIds = [
    ...new Set([
      ...rows.flatMap(row => row.manifest.map(entry => entry.cloudAgentSessionId)),
      ...extraLegacy.flatMap(chat =>
        chat.cloudAgentSessionId === null ? [] : [chat.cloudAgentSessionId]
      ),
    ]),
  ];
  const [read, runs] = await Promise.all([
    getHostedSessionSummaries(scope, sessionIds),
    readLatestSessionRuns(scopeDb(), cloudAgentSessionIds),
  ]);
  if (!read.ok) logHostedSummaryFallback('workspaces', scope);
  const summaries = new Map(
    read.ok ? read.value.map(summary => [summary.sessionID, summary] as const) : []
  );

  return rows.map(row => {
    const legacyChats = legacyChatsByRow.get(row.worktreeId) ?? [];
    const legacyById = legacyByIdByRow.get(row.worktreeId) ?? new Map<string, LegacyChatRow>();
    return {
      row,
      chats: [
        ...row.manifest.map(entry =>
          manifestEntryChat(
            entry,
            summaries.get(entry.sessionId),
            legacyById.get(entry.sessionId),
            runs.get(entry.cloudAgentSessionId)
          )
        ),
        ...legacyChats.map(chat =>
          legacyEntryChat(
            chat,
            summaries.get(chat.sessionId),
            chat.cloudAgentSessionId === null ? undefined : runs.get(chat.cloudAgentSessionId)
          )
        ),
      ].sort(
        (left, right) =>
          manifestActivityTime(right) - manifestActivityTime(left) ||
          right.sessionId.localeCompare(left.sessionId)
      ),
      summariesOk: read.ok,
      pr: workspacePullRequestFor(prs, row),
    };
  });
}

function scopeDb(): Parameters<typeof readWorkspaceRegistryRows>[0] {
  return db;
}

export async function readWorkspaceRegistry(
  scope: WorkspaceReadScope,
  context: WorkspaceReadContext = createWorkspaceReadContext(),
  worktreeIds?: readonly string[]
): Promise<WorkspaceRegistryRow[]> {
  return resolveRegistry(scope, context, worktreeIds);
}

export async function readRegistryStackRows(
  scope: WorkspaceReadScope,
  rows: readonly WorkspaceRegistryRow[]
): Promise<WorkspaceStackDirectoryRow[]> {
  if (rows.length === 0) return [];
  const prs = await readWorkspacePullRequests(scopeDb(), scope, workspacePullRequestPairs(rows));
  return rows.map(row => ({
    worktreeId: row.worktreeId,
    parentWorktreeId: row.parentWorktreeId,
    branch: row.gitBranch,
    baseBranch: row.baseBranch,
    gitUrl: row.gitUrl,
    pr: manifestPrOf(workspacePullRequestFor(prs, row)),
  }));
}

async function resolveRegistry(
  scope: WorkspaceReadScope,
  context: WorkspaceReadContext,
  worktreeIds?: readonly string[]
): Promise<WorkspaceRegistryRow[]> {
  if (worktreeIds !== undefined) {
    if (worktreeIds.length === 0) return [];
    if (context.registry !== undefined) {
      const selected = new Set(worktreeIds);
      return context.registry.filter(row => selected.has(row.worktreeId));
    }
    // A filtered read is not the full scope registry, so it is never stored on the context.
    return readWorkspaceRegistryRows(scopeDb(), scope, worktreeIds);
  }
  if (context.registry !== undefined) return context.registry;
  const registry = await readWorkspaceRegistryRows(scopeDb(), scope);
  context.registry = registry;
  return registry;
}

async function resolveManifestWorkspaces(
  scope: WorkspaceReadScope,
  context: WorkspaceReadContext,
  rows: readonly WorkspaceRegistryRow[],
  preloadedPrs?: ReadonlyMap<string, WorkspacePullRequest>
): Promise<ManifestWorkspace[]> {
  const missing = rows.filter(row => !context.manifestWorkspaces.has(row.worktreeId));
  if (missing.length > 0) {
    const loaded = await loadManifestWorkspaces(scope, missing, preloadedPrs);
    for (const item of loaded) context.manifestWorkspaces.set(item.row.worktreeId, item);
  }
  return rows.flatMap(row => {
    const item = context.manifestWorkspaces.get(row.worktreeId);
    return item === undefined ? [] : [item];
  });
}

function chatMatchesPlatform(chat: ManifestChat, platforms: readonly string[]): boolean {
  const platform = chat.createdOnPlatform;
  if (platform === null) return false;
  const concrete = platforms.filter(value => value !== 'other');
  return (
    concrete.includes(platform) ||
    (platforms.includes('other') && !(KNOWN_PLATFORMS as readonly string[]).includes(platform))
  );
}

function filterManifestChats(
  chats: readonly ManifestChat[],
  createdOnPlatform: string | string[] | undefined,
  summariesOk: boolean
): ManifestChat[] {
  // A failed summary read says nothing about a chat's platform, so the filter is not applied.
  if (createdOnPlatform === undefined || !summariesOk) return [...chats];
  const platforms = Array.isArray(createdOnPlatform) ? createdOnPlatform : [createdOnPlatform];
  return chats.filter(chat => chatMatchesPlatform(chat, platforms));
}

function manifestActiveChats(chats: readonly ManifestChat[], now: number): ManifestChat[] {
  return chats.filter(chat =>
    isActiveWorkspaceSessionStatus(
      chat.sessionStatus,
      chat.sessionStatusUpdatedAt,
      chat.updatedAt,
      now
    )
  );
}

function toManifestWireChat(chat: ManifestChat): WorkspaceChatSummary {
  return {
    sessionId: chat.sessionId,
    title: chat.title,
    createdAt: chat.createdAt,
    updatedAt: chat.updatedAt,
    lastActivityAt: chat.lastActivityAt,
    cloudAgentSessionId: chat.cloudAgentSessionId,
    sessionStatus: chat.sessionStatus,
    sessionStatusUpdatedAt: chat.sessionStatusUpdatedAt,
  };
}

function toManifestActivity(chat: ManifestChat) {
  return {
    ...toManifestWireChat(chat),
    latestRunFailureKind: chat.latestRunFailureKind,
    latestRunTerminalAt: chat.latestRunTerminalAt,
  };
}

function manifestSearchMatches(
  row: WorkspaceRegistryRow,
  chats: readonly ManifestChat[],
  pr: WorkspacePullRequest | null,
  needle: string
): boolean {
  if (needle.length === 0) return true;
  const branch = (row.gitBranch ?? '').toLowerCase();
  const haystacks = [row.name, row.gitUrl, row.worktreeId, pr?.prTitle ?? null];
  return (
    haystacks.some(value => value !== null && value.toLowerCase().includes(needle)) ||
    branch.includes(needle) ||
    branch.includes(encodePercentEncodedSegments(needle).toLowerCase()) ||
    (pr?.prNumber !== null && pr?.prNumber !== undefined && String(pr.prNumber) === needle) ||
    chats.some(chat => chat.title !== null && chat.title.toLowerCase().includes(needle))
  );
}

function manifestDirectoryRow(
  workspace: ManifestWorkspace,
  needle: string,
  options: WorkspaceDirectoryFilters,
  visibleWorktreeIds: ReadonlySet<string>
): WorkspaceDirectoryRow | null {
  const chats = filterManifestChats(
    workspace.chats,
    options.createdOnPlatform,
    workspace.summariesOk
  );
  const latest = chats[0];
  if (latest === undefined) return null;
  const { row, pr } = workspace;
  return {
    worktreeId: row.worktreeId,
    name: row.name,
    gitUrl: row.gitUrl,
    branch: row.gitBranch,
    folderId: row.folderId,
    sidebarPosition: row.sidebarPosition,
    parentWorktreeId:
      row.parentWorktreeId !== null && visibleWorktreeIds.has(row.parentWorktreeId)
        ? row.parentWorktreeId
        : null,
    baseBranch: row.baseBranch,
    baseSha: row.baseSha,
    createdAt: row.createdAt,
    lastActivityAt: new Date(
      Math.max(
        new Date(row.lastActivityAt ?? row.createdAt).getTime(),
        manifestActivityTime(latest),
        new Date(row.createdAt).getTime()
      )
    ).toISOString(),
    latest: toManifestActivity(latest),
    active: manifestActiveChats(chats, Date.now()).map(toManifestActivity),
    pr: manifestPrOf(pr),
    searchMatch: manifestSearchMatches(row, chats, pr, needle),
  };
}

function manifestPrOf(pr: WorkspacePullRequest | null) {
  if (pr === null) return null;
  return {
    pr_url: pr.prUrl,
    pr_number: pr.prNumber,
    pr_state: pr.prState,
    pr_title: pr.prTitle,
    pr_head_sha: pr.prHeadSha,
    pr_last_synced_at: pr.prLastSyncedAt,
    pr_review_decision: pr.prReviewDecision,
    review_decision_pending: pr.reviewDecisionPending,
    pr_base_ref: pr.prBaseRef,
    stack_number: pr.stackNumber,
    stack_position: pr.stackPosition,
    stack_size: pr.stackSize,
  };
}

function registryGitUrlMatches(
  row: Pick<WorkspaceRegistryRow, 'gitUrl'>,
  options: WorkspaceDirectoryFilters
): boolean {
  if (options.gitUrl === undefined) return true;
  const urls = (Array.isArray(options.gitUrl) ? options.gitUrl : [options.gitUrl]).map(
    normalizeGitUrl
  );
  return row.gitUrl !== null && urls.includes(normalizeGitUrl(row.gitUrl));
}

function manifestGitUrlMatches(
  workspace: ManifestWorkspace,
  options: WorkspaceDirectoryFilters
): boolean {
  return registryGitUrlMatches(workspace.row, options);
}

function manifestRegistryFamily(
  rows: readonly WorkspaceRegistryRow[],
  seeds: readonly string[]
): Set<string> {
  const byId = new Map(rows.map(row => [row.worktreeId, row]));
  const children = new Map<string, string[]>();
  for (const row of rows) {
    if (row.parentWorktreeId === null) continue;
    const list = children.get(row.parentWorktreeId) ?? [];
    list.push(row.worktreeId);
    children.set(row.parentWorktreeId, list);
  }
  const family = new Set<string>();
  const pending = seeds.filter(id => byId.has(id));
  while (pending.length > 0) {
    const id = pending.pop();
    if (id === undefined || family.has(id)) continue;
    family.add(id);
    const row = byId.get(id);
    if (row?.parentWorktreeId) pending.push(row.parentWorktreeId);
  }
  let frontier = [...family];
  for (let depth = 0; depth < MAX_STACK_ANCESTRY && frontier.length > 0; depth += 1) {
    const next: string[] = [];
    for (const id of frontier) {
      for (const child of children.get(id) ?? []) {
        if (family.has(child)) continue;
        family.add(child);
        next.push(child);
      }
    }
    frontier = next;
  }
  return family;
}

function manifestStackRepositoryUrls(
  rows: readonly WorkspaceRegistryRow[],
  family: ReadonlySet<string>
): Set<string> {
  return new Set(
    rows.flatMap(row =>
      family.has(row.worktreeId) && row.gitUrl ? [normalizeGitUrl(row.gitUrl)] : []
    )
  );
}

function manifestStackPullRequestRows(
  rows: readonly WorkspaceRegistryRow[],
  family: ReadonlySet<string>,
  repositoryUrls: ReadonlySet<string>
): WorkspaceRegistryRow[] {
  return rows.filter(
    row =>
      family.has(row.worktreeId) ||
      (row.gitUrl !== null && repositoryUrls.has(normalizeGitUrl(row.gitUrl)))
  );
}

function manifestStackDirectoryRows(
  rows: readonly WorkspaceRegistryRow[],
  family: ReadonlySet<string>,
  repositoryUrls: ReadonlySet<string>,
  prs: ReadonlyMap<string, WorkspacePullRequest>
): WorkspaceRegistryRow[] {
  const familyRows = rows.filter(row => family.has(row.worktreeId));
  const baseRefs = new Set<string>();
  const pullRequestBranches = new Set<string>();
  for (const row of rows) {
    if (!row.gitUrl || !row.gitBranch) continue;
    const normalized = normalizeGitUrl(row.gitUrl);
    if (!repositoryUrls.has(normalized)) continue;
    const pr = workspacePullRequestFor(prs, row);
    if (pr === null) continue;
    // A PR head branch is inferred into the stack even without a durable parent, matching the
    // legacy directory's `workspace_inferred_branches` so shared `stack_number` layers and
    // children whose PR base is a workspace branch are not dropped.
    pullRequestBranches.add(`${normalized}\u0000${row.gitBranch}`);
    if (pr.prBaseRef) baseRefs.add(`${normalized}\u0000${pr.prBaseRef}`);
  }
  const familyParents = new Set(
    familyRows.flatMap(row => (row.parentWorktreeId ? [row.parentWorktreeId] : []))
  );
  return rows.filter(row => {
    if (family.has(row.worktreeId)) return true;
    if (!row.gitUrl) return false;
    const normalized = normalizeGitUrl(row.gitUrl);
    if (!repositoryUrls.has(normalized)) return false;
    if (row.parentWorktreeId !== null || familyParents.has(row.worktreeId)) return true;
    if (row.gitBranch === null) return false;
    const branchKey = `${normalized}\u0000${row.gitBranch}`;
    return baseRefs.has(branchKey) || pullRequestBranches.has(branchKey);
  });
}

async function manifestDirectory(
  scope: WorkspaceReadScope,
  options: WorkspaceDirectoryFilters & { directoryIds?: readonly string[]; search?: string },
  context: WorkspaceReadContext,
  worktreeIds?: readonly string[]
): Promise<WorkspaceDirectoryRow[]> {
  const registry = await resolveRegistry(scope, context);
  const selected = options.directoryIds === undefined ? null : new Set(options.directoryIds);
  const windowed = worktreeIds === undefined ? null : new Set(worktreeIds);
  // A detail read names its workspaces: hydrate only those, not every manifest workspace the
  // account owns. The full registry still decides parent visibility and stack membership.
  // Repository filtering happens before hydration so non-matching manifest workspaces never
  // reach Session Sync or the legacy chat fallback.
  const manifestRows = registry.filter(
    row =>
      row.manifest.length > 0 &&
      (selected === null || selected.has(row.worktreeId)) &&
      (windowed === null || windowed.has(row.worktreeId)) &&
      registryGitUrlMatches(row, options)
  );
  if (manifestRows.length === 0) return [];
  const visibleWorktreeIds = new Set(registry.map(row => row.worktreeId));
  const loaded = await resolveManifestWorkspaces(scope, context, manifestRows);
  const needle = options.search ?? '';
  return loaded.flatMap(item => {
    if (!manifestGitUrlMatches(item, options)) return [];
    const row = manifestDirectoryRow(item, needle, options, visibleWorktreeIds);
    return row === null ? [] : [row];
  });
}

async function manifestStackDirectory(
  scope: WorkspaceReadScope,
  worktreeIds: readonly string[],
  options: WorkspaceDirectoryFilters,
  context: WorkspaceReadContext
): Promise<WorkspaceStackDirectoryRow[]> {
  const registry = await resolveRegistry(scope, context);
  const manifestRows = registry.filter(row => row.manifest.length > 0);
  if (manifestRows.length === 0) return [];
  // Stack membership is decided from the registry and the repository's pull requests, before any
  // workspace is hydrated. Only manifest rows that can appear in this stack are hydrated.
  const family = manifestRegistryFamily(registry, worktreeIds);
  const repositoryUrls = manifestStackRepositoryUrls(registry, family);
  const pullRequestRows = manifestStackPullRequestRows(registry, family, repositoryUrls);
  const prs = await readWorkspacePullRequests(
    scopeDb(),
    scope,
    workspacePullRequestPairs(pullRequestRows)
  );
  const included = new Set(
    manifestStackDirectoryRows(registry, family, repositoryUrls, prs).map(row => row.worktreeId)
  );
  const urls =
    options.gitUrl === undefined
      ? null
      : (Array.isArray(options.gitUrl) ? options.gitUrl : [options.gitUrl]).map(normalizeGitUrl);
  const candidates = manifestRows.filter(
    row =>
      included.has(row.worktreeId) &&
      (urls === null || (row.gitUrl !== null && urls.includes(normalizeGitUrl(row.gitUrl))))
  );
  if (candidates.length === 0) return [];
  const loaded = await resolveManifestWorkspaces(scope, context, candidates, prs);
  return loaded.flatMap(item => {
    if (!included.has(item.row.worktreeId)) return [];
    if (!manifestGitUrlMatches(item, options)) return [];
    const chats = filterManifestChats(item.chats, options.createdOnPlatform, item.summariesOk);
    if (chats.length === 0) return [];
    return [
      {
        worktreeId: item.row.worktreeId,
        parentWorktreeId: item.row.parentWorktreeId,
        branch: item.row.gitBranch,
        baseBranch: item.row.baseBranch,
        gitUrl: item.row.gitUrl,
        pr: manifestPrOf(item.pr),
      },
    ];
  });
}

async function manifestHydration(
  scope: WorkspaceReadScope,
  worktreeIds: string[],
  registry: readonly WorkspaceRegistryRow[],
  context: WorkspaceReadContext
): Promise<WorkspaceHydratedRow[]> {
  if (worktreeIds.length === 0) return [];
  const manifestRows = registry.filter(row => row.manifest.length > 0);
  if (manifestRows.length === 0) return [];
  const loaded = await resolveManifestWorkspaces(scope, context, manifestRows);
  return loaded.flatMap(item => {
    const { row, chats } = item;
    if (chats.length === 0) return [];
    const closed = new Set(row.closedSessionIds);
    const root = [...chats].sort(
      (left, right) =>
        Date.parse(left.createdAt) - Date.parse(right.createdAt) ||
        left.sessionId.localeCompare(right.sessionId)
    )[0] as ManifestChat;
    const latestOpen = chats.find(chat => !closed.has(chat.sessionId)) ?? null;
    return [
      {
        worktreeId: row.worktreeId,
        rootSessionId: root.sessionId,
        rootTitle: root.title,
        latestOpenSessionId: latestOpen?.sessionId ?? null,
        latestOpenCloudAgentSessionId: latestOpen?.cloudAgentSessionId ?? null,
        chatCount: chats.length,
        closedChatCount: chats.filter(chat => closed.has(chat.sessionId)).length,
        chatTabsRevision: revision(row.worktreeId, row.closedSessionIds, row.tabOrder),
        hasOpenRun: chats.some(chat => chat.hasOpenRun),
        observations: item.pr?.prObservations ?? null,
      },
    ];
  });
}

export async function readManifestWorkspaceDirectory(
  scope: WorkspaceReadScope,
  options: WorkspaceDirectoryFilters & { directoryIds?: readonly string[]; search?: string } = {},
  context: WorkspaceReadContext = createWorkspaceReadContext(),
  worktreeIds?: readonly string[]
): Promise<WorkspaceDirectoryRow[]> {
  if (worktreeIds !== undefined && worktreeIds.length === 0) return [];
  return manifestDirectory(scope, options, context, worktreeIds);
}

export async function readWorkspaceDirectory(
  scope: WorkspaceReadScope,
  options: WorkspaceDirectoryFilters & { directoryIds?: readonly string[]; search?: string } = {},
  context: WorkspaceReadContext = createWorkspaceReadContext()
): Promise<WorkspaceDirectoryRow[]> {
  const registry = await resolveRegistry(scope, context);
  const legacyIds = registry.filter(row => row.manifest.length === 0).map(row => row.worktreeId);
  const legacyIdSet = new Set(legacyIds);
  const legacyRows =
    legacyIds.length === 0
      ? []
      : await readLegacyWorkspaceDirectory(scope, {
          ...options,
          directoryIds: legacyIds,
        });
  // The legacy family query can include a manifest workspace linked to a legacy seed; manifest
  // workspaces are owned by the manifest path and must not leak back through the legacy rows.
  const legacy = legacyRows.filter(row => legacyIdSet.has(row.worktreeId));
  const manifest = await manifestDirectory(scope, options, context);
  const byId = new Map(legacy.map(row => [row.worktreeId, row]));
  for (const row of manifest) byId.set(row.worktreeId, row);
  return [...byId.values()].sort((left, right) => left.worktreeId.localeCompare(right.worktreeId));
}

export async function readWorkspaceStackDirectory(
  scope: WorkspaceReadScope,
  worktreeIds: readonly string[],
  options: WorkspaceDirectoryFilters = {},
  context: WorkspaceReadContext = createWorkspaceReadContext()
): Promise<WorkspaceStackDirectoryRow[]> {
  if (worktreeIds.length === 0) return [];
  const registry = await resolveRegistry(scope, context);
  const legacyIds = registry.filter(row => row.manifest.length === 0).map(row => row.worktreeId);
  const legacyIdSet = new Set(legacyIds);
  const legacyRows =
    legacyIds.length === 0
      ? []
      : await readLegacyWorkspaceStackDirectory(scope, worktreeIds, options);
  const legacy = legacyRows.filter(row => legacyIdSet.has(row.worktreeId));
  const manifest = await manifestStackDirectory(scope, worktreeIds, options, context);
  const byId = new Map(legacy.map(row => [row.worktreeId, row]));
  for (const row of manifest) byId.set(row.worktreeId, row);
  return [...byId.values()].sort((left, right) => left.worktreeId.localeCompare(right.worktreeId));
}

export async function hydrateWorkspaceSummaries(
  scope: WorkspaceReadScope,
  worktreeIds: string[],
  context: WorkspaceReadContext = createWorkspaceReadContext()
): Promise<WorkspaceHydratedRow[]> {
  if (worktreeIds.length === 0) return [];
  const registry = await resolveRegistry(scope, context, worktreeIds);
  const legacyIds = registry.filter(row => row.manifest.length === 0).map(row => row.worktreeId);
  const legacy = legacyIds.length === 0 ? [] : await readLegacyWorkspaceHydration(scope, legacyIds);
  const manifest = await manifestHydration(scope, worktreeIds, registry, context);
  const byId = new Map(legacy.map(row => [row.worktreeId, row]));
  for (const row of manifest) byId.set(row.worktreeId, row);
  return [...byId.values()];
}

export async function readWorkspaceChatPage(
  ...args: Parameters<typeof readLegacyWorkspaceChatPage>
) {
  const [scope, input] = args;
  const registry = await readWorkspaceRegistryRows(scopeDb(), scope, [input.worktreeId]);
  const row = registry[0];
  if (row === undefined || row.manifest.length === 0) {
    return readLegacyWorkspaceChatPage(scope, input);
  }
  return manifestChatPage(scope, row, input);
}

/**
 * The manifest chat page. The page is sliced from the manifest entries before any summary read, so
 * a later page reads only its own chats instead of hydrating every tab on every page.
 */
async function manifestChatPage(
  scope: WorkspaceReadScope,
  row: WorkspaceRegistryRow,
  input: {
    worktreeId: string;
    limit: number;
    cursor?: { createdAt: string; sessionId: string; tabOrderVersion?: string };
    tabState?: 'open' | 'closed';
    sessionId?: string;
    includeSessionId?: string;
  }
): Promise<WorkspaceChatPage> {
  const closedSessionIds = row.closedSessionIds;
  const tabOrder = row.tabOrder;
  const closedPositions = new Map<string, number>();
  for (let index = 0; index < closedSessionIds.length; index += 1) {
    const sessionId = closedSessionIds[index];
    if (sessionId !== undefined && !closedPositions.has(sessionId)) {
      closedPositions.set(sessionId, index);
    }
  }
  const tabPositions = new Map<string, number>();
  for (let index = 0; index < tabOrder.length; index += 1) {
    const sessionId = tabOrder[index];
    if (sessionId !== undefined && !tabPositions.has(sessionId)) {
      tabPositions.set(sessionId, index);
    }
  }
  const positionOf = (sessionId: string): number => {
    if (input.tabState === 'open') return tabPositions.get(sessionId) ?? 2_147_483_647;
    // Missing closed tabs must sort before the first closed tab, matching SQL's 0-based sentinel
    // that is smaller than Postgres' 1-based array_position values.
    if (input.tabState === 'closed') return closedPositions.get(sessionId) ?? -1;
    return 0;
  };
  const tabOrderVersion =
    input.tabState === 'closed'
      ? revision(row.worktreeId, closedSessionIds)
      : input.tabState === 'open'
        ? revision(row.worktreeId, closedSessionIds, tabOrder)
        : null;
  if (
    input.tabState !== undefined &&
    input.cursor?.tabOrderVersion !== undefined &&
    tabOrderVersion !== null &&
    input.cursor.tabOrderVersion !== tabOrderVersion
  ) {
    console.warn({ event: 'workspace_tab_cursor_conflict', tabState: input.tabState });
    throw new TRPCError({
      code: 'CONFLICT',
      message: 'Workspace tabs changed. Start paging again without a cursor.',
    });
  }

  // A partially backfilled workspace keeps its pre-manifest chats, which exist only in the legacy
  // rows, in the same page order as its manifest chats. Membership still comes from the manifest;
  // the legacy row of a manifest chat only supplies metadata Session Sync has not adopted yet.
  const legacyExtras = await readLegacyWorkspaceChatsOutsideManifestPage(scope, row, {
    limit: input.limit,
    cursor: input.cursor,
    tabState: input.tabState,
    sessionId: input.sessionId,
  });

  type PageEntry = {
    sessionId: string;
    cloudAgentSessionId: string | null;
    createdAt: string;
    isManifest: boolean;
    legacy?: LegacyChatRow;
    position: number;
    createdMs: number;
  };
  const entries: PageEntry[] = [
    ...row.manifest.map(entry => ({
      sessionId: entry.sessionId,
      cloudAgentSessionId: entry.cloudAgentSessionId,
      createdAt: entry.createdAt,
      isManifest: true,
      position: positionOf(entry.sessionId),
      createdMs: Date.parse(entry.createdAt),
    })),
    ...legacyExtras.map(chat => ({
      sessionId: chat.sessionId,
      cloudAgentSessionId: chat.cloudAgentSessionId,
      createdAt: chat.createdAt,
      isManifest: false,
      legacy: chat,
      position: positionOf(chat.sessionId),
      createdMs: Date.parse(chat.createdAt),
    })),
  ];
  const cursorTuple: [number, number, string] | null = input.cursor
    ? [
        positionOf(input.cursor.sessionId),
        Date.parse(input.cursor.createdAt),
        input.cursor.sessionId,
      ]
    : null;
  const isAfterCursor = (entry: PageEntry): boolean => {
    if (cursorTuple === null) return true;
    if (entry.position !== cursorTuple[0]) return entry.position > cursorTuple[0];
    if (entry.createdMs !== cursorTuple[1]) return entry.createdMs > cursorTuple[1];
    return compareCodeUnits(entry.sessionId, cursorTuple[2]) > 0;
  };
  const filtered = entries
    .filter(entry => {
      const closed = closedPositions.has(entry.sessionId);
      if (input.tabState === 'closed' && !closed) return false;
      if (input.tabState === 'open' && closed) return false;
      if (input.sessionId !== undefined && entry.sessionId !== input.sessionId) return false;
      return isAfterCursor(entry);
    })
    .sort(
      (left, right) =>
        left.position - right.position ||
        left.createdMs - right.createdMs ||
        compareCodeUnits(left.sessionId, right.sessionId)
    );

  const hasMore = filtered.length > input.limit;
  const page = hasMore ? filtered.slice(0, input.limit) : filtered;
  const pageManifestSessionIds = page.flatMap(entry => (entry.isManifest ? [entry.sessionId] : []));
  const includedSessionId = input.includeSessionId;
  const includedManifestEntry =
    includedSessionId === undefined
      ? undefined
      : row.manifest.find(entry => entry.sessionId === includedSessionId);
  const summarySessionIds = [
    ...new Set([
      ...page.map(entry => entry.sessionId),
      ...(includedSessionId === undefined ? [] : [includedSessionId]),
    ]),
  ];
  const pageRunCloudAgentSessionIds = page.flatMap(entry =>
    entry.cloudAgentSessionId === null ? [] : [entry.cloudAgentSessionId]
  );
  const runCloudAgentSessionIds = [
    ...new Set([
      ...pageRunCloudAgentSessionIds,
      ...(includedManifestEntry?.cloudAgentSessionId == null
        ? []
        : [includedManifestEntry.cloudAgentSessionId]),
    ]),
  ];
  const legacyManifestSessionIds = [
    ...new Set([
      ...pageManifestSessionIds,
      ...(includedSessionId === undefined ? [] : [includedSessionId]),
    ]),
  ];
  const [read, runs, pageLegacyByWorktree] = await Promise.all([
    getHostedSessionSummaries(scope, summarySessionIds),
    readLatestSessionRuns(scopeDb(), runCloudAgentSessionIds),
    readLegacyWorkspaceChatsBySessionIds(scope, [row.worktreeId], legacyManifestSessionIds),
  ]);
  if (!read.ok) logHostedSummaryFallback('worktree_details', scope);
  const summaries = new Map(read.ok ? read.value.map(summary => [summary.sessionID, summary]) : []);
  const legacyById = new Map(
    (pageLegacyByWorktree.get(row.worktreeId) ?? []).map(chat => [chat.sessionId, chat] as const)
  );
  const includedLegacy =
    includedSessionId === undefined || includedManifestEntry !== undefined
      ? undefined
      : legacyById.get(includedSessionId);
  if (
    includedLegacy !== undefined &&
    includedLegacy.cloudAgentSessionId !== null &&
    !runs.has(includedLegacy.cloudAgentSessionId)
  ) {
    const extraRuns = await readLatestSessionRuns(scopeDb(), [includedLegacy.cloudAgentSessionId]);
    for (const [cloudAgentSessionId, outcome] of extraRuns) {
      runs.set(cloudAgentSessionId, outcome);
    }
  }
  const chats = page.flatMap(entry => {
    const summary = summaries.get(entry.sessionId);
    const run =
      entry.cloudAgentSessionId === null ? undefined : runs.get(entry.cloudAgentSessionId);
    if (entry.isManifest) {
      return [
        manifestEntryChat(
          {
            sessionId: entry.sessionId,
            cloudAgentSessionId: entry.cloudAgentSessionId,
            createdAt: entry.createdAt,
          },
          summary,
          legacyById.get(entry.sessionId),
          run
        ),
      ];
    }
    const legacy = entry.legacy;
    return legacy === undefined ? [] : [legacyEntryChat(legacy, summary, run)];
  });

  const wireTabChat = (chat: ManifestChat) => {
    const tabIndex = tabPositions.get(chat.sessionId);
    const closedIndex = closedPositions.get(chat.sessionId);
    return {
      ...toManifestWireChat(chat),
      tabClosed: closedIndex !== undefined,
      tabPosition: tabIndex ?? null,
      closedPosition: closedIndex ?? null,
    };
  };
  const last = page.at(-1);
  const result: WorkspaceChatPage = {
    chats: chats.map(wireTabChat),
    nextCursor:
      hasMore && last !== undefined
        ? {
            createdAt: last.createdAt,
            sessionId: last.sessionId,
            ...(tabOrderVersion === null ? {} : { tabOrderVersion }),
          }
        : null,
  };
  if (includedSessionId === undefined) return result;
  let included: ManifestChat | undefined;
  if (includedManifestEntry !== undefined) {
    const run =
      includedManifestEntry.cloudAgentSessionId === null
        ? undefined
        : runs.get(includedManifestEntry.cloudAgentSessionId);
    included = manifestEntryChat(
      {
        sessionId: includedManifestEntry.sessionId,
        cloudAgentSessionId: includedManifestEntry.cloudAgentSessionId,
        createdAt: includedManifestEntry.createdAt,
      },
      summaries.get(includedManifestEntry.sessionId),
      legacyById.get(includedManifestEntry.sessionId),
      run
    );
  } else if (includedLegacy !== undefined) {
    const run =
      includedLegacy.cloudAgentSessionId === null
        ? undefined
        : runs.get(includedLegacy.cloudAgentSessionId);
    included = legacyEntryChat(includedLegacy, summaries.get(includedLegacy.sessionId), run);
  }
  result.includedChat = included === undefined ? null : wireTabChat(included);
  return result;
}
