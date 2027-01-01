import 'server-only';
import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import { timestampToIso } from '@kilocode/app-shared/utils';
import {
  CLOUD_AGENT_CONNECTION_ID,
  activeSessionWireFields,
  isAttentionStatusKind,
  resolveActiveSessionStatus,
} from '@kilocode/app-shared/cloud-agent';
import { SESSION_INGEST_WORKER_URL } from '@kilocode/web-shared/lib/config.server';
import {
  ACTIVE_SESSIONS_PATH,
  ACTIVE_SESSIONS_REFUSAL_ID_HEADER,
  SCOPED_ACTIVE_SESSIONS_PATH,
  scopedRosterResponseSchema,
} from '@kilocode/session-ingest-contracts';
import { ANSWER_BUDGET_ERROR_NAME } from '@kilocode/web-shared/lib/observability/answer-budget-error';
import {
  ActiveSessionsReadError,
  HostedCandidatesReadError,
} from '@/lib/active-sessions-read-error';
import {
  createWorkerConnectRetryCall,
  logWorkerConnectProcedure,
  statusClassOf,
  type WorkerConnectProcedureOutcome,
} from '@kilocode/web-shared/lib/worker-connect-retry';
import {
  CONTROL_PLANE_UPSTREAM_BUDGET_MS,
  ServiceFetchTimeoutError,
  fetchWithinBudget,
  readJsonWithinBudget,
  untilAborted,
  withinBudget,
} from '@/lib/bounded-service-fetch';
import { retryableServiceCredentialFailure } from '@kilocode/web-shared/lib/service-credential-failure';
import { isRetryableSecretUnavailableError } from '@kilocode/web-shared/lib/server-secret';
import { STS_SESSION_INGEST_ACTIVE_SESSIONS_READ } from '@kilocode/sts-contracts';
import {
  assertSessionIngestWebDestination,
  sessionIngestWebRequest,
} from '@/lib/session-ingest-web-request';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  cli_sessions_v2,
  cloud_agent_session_runs,
  cloud_agent_worktrees,
  cloudAgentLiveRecencyAt,
} from '@kilocode/db/schema';
import { createSessionAssociatedPr } from '@kilocode/db';
import {
  and,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  or,
  sql,
  type SQL,
  type SQLWrapper,
} from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { activeOrganizationAccessSql } from '@kilocode/worker-utils/organization-membership';
import { associatedPrSchema, formatAssociatedPr } from '@/lib/session-associated-pr';
import { SESSION_SYNC_LIST_MAX_LIMIT } from '@kilocode/worker-utils/session-sync-internal-contract';
import { hostedSummariesConfigured } from '@/lib/cloud-agent/session-sync-summaries';
import {
  readHostedSessionCandidates,
  type HostedSessionCandidate,
} from '@/lib/cloud-agent/hosted-session-rows';

export const activeSessionSchema = z
  .object({
    id: z.string(),
    status: z.string(),
    title: z.string(),
    connectionId: z.string(),
    scopedRosterWorktreeId: z.string().nullable().optional(),
    scopedRosterFence: z.uuid().optional(),
    gitUrl: z.string().optional(),
    gitBranch: z.string().optional(),
    worktreeId: z.string().optional(),
    createdOnPlatform: z.string().optional(),
    createdAt: z.string().optional(),
    updatedAt: z.string().optional(),
    /**
     * Latest agent activity timestamp from `cli_sessions_v2.last_activity_at`
     * (raw DB text, same treatment as `createdAt`/`updatedAt`). Omitted when
     * the column is NULL or the row was never enriched.
     */
    lastActivityAt: z.string().optional(),
    /**
     * When this session's status last changed, from
     * `cli_sessions_v2.status_updated_at`, normalized to ISO 8601. Omitted when
     * the column is NULL, unparseable, dates a different status than the resolved
     * status, or the row was never enriched. The glanceable snapshot reads it to
     * report how long the longest-waiting agent has needed input, and Hermes only
     * parses the ISO form.
     */
    statusUpdatedAt: z.string().optional(),
    // Optional: legacy CLIs (predating the `kilo remote` spawner) never
    // report a platform. Only present in the response when the CLI supplied it.
    platform: z.string().optional(),
    /**
     * Optional total session cost from `cli_sessions_v2.total_cost_microdollars`
     * (microdollars, bigint). Only present when the DB row carries a non-null
     * value — null never goes on the wire. Unenriched heartbeat rows (no
     * `cli_sessions_v2` join) omit the key. The wire may legitimately carry
     * zero; display still omits it via `formatSessionTotalCost`.
     */
    totalCostMicrodollars: z.number().optional(),
    /**
     * Associated pull request for this session's branch, merged from the
     * per-tenant PR cache during enrichment. Old clients omit this key;
     * remove optional when every client is past this release.
     */
    associatedPr: associatedPrSchema.optional(),
    /**
     * The Cloud Agent runtime id (`workspace_…`) of a live cloud row. It is what
     * the control-plane routes address the session by, so a client that opens a
     * terminal in the session's sandbox needs it; CLI rows have no such id and
     * omit the key.
     */
    cloudAgentSessionId: z.string().optional(),
  })
  // Shared wire fields: `scheduledAt` (explicit null normalized to absent) and
  // `capabilities` (strict object so unknown capability keys are dropped).
  .extend(activeSessionWireFields);

const activeSessionsResponseSchema = z.object({
  sessions: z.array(activeSessionSchema),
});

/**
 * A live session as this router returns it: the worker's wire row plus the
 * fields enriched from `cli_sessions_v2`.
 */
export type ActiveSession = z.infer<typeof activeSessionSchema> & {
  /**
   * Owning organization from `cli_sessions_v2`; `null` = personal, which
   * also covers a live session with no `cli_sessions_v2` row (an
   * unattributable session — the server attributes it to personal).
   */
  organizationId?: string | null;
};

export { CLOUD_AGENT_CONNECTION_ID, resolveActiveSessionStatus };

/**
 * Recency window shared by the two time-bounded liveness proofs for a cloud
 * session: a warm `idle` session that just finished, and session activity that
 * session-ingest recorded in `last_activity_at`. Recent cloud sessions stay
 * visible in the tray for 15 minutes.
 */
const CLOUD_AGENT_LIVE_CUTOFF = sql`now() - interval '15 minutes'`;

/**
 * Ceiling on the cloud-candidate rows the tray returns: 5x the product target
 * of 100 live agents, i.e. far above the largest set the app is expected to
 * render. It is a backstop against an unbounded query, NOT a bound that
 * guarantees every live row survives — see the accepted tradeoff below.
 *
 * `livePredicate` is not time-bounded as a whole: the warm-idle and
 * recorded-activity branches are bounded by `CLOUD_AGENT_LIVE_CUTOFF`, but the
 * open-run branch (`cloud_agent_session_runs.terminal_at IS NULL`) by nothing —
 * an orphaned run keeps its session a candidate until the 90-day session
 * cascade, so the candidate set can exceed this ceiling. The query's bounded
 * `IN` filter keeps the scan to exactly those two live branches: the open-run
 * branch is bounded by the open-run set, and the recency branch is served by
 * `IDX_cli_sessions_v2_user_cloud_agent_live_recency`, so stale cloud-session
 * history is never walked.
 *
 * Accepted tradeoff: past the ceiling the dropped tail is the oldest
 * *candidates*, which the newest-first order makes the orphaned-run
 * accumulation in practice — but not by construction. A session with an open
 * run older than 500 newer candidates is dropped while live. Ranking open-run
 * rows ahead of the warm-idle ones does not close that either: a live row lost
 * to a ceiling this size competes against newer rows of its own class (open
 * runs), which the predicate cannot tell apart from orphaned ones, and an
 * `ORDER BY` on that `EXISTS` gives up the ordered `LIMIT` — the
 * `(kilo_user_id, created_at)` index serves `desc(created_at)`, so the cap
 * stops the index walk after 500 matches instead of sorting every candidate.
 * The former `LIMIT 50` was the real defect: 50 is below the live set a user
 * can have.
 */
