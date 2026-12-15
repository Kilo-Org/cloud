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
} from '@kilocode/session-ingest-contracts';
import { decodePercentEncodedSegments } from '@kilocode/app-shared/percent-encoded-segments';
import {
  resolveHostedSessionAccess,
  type HostedDescendantLineageVerifier,
  type SessionSyncIdentityReader,
} from '@kilocode/worker-utils/cloud-agent-session-access';
import type {
  HostedSessionIdentity,
  HostedSessionLineage,
  LegacyFallbackBasis,
  LegacyFallbackDeniedReason,
} from '@kilocode/worker-utils/hosted-session-identity';
import {
  getHostedSessionSummaries,
  hostedSessionIdentityReader,
  listHostedSessionSummaries,
  lookupHostedSessionSummary,
  type HostedSummaryFailure,
} from './session-sync-summaries';
import {
  findManifestWorkspaceForCloudAgentSession,
  findManifestWorkspaceForSession,
  readAccessibleOrganizationIds,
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
 *
 * Single-session authorization goes through the shared strict resolver
 * (`resolveHostedSessionRow`): Session Sync and the workspace manifest answer first, and the
 * shared truth table in `hosted-session-identity` is the only place that permits a
 * `cli_sessions_v2` fallback (confirmed local CLI or independently confirmed historical rows).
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
  const prByWorktree = new Map<string, WorkspacePullRequest>();
  for (const scope of scopes) {
    const registry = await readWorkspaceRegistryRows(database, scope);
    const prs = await readWorkspacePullRequests(
      database,
      scope,
      registry.map(row => ({ gitUrl: row.gitUrl, gitBranch: row.gitBranch }))
    );
    for (const row of registry) {
      const pr = prs.get(workspacePullRequestKey(row.gitUrl, row.gitBranch));
      if (pr !== undefined) prByWorktree.set(row.worktreeId, pr);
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
  const runs = await readLatestSessionRuns(database, [
    ...new Set(
      [...summaries.values()].flatMap(summary => {
        const runtimeId = runtimeIdOf(summary);
        return runtimeId === null ? [] : [runtimeId];
      })
    ),
  ]);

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
  latest_run_failure_kind: 'failed' | 'system_interrupted' | null;
  latest_run_terminal_at: string | null;
};

export type HostedSessionRowQuery = {
  userId: string;
  identity: { sessionId?: string; cloudAgentSessionId?: string };
  /** The tenant the caller expects; a different authoritative tenant fails closed. */
  expectedOrganizationId?: string | null;
  /**
   * Independent durable evidence that a legacy hosted row is historical. The legacy row alone is
   * not its own evidence while dual-writes are active.
   */
  legacyHistoricalEvidence?: boolean;
  /** Server-verified hosted descendant ancestry; client-written session entities are never proof. */
  verifyHostedDescendantLineage?: HostedDescendantLineageVerifier;
};

/**
 * The strict hosted-session row contract. Session Sync and the workspace manifest are
 * authoritative; a confirmed local CLI session answers `local_cli`, a deleted/retiring/
 * wrong-tenant/revoked/conflicting/unavailable or unverified cloud-less record answers `denied`,
 * and `cli_sessions_v2` is read only after the shared truth table allows a confirmed historical
 * fallback.
 */
export type HostedSessionRowResolution =
  | {
      status: 'resolved';
      row: HostedSessionRow;
      organizationId: string | null;
      lineage: HostedSessionLineage;
      source: 'session_sync' | 'worktree_manifest';
    }
  | {
      status: 'descendant';
      summary: NonNullable<HostedSessionIdentity['summary']>;
      organizationId: string | null;
      lineage: HostedSessionLineage;
    }
  | { status: 'local_cli'; sessionID: string }
  | {
      status: 'fallback';
      basis: LegacyFallbackBasis;
      row: CliSessionV2;
      organizationId: string | null;
    }
  | { status: 'denied'; reason: LegacyFallbackDeniedReason };

function hostedRowFromIdentity(
  userId: string,
  identity: HostedSessionIdentity,
  placement: { worktreeId: string; gitUrl: string | null; gitBranch: string | null } | null
): HostedSessionRow | null {
  const summary = identity.summary;
  const cloudAgentSessionId = identity.cloudAgentSessionId;
  if (summary === undefined || cloudAgentSessionId === null) return null;
  const organizationId = identity.tenant.type === 'organization' ? identity.tenant.id : null;
  return {
    session_id: summary.sessionID,
    kilo_user_id: userId,
    version: CLI_SESSION_VERSION_BY_RUNTIME_HARNESS.kilo2,
    title: summary.title,
    public_id: null,
    parent_session_id: null,
    organization_id: organizationId,
    profile_id: null,
    cloud_agent_session_id: cloudAgentSessionId,
    cloud_agent_session_scope_id: null,
    cloud_agent_worktree_id:
      identity.lineage.kind === 'workspace'
        ? identity.lineage.worktreeId
        : (placement?.worktreeId ?? null),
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
    created_at: new Date(summary.createdAt).toISOString(),
    updated_at: new Date(summary.updatedAt).toISOString(),
    latest_run_status: null,
    latest_run_failure_kind: null,
    latest_run_terminal_at: null,
  };
}

async function hydrateHostedRow(
  database: Database,
  userId: string,
  identity: HostedSessionIdentity
): Promise<HostedSessionRow | null> {
  const summary = identity.summary;
  const cloudAgentSessionId = identity.cloudAgentSessionId;
  if (summary === undefined || cloudAgentSessionId === null) return null;
  const organizationId = identity.tenant.type === 'organization' ? identity.tenant.id : null;
  const placement =
    identity.lineage.kind === 'workspace'
      ? await findManifestWorkspaceForCloudAgentSession(
          database,
          { userId, organizationId },
          cloudAgentSessionId
        )
      : null;
  const base = hostedRowFromIdentity(userId, identity, placement);
  if (base === null) return null;
  const runs = await readLatestSessionRuns(database, [cloudAgentSessionId]);
  const run = runs.get(cloudAgentSessionId);
  const [sharedRow] = await database
    .select({
      publicId: shared_cloud_agent_sessions.public_id,
      kiloUserId: shared_cloud_agent_sessions.kilo_user_id,
      sessionId: shared_cloud_agent_sessions.session_id,
      organizationId: shared_cloud_agent_sessions.organization_id,
      cloudAgentSessionId: shared_cloud_agent_sessions.cloud_agent_session_id,
    })
    .from(shared_cloud_agent_sessions)
    .where(
      and(
        eq(shared_cloud_agent_sessions.kilo_user_id, userId),
        eq(shared_cloud_agent_sessions.session_id, summary.sessionID),
        eq(shared_cloud_agent_sessions.cloud_agent_session_id, cloudAgentSessionId),
        organizationId === null
          ? isNull(shared_cloud_agent_sessions.organization_id)
          : eq(shared_cloud_agent_sessions.organization_id, organizationId),
        isNull(shared_cloud_agent_sessions.revoked_at)
      )
    )
    .orderBy(shared_cloud_agent_sessions.created_at)
    .limit(1);
  const shared =
    sharedRow !== undefined &&
    sharedRow.kiloUserId === userId &&
    sharedRow.sessionId === summary.sessionID &&
    sharedRow.cloudAgentSessionId === cloudAgentSessionId &&
    sharedRow.organizationId === organizationId
      ? sharedRow
      : undefined;
  // Cost keeps its dual-written source until a Session Sync replacement exists, and sessions
  // created before generated titles were mirrored to Session Sync keep their legacy title here.
  // The strict resolver uses this metadata only from an exact tenant and runtime-id binding.
  const [legacyRow] = await database
    .select({
      organizationId: cli_sessions_v2.organization_id,
      cloudAgentSessionId: cli_sessions_v2.cloud_agent_session_id,
      totalCostMicrodollars: cli_sessions_v2.total_cost_microdollars,
      title: cli_sessions_v2.title,
    })
    .from(cli_sessions_v2)
    .where(
      and(
        eq(cli_sessions_v2.session_id, summary.sessionID),
        eq(cli_sessions_v2.kilo_user_id, userId),
        organizationId === null
          ? isNull(cli_sessions_v2.organization_id)
          : eq(cli_sessions_v2.organization_id, organizationId),
        eq(cli_sessions_v2.cloud_agent_session_id, cloudAgentSessionId)
      )
    )
    .limit(1);
  const legacy =
    legacyRow !== undefined &&
    legacyRow.organizationId === organizationId &&
    legacyRow.cloudAgentSessionId === cloudAgentSessionId
      ? legacyRow
      : undefined;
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
    ...base,
    title: resolvedTitle,
    public_id: shared?.publicId ?? null,
    total_cost_microdollars: legacy?.totalCostMicrodollars ?? null,
    latest_run_status: run?.latestRunStatus ?? null,
    latest_run_failure_kind: run?.latestRunFailureKind ?? null,
    latest_run_terminal_at: run?.latestRunTerminalAt ?? null,
  };
}

async function readLegacyHostedRowForFallback(
  database: Database,
  userId: string,
  session: { kiloSessionId: string; organizationId: string | null },
  cloudAgentSessionId?: string | null
): Promise<CliSessionV2 | null> {
  const conditions = [
    eq(cli_sessions_v2.session_id, session.kiloSessionId),
    eq(cli_sessions_v2.kilo_user_id, userId),
    session.organizationId === null
      ? isNull(cli_sessions_v2.organization_id)
      : eq(cli_sessions_v2.organization_id, session.organizationId),
  ];
  if (cloudAgentSessionId !== undefined) {
    conditions.push(
      cloudAgentSessionId === null
        ? isNull(cli_sessions_v2.cloud_agent_session_id)
        : eq(cli_sessions_v2.cloud_agent_session_id, cloudAgentSessionId)
    );
  }
  const [row] = await database
    .select()
    .from(cli_sessions_v2)
    .where(and(...conditions))
    .limit(1);
  return row ?? null;
}

async function hydrateManifestLegacyRow(
  database: Database,
  userId: string,
  identity: HostedSessionIdentity,
  legacyRow: CliSessionV2
): Promise<HostedSessionRow> {
  const cloudAgentSessionId = identity.cloudAgentSessionId;
  if (cloudAgentSessionId === null) {
    throw new Error('A hosted manifest identity requires a Cloud Agent session id');
  }
  const organizationId = identity.tenant.type === 'organization' ? identity.tenant.id : null;
  const placement =
    identity.lineage.kind === 'workspace'
      ? await findManifestWorkspaceForCloudAgentSession(
          database,
          { userId, organizationId },
          cloudAgentSessionId
        )
      : null;
  const runs = await readLatestSessionRuns(database, [cloudAgentSessionId]);
  const run = runs.get(cloudAgentSessionId);
  const [sharedRow] = await database
    .select({
      publicId: shared_cloud_agent_sessions.public_id,
      kiloUserId: shared_cloud_agent_sessions.kilo_user_id,
      sessionId: shared_cloud_agent_sessions.session_id,
      organizationId: shared_cloud_agent_sessions.organization_id,
      cloudAgentSessionId: shared_cloud_agent_sessions.cloud_agent_session_id,
    })
    .from(shared_cloud_agent_sessions)
    .where(
      and(
        eq(shared_cloud_agent_sessions.kilo_user_id, userId),
        eq(shared_cloud_agent_sessions.session_id, identity.kiloSessionId),
        eq(shared_cloud_agent_sessions.cloud_agent_session_id, cloudAgentSessionId),
        organizationId === null
          ? isNull(shared_cloud_agent_sessions.organization_id)
          : eq(shared_cloud_agent_sessions.organization_id, organizationId),
        isNull(shared_cloud_agent_sessions.revoked_at)
      )
    )
    .orderBy(shared_cloud_agent_sessions.created_at)
    .limit(1);
  const shared =
    sharedRow !== undefined &&
    sharedRow.kiloUserId === userId &&
    sharedRow.sessionId === identity.kiloSessionId &&
    sharedRow.cloudAgentSessionId === cloudAgentSessionId &&
    sharedRow.organizationId === organizationId
      ? sharedRow
      : undefined;
  return {
    ...legacyRow,
    cloud_agent_worktree_id:
      identity.lineage.kind === 'workspace'
        ? identity.lineage.worktreeId
        : (legacyRow.cloud_agent_worktree_id ?? placement?.worktreeId ?? null),
    public_id: shared?.publicId ?? null,
    latest_run_status: run?.latestRunStatus ?? null,
    latest_run_failure_kind: run?.latestRunFailureKind ?? null,
    latest_run_terminal_at: run?.latestRunTerminalAt ?? null,
  };
}

export async function resolveHostedSessionRow(
  database: Database,
  query: HostedSessionRowQuery,
  readSessionSync: SessionSyncIdentityReader = hostedSessionIdentityReader
): Promise<HostedSessionRowResolution> {
  const { identity } = query;
  if (identity.sessionId === undefined && identity.cloudAgentSessionId === undefined) {
    return { status: 'denied', reason: 'unknown_without_historical_evidence' };
  }
  const accessQuery = {
    kiloUserId: query.userId,
    ...(identity.sessionId === undefined ? {} : { kiloSessionId: identity.sessionId }),
    ...(identity.cloudAgentSessionId === undefined
      ? {}
      : { cloudAgentSessionId: identity.cloudAgentSessionId }),
    ...(query.expectedOrganizationId === undefined
      ? {}
      : { expectedOrganizationId: query.expectedOrganizationId }),
  };
  const resolution = await resolveHostedSessionAccess(database, accessQuery, readSessionSync, {
    legacyHistoricalEvidence: query.legacyHistoricalEvidence,
    verifyHostedDescendantLineage: query.verifyHostedDescendantLineage,
  });
  if (resolution.status === 'denied') return resolution;
  if (resolution.status === 'fallback') {
    const row = await readLegacyHostedRowForFallback(
      database,
      query.userId,
      resolution.session,
      identity.cloudAgentSessionId
    );
    if (row === null) return { status: 'denied', reason: 'unavailable' };
    if (
      row.session_id !== resolution.session.kiloSessionId ||
      row.organization_id !== resolution.session.organizationId ||
      (identity.cloudAgentSessionId !== undefined &&
        row.cloud_agent_session_id !== identity.cloudAgentSessionId)
    ) {
      return { status: 'denied', reason: 'conflict' };
    }
    if (resolution.basis === 'confirmed_local_cli' || row.cloud_agent_session_id === null) {
      return { status: 'local_cli', sessionID: row.session_id };
    }
    return {
      status: 'fallback',
      basis: resolution.basis,
      row,
      organizationId: row.organization_id,
    };
  }
  if (resolution.identity.lineage.kind === 'local_cli') {
    return { status: 'local_cli', sessionID: resolution.identity.kiloSessionId };
  }
  if (
    resolution.identity.lineage.kind === 'descendant' ||
    resolution.identity.cloudAgentSessionId === null
  ) {
    const summary = resolution.identity.summary;
    if (summary === undefined) {
      return { status: 'denied', reason: 'unknown_without_historical_evidence' };
    }
    return {
      status: 'descendant',
      summary,
      organizationId:
        resolution.identity.tenant.type === 'organization' ? resolution.identity.tenant.id : null,
      lineage: resolution.identity.lineage,
    };
  }
  if (resolution.identity.summary === undefined) {
    if (resolution.legacyFallbackBasis === undefined) {
      return { status: 'denied', reason: 'unknown_without_historical_evidence' };
    }
    const organizationId =
      resolution.identity.tenant.type === 'organization' ? resolution.identity.tenant.id : null;
    const legacyRow = await readLegacyHostedRowForFallback(
      database,
      query.userId,
      { kiloSessionId: resolution.identity.kiloSessionId, organizationId },
      resolution.identity.cloudAgentSessionId
    );
    if (legacyRow === null) {
      return { status: 'denied', reason: 'unknown_without_historical_evidence' };
    }
    if (
      legacyRow.session_id !== resolution.identity.kiloSessionId ||
      legacyRow.kilo_user_id !== query.userId ||
      legacyRow.organization_id !== organizationId ||
      legacyRow.cloud_agent_session_id !== resolution.identity.cloudAgentSessionId
    ) {
      return { status: 'denied', reason: 'conflict' };
    }
    const row = await hydrateManifestLegacyRow(
      database,
      query.userId,
      resolution.identity,
      legacyRow
    );
    return {
      status: 'resolved',
      row,
      organizationId,
      lineage: resolution.identity.lineage,
      source: resolution.source,
    };
  }
  const row = await hydrateHostedRow(database, query.userId, resolution.identity);
  if (row === null) {
    return { status: 'denied', reason: 'unknown_without_historical_evidence' };
  }
  return {
    status: 'resolved',
    row,
    organizationId: row.organization_id,
    lineage: resolution.identity.lineage,
    source: resolution.source,
  };
}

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
  if (!read.ok) return null;
  let summary = read.value;
  if (summary === null) {
    // A hosted chat may live in an organization tenant; try each tenant the caller can reach.
    for (const organizationId of await readAccessibleOrganizationIds(database, userId)) {
      const organizationRead = await lookupHostedSessionSummary(
        { userId, organizationId },
        identity
      );
      if (!organizationRead.ok) return null;
      if (organizationRead.value !== null) {
        summary = organizationRead.value;
        break;
      }
    }
  }
  if (summary === null) return null;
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
