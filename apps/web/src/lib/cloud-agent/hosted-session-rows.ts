import 'server-only';
import {
  cli_sessions_v2,
  shared_cloud_agent_sessions,
  type CliSessionV2,
  type CloudAgentSessionRunStatus,
} from '@kilocode/db/schema';
import { isNull } from 'drizzle-orm';
import type { WorkerDb } from '@kilocode/db/client';
import type { SessionSummary } from '@kilocode/worker-utils/session-sync-internal-contract';
import {
  CLI_SESSION_VERSION_BY_RUNTIME_HARNESS,
  isDefaultSessionTitle,
  sessionIdSchema,
  type LatestRunFailureKind,
} from '@kilocode/session-ingest-contracts';
import { decodePercentEncodedSegments } from '@kilocode/app-shared/percent-encoded-segments';
import {
  getHostedSessionSummaries,
  listHostedSessionSummaries,
  lookupHostedSessionSummary,
  type HostedSummaryFailure,
} from './session-sync-summaries';
import {
  findManifestWorkspaceForCloudAgentSession,
  findManifestWorkspaceForSession,
  readAccessibleOrganizationIds,
  readLatestSessionRuns,
  readManifestWorkspacesForSessions,
  readWorkspacePullRequests,
  readWorkspaceRegistryRows,
  workspacePullRequestKey,
  type ManifestWorkspaceRow,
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

export type HostedSessionCandidatesQuery = {
  userId: string;
  /** `undefined` reads every tenant the caller can reach; `null` is the personal tenant. */
  organizationId: string | null | undefined;
  search?: string;
  activeOrRecentSince?: number;
  limit: number;
  deadlineAt?: number;
};

/** One tenant read per scope: personal first, then each live organization the caller can reach. */
async function candidateScopes(
  database: Database,
  query: HostedSessionCandidatesQuery
): Promise<WorkspaceScope[]> {
  if (query.organizationId !== undefined) {
    return [{ userId: query.userId, organizationId: query.organizationId }];
  }
  const organizationIds = await readAccessibleOrganizationIds(database, query.userId);
  return [
    { userId: query.userId, organizationId: null },
    ...organizationIds.map(organizationId => ({ userId: query.userId, organizationId })),
  ];
}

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
    const decodedBranch =
      row.gitBranch === null ? null : decodePercentEncodedSegments(row.gitBranch);
    const haystacks = [
      row.name,
      row.gitBranch,
      decodedBranch,
      row.gitUrl,
      row.worktreeId,
      pr?.prTitle ?? null,
    ];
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
 *
 * With no organization filter the read covers every accessible tenant, one Session Sync tenant
 * read each, so an organization chat is never dropped from a caller's list or search.
 */
export async function readHostedSessionCandidates(
  database: Database,
  query: HostedSessionCandidatesQuery
): Promise<{ ok: boolean; candidates: HostedSessionCandidate[]; failure?: HostedSummaryFailure }> {
  const scopes = await candidateScopes(database, query);
  const summaries = new Map<string, SessionSummary>();
  const addSummaries = (values: readonly SessionSummary[]) => {
    for (const summary of values) {
      if (!summaries.has(summary.sessionID)) summaries.set(summary.sessionID, summary);
    }
  };
  const exactId = query.search === undefined ? null : sessionIdSchema.safeParse(query.search);
  // Share one cumulative deadline across every accessible tenant scope and search lookup so
  // multi-org accounts degrade within one read budget when Session Sync is slow.
  const deadlineAt = query.deadlineAt ?? Date.now() + 5_000;

  for (const scope of scopes) {
    const read = await listHostedSessionSummaries({
      userId: scope.userId,
      organizationId: scope.organizationId,
      cloudAgentOnly: true,
      limit: query.limit,
      ...(query.search === undefined ? {} : { search: query.search }),
      ...(query.activeOrRecentSince === undefined
        ? {}
        : { activeOrRecentSince: query.activeOrRecentSince }),
      deadlineAt,
    });
    if (!read.ok) return { ok: false, failure: read.failure, candidates: [] };
    addSummaries(read.value);

    if (query.search !== undefined) {
      const known = new Set(summaries.keys());
      const workspaceIds = (
        await readWorktreeSessionIdsMatching(database, scope, query.search)
      ).filter(id => !known.has(id));
      if (workspaceIds.length > 0) {
        const extra = await getHostedSessionSummaries(scope, workspaceIds, { deadlineAt });
        if (!extra.ok) return { ok: false, failure: extra.failure, candidates: [] };
        addSummaries(extra.value);
      }
      // The index searches titles only, so a full session id is looked up directly.
      if (exactId !== null && exactId.success && !summaries.has(exactId.data)) {
        const exact = await getHostedSessionSummaries(scope, [exactId.data], { deadlineAt });
        if (!exact.ok) return { ok: false, failure: exact.failure, candidates: [] };
        addSummaries(exact.value);
      }
    }
  }
  if (summaries.size === 0) return { ok: true, candidates: [] };

  const index = new Map<
    string,
    {
      worktreeId: string;
      gitUrl: string | null;
      gitBranch: string | null;
      cloudAgentSessionId: string;
    }
  >();
  /** The same placement by Kilo session id, for a summary that has not adopted its runtime id. */
  const indexBySession = new Map<
    string,
    {
      worktreeId: string;
      gitUrl: string | null;
      gitBranch: string | null;
      cloudAgentSessionId: string;
    }
  >();
  const registries: ManifestWorkspaceRow[][] = [];
  for (const scope of scopes) {
    const scopeIds = [...summaries.values()]
      .filter(summary =>
        summary.tenant.type === 'organization'
          ? summary.tenant.id === scope.organizationId
          : scope.organizationId === null
      )
      .flatMap(summary =>
        summary.cloudAgentSessionId === null
          ? [summary.sessionID]
          : [summary.sessionID, summary.cloudAgentSessionId]
      );
    const registry = await readManifestWorkspacesForSessions(database, scope, scopeIds);
    registries.push(registry);
    for (const row of registry) {
      for (const entry of row.manifest) {
        const placement = {
          worktreeId: row.worktreeId,
          gitUrl: row.gitUrl,
          gitBranch: row.gitBranch,
          cloudAgentSessionId: entry.cloudAgentSessionId,
        };
        index.set(entry.cloudAgentSessionId, placement);
        indexBySession.set(entry.sessionId, placement);
      }
    }
  }

  const runtimeIdOf = (summary: SessionSummary): string | null =>
    summary.cloudAgentSessionId ??
    indexBySession.get(summary.sessionID)?.cloudAgentSessionId ??
    null;
  const runtimeIds = [
    ...new Set(
      [...summaries.values()].flatMap(summary => {
        const runtimeId = runtimeIdOf(summary);
        return runtimeId === null ? [] : [runtimeId];
      })
    ),
  ];

  // Pull request reads per scope stay sequential so at most two DB connections are held at once
  // (one for the PR loop, one for the runs read) while overlapping the two independent reads.
  const [prsByScope, runs] = await Promise.all([
    (async () => {
      const out: Map<string, WorkspacePullRequest>[] = [];
      for (const [i, scope] of scopes.entries()) {
        const pairs = (registries[i] ?? []).flatMap(row =>
          row.gitUrl !== null && row.gitBranch !== null
            ? [{ gitUrl: row.gitUrl, gitBranch: row.gitBranch }]
            : []
        );
        if (pairs.length === 0) {
          out.push(new Map());
          continue;
        }
        out.push(await readWorkspacePullRequests(database, scope, pairs));
      }
      return out;
    })(),
    readLatestSessionRuns(database, runtimeIds),
  ]);

  const prByWorktree = new Map<string, WorkspacePullRequest>();
  for (const [i, registry] of registries.entries()) {
    const prs = prsByScope[i];
    if (prs === undefined) continue;
    for (const row of registry) {
      const pr = prs.get(workspacePullRequestKey(row.gitUrl, row.gitBranch));
      if (pr !== undefined) prByWorktree.set(row.worktreeId, pr);
    }
  }

  return {
    ok: true,
    candidates: [...summaries.values()].flatMap(summary => {
      const placement =
        summary.cloudAgentSessionId === null
          ? indexBySession.get(summary.sessionID)
          : index.get(summary.cloudAgentSessionId);
      const runtimeId = runtimeIdOf(summary);
      // A local CLI summary has no Cloud Agent runtime id and no manifest placement. The retired
      // row already serves it, with the fields this row shape does not carry.
      if (runtimeId === null) return [];
      return [
        {
          summary,
          worktreeId: placement?.worktreeId ?? null,
          gitUrl: placement?.gitUrl ?? null,
          gitBranch: placement?.gitBranch ?? null,
          run: runs.get(runtimeId),
          pr: placement === undefined ? null : (prByWorktree.get(placement.worktreeId) ?? null),
        },
      ];
    }),
  };
}

export type HostedSessionRow = CliSessionV2 & {
  latest_run_status: CloudAgentSessionRunStatus | null;
  latest_run_failure_kind: LatestRunFailureKind | null;
  latest_run_terminal_at: string | null;
};

/**
 * One hosted session in the shape of a `cli_sessions_v2` row, for the readers that still hand that
 * shape to clients. A local CLI summary (no Cloud Agent runtime) is not a hosted session.
 */
export async function readHostedSessionRow(
  database: Database,
  userId: string,
  identity: { sessionId?: string; cloudAgentSessionId?: string },
  options: { includeWorkspacePr?: boolean } = {}
): Promise<{
  row: HostedSessionRow;
  organizationId: string | null;
  workspacePr: WorkspacePullRequest | null;
} | null> {
  // The lookup spans every tenant of the user, so one miss answers for all of them.
  const read = await lookupHostedSessionSummary({ userId, organizationId: null }, identity);
  if (!read.ok) return null;
  const summary = read.value;
  if (summary === null) return null;
  if (summary.cloudAgentSessionId === null) return null;
  const cloudAgentSessionId = summary.cloudAgentSessionId;
  const organizationId = summary.tenant.type === 'organization' ? summary.tenant.id : null;
  const placement = await findManifestWorkspaceForCloudAgentSession(
    database,
    { userId, organizationId },
    cloudAgentSessionId
  );
  const includeWorkspacePr = options.includeWorkspacePr ?? true;
  const [runs, workspacePrs] = await Promise.all([
    readLatestSessionRuns(database, [cloudAgentSessionId]),
    includeWorkspacePr && placement !== null
      ? readWorkspacePullRequests(database, { userId, organizationId }, [
          { gitUrl: placement.gitUrl, gitBranch: placement.gitBranch },
        ])
      : Promise.resolve(new Map<string, WorkspacePullRequest>()),
  ]);
  const run = runs.get(cloudAgentSessionId);
  const workspacePr =
    includeWorkspacePr && placement !== null
      ? (workspacePrs.get(workspacePullRequestKey(placement.gitUrl, placement.gitBranch)) ?? null)
      : null;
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
  // Cost keeps its dual-written source until a Session Sync replacement exists, and sessions
  // created before generated titles were mirrored to Session Sync keep their legacy title here.
  const [legacy] = await database
    .select({
      totalCostMicrodollars: cli_sessions_v2.total_cost_microdollars,
      title: cli_sessions_v2.title,
    })
    .from(cli_sessions_v2)
    .where(
      and(
        eq(cli_sessions_v2.session_id, summary.sessionID),
        eq(cli_sessions_v2.kilo_user_id, userId)
      )
    )
    .limit(1);
  const resolvedTitle =
    summary.title !== null && summary.title.trim() !== '' && !isDefaultSessionTitle(summary.title)
      ? summary.title
      : legacy?.title !== undefined &&
          legacy.title !== null &&
          legacy.title.trim() !== '' &&
          !isDefaultSessionTitle(legacy.title)
        ? legacy.title
        : (summary.title ?? legacy?.title ?? null);

  return {
    organizationId,
    workspacePr,
    row: {
      session_id: summary.sessionID,
      kilo_user_id: userId,
      version: CLI_SESSION_VERSION_BY_RUNTIME_HARNESS.kilo2,
      title: resolvedTitle,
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
      total_cost_microdollars: legacy?.totalCostMicrodollars ?? null,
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