export const CLOUD_AGENT_CANDIDATE_LIMIT = 500;

/**
 * Joined-workspace session PR lookups, one per statically known tenant scope:
 * the worktree is joined once by the caller instead of a correlated subquery
 * per candidate row, and each scope keeps its tenant index usable.
 */
const joinedUserSessionAssociatedPr = createSessionAssociatedPr({
  workspaceMatch: 'joined',
  tenant: 'user',
});
const joinedOrganizationSessionAssociatedPr = createSessionAssociatedPr({
  workspaceMatch: 'joined',
  tenant: 'organization',
});
const joinedMixedSessionAssociatedPr = createSessionAssociatedPr({
  workspaceMatch: 'joined',
  tenant: 'mixed',
});

type EnrichmentRow = {
  session_id: string;
  cloud_agent_session_id: string | null;
  cloud_agent_worktree_id: string | null;
  created_on_platform: string | null;
  created_at: string;
  updated_at: string;
  status: string | null;
  title: string | null;
  organization_id: string | null;
  /**
   * Whether the caller may still read this row's organization. Personal rows
   * are always accessible. Selected as a column so enrichment can drop
   * former-organization heartbeat rows even when the worker's live feed does
   * not know about organizations.
   */
  organization_is_accessible?: boolean;
  git_url: string | null;
  last_activity_at: string | null;
  status_updated_at: string | null;
  total_cost_microdollars: number | null;
  // Session's own stored PR link, aliased so it never collides with the
  // cache keys below.
  session_pr_platform: string | null;
  session_pr_url: string | null;
  session_pr_number: number | null;
  // Set only after the session's own link passed GitHub identity verification.
  // Null means the link must not be shown.
  session_pr_verified_at: string | null;
  // Per-tenant PR cache columns from the LEFT JOIN.
  pr_url: string | null;
  pr_number: number | null;
  pr_state: string | null;
  pr_title: string | null;
  pr_head_sha: string | null;
  pr_observations?: unknown;
  pr_last_synced_at: string | null;
  pr_review_decision: string | null;
  review_decision_pending: boolean | null;
  pr_from_workspace: boolean | null;
};

type CloudCandidateRow = EnrichmentRow & {
  git_url: string | null;
  git_branch: string | null;
  /**
   * The tray's own liveness proof, selected alongside the candidate columns
   * with the same EXISTS clause the WHERE liveness predicate uses: true when
   * the session has a run with no `terminal_at` — the agent is working right
   * now, whatever the asynchronously-synced stored status says.
   */
  run_open: boolean;
};

/**
 * Fold an enriched row's flat PR columns into the `associatedPr` shape.
 * Returns `null` when there is no cache PR and no stored session link, so
 * callers can omit the key entirely instead of emitting `associatedPr: null`.
 */
function associatedPrFromRow(row: EnrichmentRow): z.infer<typeof associatedPrSchema> | null {
  return formatAssociatedPr(
    {
      platform: row.session_pr_platform,
      pr_url: row.session_pr_url,
      pr_number: row.session_pr_number,
      updated_at: row.updated_at,
      git_url: row.git_url,
      pr_link_verified_at: row.session_pr_verified_at,
    },
    {
      pr_url: row.pr_url,
      pr_number: row.pr_number,
      pr_state: row.pr_state,
      pr_title: row.pr_title,
      pr_head_sha: row.pr_head_sha,
      pr_observations: row.pr_observations,
      pr_last_synced_at: row.pr_last_synced_at,
      pr_review_decision: row.pr_review_decision,
      review_decision_pending: row.review_decision_pending,
      pr_from_workspace: row.pr_from_workspace,
    }
  );
}

/**
 * Resolve a cloud candidate's status. `cli_sessions_v2.status` syncs
 * asynchronously and reads `idle` (or null) while the agent works, so the
 * open run — the tray's own liveness proof (`cloud_agent_session_runs.
 * terminal_at IS NULL`) — wins: a non-attention stored status reports `busy`
 * while the run is open. Attention statuses and `retry` pass through
 * unchanged (a run open while the agent waits on the user must still show
 * needs-input, and a retrying session must still show retry), and a row
 * without an open run keeps its stored status, so the finished state
 * (terminal run + fresh idle) still reads idle in the warm-idle window.
 */
export function resolveCloudCandidateStatus(
  storedStatus: string | null | undefined,
  runOpen: boolean
): string {
  if (isAttentionStatusKind(storedStatus) || storedStatus === 'retry') {
    return storedStatus;
  }
  if (runOpen) {
    return 'busy';
  }
  return storedStatus ?? '';
}

