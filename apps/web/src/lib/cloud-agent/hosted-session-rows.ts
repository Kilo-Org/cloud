import 'server-only';
import {
  shared_cloud_agent_sessions,
  type CliSessionV2,
  type CloudAgentSessionRunStatus,
} from '@kilocode/db/schema';
import { isNull } from 'drizzle-orm';
import type { WorkerDb } from '@kilocode/db/client';
import type { SessionSummary } from '@kilocode/worker-utils/session-sync-internal-contract';
import { CLI_SESSION_VERSION_BY_RUNTIME_HARNESS } from '@kilocode/session-ingest-contracts';
import {
  getHostedSessionSummaries,
  listHostedSessionSummaries,
  lookupHostedSessionSummary,
} from './session-sync-summaries';
import {
  findManifestWorkspaceForCloudAgentSession,
  findManifestWorkspaceForSession,
  readLatestSessionRuns,
  readWorkspacePullRequests,
  readWorkspaceRegistryRows,
  workspacePullRequestKey,
  type SessionRunOutcome,
  type WorkspacePullRequest,
  type WorkspaceScope,
} from './worktree-session-manifest';
import { and, eq } from 'drizzle-orm';

/**
 * The single-session and message-list views of a hosted Cloud Agent session. The workspace sidebar
 * itself is the upstream read model (`workspace-read-model-queries.ts`); this module only serves
 * the list/search merge, session detail and the active tray.
 */

type Database = Pick<WorkerDb, 'select' | 'selectDistinctOn'>;

export type HostedSessionCandidate = {
  summary: SessionSummary;
  worktreeId: string | null;
  gitUrl: string | null;
  gitBranch: string | null;
  run: SessionRunOutcome | undefined;
  pr: WorkspacePullRequest | null;
};

export type HostedSessionCandidatesQuery = WorkspaceScope & {
  search?: string;
  activeOrRecentSince?: number;
  limit: number;
};

/** Hosted sessions whose workspace fields, branch or pull request match the needle. */
async function readWorktreeSessionIdsMatching(
  database: Database,
  scope: WorkspaceScope,
  needle: string
): Promise<string[]> {
  const rows = await readWorkspaceRegistryRows(database, scope);
  const prs = await readWorkspacePullRequests(
    database,
    scope,
    rows.map(row => ({ gitUrl: row.gitUrl, gitBranch: row.gitBranch }))
  );
  return rows.flatMap(row => {
    const pr = prs.get(workspacePullRequestKey(row.gitUrl, row.gitBranch));
    const haystacks = [row.name, row.gitBranch, row.gitUrl, row.worktreeId, pr?.prTitle ?? null];
    const matches =
      haystacks.some(value => value !== null && value.toLowerCase().includes(needle)) ||
      (pr?.prNumber !== null && pr?.prNumber !== undefined && String(pr.prNumber) === needle);
    return matches ? row.manifest.map(entry => entry.sessionId) : [];
  });
}

/**
 * The hosted sessions the message list may add to its local rows. When Session Sync answers, it is
 * authoritative for hosted sessions; the union adds a workspace found by its own fields even when
 * the chat title does not match.
 */
export async function readHostedSessionCandidates(
  database: Database,
  query: HostedSessionCandidatesQuery
): Promise<{ ok: boolean; candidates: HostedSessionCandidate[] }> {
  const read = await listHostedSessionSummaries({
    userId: query.userId,
    organizationId: query.organizationId,
    cloudAgentOnly: true,
    limit: query.limit,
    ...(query.search === undefined ? {} : { search: query.search }),
    ...(query.activeOrRecentSince === undefined
      ? {}
      : { activeOrRecentSince: query.activeOrRecentSince }),
  });
  if (!read.ok) return { ok: false, candidates: [] };

  const summaries = [...read.value];
  if (query.search !== undefined) {
    const known = new Set(summaries.map(summary => summary.sessionID));
    const workspaceIds = (
      await readWorktreeSessionIdsMatching(database, query, query.search)
    ).filter(id => !known.has(id));
    if (workspaceIds.length > 0) {
      const extra = await getHostedSessionSummaries(query, workspaceIds);
      if (extra.ok) summaries.push(...extra.value);
    }
  }
  if (summaries.length === 0) return { ok: true, candidates: [] };

  const registry = await readWorkspaceRegistryRows(database, query);
  const index = new Map<
    string,
    { worktreeId: string; gitUrl: string | null; gitBranch: string | null }
  >(
    registry.flatMap(row =>
      row.manifest.map(entry => [
        entry.cloudAgentSessionId,
        { worktreeId: row.worktreeId, gitUrl: row.gitUrl, gitBranch: row.gitBranch },
      ])
    )
  );
  const runs = await readLatestSessionRuns(
    database,
    summaries.flatMap(summary =>
      summary.cloudAgentSessionId === null ? [] : [summary.cloudAgentSessionId]
    )
  );
  const prs = await readWorkspacePullRequests(
    database,
    query,
    registry.map(row => ({ gitUrl: row.gitUrl, gitBranch: row.gitBranch }))
  );

  return {
    ok: true,
    candidates: summaries.map(summary => {
      const placement =
        summary.cloudAgentSessionId === null ? undefined : index.get(summary.cloudAgentSessionId);
      return {
        summary,
        worktreeId: placement?.worktreeId ?? null,
        gitUrl: placement?.gitUrl ?? null,
        gitBranch: placement?.gitBranch ?? null,
        run:
          summary.cloudAgentSessionId === null ? undefined : runs.get(summary.cloudAgentSessionId),
        pr:
          placement === undefined
            ? null
            : (prs.get(workspacePullRequestKey(placement.gitUrl, placement.gitBranch)) ?? null),
      };
    }),
  };
}