function mapEnrichedHeartbeatSession(
  session: ActiveSession,
  row: EnrichmentRow | undefined
): ActiveSession {
  if (!row) {
    // Always emit the field, `null` included: an absent `organizationId` on
    // a client-cached row must mean "never server-attributed" and nothing
    // else, or the client filter cannot tell a heartbeat-inserted row apart
    // from a server-attributed personal one (D4/D6).
    return { ...session, organizationId: null };
  }
  const mapped: ActiveSession = {
    ...session,
    status: resolveActiveSessionStatus(session.status, row.status),
    // The tray title must be what a rename wrote, not what the CLI still
    // reports: nothing propagates a cloud rename back to the CLI, so the
    // heartbeat title stays stale forever. A NULL or blank title (ingest can
    // persist '' or whitespace) falls back to the live one.
    title: row.title?.trim() ? row.title : session.title,
    organizationId: row.organization_id,
    createdOnPlatform: row.created_on_platform ?? undefined,
    worktreeId: row.cloud_agent_worktree_id ?? undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
  if (row.last_activity_at != null) {
    mapped.lastActivityAt = row.last_activity_at;
  }
  delete mapped.statusUpdatedAt;
  const statusUpdatedAt =
    mapped.status !== row.status || row.status_updated_at == null
      ? null
      : timestampToIso(row.status_updated_at);
  if (statusUpdatedAt !== null) {
    mapped.statusUpdatedAt = statusUpdatedAt;
  }
  if (row.total_cost_microdollars != null) {
    mapped.totalCostMicrodollars = row.total_cost_microdollars;
  }
  if (row.cloud_agent_session_id != null) {
    mapped.cloudAgentSessionId = row.cloud_agent_session_id;
  }
  const associatedPr = associatedPrFromRow(row);
  if (associatedPr) {
    mapped.associatedPr = associatedPr;
  }
  return mapped;
}

function mapCloudCandidateRow(row: CloudCandidateRow): ActiveSession {
  const mapped: ActiveSession = {
    id: row.session_id,
    // Cloud rows have no live heartbeat: never route them through
    // resolveActiveSessionStatus.
    status: resolveCloudCandidateStatus(row.status, row.run_open),
    title: row.title ?? '',
    connectionId: CLOUD_AGENT_CONNECTION_ID,
    gitUrl: row.git_url ?? undefined,
    gitBranch: row.git_branch ?? undefined,
    createdOnPlatform: row.created_on_platform ?? undefined,
    worktreeId: row.cloud_agent_worktree_id ?? undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    // Key ALWAYS emitted, null included (D21) — mobile filter treats an
    // absent key as never-attributed and would hide personal cloud rows.
    organizationId: row.organization_id ?? null,
  };
  if (row.last_activity_at != null) {
    mapped.lastActivityAt = row.last_activity_at;
  }
  // The runtime id a client needs to address this session's own control plane
  // (a terminal in its sandbox). The candidate query already requires it; the
  // field stays optional here because only cloud rows carry one.
  if (row.cloud_agent_session_id != null) {
    mapped.cloudAgentSessionId = row.cloud_agent_session_id;
  }
  const statusUpdatedAt =
    mapped.status !== row.status || row.status_updated_at == null
      ? null
      : timestampToIso(row.status_updated_at);
  if (statusUpdatedAt !== null) {
    mapped.statusUpdatedAt = statusUpdatedAt;
  }
  if (row.total_cost_microdollars != null) {
    mapped.totalCostMicrodollars = row.total_cost_microdollars;
  }
  const associatedPr = associatedPrFromRow(row);
  if (associatedPr) {
    mapped.associatedPr = associatedPr;
  }
  return mapped;
}

/**
 * A hosted cloud session from Session Sync's summary index, in the same wire shape as a legacy
 * cloud candidate. The run state upgrades a non-attention status to `busy`, exactly like the
 * legacy path, and the workspace branch supplies the pull request badge.
 */
function mapHostedCandidate(candidate: HostedSessionCandidate): ActiveSession {
  const summary = candidate.summary;
  const runOpen =
    candidate.run?.latestRunStatus === 'queued' || candidate.run?.latestRunStatus === 'accepted';
  const status = resolveCloudCandidateStatus(summary.status, runOpen);
  const mapped: ActiveSession = {
    id: summary.sessionID,
    status,
    title: summary.title ?? '',
    connectionId: CLOUD_AGENT_CONNECTION_ID,
    ...(candidate.gitUrl === null ? {} : { gitUrl: candidate.gitUrl }),
    ...(candidate.gitBranch === null ? {} : { gitBranch: candidate.gitBranch }),
    ...(summary.createdOnPlatform === null ? {} : { createdOnPlatform: summary.createdOnPlatform }),
    createdAt: new Date(summary.createdAt).toISOString(),
    updatedAt: new Date(summary.updatedAt).toISOString(),
    lastActivityAt: new Date(summary.lastActivityAt).toISOString(),
    organizationId: summary.tenant.type === 'organization' ? summary.tenant.id : null,
    ...(candidate.worktreeId === null ? {} : { worktreeId: candidate.worktreeId }),
  };
  if (summary.cloudAgentSessionId !== null && summary.cloudAgentSessionId !== '') {
    mapped.cloudAgentSessionId = summary.cloudAgentSessionId;
  }
  if (summary.statusUpdatedAt !== null && status === summary.status) {
    mapped.statusUpdatedAt = new Date(summary.statusUpdatedAt).toISOString();
  }
  const pr = candidate.pr;
  if (pr !== null) {
    const associatedPr = formatAssociatedPr(
      {
        platform: 'github',
        pr_url: null,
        pr_number: null,
        updated_at: pr.updatedAt,
        git_url: pr.gitUrl,
        pr_link_verified_at: null,
      },
      {
        pr_url: pr.prUrl,
        pr_number: pr.prNumber,
        pr_state: pr.prState,
        pr_title: pr.prTitle,
        pr_head_sha: pr.prHeadSha,
        pr_observations: pr.prObservations,
        pr_last_synced_at: pr.prLastSyncedAt,
        pr_review_decision: pr.prReviewDecision,
        review_decision_pending: pr.reviewDecisionPending,
        pr_base_ref: pr.prBaseRef,
        stack_number: pr.stackNumber,
        stack_position: pr.stackPosition,
        stack_size: pr.stackSize,
        pr_from_workspace: true,
      }
    );
    if (associatedPr) mapped.associatedPr = associatedPr;
  }
  return mapped;
}

export type ListActiveSessionsInput = {
  userId: string;
  /**
   * Personal/organization context. `undefined` = no context filter (the
   * liveness-resolution callers), `null` = personal only, a uuid = that
   * organization. Mirrors `addOrganizationCondition` in
   * `cli-sessions-v2-router.ts`.
   */
  organizationId: string | null | undefined;
  /** When true, also merge live cloud-agent root sessions from Postgres. */
  includeCloudAgentSessions: boolean;
  /** Optional single-session filter forwarded to session-ingest and applied to its response. */
  sessionId?: string;
  /** Snapshot refreshes must fail rather than confirm partial/empty work on an upstream outage. */
  requireCompleteSnapshot?: boolean;
  /** Caller deadline; aborts the session-ingest fetch. */
  signal?: AbortSignal;
  /**
   * The earlier absolute deadline the caller already has (the mobile procedure
   * window). Both the read and merge phases may not end after it.
   */
  deadlineAt?: number;
};

/**
 * Total budget for one answer, from the worker read through the Postgres merge.
 *
 * Every phase used to be unbounded except the worker fetch, so a slow merge ran
 * past the point where the caller could still use the answer and the request
 * died without a response body. The answer is therefore built inside this
 * budget: each phase gets what is left, and a phase that runs out is degraded
 * (or reported as retryable) instead of holding the request open.
 */
const ACTIVE_SESSIONS_LIST_BUDGET_MS = 7_000;

/**
 * Share of the budget the session-ingest read may use before the merge stops
 * waiting on it. The heartbeat rows are only one half of the answer and the
 * cloud-agent rows come from Postgres, so a stalled worker must not be able to
 * spend the whole budget and leave the merge nothing: the remainder is what
 * makes a partial answer possible.
 */
const SESSION_INGEST_READ_BUDGET_MS = 4_500;
const REFUSAL_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** The merge phase that ran out of the answer's budget. */
type ActiveSessionsBudgetPhase = 'enrichment' | 'cloud_candidates';

/**
 * Raised when a merge phase runs out of the answer's budget. Its name is the
 * shared answer-budget contract, which is what keeps this retryable expiry out
 * of Sentry and counted in Axiom instead.
 */
class ActiveSessionsBudgetError extends Error {
  constructor(
    label: string,
    readonly phase: ActiveSessionsBudgetPhase
  ) {
    super(`${label} exceeded the active-sessions budget`);
    this.name = ANSWER_BUDGET_ERROR_NAME;
  }
}

/**
 * Await one Postgres read inside the answer's remaining budget.
 *
 * `work` is a thunk, not the built query: building a Drizzle query can throw
 * before any SQL runs, and that failure belongs to this phase, so it must
 * degrade like a rejected read instead of escaping the answer. The abandoned
 * query keeps its handlers, so a late settle is consumed instead of surfacing
 * as an unhandled rejection.
 */
async function withinRemainingBudget<T>(
  work: () => PromiseLike<T>,
  deadlineAt: number,
  label: string,
  phase: ActiveSessionsBudgetPhase
): Promise<T> {
  const budgetMs = deadlineAt - Date.now();
  const budgetError = new ActiveSessionsBudgetError(label, phase);
  if (budgetMs <= 0) throw budgetError;
  const expired = Promise.withResolvers<never>();
  const timer = setTimeout(() => expired.reject(budgetError), budgetMs);
  try {
    return await Promise.race([Promise.resolve(work()), expired.promise]);
  } finally {
    clearTimeout(timer);
  }
}

/** One read's result: the rows it returned, or the error that kept it from answering. */
type PhaseOutcome<T> = { ok: true; rows: T } | { ok: false; error: unknown };

/**
 * Start one read and settle it into a {@link PhaseOutcome}. This is what lets
 * two independent reads run concurrently: neither failure is a rejection its
 * caller must catch at the same await, and a phase that already decided the
 * answer never leaves the other read's rejection unhandled.
 */
async function startPhase<T>(
  work: () => PromiseLike<T>,
  deadlineAt: number,
  label: string,
  phase: ActiveSessionsBudgetPhase
): Promise<PhaseOutcome<T>> {
  try {
    return { ok: true, rows: await withinRemainingBudget(work, deadlineAt, label, phase) };
  } catch (error) {
    return { ok: false, error };
  }
}

/**
 * Whether a credential or secret read failed transiently, so a later attempt may
 * mint or read it. Walks `cause` chains because the failure can be wrapped.
 */
function isRetryableCredentialUnavailable(error: unknown): boolean {
  return (
    retryableServiceCredentialFailure(error) !== undefined ||
    isRetryableSecretUnavailableError(error)
  );
}

/**
 * One structured line with a fixed reason. A database error carries its SQL and
 * bound parameters, including user and session ids, so it never reaches the log.
 */
function logDatabaseReadFailure(read: 'enrichment' | 'cloud_candidates', error: unknown): void {
  console.warn(
    JSON.stringify({
      event: 'active_sessions_db_read_failed',
      read,
      reason: error instanceof ActiveSessionsBudgetError ? 'budget_exhausted' : 'read_failed',
    })
  );
}

function throwOrgContextFailure(error: unknown): never {
  // A phase that ran out of the answer's budget has not answered at all, so it
  // is retried rather than reported as a defect this control plane is unsure
  // about. The structured event is the countable record (Sentry drops this
  // class through the shared answer-budget contract); the phase says which read
  // spent the budget.
  if (error instanceof ActiveSessionsBudgetError) {
    // One JSON line: Axiom indexes it without matching free text, and it is the
    // only count of this expiry because Sentry drops the class.
    console.warn(
      JSON.stringify({
        event: 'active_sessions_list_budget_exhausted',
        phase: error.phase,
        budget: 'active_sessions_list',
      })
    );
    throw new TRPCError({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Active sessions took too long to resolve',
      cause: error,
    });
  }
  throw new TRPCError({
    code: 'INTERNAL_SERVER_ERROR',
    message: 'Failed to resolve the organization context for active sessions',
    cause: error,
  });
}

type CandidateReads = {
  cloudRead: Promise<PhaseOutcome<CloudCandidateRow[]>> | undefined;
  hostedRead: Promise<PhaseOutcome<HostedSessionCandidate[]>> | undefined;
};

function hasOpenCloudAgentRun(cloudAgentSessionId: SQLWrapper): SQL<boolean> {
  return sql<boolean>`EXISTS (
    SELECT 1 FROM ${cloud_agent_session_runs}
    WHERE ${cloud_agent_session_runs.cloud_agent_session_id} = ${cloudAgentSessionId}
      AND ${cloud_agent_session_runs.terminal_at} IS NULL
  )`;
}

/**
 * Cloud-agent candidate rows for one user and organization scope.
 *
 * The bounded `IN` filter narrows the scan to rows `livePredicate` admits, so a
 * user's stale cloud-session history stays out of the query: branch A matches
 * the open-run proof through `cloud_agent_session_id`, and branch B walks
 * `IDX_cli_sessions_v2_user_cloud_agent_live_recency` for the recency proof.
 */
export function cloudCandidateQuery({
  userId,
  organizationId,
}: {
  userId: string;
  organizationId: string | null | undefined;
}) {
  const orgPredicate =
    organizationId === null
      ? isNull(cli_sessions_v2.organization_id)
      : typeof organizationId === 'string'
        ? eq(cli_sessions_v2.organization_id, organizationId)
        : undefined;
  const sessionAssociatedPr =
    organizationId === null
      ? joinedUserSessionAssociatedPr
      : typeof organizationId === 'string'
        ? joinedOrganizationSessionAssociatedPr
        : joinedMixedSessionAssociatedPr;

  // Three proofs of life, because no single one covers a cloud session's
  // whole working life:
  // 1. An open run. `cloud_agent_session_runs` is written per message turn,
  //    so this is the strongest proof, and it is unbounded in time.
  // 2. A warm `idle` status. The status syncs asynchronously and reads
  //    `idle` while the agent works, so it is only a proof once the session
  //    has settled and within the recency window.
  // 3. Recorded session activity. A session between turns — or one whose
  //    current turn never got a run row — keeps a non-idle status (`busy`,
  //    `question`, `permission`) with no open run, so proofs 1 and 2 both
  //    fail while the agent is demonstrably working: `last_activity_at` is
  //    seconds old. Without this branch Active now drops such a session
  //    until it flips to idle and reappears in the warm-idle window, i.e.
  //    it shows up only "temporarily when finished".
  const livePredicate = or(
    hasOpenCloudAgentRun(cli_sessions_v2.cloud_agent_session_id),
    sql`${cloudAgentLiveRecencyAt(cli_sessions_v2)} > ${CLOUD_AGENT_LIVE_CUTOFF}`
  );

  const live_s = alias(cli_sessions_v2, 'live_s');
  const liveRoot = sql`${live_s.kilo_user_id} = ${userId} AND ${live_s.parent_session_id} IS NULL AND ${live_s.cloud_agent_session_id} IS NOT NULL`;
  // Express branch A as EXISTS (semi-join) rather than ANY(ARRAY(...)) so Postgres
  // picks the cheaper side per caller: callers with zero/few cloud sessions probe
  // by `kilo_user_id` without scanning other tenants' open runs, while heavy-history
  // callers invert the semi-join via `IDX_cloud_agent_session_runs_session_active` ->
  // `UQ_cli_sessions_v2_cloud_agent_session_id`.
  const boundedLivePredicate = sql`${cli_sessions_v2.session_id} IN (
    SELECT ${live_s.session_id}
    FROM ${cli_sessions_v2} AS ${live_s}
    WHERE ${liveRoot}
      AND ${hasOpenCloudAgentRun(live_s.cloud_agent_session_id)}
    UNION
    SELECT ${live_s.session_id}
    FROM ${cli_sessions_v2} AS ${live_s}
    WHERE ${liveRoot}
      AND ${cloudAgentLiveRecencyAt(live_s)} > ${CLOUD_AGENT_LIVE_CUTOFF}
  )`;

  return db
    .select({
      session_id: cli_sessions_v2.session_id,
      cloud_agent_worktree_id: cli_sessions_v2.cloud_agent_worktree_id,
      created_on_platform: cli_sessions_v2.created_on_platform,
      created_at: cli_sessions_v2.created_at,
      updated_at: cli_sessions_v2.updated_at,
      status: cli_sessions_v2.status,
      title: cli_sessions_v2.title,
      organization_id: cli_sessions_v2.organization_id,
      git_url: cli_sessions_v2.git_url,
      git_branch: cli_sessions_v2.git_branch,
      last_activity_at: cli_sessions_v2.last_activity_at,
      status_updated_at: cli_sessions_v2.status_updated_at,
      total_cost_microdollars: cli_sessions_v2.total_cost_microdollars,
      cloud_agent_session_id: cli_sessions_v2.cloud_agent_session_id,
      // The open-run proof alone, carried into the mapping: it is what
      // upgrades a non-attention stored status to `busy`
      // (`resolveCloudCandidateStatus`). The recency branches of
      // `livePredicate` admit rows whose stored status already reads busy.
      run_open: hasOpenCloudAgentRun(cli_sessions_v2.cloud_agent_session_id),
      session_pr_platform: cli_sessions_v2.platform,
      session_pr_url: cli_sessions_v2.pr_url,
      session_pr_number: cli_sessions_v2.pr_number,
      session_pr_verified_at: cli_sessions_v2.pr_link_verified_at,
      pr_url: sessionAssociatedPr.pr_url,
      pr_number: sessionAssociatedPr.pr_number,
      pr_state: sessionAssociatedPr.pr_state,
      pr_title: sessionAssociatedPr.pr_title,
      pr_head_sha: sessionAssociatedPr.pr_head_sha,
      pr_observations: sessionAssociatedPr.pr_observations,
      pr_last_synced_at: sessionAssociatedPr.pr_last_synced_at,
      pr_review_decision: sessionAssociatedPr.pr_review_decision,
      review_decision_pending: sessionAssociatedPr.review_decision_pending,
      pr_from_workspace: sessionAssociatedPr.pr_from_workspace,
    })
    .from(cli_sessions_v2)
    .leftJoin(
      cloud_agent_worktrees,
      and(
        eq(cloud_agent_worktrees.worktree_id, cli_sessions_v2.cloud_agent_worktree_id),
        isNull(cloud_agent_worktrees.deletion_started_at)
      )
    )
    .leftJoinLateral(sessionAssociatedPr, sql`true`)
    .where(
      and(
        eq(cli_sessions_v2.kilo_user_id, userId),
        isNull(cli_sessions_v2.parent_session_id),
        isNotNull(cli_sessions_v2.cloud_agent_session_id),
        orgPredicate,
        organizationId === undefined
          ? activeOrganizationAccessSql(cli_sessions_v2.organization_id, userId)
          : undefined,
        livePredicate,
        boundedLivePredicate
      )
    )
    .orderBy(desc(cli_sessions_v2.created_at))
    .limit(CLOUD_AGENT_CANDIDATE_LIMIT);
}

/**
 * Start the two candidate reads that do not depend on the heartbeat rows.
 * Both settle into {@link PhaseOutcome} values through {@link startPhase}, so
 * a failure or a speculative read abandoned by an ingest failure never becomes
 * an unhandled rejection.
 */
function startCandidateReads({
  userId,
  organizationId,
  includeCloudAgentSessions,
  deadlineAt,
}: {
  userId: string;
  organizationId: string | null | undefined;
  includeCloudAgentSessions: boolean;
  deadlineAt: number;
}): CandidateReads {
  if (!includeCloudAgentSessions) {
    return { cloudRead: undefined, hostedRead: undefined };
  }
  /**
   * Phase 2c — hosted candidates from Session Sync's summary index. Only an explicit scope
   * addresses one tenant Durable Object; an unfiltered caller keeps the legacy rows, which span
   * every tenant the caller belongs to.
   */
  let hostedRead: Promise<PhaseOutcome<HostedSessionCandidate[]>> | undefined;
  if (organizationId !== undefined && hostedSummariesConfigured()) {
    hostedRead = startPhase(
      async () => {
        const result = await readHostedSessionCandidates(db, {
          userId,
          organizationId,
          // Session Sync caps one summary page at 200; the reader follows nextCursor for the rest.
          limit: SESSION_SYNC_LIST_MAX_LIMIT,
          activeOrRecentSince: Date.now() - 15 * 60_000,
          deadlineAt,
        });
        if (!result.ok) {
          throw new HostedCandidatesReadError(
            result.failure?.reason ?? 'summaries_unavailable',
            result.failure?.status ?? null
          );
        }
        return result.candidates;
      },
      deadlineAt,
      'hosted cloud-agent candidates',
      'cloud_candidates'
    );
  }
  const cloudRead = startPhase(
    () => cloudCandidateQuery({ userId, organizationId }),
    deadlineAt,
    'live cloud-agent candidates',
    'cloud_candidates'
  );
  return { cloudRead, hostedRead };
}

/** Mint for Session Ingest only, never forward an incoming Kilo API bearer. */
type MintRosterToken = (organizationId: string | null, signal: AbortSignal) => Promise<string>;

export async function listScopedRoster(
  mint: MintRosterToken,
  organizationId: string | null,
  signal: AbortSignal
) {
  const token = await mint(organizationId, signal);
  const url = new URL(`${SESSION_INGEST_WORKER_URL}${SCOPED_ACTIVE_SESSIONS_PATH}`);
  if (organizationId !== null) url.searchParams.set('organizationId', organizationId);

  let raw: unknown;
  try {
    const response = await fetchWithinBudget(
      url.toString(),
      { headers: { Authorization: `Bearer ${token}` }, signal, redirect: 'error' },
      { budgetMs: CONTROL_PLANE_UPSTREAM_BUDGET_MS }
    );
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      if (response.status === 503 || response.status === 504) {
        throw new TRPCError({
          code: 'SERVICE_UNAVAILABLE',
          message: 'Session ingest is unavailable',
        });
      }
      throw new TRPCError({
        code: 'BAD_GATEWAY',
        message: `Session ingest worker returned ${response.status}`,
      });
    }
    raw = await readJsonWithinBudget(
      response,
      CONTROL_PLANE_UPSTREAM_BUDGET_MS,
      CONTROL_PLANE_UPSTREAM_BUDGET_MS,
      signal
    );
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    if (error instanceof ServiceFetchTimeoutError) {
      console.warn({
        event: 'active_sessions_upstream_timeout',
        operation: 'instances',
        stage: error.stage,
        budget: 'control_plane_upstream',
      });
    }
    if (error instanceof SyntaxError) {
      throw new TRPCError({
        code: 'BAD_GATEWAY',
        message: 'Invalid scoped roster response from session ingest',
        cause: error,
      });
    }
    throw new TRPCError({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Session ingest is unavailable',
      cause: error,
    });
  }
  const parsed = scopedRosterResponseSchema.safeParse(raw);
  if (!parsed.success) {
    throw new TRPCError({
      code: 'BAD_GATEWAY',
      message: 'Invalid scoped roster response from session ingest',
      cause: parsed.error,
    });
  }
  if (parsed.data.sessions.some(row => row.organizationId !== organizationId)) {
    throw new TRPCError({
      code: 'BAD_GATEWAY',
      message: 'Invalid scoped roster response from session ingest',
      cause: new Error('Cross-tenant session row returned by session ingest'),
    });
  }
  return parsed.data;
}