export type HostedSessionRow = CliSessionV2 & {
  latest_run_status: CloudAgentSessionRunStatus | null;
  latest_run_failure_kind: 'failed' | 'system_interrupted' | null;
  latest_run_terminal_at: string | null;
};

/**
 * One hosted session in the shape of a `cli_sessions_v2` row, for the readers that still hand that
 * shape to clients. A local CLI summary (no Cloud Agent runtime) is not a hosted session.
 */
export async function readHostedSessionRow(
  database: Database,
  userId: string,
  identity: { sessionId?: string; cloudAgentSessionId?: string }
): Promise<{ row: HostedSessionRow; organizationId: string | null } | null> {
  const read = await lookupHostedSessionSummary({ userId, organizationId: null }, identity);
  if (!read.ok || read.value === null) return null;
  const summary = read.value;
  if (summary.cloudAgentSessionId === null) return null;
  const cloudAgentSessionId = summary.cloudAgentSessionId;
  const organizationId = summary.tenant.type === 'organization' ? summary.tenant.id : null;
  const placement = await findManifestWorkspaceForCloudAgentSession(
    database,
    { userId, organizationId },
    cloudAgentSessionId
  );
  const runs = await readLatestSessionRuns(database, [cloudAgentSessionId]);
  const run = runs.get(cloudAgentSessionId);
  const [shared] = await database
    .select({ publicId: shared_cloud_agent_sessions.public_id })
    .from(shared_cloud_agent_sessions)
    .where(
      and(
        eq(shared_cloud_agent_sessions.cloud_agent_session_id, cloudAgentSessionId),
        isNull(shared_cloud_agent_sessions.revoked_at)
      )
    )
    .orderBy(shared_cloud_agent_sessions.created_at)
    .limit(1);
  const createdAt = new Date(summary.createdAt).toISOString();
  const updatedAt = new Date(summary.updatedAt).toISOString();

  return {
    organizationId,
    row: {
      session_id: summary.sessionID,
      kilo_user_id: userId,
      version: CLI_SESSION_VERSION_BY_RUNTIME_HARNESS.kilo2,
      title: summary.title,
      public_id: shared?.publicId ?? null,
      parent_session_id: null,
      organization_id: organizationId,
      profile_id: null,
      cloud_agent_session_id: cloudAgentSessionId,
      cloud_agent_session_scope_id: null,
      cloud_agent_worktree_id: placement?.worktreeId ?? null,
      ingest_scope_revision: null,
      created_on_platform: summary.createdOnPlatform ?? 'unknown',
      git_url: placement?.gitUrl ?? null,
      git_branch: placement?.gitBranch ?? null,
      platform: null,
      pr_url: null,
      pr_number: null,
      pr_head_ref: null,
      pr_head_sha: null,
      pr_link_verified_at: null,
      status: summary.status,
      status_updated_at:
        summary.statusUpdatedAt === null ? null : new Date(summary.statusUpdatedAt).toISOString(),
      status_transition_id: null,
      last_activity_at: new Date(summary.lastActivityAt).toISOString(),
      total_cost_microdollars: null,
      live_summary: null,
      briefing_excerpt: null,
      briefing_excerpt_scope_changed_at: null,
      live_roster_fence: null,
      live_roster_claim_incarnation: null,
      live_roster_claim_fence: null,
      live_roster_lease_expires_at: null,
      created_at: createdAt,
      updated_at: updatedAt,
      latest_run_status: run?.latestRunStatus ?? null,
      latest_run_failure_kind: run?.latestRunFailureKind ?? null,
      latest_run_terminal_at: run?.latestRunTerminalAt ?? null,
    },
  };
}

/** The manifest membership helper the access paths share. */
export { findManifestWorkspaceForSession, findManifestWorkspaceForCloudAgentSession };