/**
 * Fetch + parse + enrich the active sessions list for a user. This is the
 * extracted core of the tRPC `activeSessions.list` procedure: it takes no
 * tRPC context so the snapshot builder and other server-side callers can use
 * it directly. The router owns `ensureOrganizationAccess` before calling.
 */
export async function listActiveSessions(
  input: ListActiveSessionsInput,
  mintRosterToken?: MintRosterToken
): Promise<{ sessions: ActiveSession[] }> {
  if (!mintRosterToken) return listHeartbeatAndCloudSessions(input);

  // Only a Session Ingest UTS credential can read /api/sessions/active/scoped.
  // Never widen an omitted tenant or substitute the heartbeat result on a scoped refusal.
  const organizationId = input.organizationId?.toLowerCase() ?? null;
  const remaining = (input.deadlineAt ?? Infinity) - Date.now();
  const timeout =
    remaining <= 0
      ? AbortSignal.abort(new DOMException('Scoped roster deadline exceeded', 'TimeoutError'))
      : AbortSignal.timeout(Math.ceil(Math.min(CONTROL_PLANE_UPSTREAM_BUDGET_MS, remaining)));
  const signal = input.signal ? AbortSignal.any([input.signal, timeout]) : timeout;
  const [roster, compatibility] = await Promise.all([
    listScopedRoster(mintRosterToken, organizationId, signal),
    // VS Code and CLI hosts still on /api/user/cli publish only to UserConnectionDO.
    listHeartbeatAndCloudSessions({ ...input, organizationId }).then(
      value => ({ ok: true as const, value }),
      error => ({ ok: false as const, error })
    ),
  ]);
  const sessions: ActiveSession[] = [];
  for (const row of roster.sessions) {
    if (row.parentSessionId !== null) continue;
    if (input.sessionId !== undefined && row.sessionId !== input.sessionId) continue;
    sessions.push({
      id: row.sessionId,
      organizationId,
      title: row.title ?? 'Untitled session',
      status: row.status ?? 'idle',
      connectionId: row.connectionId,
      scopedRosterWorktreeId: row.worktreeId,
      scopedRosterFence: row.fence,
      createdOnPlatform: row.createdOnPlatform ?? undefined,
      lastActivityAt: row.lastActivityAt ?? undefined,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    });
  }
  if (!compatibility.ok) {
    const { error } = compatibility;
    if (sessions.length > 0 && !input.requireCompleteSnapshot) {
      console.warn({
        event: 'active_sessions_legacy_merge_failed',
        scopedCount: sessions.length,
        errorClass: error instanceof Error ? error.name : 'UnknownError',
      });
      return { sessions };
    }
    if (error instanceof TRPCError && error.code === 'SERVICE_UNAVAILABLE') throw error;
    throw new TRPCError({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Active sessions are temporarily unavailable',
      cause: error,
    });
  }
  // Prefer the scoped interrupt fence over a duplicate heartbeat.
  if (!sessions.length) return compatibility.value;
  const scopedIds = new Set(sessions.map(session => session.id));
  for (const session of compatibility.value.sessions) {
    if (!scopedIds.has(session.id)) sessions.push(session);
  }
  return { sessions };
}

async function listHeartbeatAndCloudSessions({
  userId,
  organizationId,
  includeCloudAgentSessions,
  sessionId,
  requireCompleteSnapshot = false,
  signal,
  deadlineAt,
}: ListActiveSessionsInput): Promise<{ sessions: ActiveSession[] }> {
  const mergeDeadlineAt = Math.min(
    Date.now() + ACTIVE_SESSIONS_LIST_BUDGET_MS,
    deadlineAt ?? Number.POSITIVE_INFINITY
  );
  const readDeadlineAt = Math.min(
    Date.now() + SESSION_INGEST_READ_BUDGET_MS,
    deadlineAt ?? Number.POSITIVE_INFINITY
  );
  // Normal list callers retain best-effort behavior. Background snapshots
  // require an authoritative read so outages never erase last-known work.
  let parsed: { sessions: ActiveSession[] } = { sessions: [] };
  /**
   * The worker read could not answer. The full merge is still built (an empty
   * heartbeat part is a real part of it), but the caller learns about the read
   * failure at the end instead of receiving a bare `{ sessions: [] }` — that
   * body is indistinguishable on the wire from a user with nothing running,
   * and the tray must not report live work as gone.
   */
  let upstreamReadFailed = false;

  if (!SESSION_INGEST_WORKER_URL) {
    // A sender switched away from `legacy` expects a service credential, so a
    // missing destination is a configuration failure there rather than the
    // legacy "no source" state the branches below answer.
    assertSessionIngestWebDestination();
    if (requireCompleteSnapshot) {
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: 'Session ingest is not configured',
      });
    }
    if (!includeCloudAgentSessions) {
      return { sessions: [] as ActiveSession[] };
    }
    // An unconfigured source cannot have live CLI rows at all, so the empty
    // heartbeat part is complete; the cloud merge below still runs.
  }

  // The candidate reads do not depend on the heartbeat rows, so start them
  // before the session-ingest credential, fetch and body read. A caller that
  // already aborted must not open speculative database reads; a caller whose
  // deadline has elapsed still gets the phase's own budget classification
  // without touching Postgres.
  const { cloudRead, hostedRead } =
    signal?.aborted === true
      ? { cloudRead: undefined, hostedRead: undefined }
      : startCandidateReads({
          userId,
          organizationId,
          includeCloudAgentSessions,
          deadlineAt: mergeDeadlineAt,
        });

  if (SESSION_INGEST_WORKER_URL) {
    // The read's budget starts before the credential read, so a cold STS mint
    // and the fetch it precedes share `SESSION_INGEST_READ_BUDGET_MS` instead
    // of adding up, and the merge keeps its share of the answer's budget. A
    // caller that already holds an earlier deadline (the mobile procedure
    // window) caps the whole read at it.
    let stage: 'operation' | 'fetch_headers' | 'response_body' = 'operation';
    let upstreamStatus: number | undefined;
    // A session list is an idempotent read: one replay after a connect that
    // delivered nothing recovers a transient stall inside the same 4.5-second
    // budget. The handle records whether a replay was dispatched, so a
    // procedure outcome is logged only for a retried call, and exactly once.
    const retry = createWorkerConnectRetryCall({
      destination: 'session-ingest',
      procedure: 'active_sessions_list',
    });
    let retryOutcomeLogged = false;
    const logRetriedProcedure = (outcome: WorkerConnectProcedureOutcome): void => {
      if (retryOutcomeLogged || !retry.dispatched) return;
      retryOutcomeLogged = true;
      logWorkerConnectProcedure({
        destination: retry.destination,
        procedure: retry.procedure,
        ...outcome,
      });
    };
    const logRetriedFailure = (error: unknown): void => {
      if (!retry.dispatched) return;
      if (error instanceof ServiceFetchTimeoutError) {
        logRetriedProcedure({ outcome: 'expiry' });
      } else if (signal?.aborted === true) {
        logRetriedProcedure({ outcome: 'cancellation' });
      } else {
        logRetriedProcedure({ outcome: 'error', errorKind: 'transport' });
      }
    };
    try {
      // Both phases are bounded and both failures land in the same handler: a
      // refused sender or a mint that does not settle is this read's failure,
      // so it degrades (or is reported as retryable) like any other upstream
      // failure instead of escaping, and never sends the legacy credential. The
      // caller's own deadline ends its wait here too, without cancelling the
      // shared mint the process keeps for later answers.
      const credential = sessionIngestWebRequest(
        sessionId === undefined
          ? ACTIVE_SESSIONS_PATH
          : `${ACTIVE_SESSIONS_PATH}?sessionId=${encodeURIComponent(sessionId)}`,
        userId,
        STS_SESSION_INGEST_ACTIVE_SESSIONS_READ
      );
      const { url, init } = await withinBudget(
        signal === undefined ? credential : untilAborted(credential, signal),
        readDeadlineAt - Date.now()
      );

      // A credential that answered at the deadline leaves nothing to dispatch
      // with: the read failed before the fetch could start, so it is reported
      // against the operation that spent the budget rather than as a fetch that
      // ran out.
      const remainingBudgetMs = readDeadlineAt - Date.now();
      if (remainingBudgetMs <= 0) {
        throw new ServiceFetchTimeoutError(0, SESSION_INGEST_READ_BUDGET_MS, 'operation');
      }

      // Bounded: a session-ingest worker that never answers aborts inside what
      // the credential left of the budget and rejects with
      // `ServiceFetchTimeoutError`, which the catch below already degrades
      // exactly as any other upstream failure does. The cap leaves the merge
      // its own share of the answer's budget, and the body is read inside what
      // the headers left of it: a worker that sends headers and then stalls the
      // body must not hold the answer open either.
      stage = 'fetch_headers';
      const response = await fetchWithinBudget(
        url,
        {
          ...init,
          signal,
        },
        {
          budgetMs: remainingBudgetMs,
          connectRetry: retry,
        }
      );

      upstreamStatus = response.status;
      if (!response.ok) {
        logRetriedProcedure({
          outcome: 'error',
          errorKind: 'transport',
          statusClass: statusClassOf(response.status),
        });
        await response.body?.cancel().catch(() => undefined);
        if (requireCompleteSnapshot) {
          const refusalId = response.redirected
            ? null
            : response.headers.get(ACTIVE_SESSIONS_REFUSAL_ID_HEADER);
          throw new ActiveSessionsReadError({
            reason: 'upstream_non_ok',
            stage,
            upstreamStatus,
            refusalId: refusalId && REFUSAL_ID_PATTERN.test(refusalId) ? refusalId : undefined,
          });
        }
        console.warn(`[active-sessions] fetch failed: ${response.status} ${response.statusText}`);
        // The merged answer decides at the end of this function (see
        // `upstreamReadFailed`): an empty one here would read as "nothing
        // runs", with or without the cloud merge.
        upstreamReadFailed = true;
      } else {
        stage = 'response_body';
        const raw = await readJsonWithinBudget(
          response,
          readDeadlineAt - Date.now(),
          SESSION_INGEST_READ_BUDGET_MS,
          signal
        );
        const validated = activeSessionsResponseSchema.safeParse(raw);
        if (!validated.success) {
          if (requireCompleteSnapshot) {
            throw new ActiveSessionsReadError({ reason: 'invalid_schema', stage, upstreamStatus });
          }
          throw validated.error;
        }
        parsed =
          sessionId === undefined
            ? validated.data
            : { sessions: validated.data.sessions.filter(session => session.id === sessionId) };
        logRetriedProcedure({ outcome: 'completed' });
      }
    } catch (error) {
      logRetriedFailure(error);
      if (requireCompleteSnapshot) {
        if (error instanceof ActiveSessionsReadError) throw error;
        if (error instanceof ServiceFetchTimeoutError) {
          throw new ActiveSessionsReadError({
            reason: 'read_deadline',
            stage: error.stage,
            upstreamStatus,
          });
        }
        if (
          stage === 'response_body' &&
          upstreamStatus !== undefined &&
          error instanceof SyntaxError
        ) {
          throw new ActiveSessionsReadError({ reason: 'invalid_json', stage, upstreamStatus });
        }
        if (stage === 'operation') {
          throw new ActiveSessionsReadError(
            {
              reason: isRetryableCredentialUnavailable(error)
                ? 'credential_unavailable'
                : 'credential_failure',
              stage,
            },
            error
          );
        }
        throw new ActiveSessionsReadError({ reason: 'transport_failure', stage, upstreamStatus });
      }
      if (error instanceof ServiceFetchTimeoutError) {
        console.warn({
          event: 'active_sessions_list_timeout',
          stage: error.stage,
          budget: 'session_ingest_active_sessions_read',
        });
      }
      if (!(error instanceof ServiceFetchTimeoutError)) {
        console.warn('[active-sessions] error:', error);
      }
      // Same reason as the non-OK branch above: an unreachable worker must not
      // read as "nothing runs", with or without the cloud merge.
      upstreamReadFailed = true;
    }
  }

  // Phases 2a (heartbeat enrichment) and 2b (cloud candidates) are independent
  // Postgres reads over the same user's rows: neither consumes the other's
  // output, and the one merge dependency — `heartbeatIds`, which keeps a
  // CLI-adopted row from being merged twice — is applied after both settle.
  // They therefore run concurrently under the answer's single deadline.
  // Sequentially, the enrichment read spent that deadline first and the cloud
  // read started with whatever was left; at ~0 ms it failed as a budget
  // timeout before its (fast) query could answer, which turned an
  // organization-filtered list into SERVICE_UNAVAILABLE for a reason the user
  // could not act on.
  //
  // Concurrency costs one extra pool connection per answer while both run. The
  // alternative — reserving a slice for the second read — only bounds the loss
  // and would still add the two reads' latencies together.
  const ids = parsed.sessions.map(s => s.id);

  if (ids.length === 0 && !includeCloudAgentSessions && !upstreamReadFailed) {
    // Flag-off empty heartbeats: today's short-circuit (no DB). Skipped when
    // the worker read failed, because the closing guard must report that
    // instead of answering an empty list that reads as "nothing runs".
    return parsed;
  }

  // Phase 2a — Query 1: enrich heartbeat sessions from cli_sessions_v2.
  // Independent outcome from Query 2 (D16). Skipped when there are no
  // heartbeat ids (never an empty inArray).
  const enrichmentRead =
    ids.length > 0
      ? startPhase(
          () =>
            db
              .select({
                session_id: cli_sessions_v2.session_id,
                cloud_agent_session_id: cli_sessions_v2.cloud_agent_session_id,
                cloud_agent_worktree_id: cli_sessions_v2.cloud_agent_worktree_id,
                created_on_platform: cli_sessions_v2.created_on_platform,
                created_at: cli_sessions_v2.created_at,
                updated_at: cli_sessions_v2.updated_at,
                status: cli_sessions_v2.status,
                title: cli_sessions_v2.title,
                organization_id: cli_sessions_v2.organization_id,
                organization_is_accessible: activeOrganizationAccessSql(
                  cli_sessions_v2.organization_id,
                  userId
                ),
                git_url: cli_sessions_v2.git_url,
                last_activity_at: cli_sessions_v2.last_activity_at,
                status_updated_at: cli_sessions_v2.status_updated_at,
                total_cost_microdollars: cli_sessions_v2.total_cost_microdollars,
                session_pr_platform: cli_sessions_v2.platform,
                session_pr_url: cli_sessions_v2.pr_url,
                session_pr_number: cli_sessions_v2.pr_number,
                session_pr_verified_at: cli_sessions_v2.pr_link_verified_at,
                pr_url: joinedMixedSessionAssociatedPr.pr_url,
                pr_number: joinedMixedSessionAssociatedPr.pr_number,
                pr_state: joinedMixedSessionAssociatedPr.pr_state,
                pr_title: joinedMixedSessionAssociatedPr.pr_title,
                pr_head_sha: joinedMixedSessionAssociatedPr.pr_head_sha,
                pr_observations: joinedMixedSessionAssociatedPr.pr_observations,
                pr_last_synced_at: joinedMixedSessionAssociatedPr.pr_last_synced_at,
                pr_review_decision: joinedMixedSessionAssociatedPr.pr_review_decision,
                review_decision_pending: joinedMixedSessionAssociatedPr.review_decision_pending,
                pr_from_workspace: joinedMixedSessionAssociatedPr.pr_from_workspace,
              })
              .from(cli_sessions_v2)
              .leftJoin(
                cloud_agent_worktrees,
                and(
                  eq(cloud_agent_worktrees.worktree_id, cli_sessions_v2.cloud_agent_worktree_id),
                  isNull(cloud_agent_worktrees.deletion_started_at)
                )
              )
              .leftJoinLateral(joinedMixedSessionAssociatedPr, sql`true`)
              .where(
                and(
                  eq(cli_sessions_v2.kilo_user_id, userId),
                  inArray(cli_sessions_v2.session_id, ids)
                )
              ),
          mergeDeadlineAt,
          'active-session enrichment',
          'enrichment'
        )
      : undefined;

  // Phase 2a outcome: enrich the heartbeat rows, or degrade exactly as before.
  let enrichmentRows: EnrichmentRow[] = [];
  let enrichmentFailed = false;
  if (enrichmentRead) {
    const enrichment = await enrichmentRead;
    if (enrichment.ok) {
      enrichmentRows = enrichment.rows;
    } else {
      logDatabaseReadFailure('enrichment', enrichment.error);
      // Attribution is unknowable without the join. An unfiltered caller (web,
      // `resolveSession`) keeps the existing best-effort unenriched passthrough —
      // a DB blip must not collapse its list. A filtered caller cannot be
      // answered at all: calling every row personal would lie (breaking AC 1)
      // and returning an empty list would silently blank the tray with no
      // explanation. So fail the query and let the client's already-shipped
      // retryable state handle it (D11).
      if (organizationId === undefined) {
        enrichmentFailed = true;
        if (!includeCloudAgentSessions) {
          return parsed;
        }
      } else {
        throwOrgContextFailure(enrichment.error);
      }
    }
  }

  let sessions: ActiveSession[];
  if (enrichmentFailed) {
    // Unfiltered + flag on: keep wire rows unenriched, still attempt cloud.
    sessions = [...parsed.sessions];
  } else {
    const byId = new Map(enrichmentRows.map(r => [r.session_id, r]));
    sessions = [];
    for (const session of parsed.sessions) {
      const row = byId.get(session.id);
      // No `cli_sessions_v2` row → unattributable → personal. Filtering in SQL
      // cannot tell that case apart from "belongs to an organization the caller
      // can no longer access", so the access decision is made after enrichment:
      // a former-organization row must be dropped, not relabelled personal.
      const rowOrganizationId = row?.organization_id ?? null;
      if (organizationId !== undefined && rowOrganizationId !== organizationId) {
        continue;
      }
      if (organizationId === undefined && row && !row.organization_is_accessible) {
        continue;
      }
      sessions.push(mapEnrichedHeartbeatSession(session, row));
    }
  }

  // Phase 2b outcome: merge the candidates read started before phase 2a was
  // awaited. An unfiltered caller keeps its heartbeat rows when this read
  // fails; a filtered caller cannot be answered without it (D16).
  // The rows the heartbeat phase already owns. Both later phases defer to them: a CLI row keeps
  // its real connectionId and live status, so a cloud or hosted candidate never replaces it.
  const heartbeatIds = new Set(sessions.map(s => s.id));
  if (cloudRead) {
    const cloud = await cloudRead;
    if (!cloud.ok) {
      logDatabaseReadFailure('cloud_candidates', cloud.error);
      if (organizationId !== undefined) {
        throwOrgContextFailure(cloud.error);
      }
      // Unfiltered: skip cloud merge, return heartbeat rows as built.
    } else {
      for (const row of cloud.rows) {
        // CLI adoption wins: keep the worker row's real connectionId/status.
        if (heartbeatIds.has(row.session_id)) continue;
        sessions.push(mapCloudCandidateRow(row));
      }
    }
  }

  // Phase 2c outcome: hosted sessions Session Sync holds. A failure degrades to the legacy
  // candidates above; the merged answer never claims that nothing runs because this read failed.
  if (hostedRead) {
    const hosted = await hostedRead;
    if (!hosted.ok) {
      // A structured line with a fixed reason: a database error can carry parameters, including
      // identifiers, so the caught error never reaches the log.
      const reason =
        hosted.error instanceof HostedCandidatesReadError
          ? hosted.error.reason
          : hosted.error instanceof ActiveSessionsBudgetError
            ? 'budget_exhausted'
            : 'read_failed';
      console.warn(JSON.stringify({ event: 'active_sessions_hosted_unavailable', reason }));
      // A snapshot caller must not take a partial tray for an authoritative one.
      if (requireCompleteSnapshot) {
        throw new TRPCError({
          code: 'SERVICE_UNAVAILABLE',
          message: 'Active sessions are unavailable',
          cause: hosted.error,
        });
      }
    } else {
      // Session Sync owns a hosted chat's status and title, so its summary wins over a stale
      // legacy row for the same chat. A heartbeat row is not stale: it keeps the real connection.
      const hostedIds = new Set(hosted.rows.map(candidate => candidate.summary.sessionID));
      sessions = sessions.filter(
        session => !hostedIds.has(session.id) || heartbeatIds.has(session.id)
      );
      for (const candidate of hosted.rows) {
        if (heartbeatIds.has(candidate.summary.sessionID)) continue;
        sessions.push(mapHostedCandidate(candidate));
      }
    }
  }

  // Apply the single-session filter before the outage guard: an unrelated
  // cloud or hosted row must not turn a failed worker read into an empty,
  // authoritative-looking roster for the requested session.
  if (sessionId !== undefined) {
    sessions = sessions.filter(session => session.id === sessionId);
  }

  // The merged list is built now, so an empty answer is only authoritative
  // when the worker read succeeded. Snapshot callers already threw on the
  // failed read above, so this decides the remaining best-effort callers: an
  // empty merged list is not proof that nothing runs.
  if (upstreamReadFailed && sessions.length === 0) {
    throw new TRPCError({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Session ingest is unavailable',
    });
  }

  return { sessions };
}
