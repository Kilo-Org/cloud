/**
 * D1 persistence for paid benchmark case runs.
 *
 * Billing is just-in-time: the native usage writer bills each model request against the
 * one account attached to it. D1 owns measurement safety and read-only accounting; it
 * never sends a charge, a hold or a release.
 *
 * The unit of work is one model request: (engine identity, concrete model, variant,
 * repetition, case, generation). `benchmark_case_runs` is the cross-run fence: its
 * primary key plus `generation` decide who may measure a case, and every transition is
 * conditioned on (executor run, token, generation) so an old callback cannot touch a
 * newer attempt.
 *
 * Payer assignment is per model request, not per payer: exactly one account is
 * `attached` to a generation, chosen deterministically round-robin among distinct
 * active payer accounts. A known pre-provider payment refusal `detach`es it and lets the
 * next account be assigned for the same request; once usage is `accepted` (or the
 * attempt is uncertain) it is never reassigned. If the platform requested the case
 * before an account was attached, the sticky platform row pays it instead; a later
 * platform latch never retroactively covers an earlier user row.
 *
 * Mutators return prepared statements so callers put them in the same `db.batch` as
 * their own writes. D1 runs a batch as one transaction, so no read-then-write split of
 * the payer set or the case result is possible.
 */
import type {
  PaidBenchmarkCaseStatus,
  PaidBenchmarkPauseReason,
  PaidBenchmarkProgress,
} from '@kilocode/auto-routing-contracts';
import {
  BENCHMARK_PLATFORM_PROJECT_ID,
  PaidBenchmarkCaseStatusSchema,
  isPaidBenchmarkLiveRequestStatus,
} from '@kilocode/auto-routing-contracts';
import {
  activePlatformRequestedProfileSql,
  PAID_BENCHMARK_ACTIVE_REQUEST_STATUSES_SQL,
  PAID_BENCHMARK_LIVE_REQUEST_STATUSES_SQL,
  type PaidBenchmarkRequestCaseRowStatus,
  type PaidBenchmarkRequestRowStatus,
  type PaidBillingOutboxKind,
  type PaidBillingOutboxStatus,
  type PaidCasePayerStatus,
  type PaidCaseRunRowStatus,
  type PaidModelRequestState,
} from './db-schema';
import { STAGE_SLICE_MAX_SLOTS } from './d1-limits';
import { formatError } from './error-log';
import { liveBenchmarkRunSql, readyProfileSql } from './profile-readiness';
import { LIVE_BENCHMARK_CHUNK_STATUS_SQL } from './profile-entry-claims';
import { permanentProfileFailureMatchSql, permanentProfileFailureSql } from './profile-failure';
import {
  SCHEDULER_SETTLED_RUN_PREDICATE,
  SCHEDULER_UNRECORDED_FAILED_CHUNK_PREDICATE,
  SCHEDULER_UNSETTLED_CHUNK_PREDICATE,
} from './scheduler';
import {
  deciderRunScopeSql,
  minimumPromptRevisionFloorSql,
  pendingOutputUngradedSql,
  profileInvalidationFenceSql,
  reusablePendingOutputPayloadSql,
  usableGradedResultSql,
} from './case-reuse-predicates';
import {
  livePendingRecoveryCondition,
  recoverablePendingOutputPayloadSql,
  settledPendingRecoveryCutoffIso,
} from './settled-pending-recovery';

export {
  recoverablePendingOutputPayloadSql,
  SETTLED_PENDING_RECOVERY_WINDOW_MS,
} from './settled-pending-recovery';

export type PaidCreditOwner = {
  ownerType: 'user' | 'organization';
  ownerId: string;
};

export type PaidCaseKey = {
  engineIdentity: string;
  model: string;
  /** Storage variant key; '' means the default variant. */
  variant: string;
  rep: number;
  caseId: string;
};

/** The exact generation a transition is allowed to act on. */
export type PaidCaseGeneration = {
  runId: string;
  token: string;
  generation: number;
};

export type PaidCaseRunRow = {
  engine_identity: string;
  model: string;
  variant: string;
  rep: number;
  case_id: string;
  status: PaidCaseRunRowStatus;
  generation: number;
  executor_run_id: string | null;
  executor_token: string | null;
  platform_covered: number;
  result_usable: number;
  cost_microdollars: number | null;
  settlement_id: string | null;
  failure_reason: string | null;
  created_at: string;
  updated_at: string;
  started_at: string | null;
  settled_at: string | null;
};

export type PaidCasePayerRow = {
  engine_identity: string;
  model: string;
  variant: string;
  rep: number;
  case_id: string;
  generation: number;
  owner_type: 'user' | 'organization';
  owner_id: string;
  request_id: string;
  status: PaidCasePayerStatus;
  reason: string | null;
  created_at: string;
  updated_at: string;
};

export type PaidModelRequestRow = {
  id: string;
  engine_identity: string;
  model: string;
  variant: string;
  rep: number;
  case_id: string;
  generation: number;
  pool_request_id: string | null;
  state: PaidModelRequestState;
  assignment_id: string | null;
  api: string | null;
  executor_user_id: string | null;
  project_id: string | null;
  usage_id: string | null;
  platform_organization_id: string | null;
  owner_type: 'user' | 'organization' | null;
  owner_id: string | null;
  platform_covered: number;
  reason: string | null;
  created_at: string;
  updated_at: string;
};

export type PaidAttemptUsageRow = {
  usage_id: string;
  request_id: string;
  engine_identity: string;
  model: string;
  variant: string;
  rep: number;
  case_id: string;
  generation: number;
  owner_type: 'user' | 'organization';
  owner_id: string;
  microdollars: number;
  platform_covered: number;
  created_at: string;
};

export type PaidBenchmarkRequestRow = {
  id: string;
  owner_type: 'user' | 'organization';
  owner_id: string;
  organization_id: string | null;
  router: string;
  router_id: string;
  pool_version: string;
  engine_identity: string;
  status: PaidBenchmarkRequestRowStatus;
  quote_id: string;
  estimate_microdollars: number;
  maximum_microdollars: number;
  charged_microdollars: number;
  plan_cases: number;
  staged_cases: number;
  /** When staging last added a slot; null until the first staged slot. */
  last_staged_at: string | null;
  pause_reason: PaidBenchmarkPauseReason | null;
  actor_user_id: string;
  context: string;
  created_at: string;
  updated_at: string;
  activated_at: string | null;
  paused_at: string | null;
  completed_at: string | null;
  failure_reason: string | null;
  failure_retryable: number;
};

export type PaidBenchmarkQuoteRow = {
  id: string;
  owner_type: 'user' | 'organization';
  owner_id: string;
  organization_id: string | null;
  router: string;
  router_id: string;
  pool_version: string;
  engine_identity: string;
  context: string;
  plan: string;
  estimate_microdollars: number;
  maximum_microdollars: number;
  plan_cases: number;
  expires_at: string;
  started_request_id: string | null;
  created_at: string;
  updated_at: string;
};

export type PaidBillingOutboxRow = {
  seq: number;
  id: string;
  kind: PaidBillingOutboxKind;
  request_id: string;
  case_engine_identity: string | null;
  case_model: string | null;
  case_variant: string | null;
  case_rep: number | null;
  case_id: string | null;
  owner_type: 'user' | 'organization';
  owner_id: string;
  amount_microdollars: number;
  status: PaidBillingOutboxStatus;
  attempts: number;
  available_at: number;
  created_at: number;
  updated_at: number;
  delivered_at: number | null;
  last_error: string | null;
};

export type PaidCaseRunClaimOutcome = 'started' | 'attached' | 'reused' | 'fenced';

export type PaidCaseRunClaim = {
  outcome: PaidCaseRunClaimOutcome;
  /** The case run after the claim batch; null when no fence row exists yet. */
  run: PaidCaseRunRow | null;
};

export type PaidCaseEnqueueOutcome = 'queued' | 'reused' | 'closed';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** The gateway's assignment, model-request and usage ids are UUIDs; reject anything else. */
function assertUuid(name: string, value: string): void {
  if (!UUID_PATTERN.test(value)) throw new Error(`${name} must be a UUID, got ${value}`);
}

/**
 * Evidence of the admission transition itself. `changed` is the transition statement's
 * own `meta.changes`, so a duplicate delivery that leaves the row already admitted is
 * distinguishable from the delivery that performed selecting→admitted. `row` is the
 * admitted row when one exists.
 *
 * The model-request transition is first; the trailing SELECT carries the admitted row.
 */
export type PaidModelRequestAdmission = {
  /** True only for the delivery that performed selecting→admitted. */
  changed: boolean;
  row: PaidModelRequestRow | null;
};

export function paidModelRequestAdmission(
  results: readonly {
    meta?: { changes?: number | null } | null;
    results?: readonly unknown[] | null;
  }[]
): PaidModelRequestAdmission {
  const transition = results[0]?.meta?.changes ?? 0;
  const last = results[results.length - 1];
  const row = (last?.results?.[0] as PaidModelRequestRow | undefined) ?? null;
  return { changed: transition > 0, row };
}

/**
 * The model request left by a selection or admission batch, read from the trailing
 * SELECT rather than a fixed index, so reordering bookkeeping cannot change the answer.
 */
export function paidModelRequestOutcome(
  results: readonly { results?: readonly unknown[] | null }[]
): PaidModelRequestRow | null {
  const last = results[results.length - 1];
  const row = last?.results?.[0];
  return row ? (row as unknown as PaidModelRequestRow) : null;
}

/** Stable identity of a model request, used in progress rows and receipts. */
export function paidCaseRunId(key: PaidCaseKey): string {
  return encodeURIComponent(
    JSON.stringify([key.engineIdentity, key.model, key.variant, key.rep, key.caseId])
  );
}

function keyParams(key: PaidCaseKey): [string, string, string, number, string] {
  return [key.engineIdentity, key.model, key.variant, key.rep, key.caseId];
}

function iso(now: number): string {
  return new Date(now).toISOString();
}

/** `prefix.`-qualified comparison of the five case-run key columns. */
function caseKeyPredicate(prefix = ''): string {
  const column = (name: string) => (prefix ? `${prefix}.${name}` : name);
  return `${column('engine_identity')} = ? AND ${column('model')} = ? AND ${column('variant')}
    = ? AND ${column('rep')} = ? AND ${column('case_id')} = ?`;
}

/**
 * A request-facing reason for a case that finished without a usable result, when its own
 * canonical run recorded no controlled reason. Deliberately fixed copy: the raw scored error
 * of a shared execution can carry another payer's or provider's details, and the display row
 * is user-facing, so it never copies it.
 */
export const PAID_CASE_UNUSABLE_REASON = 'The measurement finished without a usable result.';

const PAID_CASE_UNUSABLE_REASON_SQL = `'${PAID_CASE_UNUSABLE_REASON.replaceAll("'", "''")}'`;

const LIVE_REQUEST_CASE_STATUSES_SQL = PAID_BENCHMARK_LIVE_REQUEST_STATUSES_SQL;
const RECORDED_REQUEST_CASE_STATUSES_SQL = `('reused', 'done', 'paused')`;

/**
 * Canonical display state for a live request's row that is not already recorded terminal.
 * Mirrors the display writers: a terminal settled/failed run with a usable result maps to
 * done, otherwise to failed with the run's controlled reason or the fixed unusable reason;
 * a recorded failed row is only ever promoted to done by a late usable result, never
 * rewritten by a non-terminal run; a cancelled/paused run leaves a recorded failure failed
 * and pauses any other still-live row.
 */
function canonicalRequestCaseStatusSql(rc: string, run: string): string {
  return `CASE
    WHEN ${rc}.status = 'failed' THEN
      CASE WHEN ${run}.status IN ('settled', 'failed') AND ${run}.result_usable = 1
        THEN 'done' ELSE 'failed' END
    WHEN ${run}.status IS NULL THEN ${rc}.status
    WHEN ${run}.status = 'running' THEN 'running'
    WHEN ${run}.status = 'queued' THEN 'queued'
    WHEN ${run}.status IN ('settled', 'failed') THEN
      CASE WHEN ${run}.result_usable = 1 THEN 'done' ELSE 'failed' END
    ELSE 'paused'
  END`;
}

function canonicalRequestCaseReasonSql(rc: string, run: string): string {
  return `CASE
    WHEN ${run}.status IN ('settled', 'failed') AND ${run}.result_usable = 1 THEN NULL
    WHEN ${run}.status IN ('settled', 'failed') THEN
      COALESCE(${run}.failure_reason, ${PAID_CASE_UNUSABLE_REASON_SQL})
    WHEN ${run}.status IS NULL THEN ${rc}.reason
    WHEN ${run}.status IN ('paused', 'cancelled') THEN
      COALESCE(${rc}.reason, ${run}.failure_reason)
    ELSE ${rc}.reason
  END`;
}

/**
 * Live display status derived from the canonical `benchmark_case_runs` row joined on the
 * five-column case key and the canonical generation. Request-scoped `reused`/`done`/`paused`
 * rows and every row of a closed request keep their recorded status; a live request's stale
 * `queued`/`running` row reflecting a running, settled or failed canonical run reports the
 * run's state instead, matching the canonical display writers. A missing run leaves the
 * recorded status untouched.
 */
export function liveRequestCaseStatusSql(
  requestCaseAlias: string,
  requestAlias: string,
  runAlias: string
): string {
  const rc = requestCaseAlias;
  const req = requestAlias;
  return `CASE
    WHEN ${rc}.status IN ${RECORDED_REQUEST_CASE_STATUSES_SQL} THEN ${rc}.status
    WHEN ${req}.status NOT IN ${LIVE_REQUEST_CASE_STATUSES_SQL} THEN ${rc}.status
    ELSE ${canonicalRequestCaseStatusSql(rc, runAlias)}
  END`;
}

/**
 * Companion reason for {@link liveRequestCaseStatusSql}: canonical terminal run reasons
 * surface for a live request, completed runs clear the reason, and everything else keeps
 * the recorded request-case reason.
 */
export function liveRequestCaseReasonSql(
  requestCaseAlias: string,
  requestAlias: string,
  runAlias: string
): string {
  const rc = requestCaseAlias;
  const req = requestAlias;
  return `CASE
    WHEN ${rc}.status IN ${RECORDED_REQUEST_CASE_STATUSES_SQL} THEN ${rc}.reason
    WHEN ${req}.status NOT IN ${LIVE_REQUEST_CASE_STATUSES_SQL} THEN ${rc}.reason
    ELSE ${canonicalRequestCaseReasonSql(rc, runAlias)}
  END`;
}

/**
 * Joins the canonical case run by the five-column case key and canonical generation. Matches
 * the canonical display writers: a legacy null or older-generation row follows the current
 * canonical slot, while a row from a newer generation stays untouched.
 */
export function liveRequestCaseRunJoinSql(requestCaseAlias: string, runAlias: string): string {
  const rc = requestCaseAlias;
  const run = runAlias;
  return `${run}.engine_identity = ${rc}.engine_identity
    AND ${run}.model = ${rc}.model
    AND ${run}.variant = ${rc}.variant
    AND ${run}.rep = ${rc}.rep
    AND ${run}.case_id = ${rc}.case_id
    AND (${rc}.generation IS NULL OR ${rc}.generation <= ${run}.generation)`;
}

/**
 * Shared guard for a display row a case-run-driven writer may still move: the row is still
 * live (`queued`/`running`), its owning request is live (`preparing`/`active`/`paused`), and
 * its recorded generation is null or not newer than the canonical generation. A recorded
 * `done`/`reused`/`paused` row, a frozen terminal-request row, and a newer-generation row are
 * never overwritten by a late or replayed transition. `rowStatusesSql` lets the late-result
 * promotion target its recorded `failed` rows while reusing the same request/generation guard.
 */
export function mutableRequestCaseDisplayGuardSql(
  requestCaseAlias: string,
  canonicalGenerationSql: string,
  rowStatusesSql: string = `('queued', 'running')`
): string {
  const rc = requestCaseAlias;
  return `${rc}.status IN ${rowStatusesSql}
    AND (${rc}.generation IS NULL OR ${rc}.generation <= ${canonicalGenerationSql})
    AND EXISTS (
      SELECT 1 FROM paid_benchmark_requests AS req
      WHERE req.id = ${rc}.request_id AND req.status IN ${LIVE_REQUEST_CASE_STATUSES_SQL}
    )`;
}

/** Shared SET clause for a canonical display transition, paired with its guard. */
export function canonicalRequestCaseDisplayTransitionSql(input: {
  requestCaseAlias: string;
  canonicalGenerationSql: string;
  statusSql: string;
  reasonSql: string;
  updatedAtSql: string;
  rowStatusesSql?: string;
}): { setSql: string; guardSql: string } {
  return {
    setSql: `SET status = ${input.statusSql}, reason = ${input.reasonSql}, updated_at = ${input.updatedAtSql}`,
    guardSql: mutableRequestCaseDisplayGuardSql(
      input.requestCaseAlias,
      input.canonicalGenerationSql,
      input.rowStatusesSql
    ),
  };
}

/** Canonical status/reason expressions for a terminal `benchmark_case_runs` row. */
export function canonicalTerminalRequestCaseValuesSql(
  runAlias: string,
  unusableReasonSql: string
): { statusSql: string; reasonSql: string } {
  const run = runAlias;
  return {
    statusSql: `CASE WHEN ${run}.result_usable = 1 THEN 'done' ELSE 'failed' END`,
    reasonSql: `CASE WHEN ${run}.result_usable = 1 THEN NULL
      ELSE COALESCE(${run}.failure_reason, ${unusableReasonSql}) END`,
  };
}

/**
 * Grouped status counts for a request-case selection. Rows whose displayed status is the
 * recorded one (request-closed rows and recorded `reused`/`done`/`paused` rows) stay on the
 * covering request/status index with no case-run join; only a live request's remaining rows
 * join the canonical run to derive their current status. Returns one row per branch/status
 * so callers sum duplicate statuses across branches. `requestFilterSql` must use numbered
 * placeholders when it is repeated by both branches.
 */
export function requestCaseStatusCountsSql(input: {
  requestFilterSql: string;
  /** True when `requestFilterSql` already selects only live (`preparing`/`active`/`paused`) requests. */
  requestsKnownLive?: boolean;
}): string {
  const filter = input.requestFilterSql;
  const runJoin = liveRequestCaseRunJoinSql('rc', 'run');
  const canonicalStatus = canonicalRequestCaseStatusSql('rc', 'run');
  const recorded = `rc.status IN ${RECORDED_REQUEST_CASE_STATUSES_SQL}`;
  if (input.requestsKnownLive) {
    return `SELECT rc.request_id AS request_id, rc.status AS status, COUNT(*) AS count
      FROM paid_benchmark_request_cases AS rc
      WHERE ${filter} AND ${recorded}
      GROUP BY 1, 2
      UNION ALL
      SELECT rc.request_id AS request_id, ${canonicalStatus} AS status, COUNT(*) AS count
      FROM paid_benchmark_request_cases AS rc
      LEFT JOIN benchmark_case_runs AS run ON ${runJoin}
      WHERE ${filter} AND NOT (${recorded})
      GROUP BY 1, 2`;
  }
  const liveRequest = `req.status IN ${LIVE_REQUEST_CASE_STATUSES_SQL}`;
  return `SELECT rc.request_id AS request_id, rc.status AS status, COUNT(*) AS count
    FROM paid_benchmark_request_cases AS rc
    JOIN paid_benchmark_requests AS req ON req.id = rc.request_id
    WHERE ${filter} AND (${recorded} OR NOT (${liveRequest}))
    GROUP BY 1, 2
    UNION ALL
    SELECT rc.request_id AS request_id, ${canonicalStatus} AS status, COUNT(*) AS count
    FROM paid_benchmark_request_cases AS rc
    JOIN paid_benchmark_requests AS req ON req.id = rc.request_id
    LEFT JOIN benchmark_case_runs AS run ON ${runJoin}
    WHERE ${filter} AND NOT (${recorded}) AND ${liveRequest}
    GROUP BY 1, 2`;
}

/** Executed model requests one case generation may admit. */
export const CASE_INFERENCE_MAX_REQUESTS = 50;

/** Cumulative recorded spend one case generation may incur, in microdollars ($10.00). */
export const CASE_INFERENCE_MAX_SPEND_MICRODOLLARS = 10_000_000;

/**
 * Estimated cost reserved for each admitted model request whose receipt has not booked
 * yet. The reservation is counted against the generation's spend cap so concurrent
 * requests cannot all read an unchanged spend total and each open a provider call.
 */
export const CASE_INFERENCE_ADMITTED_RESERVE_MICRODOLLARS = 2_000_000;

/** Prior executed requests of the same case generation, excluding the request being selected. */
function caseRequestCountSql(alias: string): string {
  return `(SELECT COUNT(*) FROM paid_model_requests AS prior
    WHERE prior.engine_identity = ${alias}.engine_identity
      AND prior.model = ${alias}.model
      AND prior.variant = ${alias}.variant
      AND prior.rep = ${alias}.rep
      AND prior.case_id = ${alias}.case_id
      AND prior.generation = ${alias}.generation
      AND prior.state IN ('admitted', 'used', 'completed')
      AND prior.id <> ${alias}.id)`;
}

/**
 * Whether this exact case generation is inside both request and effective spend caps.
 * All three budget metrics come from one conditional-aggregation pass over the case
 * generation, joining each model request to its single usage receipt at most once.
 * Selection may exclude unbooked admitted reservations so blocked receipts can be
 * reconciled before a reservation-based cap is treated as final; admission keeps them.
 */
function withinCaseBudgetSql(
  alias: string,
  options: { includeAdmittedReservations?: boolean } = {}
): string {
  const reservations =
    options.includeAdmittedReservations === false
      ? ''
      : `
        + COALESCE(SUM(CASE
          WHEN prior.id <> ${alias}.id
            AND prior.state = 'admitted'
            AND usage.model_request_id IS NULL
          THEN 1 ELSE 0 END), 0) * ${CASE_INFERENCE_ADMITTED_RESERVE_MICRODOLLARS}`;
  return `((SELECT
      COALESCE(SUM(CASE
        WHEN prior.state IN ('admitted', 'used', 'completed') AND prior.id <> ${alias}.id
        THEN 1 ELSE 0 END), 0) < ${CASE_INFERENCE_MAX_REQUESTS}
      AND COALESCE(SUM(usage.microdollars), 0)${reservations}
        + ${CASE_INFERENCE_ADMITTED_RESERVE_MICRODOLLARS}
          < ${CASE_INFERENCE_MAX_SPEND_MICRODOLLARS}
    FROM paid_model_requests AS prior
    LEFT JOIN paid_attempt_usage AS usage ON usage.model_request_id = prior.id
    WHERE prior.engine_identity = ${alias}.engine_identity
      AND prior.model = ${alias}.model
      AND prior.variant = ${alias}.variant
      AND prior.rep = ${alias}.rep
      AND prior.case_id = ${alias}.case_id
      AND prior.generation = ${alias}.generation))`;
}

export type PaidCaseBudget = {
  executedRequests: number;
  spendMicrodollars: number;
  reservedMicrodollars: number;
};

type PaidCaseBudgetRowLike = {
  executed_requests?: number | null;
  spend_microdollars?: number | null;
  reserved_microdollars?: number | null;
};

function isPaidCaseBudgetRowLike(value: unknown): value is PaidCaseBudgetRowLike {
  return typeof value === 'object' && value !== null;
}

/** Read a stored request/spend budget row shape into numbers. */
export function paidCaseBudgetFromRow(row: unknown): PaidCaseBudget {
  const value = isPaidCaseBudgetRowLike(row) ? row : null;
  return {
    executedRequests: Number(value?.executed_requests ?? 0),
    spendMicrodollars: Number(value?.spend_microdollars ?? 0),
    reservedMicrodollars: Number(value?.reserved_microdollars ?? 0),
  };
}

/** Whether the generation has no headroom left for another estimated request. */
export function paidCaseBudgetExhausted(budget: PaidCaseBudget): boolean {
  if (budget.executedRequests >= CASE_INFERENCE_MAX_REQUESTS) return true;
  const committed =
    budget.spendMicrodollars +
    budget.reservedMicrodollars +
    CASE_INFERENCE_ADMITTED_RESERVE_MICRODOLLARS;
  return committed >= CASE_INFERENCE_MAX_SPEND_MICRODOLLARS;
}

/**
 * Whether booked spend and this request's own reservation already exceed the cap.
 * Unbooked admitted reservations are excluded so blocked-receipt handling gets its
 * chance to book their actual usage before a cap stop is final.
 */
export function paidCaseBudgetBookedExhausted(budget: PaidCaseBudget): boolean {
  if (budget.executedRequests >= CASE_INFERENCE_MAX_REQUESTS) return true;
  return (
    budget.spendMicrodollars + CASE_INFERENCE_ADMITTED_RESERVE_MICRODOLLARS >=
    CASE_INFERENCE_MAX_SPEND_MICRODOLLARS
  );
}

/** Build the permit-and-budget statement shared by the explicit and selected-payer reads. */
function paidCasePermitAndBudgetQuerySql(
  permitCteSql: string,
  input: {
    key: PaidCaseKey;
    generation: number;
    excludeModelRequestId?: string;
  }
): { sql: string; budgetParams: [string, string, ...Array<string | number>, number] } {
  const exclude = input.excludeModelRequestId ?? '';
  return {
    sql: `WITH permit AS (
        ${permitCteSql}
      ),
      budget AS (
        SELECT
          COALESCE(SUM(CASE
            WHEN model.state IN ('admitted', 'used', 'completed') AND model.id <> ?
            THEN 1 ELSE 0 END), 0) AS executed_requests,
          COALESCE(SUM(usage.microdollars), 0) AS spend_microdollars,
          COALESCE(SUM(CASE
            WHEN model.id <> ?
              AND model.state = 'admitted'
              AND usage.model_request_id IS NULL
            THEN 1 ELSE 0 END), 0) * ${CASE_INFERENCE_ADMITTED_RESERVE_MICRODOLLARS}
            AS reserved_microdollars
        FROM paid_model_requests AS model
        LEFT JOIN paid_attempt_usage AS usage ON usage.model_request_id = model.id
        WHERE ${caseKeyPredicate('model')} AND model.generation = ?
      )
      SELECT permit.blocked, budget.* FROM permit CROSS JOIN budget`,
    budgetParams: [exclude, exclude, ...keyParams(input.key), input.generation],
  };
}

/**
 * One statement reading both the pool owner's outstanding permit and the generation budget,
 * so a clear payer is decided without a second round trip or a separate statement.
 */
export function paidCasePermitAndBudgetStatement(
  db: D1Database,
  input: {
    ownerType: 'user' | 'organization';
    ownerId: string;
    modelRequestId: string;
    key: PaidCaseKey;
    generation: number;
    excludeModelRequestId?: string;
  }
): D1PreparedStatement {
  const query = paidCasePermitAndBudgetQuerySql(
    `SELECT EXISTS (
          SELECT 1 FROM paid_model_requests AS outstanding
          WHERE ${outstandingPermitPredicateSql('outstanding', '?', '?', '?')}
          LIMIT 1
        ) AS blocked`,
    input
  );
  return db
    .prepare(query.sql)
    .bind(input.ownerType, input.ownerId, input.modelRequestId, ...query.budgetParams);
}

/**
 * The same permit and budget read, resolved from the payer selection row in the same batch
 * that chose it, so a clear selection needs no separate round trip before dispatch.
 */
export function paidCaseSelectedPermitAndBudgetStatement(
  db: D1Database,
  input: {
    modelRequestId: string;
    key: PaidCaseKey;
    generation: number;
  }
): D1PreparedStatement {
  const query = paidCasePermitAndBudgetQuerySql(
    `SELECT EXISTS (
          SELECT 1 FROM paid_model_requests AS outstanding
          JOIN paid_model_requests AS selected ON selected.id = ?
          WHERE selected.owner_type IS NOT NULL AND selected.owner_id IS NOT NULL
            AND ${outstandingPermitPredicateSql(
              'outstanding',
              'selected.owner_type',
              'selected.owner_id',
              '?'
            )}
          LIMIT 1
        ) AS blocked`,
    { ...input, excludeModelRequestId: input.modelRequestId }
  );
  return db
    .prepare(query.sql)
    .bind(input.modelRequestId, input.modelRequestId, ...query.budgetParams);
}

/** One statement reading the request and spend budget a case generation has consumed. */
export function paidCaseBudgetStatement(
  db: D1Database,
  input: { key: PaidCaseKey; generation: number; excludeModelRequestId?: string }
): D1PreparedStatement {
  const key = keyParams(input.key);
  return db
    .prepare(
      `SELECT
        COALESCE(SUM(CASE
          WHEN model.state IN ('admitted', 'used', 'completed') AND model.id <> ?
          THEN 1 ELSE 0 END), 0) AS executed_requests,
        COALESCE(SUM(usage.microdollars), 0) AS spend_microdollars,
        COALESCE(SUM(CASE
          WHEN model.id <> ?
            AND model.state = 'admitted'
            AND usage.model_request_id IS NULL
          THEN 1 ELSE 0 END), 0) * ${CASE_INFERENCE_ADMITTED_RESERVE_MICRODOLLARS}
          AS reserved_microdollars
      FROM paid_model_requests AS model
      LEFT JOIN paid_attempt_usage AS usage ON usage.model_request_id = model.id
      WHERE ${caseKeyPredicate('model')} AND model.generation = ?`
    )
    .bind(
      input.excludeModelRequestId ?? '',
      input.excludeModelRequestId ?? '',
      ...key,
      input.generation
    );
}

/** Read the request and spend budget a case generation has already consumed. */
export async function readPaidCaseBudget(
  db: D1Database,
  input: { key: PaidCaseKey; generation: number; excludeModelRequestId?: string }
): Promise<PaidCaseBudget> {
  const row = await paidCaseBudgetStatement(db, input).first<{
    executed_requests: number;
    spend_microdollars: number;
  }>();
  return paidCaseBudgetFromRow(row);
}

/**
 * The scheduler guard a paid call must still satisfy: the chunk that owns this case is
 * the caller's, it is active with an unexpired lease, it lists this case, its run is
 * still running, and its lane has not dead-lettered. Same predicates as the per-run
 * `beginPaidCase` ledger insert, so no run can infer a case another run already owns.
 */
function schedulerGuard(): string {
  return `
    EXISTS (
      SELECT 1 FROM scheduler_chunks AS chunk
      WHERE chunk.run_id = ?
        AND chunk.model = ?
        AND chunk.variant = ?
        AND chunk.rep = ?
        AND chunk.token = ?
        AND chunk.status = 'active'
        AND chunk.lease_until > ?
        AND EXISTS (SELECT 1 FROM json_each(chunk.case_ids) WHERE json_each.value = ?)
        AND EXISTS (
          SELECT 1 FROM benchmark_runs AS run
          WHERE run.id = chunk.run_id AND run.status = 'running'
        )
        AND NOT EXISTS (
          SELECT 1 FROM run_lane_failures AS failure
          WHERE failure.run_id = chunk.run_id AND failure.model = chunk.model
            AND failure.variant = chunk.variant AND failure.rep = chunk.rep
        )
    )`;
}

function schedulerGuardParams(input: {
  key: PaidCaseKey;
  executor: { runId: string; token: string };
  nowMs: number;
}): Array<string | number> {
  return [
    input.executor.runId,
    input.key.model,
    input.key.variant,
    input.key.rep,
    input.executor.token,
    input.nowMs,
    input.key.caseId,
  ];
}

/**
 * Stage selected case slots for a request: create the fence row on first admission and
 * record the displayed case row. Only an explicit activation passes `reclaim`; nothing
 * after dispatch revives a terminal case, so recovery paths cannot start user work.
 *
 * Bounded set-based form: a 20-entry pool with several variants and repetitions is
 * thousands of slots, so the controller chunks its plan into these batches. Approval is
 * never inferred from a partial plan: activation requires `staged_cases = plan_cases`.
 *
 * The bound is the staging slice itself (`STAGE_SLICE_MAX_SLOTS`, a documented transaction
 * size in `d1-limits.ts`), so a slice is always exactly one accepted batch. Binding counts are
 * flat — the case list is one JSON parameter — so nothing here is bounded by D1's 100.
 */
export const PAID_CASE_BATCH_LIMIT = STAGE_SLICE_MAX_SLOTS;

/**
 * Recount one request's staged slots and stamp the moment staging last added a slot.
 *
 * `staged_cases` only ever grows (staging inserts rows and nothing removes them), so
 * `last_staged_at` advances exactly when a batch materialised new work. It is deliberately
 * not `updated_at`: every staging pass rewrites `updated_at` even when its batch inserts
 * nothing, and abandonment is decided on real progress, so a request stuck at one count must
 * not look alive.
 */
export function recountStagedSlotsStatement(
  db: D1Database,
  input: { requestId: string; now?: number }
): D1PreparedStatement {
  const at = iso(input.now ?? Date.now());
  // One CTE, one scan of the request's rows: the previous form counted twice per call and
  // every per-slot statement ran it. `RETURNING` hands the caller the new staged count so
  // staging no longer re-reads it with a separate aggregate query.
  return db
    .prepare(
      `WITH counts AS (
        SELECT COUNT(*) AS n FROM paid_benchmark_request_cases WHERE request_id = ?
      )
      UPDATE paid_benchmark_requests
      SET last_staged_at = CASE
          WHEN (SELECT n FROM counts) > staged_cases
          THEN ? ELSE last_staged_at END,
        staged_cases = (SELECT n FROM counts),
        updated_at = ?
      WHERE id = ? AND status = 'preparing'
      RETURNING staged_cases`
    )
    .bind(input.requestId, at, at, input.requestId);
}

/**
 * Advance one staging slice's shallow staged count without recounting the whole request.
 *
 * The cursor moves from `start` to `start + slice.length` only once every key of this
 * slice is present in `paid_benchmark_request_cases`. A partial write therefore leaves the
 * cursor in place so the same slice is retried instead of shifting the window onto already
 * staged keys and double-counting them; `MAX(staged_cases, candidate)` keeps a concurrent
 * pass from moving it backwards. Only the slice's keys are probed by primary key, so a wide
 * plan's per-slice cost is O(slice), not O(request rows). Returns the new `staged_cases`
 * through `RETURNING`.
 */
export function advanceStagedSlotsStatement(
  db: D1Database,
  input: {
    requestId: string;
    /** Exact keys staged by this slice (measurable, covered, or reused). */
    cases: readonly PaidCaseKey[];
    /** Cursor (`staged_cases`) before this slice. */
    start: number;
    now?: number;
  }
): D1PreparedStatement {
  const at = iso(input.now ?? Date.now());
  const plan = JSON.stringify(
    input.cases.map(caseKey => ({
      engineIdentity: caseKey.engineIdentity,
      model: caseKey.model,
      variant: caseKey.variant,
      rep: caseKey.rep,
      caseId: caseKey.caseId,
    }))
  );
  const column = (name: string) => `json_extract(selected.value, '$.${name}')`;
  return db
    .prepare(
      `WITH staged AS (
        SELECT COUNT(*) AS n
        FROM json_each(?3) AS selected
        CROSS JOIN paid_benchmark_request_cases AS rc
        WHERE rc.request_id = ?1
          AND rc.engine_identity = ${column('engineIdentity')}
          AND rc.model = ${column('model')}
          AND rc.variant = ${column('variant')}
          AND rc.rep = ${column('rep')}
          AND rc.case_id = ${column('caseId')}
      )
      UPDATE paid_benchmark_requests
      SET last_staged_at = CASE
          WHEN (SELECT n FROM staged) = ?5 AND staged_cases < ?4 + ?5
          THEN ?2 ELSE last_staged_at END,
        staged_cases = CASE
          WHEN (SELECT n FROM staged) = ?5 THEN MAX(staged_cases, ?4 + ?5)
          ELSE staged_cases END,
        updated_at = ?2
      WHERE id = ?1 AND status = 'preparing'
      RETURNING staged_cases`
    )
    .bind(input.requestId, at, plan, input.start, input.cases.length);
}

export function enqueuePaidCaseBatchStatements(
  db: D1Database,
  input: {
    requestId: string;
    /**
     * Selected cases. `coveredByKilo` is the quote's approved covered bit: the slot was
     * promised as Kilo-paid before any canonical latch exists, so it may never become a
     * user payer even if platform membership falls later.
     */
    cases: ReadonlyArray<PaidCaseKey & { coveredByKilo?: boolean }>;
    /**
     * Canonical reuse eligibility, identical to the reuse SQL the controller used to
     * decide there was no compatible draw: per-case minimum prompt revision, and the
     * pair's invalidation fence. Without them a valid-but-stale row would be advertised
     * as free work the controller never intended to reuse. A READY serving pair never
     * reaches this call (the controller stages only the missing draws), so this is the
     * single place the fence needs to exist.
     */
    eligibility?: {
      router: string;
      engineIdentity: string;
      /** Case id → minimum prompt revision. */
      minimumRevisions: Readonly<Record<string, number>>;
    };
    reclaim?: boolean;
    /**
     * Append the recount statement. A staging slice emits one recount for the whole slice
     * instead of one per pair group, so the caller passes `false` and appends its own.
     */
    recount?: boolean;
    now?: number;
  }
): D1PreparedStatement[] {
  if (input.cases.length === 0) return [];
  if (input.cases.length > PAID_CASE_BATCH_LIMIT)
    throw new Error(`stage at most ${PAID_CASE_BATCH_LIMIT} cases per batch`);
  const at = iso(input.now ?? Date.now());
  const plan = JSON.stringify(
    input.cases.map(caseKey => ({
      engineIdentity: caseKey.engineIdentity,
      model: caseKey.model,
      variant: caseKey.variant,
      rep: caseKey.rep,
      caseId: caseKey.caseId,
      coveredByKilo: caseKey.coveredByKilo === true,
    }))
  );
  const column = (name: string) => `json_extract(selected.value, '$.${name}')`;
  const runJoin = `run.engine_identity = ${column('engineIdentity')}
    AND run.model = ${column('model')} AND run.variant = ${column('variant')}
    AND run.rep = ${column('rep')} AND run.case_id = ${column('caseId')}`;
  // Reuse requires a real, usable stored measurement, not just the flag: a settled row
  // whose result is missing, errored, timed out or non-zero exit is not free work.
  // Revision/invalidation compatibility stays the controller's check; this predicate
  // only refuses to advertise a case that has no valid evidence at all.
  const minimumRevisions = JSON.stringify(input.eligibility?.minimumRevisions ?? {});
  // Eligibility is optional for focused callers: without it the router scope is omitted
  // rather than filtered against an unbound router, while the revision floor stays empty
  // and the invalidation fence anchors to the source run's own router.
  const reuseBinds = input.eligibility
    ? [minimumRevisions, input.eligibility.router]
    : [minimumRevisions];
  const reused = `(run.result_usable = 1
    AND run.status IN ('settled', 'cancelled', 'failed')
    AND EXISTS (
      SELECT 1 FROM case_results AS stored
      CROSS JOIN benchmark_runs AS source
      WHERE source.id = stored.run_id
        AND stored.model = run.model AND stored.variant = run.variant
        AND stored.case_id = run.case_id AND stored.rep = run.rep
        AND ${usableGradedResultSql('stored')}
        -- Same revision floor the reuse query applied.
        AND ${minimumPromptRevisionFloorSql({
          sourceCaseIdSql: 'stored.case_id',
          sourcePromptRevisionSql: 'stored.prompt_revision',
          minimumRevisionsSql: '?',
        })}
        AND ${deciderRunScopeSql({
          runAlias: 'source',
          routerSql: input.eligibility ? '?' : undefined,
          engineIdentitySql: 'run.engine_identity',
        })}
        -- Same invalidation fence: a draw taken before the pair was invalidated at this
        -- engine identity and repetition count is not reusable, however valid the row looks.
        AND ${profileInvalidationFenceSql({
          runAlias: 'source',
          routerSql: 'source.router',
          engineIdentitySql: 'source.engine_identity',
          sourceModelSql: 'stored.model',
          sourceVariantSql: 'stored.variant',
        })}
    ))`;
  return [
    db
      .prepare(
        `INSERT INTO benchmark_case_runs (
          engine_identity, model, variant, rep, case_id, status, generation,
          platform_covered, result_usable, created_at, updated_at
        )
        SELECT ${column('engineIdentity')}, ${column('model')}, ${column('variant')},
          ${column('rep')}, ${column('caseId')}, 'queued', 1, 0, 0, ?, ?
        FROM json_each(?) AS selected
        WHERE true
        ON CONFLICT DO NOTHING`
      )
      .bind(at, at, plan),
    ...(input.reclaim
      ? [
          db
            .prepare(
              `UPDATE benchmark_case_runs
              SET status = 'queued', generation = generation + 1, executor_run_id = NULL,
                executor_token = NULL, result_usable = 0, failure_reason = NULL,
                -- The platform grant belonged to the cancelled generation; a fresh one
                -- needs a fresh membership check.
                platform_covered = 0, updated_at = ?
              -- Drive from the selected keys: the JSON slots join the case-run primary
              -- key first, so the status filter visits only the keys this batch selected
              -- instead of every historical terminal row.
              WHERE rowid IN (
                SELECT case_run.rowid
                FROM json_each(?) AS selected
                CROSS JOIN benchmark_case_runs AS case_run
                WHERE case_run.engine_identity = ${column('engineIdentity')}
                  AND case_run.model = ${column('model')}
                  AND case_run.variant = ${column('variant')}
                  AND case_run.rep = ${column('rep')}
                  AND case_run.case_id = ${column('caseId')}
                  AND case_run.status IN ('paused', 'cancelled', 'failed')
                  AND case_run.result_usable = 0
                  -- Never reopen a generation whose cancel is unconfirmed or whose admitted
                  -- call lacks its native receipt: the attempt may still be in flight.
                  AND NOT EXISTS (
                    SELECT 1 FROM paid_benchmark_cancellations AS pending
                    WHERE pending.engine_identity = case_run.engine_identity
                      AND pending.model = case_run.model
                      AND pending.variant = case_run.variant
                      AND pending.rep = case_run.rep
                      AND pending.case_id = case_run.case_id
                      AND pending.generation = case_run.generation
                      AND pending.status = 'pending'
                  )
                  AND NOT EXISTS (
                    SELECT 1 FROM paid_model_requests AS admitted
                    WHERE admitted.engine_identity = case_run.engine_identity
                      AND admitted.model = case_run.model
                      AND admitted.variant = case_run.variant
                      AND admitted.rep = case_run.rep
                      AND admitted.case_id = case_run.case_id
                      AND admitted.generation = case_run.generation
                      AND admitted.state IN ('admitted', 'used', 'completed')
                  )
                  AND NOT EXISTS (
                    SELECT 1 FROM pending_decider_outputs AS pending
                    WHERE pending.model = case_run.model
                      AND pending.variant = case_run.variant
                      AND pending.case_id = case_run.case_id
                      AND pending.rep = case_run.rep
                  )
              )`
            )
            .bind(at, plan),
        ]
      : []),
    db
      .prepare(
        `WITH staged_slots AS MATERIALIZED (
          SELECT
            selected.value AS value,
            run.engine_identity AS engine_identity,
            run.model AS model,
            run.variant AS variant,
            run.rep AS rep,
            run.case_id AS case_id,
            run.status AS status,
            run.generation AS generation,
            run.platform_covered AS platform_covered,
            run.result_usable AS result_usable,
            run.failure_reason AS failure_reason,
            (${reused}) AS reused
          FROM json_each(?) AS selected
          JOIN benchmark_case_runs AS run ON ${runJoin}
          WHERE true
        )
        INSERT INTO paid_benchmark_request_cases (
          request_id, engine_identity, model, variant, rep, case_id, status, generation,
          covered_by_kilo, charged_microdollars, reason, updated_at
        )
        SELECT ?, engine_identity, model, variant, rep, case_id,
          CASE
            WHEN reused THEN 'reused'
            WHEN status = 'failed' THEN 'failed'
            -- A settled canonical run without a usable result is already terminal: write
            -- its display state now instead of relying on a later full-request sync.
            WHEN status = 'settled' AND result_usable = 0 THEN 'failed'
            -- A paused slot shows 'paused' unless this batch reopened it: the reclaim
            -- statement above turns it back into 'queued', so the CASE sees that state
            -- and the row becomes fresh work only after the guards passed.
            WHEN status IN ('cancelled', 'paused') THEN 'paused'
            ELSE 'queued'
          END,
          -- The generation this row joins. Exact while the run is running (a mid-run
          -- join); a queued run's pre-claim value is corrected by the claim batch below.
          generation,
          -- The approved covered bit from the quote is monotonic: once a slot is
          -- promised Kilo-paid it never becomes a user payer, even after removal.
          MAX(
            COALESCE(json_extract(value, '$.coveredByKilo'), 0),
            COALESCE(platform_covered, 0)
          ), 0,
          CASE
            WHEN reused THEN NULL
            WHEN status = 'failed'
              OR (status = 'settled' AND result_usable = 0)
            THEN COALESCE(failure_reason, ?)
            ELSE NULL
          END,
          ?
        FROM staged_slots
        WHERE true
        -- A reclaimed slot reopened in this batch must update the row that an earlier
        -- stage left paused; only a genuinely reopened case may move off 'paused'.
        ON CONFLICT DO UPDATE SET
          status = excluded.status,
          -- A reclaimed row belongs to the generation being reopened, never to the one it
          -- paused in: coverage is matched per generation.
          generation = excluded.generation,
          covered_by_kilo = MAX(paid_benchmark_request_cases.covered_by_kilo,
            excluded.covered_by_kilo),
          updated_at = excluded.updated_at
        WHERE paid_benchmark_request_cases.status = 'paused'
          AND excluded.status IN ('queued', 'running', 'reused')`
      )
      .bind(
        // The MATERIALIZED CTE appears before the outer SELECT, so the evidence predicate
        // and selected-slot placeholders bind first, once per statement.
        ...reuseBinds,
        plan,
        input.requestId,
        PAID_CASE_UNUSABLE_REASON,
        at
      ),
    ...(input.recount === false
      ? []
      : [recountStagedSlotsStatement(db, { requestId: input.requestId, now: input.now })]),
  ];
}

/** Single-case form of {@link enqueuePaidCaseBatchStatements}, used by focused callers. */
export function enqueuePaidCaseStatements(
  db: D1Database,
  input: { key: PaidCaseKey; requestId: string; reclaim?: boolean; now?: number }
): D1PreparedStatement[] {
  return enqueuePaidCaseBatchStatements(db, {
    requestId: input.requestId,
    cases: [input.key],
    reclaim: input.reclaim,
    now: input.now,
  });
}

/**
 * Record the case slots satisfied by an existing result without a paid model request. One
 * `INSERT … SELECT FROM json_each(?)` for a whole staging slice: reuse slots are written but
 * never measured, so a slice that reuses a thousand draws must not cost a thousand D1
 * statements.
 *
 * Slots flagged `requireEvidence` (staged from a stored draw or recoverable pending output
 * read earlier in the pass) are inserted only while that evidence is still eligible in the
 * same statement: an invalidation fence, revision floor, deleted pending output or later
 * graded result between slices therefore suppresses the row instead of writing a stale
 * `reused` state. The predicates mirror `paidReuseDrawsSql` / `paidPendingOutputsSql`.
 */
export function markPaidCasesReusedBatchStatements(
  db: D1Database,
  input: {
    requestId: string;
    cases: ReadonlyArray<{
      key: PaidCaseKey;
      coveredByKilo: boolean;
      /** Revalidate a stored draw / pending output in this statement. */
      requireEvidence?: boolean;
    }>;
    evidence?: {
      router: string;
      engineIdentity: string;
      repetitions: number;
      minimumRevisions: Readonly<Record<string, number>>;
    };
    recount?: boolean;
    now?: number;
  }
): D1PreparedStatement[] {
  if (input.cases.length === 0) return [];
  if (input.cases.length > PAID_CASE_BATCH_LIMIT)
    throw new Error(`stage at most ${PAID_CASE_BATCH_LIMIT} cases per batch`);
  if (input.cases.some(item => item.requireEvidence === true) && !input.evidence)
    throw new Error('reuse evidence revalidation requires evidence parameters');
  const at = iso(input.now ?? Date.now());
  const plan = JSON.stringify(
    input.cases.map(item => ({
      engineIdentity: item.key.engineIdentity,
      model: item.key.model,
      variant: item.key.variant,
      rep: item.key.rep,
      caseId: item.key.caseId,
      coveredByKilo: item.coveredByKilo,
      requireEvidence: item.requireEvidence === true,
    }))
  );
  const evidence = input.evidence ?? {
    router: '',
    engineIdentity: '',
    repetitions: 0,
    minimumRevisions: {},
  };
  return [
    db
      .prepare(
        `WITH evidence_scope(router, engine_identity, repetitions, minimum_revisions) AS (
          SELECT ?, ?, ?, ?
        ),
        selected_cases AS (
          SELECT
            json_extract(selected.value, '$.engineIdentity') AS engine_identity,
            json_extract(selected.value, '$.model') AS model,
            json_extract(selected.value, '$.variant') AS variant,
            json_extract(selected.value, '$.rep') AS rep,
            json_extract(selected.value, '$.caseId') AS case_id,
            json_extract(selected.value, '$.coveredByKilo') AS covered_by_kilo,
            COALESCE(json_extract(selected.value, '$.requireEvidence'), 0) AS require_evidence
          FROM json_each(?) AS selected
        )
        INSERT INTO paid_benchmark_request_cases (
          request_id, engine_identity, model, variant, rep, case_id, status,
          covered_by_kilo, charged_microdollars, reason, updated_at
        )
        SELECT ?, selected.engine_identity, selected.model, selected.variant,
          selected.rep, selected.case_id, 'reused',
          selected.covered_by_kilo, 0, NULL, ?
        FROM selected_cases AS selected
        WHERE EXISTS (SELECT 1 FROM paid_benchmark_requests WHERE id = ?)
          AND (
            selected.require_evidence = 0
            OR EXISTS (
              SELECT 1 FROM case_results AS source
              JOIN benchmark_runs AS run ON run.id = source.run_id
              WHERE source.model = selected.model AND source.variant = selected.variant
                AND source.rep = selected.rep AND source.case_id = selected.case_id
                AND source.rep < (SELECT repetitions FROM evidence_scope)
                AND ${usableGradedResultSql('source')}
                AND ${deciderRunScopeSql({
                  routerSql: '(SELECT router FROM evidence_scope)',
                  engineIdentitySql: '(SELECT engine_identity FROM evidence_scope)',
                })}
                AND ${profileInvalidationFenceSql({
                  routerSql: 'run.router',
                  engineIdentitySql: 'run.engine_identity',
                  sourceModelSql: 'source.model',
                  sourceVariantSql: 'source.variant',
                })}
                AND ${minimumPromptRevisionFloorSql({
                  sourceCaseIdSql: 'source.case_id',
                  sourcePromptRevisionSql: 'source.prompt_revision',
                  minimumRevisionsSql: '(SELECT minimum_revisions FROM evidence_scope)',
                })}
            )
            OR EXISTS (
              SELECT 1 FROM pending_decider_outputs AS source
              JOIN benchmark_runs AS run ON run.id = source.run_id
              WHERE source.model = selected.model AND source.variant = selected.variant
                AND source.rep = selected.rep AND source.case_id = selected.case_id
                AND source.rep < (SELECT repetitions FROM evidence_scope)
                AND ${deciderRunScopeSql({
                  routerSql: '(SELECT router FROM evidence_scope)',
                  engineIdentitySql: '(SELECT engine_identity FROM evidence_scope)',
                })}
                AND ${profileInvalidationFenceSql({
                  routerSql: 'run.router',
                  engineIdentitySql: 'run.engine_identity',
                  sourceModelSql: 'source.model',
                  sourceVariantSql: 'source.variant',
                })}
                AND ${minimumPromptRevisionFloorSql({
                  sourceCaseIdSql: 'source.case_id',
                  sourcePromptRevisionSql: 'source.prompt_revision',
                  minimumRevisionsSql: '(SELECT minimum_revisions FROM evidence_scope)',
                })}
                AND ${reusablePendingOutputPayloadSql('source')}
                AND ${pendingOutputUngradedSql('source')}
            )
          )
        ON CONFLICT DO NOTHING`
      )
      .bind(
        evidence.router,
        evidence.engineIdentity,
        evidence.repetitions,
        JSON.stringify(evidence.minimumRevisions),
        plan,
        input.requestId,
        at,
        input.requestId
      ),
    ...(input.recount === false
      ? []
      : [recountStagedSlotsStatement(db, { requestId: input.requestId, now: input.now })]),
  ];
}

/**
 * Reconcile one request's own display rows to `reused` for an exact pair that has become
 * serving since the quote. The pair's ready profile (`status = 'ready'`, a real measuring
 * `run_id`) is the evidence; a request quoted as non-serving can therefore stop waiting on
 * display rows nobody will measure without ever being claimed, remeasured or charged.
 *
 * Only this request's rows move, and only from `queued`/`running`; `benchmark_case_runs`,
 * payer rows and usage are untouched, so a pair shared with another payer keeps its live
 * generation. `charged_microdollars` is preserved. Returns the reused-slot count so the
 * caller can decide whether the pair is fully satisfied; the recount statement runs in the
 * same batch.
 */
export function markServingPairReusedStatements(
  db: D1Database,
  input: {
    requestId: string;
    router: string;
    engineIdentity: string;
    repetitions: number;
    model: string;
    /** Storage variant key; '' means the default variant. */
    variant: string;
    /**
     * Append the recount statement. The launch path calls this on an already `active`
     * request, where the guard can never match, so it passes `false`.
     */
    recount?: boolean;
    now?: number;
  }
): D1PreparedStatement[] {
  const at = iso(input.now ?? Date.now());
  // Under serving evidence, every one of this request's rows for the exact pair is a serving
  // reuse: a still-live row becomes `reused`, and a row the staging pass already marked
  // `reused` (an ordinary historical draw with a null reason) gains the serving marker. Both
  // are needed for the durable read's "every row carries the marker" test to hold.
  const servingEvidence = `EXISTS (
    SELECT 1 FROM benchmark_profiles AS serving
    WHERE serving.router = ? AND serving.engine_identity = ? AND serving.repetitions = ?
      AND serving.model = rc.model AND serving.variant = rc.variant
      AND ${readyProfileSql('serving')}
  )`;
  return [
    db
      .prepare(
        `UPDATE paid_benchmark_request_cases AS rc
        SET status = 'reused', reason = ?, updated_at = ?
        WHERE rc.request_id = ? AND rc.engine_identity = ? AND rc.model = ? AND rc.variant = ?
          AND (rc.status IN ('queued', 'running')
            OR (rc.status = 'reused' AND (rc.reason IS NULL OR rc.reason = ?)))
          AND ${servingEvidence}`
      )
      .bind(
        SERVING_REUSE_CASE_MARKER,
        at,
        input.requestId,
        input.engineIdentity,
        input.model,
        input.variant,
        SERVING_REUSE_CASE_MARKER,
        input.router,
        input.engineIdentity,
        input.repetitions
      ),
    ...(input.recount === false
      ? []
      : [recountStagedSlotsStatement(db, { requestId: input.requestId, now: input.now })]),
  ];
}

/**
 * The pairs of one request that still have live (`queued`/`running`) display rows among
 * `pairs`, keyed `model`/storage `variant`. Run in the same batch as
 * {@link markServingPairReusedStatements}: a pair the reconcile could not move still needs a
 * measurement, so the caller fails closed by claiming it instead of treating it as reused.
 */
export function readLiveRequestPairStatement(
  db: D1Database,
  input: {
    requestId: string;
    pairs: readonly { model: string; variant: string }[];
  }
): D1PreparedStatement {
  return db
    .prepare(
      // Drive from the wanted pairs: each probe is a five-column covering seek on
      // IX_paid_benchmark_request_cases_pair and stops at the first live row.
      `SELECT json_extract(wanted.value, '$.model') AS model,
        json_extract(wanted.value, '$.variant') AS variant
      FROM json_each(?) AS wanted
      WHERE EXISTS (
        SELECT 1 FROM paid_benchmark_request_cases AS rc
        WHERE rc.request_id = ?
          AND rc.model = json_extract(wanted.value, '$.model')
          AND rc.variant = json_extract(wanted.value, '$.variant')
          AND rc.status IN ('queued', 'running')
      )`
    )
    .bind(pairPlan(input.pairs), input.requestId);
}

/** Deduplicated JSON pair list for `json_each`-driven pair probes. */
function pairPlan(pairs: readonly { model: string; variant: string }[]): string {
  const seen = new Set<string>();
  const unique: { model: string; variant: string }[] = [];
  for (const pair of pairs) {
    const key = JSON.stringify([pair.model, pair.variant]);
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push({ model: pair.model, variant: pair.variant });
  }
  return JSON.stringify(unique);
}

/** Reason recorded when a serving pair's own display rows could not be reconciled. */
export const SERVING_RECONCILE_INCOMPLETE_REASON =
  'A model that became measured while this request was confirmed could not be reconciled. Start a fresh estimate.';

/**
 * Durably refuse an activation whose reconcile could not prove an observed-ready pair's
 * display rows were all handled. It is one guarded close inside the reconcile's own batch:
 *
 * - the request fails only while at least one of the attempted pairs still has a live
 *   (`queued`/`running`) display row **and** no serving profile for that exact row, which is
 *   precisely the state a withdrawal leaves behind;
 * - every other statement of the close is conditioned on the request having been failed with
 *   this exact reason, so it can never fire for a reconcile that actually succeeded.
 *
 * Because the decision and the state commit together, a crash before the next activation
 * cannot re-enter: the request is terminal, so the next launch returns `request_not_active`.
 * Only this request's rows move — another payer's `benchmark_case_runs`, receipts and usage
 * are untouched — and its already-charged amount is preserved.
 */
export function failUnreconciledServingPairStatements(
  db: D1Database,
  input: {
    requestId: string;
    /** Attempted serving pairs, storage variant keys ('' = default). */
    pairs: readonly { model: string; variant: string }[];
    router: string;
    engineIdentity: string;
    repetitions: number;
    now?: number;
  }
): D1PreparedStatement[] {
  const pairJson = pairPlan(input.pairs);
  // Still unproven: an attempted pair still has a live display row and no serving profile.
  // Each probe is a covering pair-index seek plus one profile primary-key probe.
  const unproven = `EXISTS (
    SELECT 1 FROM json_each(?) AS wanted
    WHERE EXISTS (
      SELECT 1 FROM paid_benchmark_request_cases AS rc
      WHERE rc.request_id = ?
        AND rc.model = json_extract(wanted.value, '$.model')
        AND rc.variant = json_extract(wanted.value, '$.variant')
        AND rc.status IN ('queued', 'running')
    )
    AND NOT EXISTS (
      SELECT 1 FROM benchmark_profiles AS serving
      WHERE serving.router = ? AND serving.engine_identity = ?
        AND serving.repetitions = ?
        AND serving.model = json_extract(wanted.value, '$.model')
        AND serving.variant = json_extract(wanted.value, '$.variant')
        AND ${readyProfileSql('serving')}
    )
  )`;
  return guardedPaidRequestFailStatements(db, {
    requestId: input.requestId,
    reason: SERVING_RECONCILE_INCOMPLETE_REASON,
    guardSql: unproven,
    guardParams: [pairJson, input.requestId, input.router, input.engineIdentity, input.repetitions],
    now: input.now,
  });
}

/**
 * Internal marker written to `paid_benchmark_request_cases.reason` when a pair's display rows
 * are converted by the serving reconcile (a pair that became measured after the quote). It is
 * the durable proof of that decision, distinct from an ordinary historical reuse: those rows
 * stay `reused` with a null reason and still require the zero-provider profile
 * materialization. Never user-visible — the progress reader maps it back to null.
 */
export const SERVING_REUSE_CASE_MARKER = 'serving_reuse';

/** Map a stored case reason to the wire form: the internal serving marker is never exposed. */
export function wireCaseReason(reason: string | null): string | null {
  return reason === SERVING_REUSE_CASE_MARKER ? null : reason;
}

/**
 * The pairs of one request whose serving-reuse decision already committed: at least one of the
 * pair's display rows carries the serving marker, and no row of the pair is still live. This is
 * the crash-after-success fence:
 *
 * A launch that reconciled an observed-ready pair to `reused` and then died before claiming
 * its siblings leaves exactly this state. A retry must not re-decide that pair from the
 * registry (the profile may have been withdrawn since) and must never measure it, so it
 * consults this instead of re-deriving readiness.
 *
 * The pair's rows need not all be `reused`: a case shared with another payer's generation can
 * already be `done`, and a slot stopped by a pause stays `paused`. Those rows are terminal —
 * nothing can measure them again — so requiring every row to be `reused` would let a retry
 * re-measure a pair whose reuse decision this request already made. The marker row is the proof
 * of that decision, and a live row still holds the pair open; only a `queued`/`running` row can
 * carry the pair into the launch.
 *
 * Plain prior-case reuse is deliberately not this signal: its rows are `reused` with a null
 * reason, so a never-measured pair with copied draws still has to materialize its profile with
 * zero provider calls, and stays `queued` until a launch claims it. Only the reconcile writes the
 * marker.
 */
export function readReusedRequestPairStatement(
  db: D1Database,
  input: {
    requestId: string;
    pairs: readonly { model: string; variant: string }[];
  }
): D1PreparedStatement {
  return db
    .prepare(
      // One covering-index probe per wanted pair for the marker row, and one for a live
      // row. The old concatenated-key IN list could not use the pair index at all.
      `SELECT json_extract(wanted.value, '$.model') AS model,
        json_extract(wanted.value, '$.variant') AS variant
      FROM json_each(?) AS wanted
      WHERE EXISTS (
        SELECT 1 FROM paid_benchmark_request_cases AS rc
        WHERE rc.request_id = ?
          AND rc.model = json_extract(wanted.value, '$.model')
          AND rc.variant = json_extract(wanted.value, '$.variant')
          AND rc.status = 'reused' AND rc.reason = ?
      )
      AND NOT EXISTS (
        SELECT 1 FROM paid_benchmark_request_cases AS rc
        WHERE rc.request_id = ?
          AND rc.model = json_extract(wanted.value, '$.model')
          AND rc.variant = json_extract(wanted.value, '$.variant')
          AND rc.status IN ('queued', 'running')
      )`
    )
    .bind(pairPlan(input.pairs), input.requestId, SERVING_REUSE_CASE_MARKER, input.requestId);
}

/**
 * Post-completion bookkeeping: pin the request's confirmed alias targets for the pool
 * controller. Amount 0 and no case work, so it can never start inference or spend. The
 * deterministic id makes a replay a no-op. This is the only billing outbox kind left.
 */
export function enqueuePaidPoolPinsStatement(
  db: D1Database,
  input: { requestId: string; now?: number }
): D1PreparedStatement {
  const nowMs = input.now ?? Date.now();
  return db
    .prepare(
      `INSERT INTO paid_benchmark_billing_outbox (
        id, kind, request_id, owner_type, owner_id, amount_microdollars, status,
        attempts, available_at, created_at, updated_at
      )
      SELECT 'pins:' || id, 'pins', id, owner_type, owner_id, 0, 'pending', 0, ?, ?, ?
      FROM paid_benchmark_requests
      WHERE id = ? AND status = 'completed'
      ON CONFLICT DO NOTHING`
    )
    .bind(nowMs, nowMs, nowMs, input.requestId);
}

/**
 * Claim the model request for the caller's chunk. The insert, the queued→running
 * transition and the paid-call ledger row share one {@link schedulerGuard}, so only the
 * chunk that owns the case starts inference and a crash cannot open a second physical
 * attempt through this fence. The trailing SELECT is the classification source for
 * {@link paidCaseClaimOutcome}: a case another run is measuring is `attached` (do not
 * infer), and a settled or usable case is `reused`.
 */
export function claimPaidCaseStatements(
  db: D1Database,
  input: {
    key: PaidCaseKey;
    executor: { runId: string; token: string };
    /**
     * Platform run only: latch coverage for this exact case. A user claim passes false
     * even when the pair is currently a platform member — coverage must never be derived
     * from a stale pre-read in a user run.
     */
    platform?: boolean;
    now?: number;
  }
): D1PreparedStatement[] {
  const nowMs = input.now ?? Date.now();
  const at = iso(nowMs);
  const key = keyParams(input.key);
  const guard = schedulerGuard();
  const guardParams = schedulerGuardParams({
    key: input.key,
    executor: input.executor,
    nowMs,
  });
  const statements: D1PreparedStatement[] = [
    db
      .prepare(
        `INSERT INTO benchmark_case_runs (
          engine_identity, model, variant, rep, case_id, status, generation,
          executor_run_id, executor_token, platform_covered, result_usable,
          created_at, updated_at, started_at
        )
        SELECT ?, ?, ?, ?, ?, 'running', 1, ?, ?, ?, 0, ?, ?, ?
        WHERE ${guard}
        ON CONFLICT DO NOTHING`
      )
      .bind(
        ...key,
        input.executor.runId,
        input.executor.token,
        input.platform ? 1 : 0,
        at,
        at,
        at,
        ...guardParams
      ),
    db
      .prepare(
        `UPDATE benchmark_case_runs
        SET status = 'running', generation = generation + 1, executor_run_id = ?,
          executor_token = ?, started_at = ?, updated_at = ?
        WHERE ${caseKeyPredicate()} AND status = 'queued' AND executor_run_id IS NULL
          AND ${guard}`
      )
      .bind(input.executor.runId, input.executor.token, at, at, ...key, ...guardParams),
    db
      .prepare(
        `INSERT INTO scheduler_executions (
          run_id, model, variant, rep, case_id, token, started_at, prompt_revision
        )
        SELECT ?, ?, ?, ?, ?, ?, ?,
          (SELECT measurement_revision FROM benchmark_runs WHERE id = ?)
        WHERE EXISTS (
          SELECT 1 FROM benchmark_case_runs
          WHERE ${caseKeyPredicate()} AND status = 'running'
            AND executor_run_id = ? AND executor_token = ?
        )
        ON CONFLICT DO NOTHING`
      )
      .bind(
        input.executor.runId,
        input.key.model,
        input.key.variant,
        input.key.rep,
        input.key.caseId,
        input.executor.token,
        nowMs,
        input.executor.runId,
        ...key,
        input.executor.runId,
        input.executor.token
      ),
  ];
  // Only a platform claim latches coverage. A user claim never sets it from its own
  // pre-read: Kilo coverage is decided by the registry sync or by a platform run that
  // already held membership, so removal-before-claim cannot move a user onto Kilo and a
  // Kilo join before admission is resolved by the admission-time latch check instead.
  if (input.platform) {
    statements.push(...platformCoverageStatements(db, { key: input.key, now: nowMs }));
  }
  // Every request that participates in this exact execution joins the generation the claim
  // just established, in the same batch, so the recorded participation is exact rather than
  // inferred from the run's later state. `paused`, `done` and `reused` rows are not touched:
  // an old request whose generation was paused (or finished) never retargets a newer one.
  statements.push(
    db
      .prepare(
        `UPDATE paid_benchmark_request_cases
        SET generation = (SELECT generation FROM benchmark_case_runs WHERE ${caseKeyPredicate()}),
          updated_at = ?
        WHERE ${caseKeyPredicate()} AND status IN ('queued', 'running')
          -- Only a live request participates: a paused, completed or failed request keeps
          -- its recorded generation even if a child row still says queued, and this also
          -- drives the write from the request index then a link-PK seek instead of a scan
          -- over closed history on every case claim.
          AND request_id IN (
            SELECT live.id FROM paid_benchmark_requests AS live
            WHERE live.status IN ${PAID_BENCHMARK_ACTIVE_REQUEST_STATUSES_SQL}
          )
          -- Only the claim that actually owns the running generation writes it: a fenced,
          -- attached or stale claim leaves every row exactly as it was.
          AND EXISTS (
            SELECT 1 FROM benchmark_case_runs
            WHERE ${caseKeyPredicate()} AND status = 'running'
              AND executor_run_id = ? AND executor_token = ?
          )`
      )
      .bind(...key, at, ...key, ...key, input.executor.runId, input.executor.token)
  );
  statements.push(
    db.prepare(`SELECT * FROM benchmark_case_runs WHERE ${caseKeyPredicate()}`).bind(...key)
  );
  return statements;
}

/** Map the case run left by {@link claimPaidCaseStatements} to the caller's action. */
export function paidCaseClaimOutcome(
  run: PaidCaseRunRow | null,
  executor: { runId: string; token: string }
): PaidCaseRunClaim {
  if (!run) return { outcome: 'fenced', run: null };
  // Reuse is only ever a *usable* result. A settled generation with result_usable = 0
  // measured nothing; advertising it as reused would hand out a free, empty result and
  // would keep an attacher polling forever for a result that cannot exist.
  if (run.result_usable === 1) return { outcome: 'reused', run };
  if (run.status === 'settled') return { outcome: 'fenced', run };
  if (run.status === 'running') {
    const mine = run.executor_run_id === executor.runId && run.executor_token === executor.token;
    return { outcome: mine ? 'started' : 'attached', run };
  }
  return { outcome: 'fenced', run };
}

/** Map the queued case run left by {@link enqueuePaidCaseStatements}. */
export function paidCaseEnqueueOutcome(run: PaidCaseRunRow | null): PaidCaseEnqueueOutcome {
  if (!run) return 'closed';
  // Same rule as the claim: only a usable result is reuse.
  if (run.result_usable === 1) return 'reused';
  if (run.status === 'queued' || run.status === 'running') return 'queued';
  return 'closed';
}

/**
 * Select the payer for one model request, leaving it `selecting` for the single
 * admission callback. The model request UUID is the identity (a duplicated delivery is
 * the same row), and `assignmentId` is the gateway's own UUID for this attempt.
 *
 * In one transaction it stores the signed call identity, then:
 * - if the case is platform-latched, marks the row platform-covered with the platform
 *   organization and no pool request (the platform pays);
 * - otherwise picks the next account deterministically by its accepted load, rotating
 *   between concurrent payers, and copies that request's id/owner onto the row. The
 *   actor is read from the joined request at admission, so it is never invented here.
 *
 * Everything (case running/generation, latch, eligibility, detachment) is read in the
 * same transaction, so a selection cannot use stale membership.
 */
export function selectPaidModelRequestPayerStatements(
  db: D1Database,
  input: {
    key: PaidCaseKey;
    generation: number;
    modelRequestId: string;
    /** Gateway UUID for this attempt; the signed assignment id. */
    assignmentId: string;
    api: string;
    /** Acting user for a platform call; a pool call resolves it from the request. */
    executorUserId: string;
    usageId: string;
    /** Run snapshot organization for a platform-covered call; null for a pool call. */
    platformOrganizationId?: string | null;
    /** Enforce the fresh pair veto inside this selection batch (rotations). */
    enforcePermanentFailure?: boolean;
    /** Let selection proceed on a reservation-only cap so blocked receipts can book first. */
    ignoreAdmittedReservations?: boolean;
    now?: number;
  }
): D1PreparedStatement[] {
  assertUuid('assignmentId', input.assignmentId);
  assertUuid('modelRequestId', input.modelRequestId);
  assertUuid('usageId', input.usageId);
  const at = iso(input.now ?? Date.now());
  const key = keyParams(input.key);
  const selectionBudgetSql = (alias: string) =>
    withinCaseBudgetSql(alias, {
      includeAdmittedReservations: input.ignoreAdmittedReservations !== true,
    });
  const runGuard = `EXISTS (
    SELECT 1 FROM benchmark_case_runs AS run
    WHERE ${caseKeyPredicate('run')} AND run.status = 'running' AND run.generation = ?
  )`;
  const platformCovered = `(SELECT platform_covered FROM benchmark_case_runs
    WHERE ${caseKeyPredicate()}) = 1`;
  const permanentlyFailedRowSql = (alias: string) => `EXISTS (
    SELECT 1
    FROM benchmark_case_runs AS run
    JOIN benchmark_runs AS executor ON executor.id = run.executor_run_id
    JOIN benchmark_profiles AS profile
      ON ${permanentProfileFailureMatchSql('profile', {
        router: 'executor.router',
        model: 'run.model',
        variant: 'run.variant',
        engineIdentity: 'run.engine_identity',
      })}
    WHERE run.engine_identity = ${alias}.engine_identity
      AND run.model = ${alias}.model
      AND run.variant = ${alias}.variant
      AND run.rep = ${alias}.rep
      AND run.case_id = ${alias}.case_id
      AND run.generation = ${alias}.generation
  )`;
  const enforcePermanentFailure = input.enforcePermanentFailure !== false;
  const rowPermanentlyFailed = permanentlyFailedRowSql('paid_model_requests');
  const vetoGuard = (alias: string) =>
    enforcePermanentFailure ? `\n          AND NOT ${permanentlyFailedRowSql(alias)}` : '';
  const vetoCapClause = enforcePermanentFailure ? `\n            OR ${rowPermanentlyFailed}` : '';
  const vetoReason = enforcePermanentFailure
    ? `\n WHEN ${rowPermanentlyFailed}\n THEN 'permanently_failed'`
    : '';
  const candidates = `
    SELECT request.id AS request_id, request.owner_type, request.owner_id,
      ROW_NUMBER() OVER (ORDER BY request.owner_type, request.owner_id, request.id) - 1
        AS rank,
      (
        SELECT COUNT(*) FROM paid_model_request_attempts AS attempt
        JOIN paid_model_requests AS model ON model.id = attempt.model_request_id
        WHERE model.engine_identity = ? AND model.model = ? AND model.variant = ?
          AND model.rep = ? AND model.case_id = ? AND model.generation = ?
          AND attempt.owner_type = request.owner_type
          AND attempt.owner_id = request.owner_id
          AND attempt.status = 'accepted'
      ) AS load
    FROM paid_benchmark_request_cases AS request_case
    JOIN paid_benchmark_requests AS request ON request.id = request_case.request_id
    WHERE ${caseKeyPredicate('request_case')}
      AND request_case.status IN ('queued', 'running')
      -- A slot the quote promised as Kilo-paid is never a user payer.
      AND request_case.covered_by_kilo = 0
      AND request.status = 'active'
      AND NOT EXISTS (
        SELECT 1 FROM benchmark_case_payers AS detached
        WHERE ${caseKeyPredicate('detached')} AND detached.generation = ?
          AND detached.owner_type = request.owner_type
          AND detached.owner_id = request.owner_id
          AND detached.status = 'detached'
      )`;
  return [
    // A refused selection is retryable: no upstream call happened, so the same UUID may
    // select again with a fresh assignment; the trail keeps both refusals.
    db
      .prepare(
        `UPDATE paid_model_requests
        SET state = 'selecting', assignment_id = ?, owner_type = NULL, owner_id = NULL,
          pool_request_id = NULL, platform_covered = 0, platform_organization_id = NULL,
          api = ?, executor_user_id = ?, project_id = NULL, usage_id = ?, reason = NULL,
          updated_at = ?
        WHERE id = ? AND state = 'refused' AND ${runGuard}`
      )
      .bind(
        input.assignmentId,
        input.api,
        input.executorUserId,
        input.usageId,
        at,
        input.modelRequestId,
        ...key,
        input.generation
      ),
    db
      .prepare(
        `INSERT INTO paid_model_requests (
          id, engine_identity, model, variant, rep, case_id, generation, pool_request_id,
          state, assignment_id, owner_type, owner_id, platform_covered, reason,
          api, executor_user_id, project_id, usage_id, platform_organization_id,
          created_at, updated_at
        )
        SELECT ?, ?, ?, ?, ?, ?, ?, NULL, 'selecting', ?, NULL, NULL,
          COALESCE((SELECT platform_covered FROM benchmark_case_runs
            WHERE ${caseKeyPredicate()}), 0), NULL,
          ?, ?, ?, ?, ?, ?, ?
        WHERE ${runGuard}
        ON CONFLICT (id) DO NOTHING`
      )
      .bind(
        input.modelRequestId,
        ...key,
        input.generation,
        input.assignmentId,
        ...key,
        input.api,
        input.executorUserId,
        null,
        input.usageId,
        input.platformOrganizationId ?? null,
        at,
        at,
        ...key,
        input.generation
      ),
    // Platform path: the latch is authoritative; keep the row selecting for the callback.
    db
      .prepare(
        `UPDATE paid_model_requests
        SET platform_covered = 1, platform_organization_id = ?, pool_request_id = NULL,
          owner_type = NULL, owner_id = NULL, project_id = ?, updated_at = ?
        WHERE id = ? AND state = 'selecting'
          AND ${runGuard} AND ${platformCovered}
          AND ${selectionBudgetSql('paid_model_requests')}
          -- A platform-covered call is only signable with the paying organization:
          -- emitting a half-built platform assignment makes the gateway throw before
          -- it can post the admit request. Refuse the selection instead.
          AND ? IS NOT NULL${vetoGuard('paid_model_requests')}`
      )
      .bind(
        input.platformOrganizationId ?? null,
        BENCHMARK_PLATFORM_PROJECT_ID,
        at,
        input.modelRequestId,
        ...key,
        input.generation,
        ...key,
        input.platformOrganizationId ?? null
      ),
    // Pool path: copy the winning request's id and owner onto the row. The actor is
    // resolved from paid_benchmark_requests at admission.
    db
      .prepare(
        `UPDATE paid_model_requests
        SET pool_request_id = chosen.request_id, owner_type = chosen.owner_type,
          owner_id = chosen.owner_id, platform_covered = 0,
          platform_organization_id = NULL,
          -- The selected request's own signed project, never the caller's and never
          -- another pool's. A request without a valid project cannot be stamped. The
          -- executor user is the run snapshot's benchmark bot and stays untouched; the
          -- funding actor is joined from the selected request instead.
          project_id = (
            SELECT json_extract(quote.plan, '$.projectId')
            FROM paid_benchmark_requests AS pool
            JOIN paid_benchmark_quotes AS quote ON quote.id = pool.quote_id
            WHERE pool.id = chosen.request_id
              AND quote.owner_type = chosen.owner_type
              AND quote.owner_id = chosen.owner_id
              AND json_valid(quote.plan)
          ),
          updated_at = ?
        FROM (
          SELECT request_id, owner_type, owner_id
          FROM (${candidates}) AS candidate
          WHERE EXISTS (
            SELECT 1 FROM paid_model_requests WHERE id = ? AND state = 'selecting'
          )
          AND ${runGuard}
          AND NOT ${platformCovered}
          ORDER BY candidate.load, candidate.rank
          LIMIT 1
        ) AS chosen
        WHERE id = ? AND state = 'selecting'
          AND ${selectionBudgetSql('paid_model_requests')}${vetoGuard('paid_model_requests')}`
      )
      .bind(
        at,
        ...key,
        input.generation,
        ...key,
        ...key,
        input.generation,
        input.modelRequestId,
        ...key,
        input.generation,
        ...key,
        input.modelRequestId
      ),
    // Selection trail: one row per attempted account, keyed by the gateway assignment.
    db
      .prepare(
        `INSERT INTO paid_model_request_attempts (
          model_request_id, assignment_id, owner_type, owner_id, pool_request_id,
          status, reason, ordinal, created_at, updated_at
        )
        SELECT model.id, ?, COALESCE(model.owner_type, 'user'),
          COALESCE(model.owner_id, ''), COALESCE(model.pool_request_id, ''),
          'selected', NULL,
          -- Rotation is by this model request's own attempts: counting other requests'
          -- trails would make the ordinal depend on unrelated traffic.
          (SELECT COUNT(*) FROM paid_model_request_attempts AS prior
           WHERE prior.model_request_id = model.id), ?, ?
        FROM paid_model_requests AS model
        WHERE model.id = ? AND model.state = 'selecting' AND ${runGuard}
          AND ${selectionBudgetSql('model')}${vetoGuard('model')}
        ON CONFLICT DO NOTHING`
      )
      .bind(input.assignmentId, at, at, input.modelRequestId, ...key, input.generation),
    // The case generation exhausted its request or spend cap: refuse this selection with
    // the exact cap named, instead of signing an assignment the admit guard would refuse.
    db
      .prepare(
        `UPDATE paid_model_requests
        SET state = 'refused',
          reason = CASE${vetoReason}
            WHEN ${caseRequestCountSql('paid_model_requests')} >= ${CASE_INFERENCE_MAX_REQUESTS}
              THEN 'case_request_limit_exceeded'
            ELSE 'case_spend_limit_exceeded'
          END,
          owner_type = NULL, owner_id = NULL, pool_request_id = NULL,
          platform_covered = 0, platform_organization_id = NULL, project_id = NULL,
          updated_at = ?
        WHERE id = ? AND state = 'selecting'
          AND (
            NOT ${selectionBudgetSql('paid_model_requests')}${vetoCapClause}
          )
          AND ${runGuard}`
      )
      .bind(at, input.modelRequestId, ...key, input.generation),
    // No eligible candidate: answer as refused, keeping the gateway assignment so the
    // caller can report "no funded payer" rather than sign a stale selection.
    db
      .prepare(
        `UPDATE paid_model_requests
        SET state = 'refused', reason = 'no_funded_payer', updated_at = ?
        WHERE id = ? AND state = 'selecting' AND owner_type IS NULL
          AND pool_request_id IS NULL AND platform_covered = 0 AND ${runGuard}`
      )
      .bind(at, input.modelRequestId, ...key, input.generation),
    db.prepare(`SELECT * FROM paid_model_requests WHERE id = ?`).bind(input.modelRequestId),
  ];
}

/**
 * The single `selecting → admitted` transition for the verified case, executor run,
 * generation, assignment and funding selection:
 * - platform rows admit on the latch (the platform pays, no pool request);
 * - pool rows additionally require the chosen request still active, its payer not
 *   detached, and no other admitted call of that account awaiting its native receipt.
 *
 * A duplicate delivery of the same model request changes nothing and is answered with
 * the same admitted row, so the gateway can safely re-fetch. `admittedRow` exposes that
 * result without relying on a batch index.
 *
 * Batch order: transition, attempt acceptance, payer acceptance, trailing SELECT.
 * Each bookkeeping write depends on the preceding write changing one row in this batch.
 */
export function admitPaidModelRequestStatements(
  db: D1Database,
  input: {
    key: PaidCaseKey;
    generation: number;
    runId: string;
    modelRequestId: string;
    assignmentId: string;
    verified: Pick<
      PaidModelRequestRow,
      | 'api'
      | 'usage_id'
      | 'executor_user_id'
      | 'pool_request_id'
      | 'owner_type'
      | 'owner_id'
      | 'project_id'
      | 'platform_covered'
      | 'platform_organization_id'
    >;
    now?: number;
  }
): D1PreparedStatement[] {
  assertUuid('assignmentId', input.assignmentId);
  assertUuid('modelRequestId', input.modelRequestId);
  const at = iso(input.now ?? Date.now());
  const key = keyParams(input.key);
  const assignmentParams = [input.modelRequestId, input.assignmentId, ...key, input.generation];
  const selection = (table: string) =>
    `${table}.id = ? AND ${table}.assignment_id = ? AND ${caseKeyPredicate(table)}
      AND ${table}.generation = ?`;
  const admitted = `EXISTS (
    SELECT 1 FROM paid_model_requests AS model
    WHERE ${selection('model')} AND model.state = 'admitted'
  )`;
  const poolRequestActive = `EXISTS (
    SELECT 1 FROM paid_benchmark_requests AS pool
    WHERE pool.id = paid_model_requests.pool_request_id AND pool.status = 'active'
  )`;
  // The chosen payer's staged row must still be user-payable: a slot the quote promised
  // as Kilo-paid can never be admitted against a user account.
  const payerCasePayable = `EXISTS (
    SELECT 1 FROM paid_benchmark_request_cases AS staged
    WHERE staged.request_id = paid_model_requests.pool_request_id
      AND staged.engine_identity = paid_model_requests.engine_identity
      AND staged.model = paid_model_requests.model
      AND staged.variant = paid_model_requests.variant
      AND staged.rep = paid_model_requests.rep
      AND staged.case_id = paid_model_requests.case_id
      AND staged.covered_by_kilo = 0
  )`;
  const noOutstanding = `NOT EXISTS (
    SELECT 1 FROM paid_model_requests AS outstanding
    WHERE ${outstandingPermitPredicateSql(
      'outstanding',
      'paid_model_requests.owner_type',
      'paid_model_requests.owner_id',
      'paid_model_requests.id'
    )}
  )`;
  // A pair that became permanently unavailable after selection must not admit new work.
  // Registry identity is (router, model, variant, engine identity, repetitions), so the
  // router is an explicit bound column — never implied by the engine identity — and the
  // predicate is a prefix seek on the primary key. Repetitions stay out of the verdict:
  // a permanently failed pair is failed for every repetition count.
  const notPermanentlyFailed = `NOT EXISTS (
    SELECT 1
    FROM benchmark_case_runs AS run
    JOIN benchmark_runs AS executor ON executor.id = run.executor_run_id
    JOIN benchmark_profiles AS profile
      ON ${permanentProfileFailureMatchSql('profile', {
        router: 'executor.router',
        model: 'run.model',
        variant: 'run.variant',
        engineIdentity: 'run.engine_identity',
      })}
    WHERE run.engine_identity = paid_model_requests.engine_identity
      AND run.model = paid_model_requests.model
      AND run.variant = paid_model_requests.variant
      AND run.rep = paid_model_requests.rep
      AND run.case_id = paid_model_requests.case_id
      AND run.generation = paid_model_requests.generation
  )`;
  const notDetached = `NOT EXISTS (
    SELECT 1 FROM benchmark_case_payers AS detached
    WHERE detached.engine_identity = paid_model_requests.engine_identity
      AND detached.model = paid_model_requests.model
      AND detached.variant = paid_model_requests.variant
      AND detached.rep = paid_model_requests.rep
      AND detached.case_id = paid_model_requests.case_id
      AND detached.generation = paid_model_requests.generation
      AND detached.owner_type = paid_model_requests.owner_type
      AND detached.owner_id = paid_model_requests.owner_id
      AND detached.status = 'detached'
  )`;
  return [
    // Only this transition issues a permit. The run lookup is correlated to the stored row,
    // including the generation; the expected executor and latch are checked at write time.
    db
      .prepare(
        `UPDATE paid_model_requests
        SET state = 'admitted', updated_at = ?
        WHERE ${selection('paid_model_requests')} AND state = 'selecting'
          AND api IS ? AND usage_id IS ? AND executor_user_id IS ?
          AND pool_request_id IS ? AND owner_type IS ? AND owner_id IS ?
          AND project_id IS ? AND platform_covered = ? AND platform_organization_id IS ?
          AND EXISTS (
            SELECT 1 FROM paid_model_request_attempts AS attempt
            WHERE attempt.model_request_id = paid_model_requests.id
              AND attempt.assignment_id = paid_model_requests.assignment_id
              AND attempt.status = 'selected'
          )
          AND EXISTS (
            SELECT 1 FROM benchmark_case_runs AS run
            WHERE run.engine_identity = paid_model_requests.engine_identity
              AND run.model = paid_model_requests.model
              AND run.variant = paid_model_requests.variant
              AND run.rep = paid_model_requests.rep
              AND run.case_id = paid_model_requests.case_id
              AND run.generation = paid_model_requests.generation
              AND run.executor_run_id = ? AND run.status = 'running'
              AND run.platform_covered = paid_model_requests.platform_covered
          )
          AND ${withinCaseBudgetSql('paid_model_requests')}
          AND (
            (
              paid_model_requests.platform_covered = 1
              AND paid_model_requests.platform_organization_id IS NOT NULL
            )
            OR (
              paid_model_requests.platform_covered = 0
              AND paid_model_requests.pool_request_id IS NOT NULL
              AND paid_model_requests.owner_type IS NOT NULL
              AND paid_model_requests.owner_id IS NOT NULL
              AND paid_model_requests.project_id IS NOT NULL
              AND ${notPermanentlyFailed}
              AND ${payerCasePayable}
              AND ${poolRequestActive}
              AND ${notDetached}
              AND ${noOutstanding}
            )
          )`
      )
      .bind(
        at,
        ...assignmentParams,
        input.verified.api,
        input.verified.usage_id,
        input.verified.executor_user_id,
        input.verified.pool_request_id,
        input.verified.owner_type,
        input.verified.owner_id,
        input.verified.project_id,
        input.verified.platform_covered,
        input.verified.platform_organization_id,
        input.runId
      ),
    db
      .prepare(
        `UPDATE paid_model_request_attempts SET status = 'accepted', updated_at = ?
        WHERE model_request_id = ? AND assignment_id = ? AND status = 'selected'
          AND changes() = 1 AND ${admitted}`
      )
      .bind(at, input.modelRequestId, input.assignmentId, ...assignmentParams),
    db
      .prepare(
        `INSERT INTO benchmark_case_payers (
          engine_identity, model, variant, rep, case_id, generation, owner_type, owner_id,
          request_id, status, reason, created_at, updated_at
        )
        SELECT model.engine_identity, model.model, model.variant, model.rep, model.case_id,
          model.generation, model.owner_type, model.owner_id, model.pool_request_id,
          'accepted', NULL, ?, ?
        FROM paid_model_requests AS model
        WHERE changes() = 1 AND ${selection('model')}
          AND model.state = 'admitted' AND model.platform_covered = 0
        ON CONFLICT DO UPDATE SET status = 'accepted', updated_at = excluded.updated_at
        WHERE benchmark_case_payers.status = 'eligible'`
      )
      .bind(at, at, ...assignmentParams),
    db
      .prepare(
        `SELECT * FROM paid_model_requests AS model
        WHERE ${selection('model')} AND model.state = 'admitted'`
      )
      .bind(...assignmentParams),
  ];
}

/**
 * Post-upstream accounting keyed by the gateway's assignment id. One receipt per native
 * usage id; no charge instruction. A late receipt after a pause is still counted.
 */
export function acceptPaidAttemptUsageStatements(
  db: D1Database,
  input: {
    assignmentId: string;
    usageId: string;
    microdollars: number;
    /** Expected metadata from the native usage lookup; a mismatch writes nothing. */
    expected: {
      owner: PaidCreditOwner;
      model: string;
      variant: string;
      caseId: string;
      generation: number;
      projectId: string | null;
      /** Signed organization for a platform-covered call; null for a pool call. */
      platformOrganizationId?: string | null;
    };
    now?: number;
  }
): D1PreparedStatement[] {
  if (!Number.isSafeInteger(input.microdollars) || input.microdollars < 0)
    throw new Error(`invalid usage amount: ${input.microdollars}`);
  const at = iso(input.now ?? Date.now());
  // Every stored identity must match the native lookup, the model request must be the
  // admitted one for this assignment, and its admission usage id must be this one. The
  // receipt columns are SELECTed from the stored row, never from caller-supplied case
  // or owner fields, so a mismatched or unrelated receipt cannot create accounting.
  const matches = `model.assignment_id = ? AND model.state IN ('admitted', 'used')
    AND model.usage_id = ?
    -- A platform-covered row has no owner; it must match the signed platform org.
    -- A pool row must match the native owner.
    AND (
      (model.platform_covered = 1 AND model.platform_organization_id = ?)
      OR (model.platform_covered = 0
        AND model.owner_type = ? AND model.owner_id = ?)
    )
    AND model.model = ? AND model.variant = ? AND model.case_id = ? AND model.generation = ?
    -- The project is signed by the store (pool plan or platform constant); a covered call
    -- therefore has no caller-supplied project to compare.
    AND (
      model.platform_covered = 1
      OR (? IS NULL AND model.project_id IS NULL)
      OR model.project_id = ?
    )
    AND NOT EXISTS (SELECT 1 FROM paid_attempt_usage AS prior
      WHERE prior.model_request_id = model.id)
    -- A pool call must belong to a request; a covered call is Kilo's and belongs to none.
    AND (model.platform_covered = 1 OR model.pool_request_id IS NOT NULL)`;
  return [
    db
      .prepare(
        `INSERT INTO paid_attempt_usage (
          usage_id, model_request_id, request_id, engine_identity, model, variant, rep,
          case_id, generation, owner_type, owner_id, microdollars, platform_covered, created_at
        )
        SELECT model.usage_id, model.id,
          -- A covered call has no paying pool request: it carries the empty request id so
          -- it can never credit any owner's charged total (attribution for progress reads
          -- this row by case key, not by request).
          COALESCE(model.pool_request_id, ''), model.engine_identity,
          model.model, model.variant, model.rep, model.case_id, model.generation,
          COALESCE(model.owner_type, 'organization'),
          COALESCE(model.owner_id, model.platform_organization_id, 'platform'),
          ?, model.platform_covered, ?
        FROM paid_model_requests AS model
        WHERE ${matches}
        ON CONFLICT DO NOTHING`
      )
      .bind(
        input.microdollars,
        at,
        input.assignmentId,
        input.usageId,
        input.expected.platformOrganizationId ?? null,
        input.expected.owner.ownerType,
        input.expected.owner.ownerId,
        input.expected.model,
        input.expected.variant,
        input.expected.caseId,
        input.expected.generation,
        input.expected.projectId,
        input.expected.projectId
      ),
    db
      .prepare(
        `UPDATE paid_model_requests SET state = 'completed', updated_at = ?
        WHERE id = (
            SELECT model_request_id FROM paid_attempt_usage WHERE usage_id = ?
          )
          AND state = 'admitted'`
      )
      .bind(at, input.usageId),
  ];
}

/**
 * A known pre-provider refusal (stale/superseded selection): the selected account becomes
 * ineligible for this generation (its receipts stay) and the model request returns to
 * `selecting`, so the caller may select again with the same UUID. Never called after an
 * upstream call started, and a no-op unless the row is still in that exact selection.
 */
export function refusePaidModelRequestStatements(
  db: D1Database,
  input: {
    key: PaidCaseKey;
    generation: number;
    modelRequestId: string;
    assignmentId: string;
    reason: string;
    now?: number;
  }
): D1PreparedStatement[] {
  const at = iso(input.now ?? Date.now());
  const key = keyParams(input.key);
  return [
    db
      .prepare(
        `UPDATE paid_model_request_attempts SET status = 'refused', reason = ?, updated_at = ?
        WHERE model_request_id = ? AND assignment_id = ? AND status = 'selected'`
      )
      .bind(input.reason, at, input.modelRequestId, input.assignmentId),
    db
      .prepare(
        `INSERT INTO benchmark_case_payers (
          engine_identity, model, variant, rep, case_id, generation, owner_type, owner_id,
          request_id, status, reason, created_at, updated_at
        )
        SELECT ?, ?, ?, ?, ?, ?, attempt.owner_type, attempt.owner_id,
          attempt.pool_request_id, 'detached', ?, ?, ?
        FROM paid_model_request_attempts AS attempt
        WHERE attempt.model_request_id = ? AND attempt.assignment_id = ?
        ON CONFLICT (engine_identity, model, variant, rep, case_id, generation,
          owner_type, owner_id, request_id) DO UPDATE SET
          status = 'detached', reason = excluded.reason, updated_at = excluded.updated_at
        WHERE benchmark_case_payers.status IN ('eligible', 'accepted')`
      )
      .bind(
        ...key,
        input.generation,
        input.reason,
        at,
        at,
        input.modelRequestId,
        input.assignmentId
      ),
    db
      .prepare(
        `UPDATE paid_model_requests
        SET state = 'refused', reason = ?, owner_type = NULL, owner_id = NULL,
          pool_request_id = NULL, platform_covered = 0,
          platform_organization_id = NULL, updated_at = ?
        WHERE id = ? AND assignment_id = ? AND state IN ('selecting', 'admitted')
          AND NOT EXISTS (
            SELECT 1 FROM paid_attempt_usage AS used
            WHERE used.model_request_id = paid_model_requests.id
          )`
      )
      .bind(input.reason, at, input.modelRequestId, input.assignmentId),
    db.prepare(`SELECT * FROM paid_model_requests WHERE id = ?`).bind(input.modelRequestId),
  ];
}

/** An explicit cancel (last voluntary payer left): never charges. */
export function cancelPaidCaseStatements(
  db: D1Database,
  input: {
    key: PaidCaseKey;
    generation: PaidCaseGeneration;
    reason: string;
    transitionId: string;
    now?: number;
  }
): D1PreparedStatement[] {
  return terminalTransitionStatements(db, {
    ...input,
    status: 'cancelled',
    requestCaseStatus: 'paused',
  });
}

function terminalTransitionStatements(
  db: D1Database,
  input: {
    key: PaidCaseKey;
    generation: PaidCaseGeneration;
    transitionId: string;
    reason: string;
    status: 'failed' | 'cancelled';
    requestCaseStatus: 'failed' | 'paused';
    now?: number;
  }
): D1PreparedStatement[] {
  const nowMs = input.now ?? Date.now();
  const at = iso(nowMs);
  const key = keyParams(input.key);
  const runStatus = `(SELECT status FROM benchmark_case_runs WHERE ${caseKeyPredicate()})`;
  const runSettlement = `(SELECT settlement_id FROM benchmark_case_runs
    WHERE ${caseKeyPredicate()})`;
  const transition = canonicalRequestCaseDisplayTransitionSql({
    requestCaseAlias: 'rc',
    canonicalGenerationSql: 'run.generation',
    statusSql: '?',
    reasonSql: '?',
    updatedAtSql: '?',
  });
  return [
    db
      .prepare(
        `UPDATE benchmark_case_runs
        SET status = ?, failure_reason = ?, settled_at = ?, settlement_id = ?, updated_at = ?
        WHERE ${caseKeyPredicate()} AND status = 'running'
          AND executor_run_id = ? AND executor_token = ? AND generation = ?`
      )
      .bind(
        input.status,
        input.reason,
        at,
        input.transitionId,
        at,
        ...key,
        input.generation.runId,
        input.generation.token,
        input.generation.generation
      ),
    db
      .prepare(
        `INSERT INTO paid_benchmark_cancellations (
          engine_identity, model, variant, rep, case_id, generation, executor_run_id,
          executor_token, status, attempts, available_at, created_at, updated_at
        )
        SELECT engine_identity, model, variant, rep, case_id, generation, executor_run_id,
          executor_token, 'pending', 0, ?, ?, ?
        FROM benchmark_case_runs
        WHERE ${caseKeyPredicate()} AND status = ? AND settlement_id = ?
          AND executor_run_id IS NOT NULL AND executor_token IS NOT NULL
        ON CONFLICT DO NOTHING`
      )
      .bind(nowMs, nowMs, nowMs, ...key, input.status, input.transitionId),
    db
      .prepare(
        `UPDATE benchmark_case_payers SET status = 'closed', updated_at = ?
        WHERE ${caseKeyPredicate()} AND generation = ?
          AND status IN ('eligible', 'accepted')
          AND ${runStatus} = ? AND ${runSettlement} = ?`
      )
      .bind(
        at,
        ...key,
        input.generation.generation,
        ...key,
        input.status,
        ...key,
        input.transitionId
      ),
    db
      .prepare(
        `UPDATE paid_benchmark_request_cases AS rc
        ${transition.setSql}
        FROM benchmark_case_runs AS run
        WHERE ${caseKeyPredicate('rc')}
          AND run.engine_identity = rc.engine_identity
          AND run.model = rc.model AND run.variant = rc.variant
          AND run.rep = rc.rep AND run.case_id = rc.case_id
          AND run.settlement_id = ?
          AND run.generation = ?
          AND ${transition.guardSql}`
      )
      .bind(
        input.requestCaseStatus,
        input.reason,
        at,
        ...key,
        input.transitionId,
        input.generation.generation
      ),
  ];
}

/**
 * Release a generation that provably made no paid call (throttle, catalog or
 * model-resolution failure with no output): running→queued under our run, token and
 * generation, keeping the generation so the next claim increments it. Payer rows are
 * untouched; no outbox row is written.
 *
 * "No paid call" is proven from native admission state, never from a cost heuristic: a
 * model request for this generation past `selecting`, or any recorded attempt for it,
 * makes the release a no-op.
 */
export function releasePaidCaseGenerationStatements(
  db: D1Database,
  input: { key: PaidCaseKey; generation: PaidCaseGeneration; now?: number }
): D1PreparedStatement[] {
  const at = iso(input.now ?? Date.now());
  return [
    db
      .prepare(
        `UPDATE benchmark_case_runs
        SET status = 'queued', executor_run_id = NULL, executor_token = NULL,
          started_at = NULL, updated_at = ?
        WHERE ${caseKeyPredicate()} AND status = 'running' AND result_usable = 0
          AND executor_run_id = ? AND executor_token = ? AND generation = ?
          -- Release is only legal before any native provider dispatch could have started.
          -- A recorded/attempted model request for this generation means inference may
          -- have run, so it is never reopened automatically.
          AND NOT EXISTS (
            SELECT 1 FROM paid_model_requests AS native
            WHERE native.engine_identity = benchmark_case_runs.engine_identity
              AND native.model = benchmark_case_runs.model
              AND native.variant = benchmark_case_runs.variant
              AND native.rep = benchmark_case_runs.rep
              AND native.case_id = benchmark_case_runs.case_id
              AND native.generation = benchmark_case_runs.generation
              -- admitted/used/completed prove a dispatch could have started. A refused
              -- model request never reached the provider, so it stays releasable.
              AND native.state IN ('admitted', 'used', 'completed')
          )
          AND NOT EXISTS (
            SELECT 1 FROM paid_model_request_attempts AS attempt
            JOIN paid_model_requests AS model ON model.id = attempt.model_request_id
            WHERE model.engine_identity = benchmark_case_runs.engine_identity
              AND model.model = benchmark_case_runs.model
              AND model.variant = benchmark_case_runs.variant
              AND model.rep = benchmark_case_runs.rep
              AND model.case_id = benchmark_case_runs.case_id
              AND model.generation = benchmark_case_runs.generation
              AND attempt.status = 'accepted'
          )`
      )
      .bind(
        at,
        ...keyParams(input.key),
        input.generation.runId,
        input.generation.token,
        input.generation.generation
      ),
  ];
}

/**
 * The exact-slot unfunded stop. One batch, no request-wide close:
 * - the canonical case run passes running→`paused` with `failure_reason = 'no_funds'`
 *   only under the caller's exact run/token/generation, and only while no other active
 *   payer and no platform cover exists for that slot;
 * - every request that owns the case and has no other live case becomes `paused` with
 *   `pause_reason = 'no_funds'`; a request with another live case is kept untouched;
 * - the display row becomes `paused`, and no charge, profile failure or lane failure is
 *   written.
 *
 * A pause is not a cancel: the run, its other chunks, pairs and claims are untouched.
 * Results and admitted usage are never rewritten. Idempotent by `transitionId`, so a
 * replay is a no-op after the first success.
 *
 * The trailing SELECTs report the fenced outcome: [paused requests], [kept requests],
 * [case run status].
 */
export function pausePaidUnfundedCaseStatements(
  db: D1Database,
  input: {
    key: PaidCaseKey;
    generation: PaidCaseGeneration;
    reason?: string;
    /** The request that could not pay; its own rows never count as a competing payer. */
    funderRequestId?: string;
    transitionId: string;
    now?: number;
  }
): D1PreparedStatement[] {
  const at = iso(input.now ?? Date.now());
  const reason = input.reason ?? 'no_funds';
  const excludeFunder = input.funderRequestId ? 'AND other.request_id <> ?' : '';
  const key = keyParams(input.key);
  const otherLiveCase = `EXISTS (
    SELECT 1 FROM paid_benchmark_request_cases AS live
    JOIN paid_benchmark_requests AS live_request ON live_request.id = live.request_id
    WHERE live.request_id = paid_benchmark_requests.id
      AND live.status IN ('queued', 'running')
      AND live_request.status = 'active'
      AND NOT (live.engine_identity = ? AND live.model = ? AND live.variant = ?
        AND live.rep = ? AND live.case_id = ?)
  )`;
  const ownsCase = `EXISTS (
    SELECT 1 FROM paid_benchmark_request_cases AS mine
    WHERE mine.request_id = paid_benchmark_requests.id
      AND mine.engine_identity = ? AND mine.model = ? AND mine.variant = ?
      AND mine.rep = ? AND mine.case_id = ?
      AND (mine.status IN ('queued', 'running')
        OR (mine.status = 'paused' AND mine.reason = 'no_funds'))
  )`;
  const transition = canonicalRequestCaseDisplayTransitionSql({
    requestCaseAlias: 'rc',
    canonicalGenerationSql: 'run.generation',
    statusSql: "'paused'",
    reasonSql: '?',
    updatedAtSql: '?',
  });
  return [
    db
      .prepare(
        `UPDATE benchmark_case_runs
        SET status = 'paused', failure_reason = ?, settled_at = ?, settlement_id = ?,
          executor_run_id = NULL, executor_token = NULL, started_at = NULL, updated_at = ?
        WHERE ${caseKeyPredicate()} AND status = 'running'
          AND executor_run_id = ? AND executor_token = ? AND generation = ?
          AND result_usable = 0
          AND platform_covered = 0
          -- Reuse the picker's own eligibility: another active request staged on this
          -- case whose account is not detached can pay it, so the slot continues.
          AND NOT EXISTS (
            SELECT 1 FROM paid_benchmark_request_cases AS other
            JOIN paid_benchmark_requests AS other_request
              ON other_request.id = other.request_id
            WHERE other.engine_identity = benchmark_case_runs.engine_identity
              AND other.model = benchmark_case_runs.model
              AND other.variant = benchmark_case_runs.variant
              AND other.rep = benchmark_case_runs.rep
              AND other.case_id = benchmark_case_runs.case_id
              AND other.status IN ('queued', 'running')
              AND other.covered_by_kilo = 0
              AND other_request.status = 'active'
              ${excludeFunder}
              -- A candidate that is durably detached for this generation cannot pay it, so
              -- it never keeps the slot alive. One that is eligible/accepted (a late funded
              -- entrant) does, which is why this counts real eligibility rather than the
              -- existence of any staged request.
              AND NOT EXISTS (
                SELECT 1 FROM benchmark_case_payers AS detached
                WHERE ${caseKeyPredicate('detached')}
                  AND detached.generation = benchmark_case_runs.generation
                  AND detached.owner_type = other_request.owner_type
                  AND detached.owner_id = other_request.owner_id
                  AND detached.status = 'detached'
              )
              AND (
                EXISTS (
                  SELECT 1 FROM benchmark_case_payers AS live
                  WHERE ${caseKeyPredicate('live')}
                    AND live.generation = benchmark_case_runs.generation
                    AND live.owner_type = other_request.owner_type
                    AND live.owner_id = other_request.owner_id
                    AND live.status IN ('eligible', 'accepted')
                )
                OR NOT EXISTS (
                  SELECT 1 FROM benchmark_case_payers AS recorded
                  WHERE ${caseKeyPredicate('recorded')}
                    AND recorded.generation = benchmark_case_runs.generation
                    AND recorded.owner_type = other_request.owner_type
                    AND recorded.owner_id = other_request.owner_id
                )
              )
          )`
      )
      .bind(
        reason,
        at,
        input.transitionId,
        at,
        ...key,
        input.generation.runId,
        input.generation.token,
        input.generation.generation,
        ...(input.funderRequestId ? [input.funderRequestId] : []),
        // detached candidate, then the live-eligibility and recorded-assignment probes.
        ...key,
        ...key,
        ...key
      ),
    db
      .prepare(
        `UPDATE paid_benchmark_request_cases AS rc
        ${transition.setSql}
        FROM benchmark_case_runs AS run
        WHERE ${caseKeyPredicate('rc')}
          AND run.engine_identity = rc.engine_identity
          AND run.model = rc.model AND run.variant = rc.variant
          AND run.rep = rc.rep AND run.case_id = rc.case_id
          AND run.status = 'paused'
          AND run.settlement_id = ?
          AND run.generation = ?
          AND ${transition.guardSql}`
      )
      .bind(reason, at, ...key, input.transitionId, input.generation.generation),
    db
      .prepare(
        `UPDATE paid_benchmark_requests
        SET status = 'paused', pause_reason = 'no_funds', paused_at = ?, updated_at = ?
        WHERE status = 'active' AND ${ownsCase} AND NOT ${otherLiveCase}
          AND EXISTS (
            SELECT 1 FROM benchmark_case_runs AS stopped
            WHERE stopped.engine_identity = ? AND stopped.model = ?
              AND stopped.variant = ? AND stopped.rep = ? AND stopped.case_id = ?
              AND stopped.status = 'paused' AND stopped.settlement_id = ?
          )`
      )
      .bind(at, at, ...key, ...key, ...key, input.transitionId),
    db
      .prepare(
        `SELECT owner.id, owner.status FROM paid_benchmark_requests AS owner
        JOIN paid_benchmark_request_cases AS mine ON mine.request_id = owner.id
        WHERE mine.engine_identity = ? AND mine.model = ? AND mine.variant = ?
          AND mine.rep = ? AND mine.case_id = ?`
      )
      .bind(...key),
    db.prepare(`SELECT status FROM benchmark_case_runs WHERE ${caseKeyPredicate()}`).bind(...key),
  ];
}

/**
 * Typed outcome of {@link pausePaidUnfundedCaseStatements}, read from the batch without
 * relying on statement indexes.
 */
export type PaidUnfundedStopOutcome = {
  /** Requests paused by this stop. */
  paused: string[];
  /** Requests that still own another live case and were left alone. */
  kept: string[];
  /** The canonical slot after the stop; `not_running` means it was not ours any more. */
  caseRun: 'paused' | 'not_running';
};

export function paidUnfundedStopOutcome(
  results: readonly {
    meta?: { changes?: number | null } | null;
    results?: readonly unknown[] | null;
  }[]
): PaidUnfundedStopOutcome {
  const ownerRows = (results[results.length - 2]?.results ?? []) as Array<{
    id?: string;
    status?: string;
  }>;
  const caseRun = (results[results.length - 1]?.results?.[0] as { status?: string } | undefined)
    ?.status;
  return {
    paused: ownerRows.filter(row => row.status === 'paused').map(row => String(row.id)),
    // Still active: another live case kept this owner funded, so it was not paused.
    kept: ownerRows.filter(row => row.status === 'active').map(row => String(row.id)),
    caseRun: caseRun === 'paused' ? 'paused' : 'not_running',
  };
}

/**
 * The sticky platform latch: once the platform requested a case run before it settled,
 * the platform pays it and no user account is attached afterwards. Existing user payer
 * rows are left alone — a latch never retroactively covers them. One UPDATE, so the
 * platform sync batch appends it without a read and cannot act on stale membership.
 */
export function platformCoverageStatements(
  db: D1Database,
  input:
    | {
        /**
         * One exact case run under a claim that already proved membership: the platform
         * run requested this pair while it was a current member, so the latch stands even
         * if the pair is later removed. Never used from a user claim.
         */
        key: PaidCaseKey;
        now?: number;
      }
    | {
        /**
         * Platform-scoped latch from the registry sync. It is conditioned on the exact
         * current membership row of the same (router, engine identity, model, variant,
         * repetitions) that the sync just wrote, so a stale snapshot at another
         * repetition count or another router can never latch Kilo onto a removed pair.
         * The membership row must also be live: not parked, and post-cutover unless its
         * ready measurement names a real provenance run.
         */
        membership: {
          router: string;
          engineIdentity: string;
          model: string;
          variant: string;
          repetitions: number;
        };
        now?: number;
      }
): D1PreparedStatement[] {
  const at = iso(input.now ?? Date.now());
  if ('key' in input) {
    return [
      db
        .prepare(
          `UPDATE benchmark_case_runs SET platform_covered = 1, updated_at = ?
          WHERE ${caseKeyPredicate()} AND status IN ('queued', 'running')
            AND platform_covered = 0`
        )
        .bind(at, ...keyParams(input.key)),
    ];
  }
  const { router, engineIdentity, model, variant, repetitions } = input.membership;
  return [
    db
      .prepare(
        // The membership probe is uncorrelated on purpose: every key it needs arrives as
        // a parameter, so SQLite evaluates the profile's primary-key seek once and skips
        // the whole UPDATE for a pair the platform never requested.
        `UPDATE benchmark_case_runs SET platform_covered = 1, updated_at = ?
        WHERE engine_identity = ? AND model = ? AND variant = ?
          AND status IN ('queued', 'running')
          AND platform_covered = 0
          AND EXISTS (
            SELECT 1 FROM benchmark_profiles AS profile
            WHERE profile.router = ?
              AND profile.model = ?
              AND profile.variant = ?
              AND profile.engine_identity = ?
              AND profile.repetitions = ?
              AND ${activePlatformRequestedProfileSql('profile')}
          )`
      )
      .bind(
        at,
        engineIdentity,
        model,
        variant,
        router,
        model,
        variant,
        engineIdentity,
        repetitions
      ),
  ];
}

/** Read the stored model request (state, assignment, signed gateway identity). */
export async function readPaidModelRequest(
  db: D1Database,
  modelRequestId: string
): Promise<PaidModelRequestRow | null> {
  return db
    .prepare(`SELECT * FROM paid_model_requests WHERE id = ?`)
    .bind(modelRequestId)
    .first<PaidModelRequestRow>();
}

/**
 * The funding actor of a pool request: the user who clicked, kept distinct from the
 * benchmark bot executor that signs the call. The callback validates this identity.
 */
export async function readPoolRequestActorUserId(
  db: D1Database,
  requestId: string
): Promise<string | null> {
  const row = await db
    .prepare(`SELECT actor_user_id FROM paid_benchmark_requests WHERE id = ?`)
    .bind(requestId)
    .first<{ actor_user_id: string }>();
  return row?.actor_user_id ?? null;
}

export function readPaidCaseRunStatement(db: D1Database, key: PaidCaseKey): D1PreparedStatement {
  return db
    .prepare(`SELECT * FROM benchmark_case_runs WHERE ${caseKeyPredicate()}`)
    .bind(...keyParams(key));
}

export async function readPaidCaseRun(
  db: D1Database,
  key: PaidCaseKey
): Promise<PaidCaseRunRow | null> {
  return readPaidCaseRunStatement(db, key).first<PaidCaseRunRow>();
}

/** The signed executor run's payer identity and pair-scoped terminal veto. */
export type PaidCasePayerSnapshot = {
  runId: string;
  generation: number;
  engineIdentity: string;
  model: string;
  variant: string;
  rep: number;
  caseId: string;
  benchmarkUserId: string | null;
  benchmarkOrgId: string | null;
  router: string | null;
  repetitions: number | null;
  vetoStatus: string | null;
};

/** The signed executor run's payer identity and pair-scoped terminal veto. */
function paidCaseRunWithPayerSnapshotStatement(
  db: D1Database,
  input: { key: PaidCaseKey; runId: string }
): D1PreparedStatement {
  return db
    .prepare(
      `SELECT case_run.*, run.benchmark_user_id, run.benchmark_org_id, run.router,
        run.repetitions, profile.status AS veto_status
      FROM benchmark_case_runs AS case_run
      LEFT JOIN benchmark_runs AS run ON run.id = ?
      LEFT JOIN benchmark_profiles AS profile
        ON ${permanentProfileFailureMatchSql('profile', {
          router: 'run.router',
          model: '?',
          variant: '?',
          engineIdentity: '?',
        })}
      WHERE ${caseKeyPredicate('case_run')}`
    )
    .bind(
      input.runId,
      input.key.model,
      input.key.variant,
      input.key.engineIdentity,
      ...keyParams(input.key)
    );
}

function payerSnapshotFromRow(
  row: unknown,
  input: { key: PaidCaseKey; generation: number; runId: string }
): PaidCasePayerSnapshot | null {
  if (typeof row !== 'object' || row === null) return null;
  const value = row as Record<string, unknown>;
  return {
    runId: input.runId,
    generation: input.generation,
    engineIdentity: input.key.engineIdentity,
    model: input.key.model,
    variant: input.key.variant,
    rep: input.key.rep,
    caseId: input.key.caseId,
    benchmarkUserId: typeof value.benchmark_user_id === 'string' ? value.benchmark_user_id : null,
    benchmarkOrgId: typeof value.benchmark_org_id === 'string' ? value.benchmark_org_id : null,
    router: typeof value.router === 'string' ? value.router : null,
    repetitions: typeof value.repetitions === 'number' ? value.repetitions : null,
    vetoStatus: typeof value.veto_status === 'string' ? value.veto_status : null,
  };
}

/** Read the live-run fence and this generation's consumed budget in one round trip. */
export async function readPaidCaseRunWithBudget(
  db: D1Database,
  input: { key: PaidCaseKey; generation: number; excludeModelRequestId?: string }
): Promise<{ run: PaidCaseRunRow | null; budget: PaidCaseBudget }> {
  const results = await db.batch([
    readPaidCaseRunStatement(db, input.key),
    paidCaseBudgetStatement(db, input),
  ]);
  const run = (results[0]?.results?.[0] as PaidCaseRunRow | undefined) ?? null;
  return { run, budget: paidCaseBudgetFromRow(results[1]?.results?.[0]) };
}

/**
 * Read the live-run fence, the generation budget and the signed executor run's payer identity
 * and pair veto in one round trip, so admission does not spend a second serial read resolving
 * what the initial batch can already establish.
 */
export async function readPaidCaseRunWithBudgetAndPayerSnapshot(
  db: D1Database,
  input: {
    key: PaidCaseKey;
    generation: number;
    runId: string;
    excludeModelRequestId?: string;
  }
): Promise<{
  run: PaidCaseRunRow | null;
  budget: PaidCaseBudget;
  payerSnapshot: PaidCasePayerSnapshot | null;
}> {
  const results = await db.batch([
    paidCaseRunWithPayerSnapshotStatement(db, input),
    paidCaseBudgetStatement(db, input),
  ]);
  const row = results[0]?.results?.[0];
  const payerSnapshot = payerSnapshotFromRow(row, input);
  // The joined identity/veto columns are not part of the case-run row contract.
  if (typeof row === 'object' && row !== null) {
    const value = row as Record<string, unknown>;
    delete value.benchmark_user_id;
    delete value.benchmark_org_id;
    delete value.router;
    delete value.repetitions;
    delete value.veto_status;
  }
  const run = (row as PaidCaseRunRow | undefined) ?? null;
  return {
    run,
    budget: paidCaseBudgetFromRow(results[1]?.results?.[0]),
    payerSnapshot,
  };
}

/**
 * End one exact running generation because its per-case request or spend cap was reached.
 * The case run closes as `cancelled` (not `paused`, so it is never read as an unfunded
 * request) and the staged request rows show a terminal failure. This is fenced on the
 * caller's run, token and generation: a stale caller can never close another attempt.
 */
export function terminalizeCaseGenerationStatements(
  db: D1Database,
  input: {
    key: PaidCaseKey;
    generation: PaidCaseGeneration;
    reason: string;
    transitionId: string;
    now?: number;
  }
): D1PreparedStatement[] {
  const at = iso(input.now ?? Date.now());
  const key = keyParams(input.key);
  const stopped = `EXISTS (
    SELECT 1 FROM benchmark_case_runs AS stopped
    WHERE stopped.engine_identity = ? AND stopped.model = ? AND stopped.variant = ?
      AND stopped.rep = ? AND stopped.case_id = ?
      AND stopped.status = 'cancelled' AND stopped.settlement_id = ?
  )`;
  const transition = canonicalRequestCaseDisplayTransitionSql({
    requestCaseAlias: 'rc',
    canonicalGenerationSql: 'run.generation',
    statusSql: "'failed'",
    reasonSql: '?',
    updatedAtSql: '?',
  });
  return [
    db
      .prepare(
        `UPDATE benchmark_case_runs
        SET status = 'cancelled', failure_reason = ?, settled_at = ?, settlement_id = ?,
          updated_at = ?
        WHERE ${caseKeyPredicate()} AND status = 'running'
          AND executor_run_id = ? AND executor_token = ? AND generation = ?
          AND result_usable = 0`
      )
      .bind(
        input.reason,
        at,
        input.transitionId,
        at,
        ...key,
        input.generation.runId,
        input.generation.token,
        input.generation.generation
      ),
    db
      .prepare(
        `UPDATE benchmark_case_payers SET status = 'closed', updated_at = ?
        WHERE ${caseKeyPredicate()} AND generation = ?
          AND status IN ('eligible', 'accepted')
          AND ${stopped}`
      )
      .bind(at, ...key, input.generation.generation, ...key, input.transitionId),
    db
      .prepare(
        `UPDATE paid_benchmark_request_cases AS rc
        ${transition.setSql}
        FROM benchmark_case_runs AS run
        WHERE ${caseKeyPredicate('rc')}
          AND run.engine_identity = rc.engine_identity
          AND run.model = rc.model AND run.variant = rc.variant
          AND run.rep = rc.rep AND run.case_id = rc.case_id
          AND run.status = 'cancelled'
          AND run.settlement_id = ?
          AND run.generation = ?
          AND ${transition.guardSql}`
      )
      .bind(input.reason, at, ...key, input.transitionId, input.generation.generation),
  ];
}

export async function readPaidCasePayers(
  db: D1Database,
  key: PaidCaseKey,
  generation?: number
): Promise<PaidCasePayerRow[]> {
  const rows = await db
    .prepare(
      `SELECT * FROM benchmark_case_payers WHERE ${caseKeyPredicate()}
        ${generation === undefined ? '' : 'AND generation = ?'}
      ORDER BY owner_type, owner_id, request_id`
    )
    .bind(...keyParams(key), ...(generation === undefined ? [] : [generation]))
    .all<PaidCasePayerRow>();
  return rows.results;
}

/**
 * Settlement marker written on case generations a settled run closes without a graded
 * result. Shared by the close, the late-output owner read, and the completion gate.
 */
export function settledMissingSettlementId(runId: string): string {
  return `settled-missing:${runId}`;
}

/**
 * A case generation this run still owns as `running` without a result for the slot: a
 * settled run leaves these behind when a chunk completed after a billed provider stop.
 * Read from the executor index, so only this run's claims are visited. A generation whose
 * durable output is still gradeable (current engine, inside the recovery window) is not
 * orphaned: recovery owns it.
 */
export type OrphanedRunningCaseGenerationRow = {
  engine_identity: string;
  model: string;
  variant: string;
  rep: number;
  case_id: string;
  generation: number;
  executor_token: string;
};

export const LIST_ORPHANED_RUNNING_CASE_GENERATIONS_SQL = `
  SELECT case_run.engine_identity, case_run.model, case_run.variant, case_run.rep,
    case_run.case_id, case_run.generation, case_run.executor_token
  FROM benchmark_case_runs AS case_run
  WHERE case_run.executor_run_id = ?1
    AND case_run.status = 'running'
    AND case_run.result_usable = 0
    AND case_run.executor_token IS NOT NULL
    AND NOT EXISTS (
      SELECT 1 FROM case_results AS result
      WHERE result.run_id = ?1
        AND result.model = case_run.model
        AND result.variant = case_run.variant
        AND result.rep = case_run.rep
        AND result.case_id = case_run.case_id)
    AND NOT EXISTS (
      SELECT 1 FROM pending_decider_outputs AS pending
      WHERE pending.run_id = ?1
        AND pending.model = case_run.model
        AND pending.variant = case_run.variant
        AND pending.rep = case_run.rep
        AND pending.case_id = case_run.case_id
        AND ${livePendingRecoveryCondition({ caseRunAlias: 'case_run', pendingAlias: 'pending', engineParam: '?2', cutoffParam: '?3', nowParam: '?4' })})
`;

export async function readOrphanedRunningCaseGenerations(
  db: D1Database,
  runId: string,
  currentEngineIdentity: string,
  now: number = Date.now()
): Promise<OrphanedRunningCaseGenerationRow[]> {
  const rows = await db
    .prepare(LIST_ORPHANED_RUNNING_CASE_GENERATIONS_SQL)
    .bind(runId, currentEngineIdentity, settledPendingRecoveryCutoffIso(now), now)
    .all<OrphanedRunningCaseGenerationRow>();
  return rows.results;
}

/** One still-running case generation of a settled run, keyed for a guarded close. */
export type OrphanedSettledCaseRunTarget = {
  engineIdentity: string;
  model: string;
  variant: string;
  rep: number;
  caseId: string;
  generation: number;
  token: string;
};

/** The exact key a close target names, read from its JSON element. */
const closeTargetKeyPredicate = `
  case_run.engine_identity = json_extract(target.value, '$.engineIdentity')
    AND case_run.model = json_extract(target.value, '$.model')
    AND case_run.variant = json_extract(target.value, '$.variant')
    AND case_run.rep = CAST(json_extract(target.value, '$.rep') AS INTEGER)
    AND case_run.case_id = json_extract(target.value, '$.caseId')
`;

/**
 * Statement 0 of {@link closeOrphanedSettledCaseRunStatements}: close this run's own
 * generations as `failed` on the exact executor token and generation, never touching a
 * generation that settled, got a result, or belongs to another run. `executor_run_id`,
 * `executor_token` and `generation` stay intact so
 * {@link completePaidCaseStatements} can still grade late recoverable output into the
 * terminal row.
 */
export const CLOSE_ORPHANED_SETTLED_CASE_RUN_SQL = `
  UPDATE benchmark_case_runs
  SET status = 'failed', failure_reason = ?5, settled_at = ?2, settlement_id = ?3, updated_at = ?2
  WHERE rowid IN (
    SELECT case_run.rowid
    FROM json_each(?4) AS target
    CROSS JOIN benchmark_case_runs AS case_run
    WHERE ${closeTargetKeyPredicate}
      AND case_run.status = 'running'
      AND case_run.result_usable = 0
      AND case_run.executor_run_id = ?1
      AND case_run.executor_token = json_extract(target.value, '$.token')
      AND case_run.generation = CAST(json_extract(target.value, '$.generation') AS INTEGER)
      AND NOT EXISTS (
        SELECT 1 FROM case_results AS result
        WHERE result.run_id = ?1
          AND result.model = case_run.model
          AND result.variant = case_run.variant
          AND result.rep = case_run.rep
          AND result.case_id = case_run.case_id)
      AND NOT EXISTS (
        SELECT 1 FROM pending_decider_outputs AS pending
        WHERE pending.run_id = ?1
          AND pending.model = case_run.model
          AND pending.variant = case_run.variant
          AND pending.rep = case_run.rep
          AND pending.case_id = case_run.case_id
          AND ${livePendingRecoveryCondition({ caseRunAlias: 'case_run', pendingAlias: 'pending', engineParam: '?6', cutoffParam: '?7', nowParam: '?8' })})
  )
    AND EXISTS (SELECT 1 FROM benchmark_runs WHERE id = ?1 AND status = 'running')
    AND NOT EXISTS (
      SELECT 1 FROM scheduler_chunks AS chunk
      WHERE chunk.run_id = ?1 AND ${SCHEDULER_UNSETTLED_CHUNK_PREDICATE}
    )
    AND NOT EXISTS (
      SELECT 1 FROM scheduler_chunks AS failed_chunk
      WHERE failed_chunk.run_id = ?1 AND ${SCHEDULER_UNRECORDED_FAILED_CHUNK_PREDICATE}
    )
`;

/**
 * Statement 1 of {@link closeOrphanedSettledCaseRunStatements}: close the payer rows of a
 * generation this batch just failed. Billing receipts and model requests stay untouched.
 */
export const CLOSE_ORPHANED_SETTLED_PAYERS_SQL = `
  UPDATE benchmark_case_payers
  SET status = 'closed', updated_at = ?2
  WHERE rowid IN (
    SELECT payer.rowid
    FROM json_each(?4) AS target
    CROSS JOIN benchmark_case_runs AS case_run
    CROSS JOIN benchmark_case_payers AS payer
    WHERE ${closeTargetKeyPredicate}
      AND case_run.status = 'failed'
      AND case_run.settlement_id = ?3
      AND case_run.executor_run_id = ?1
      AND case_run.executor_token = json_extract(target.value, '$.token')
      AND case_run.generation = CAST(json_extract(target.value, '$.generation') AS INTEGER)
      AND payer.engine_identity = case_run.engine_identity
      AND payer.model = case_run.model
      AND payer.variant = case_run.variant
      AND payer.rep = case_run.rep
      AND payer.case_id = case_run.case_id
      AND payer.generation = case_run.generation
      AND payer.status IN ('eligible', 'accepted')
  )
`;

/**
 * Statement 2 of {@link closeOrphanedSettledCaseRunStatements}: the staged request rows of
 * the closed generation show `failed` instead of waiting on a case that will never grade.
 */
export const CLOSE_ORPHANED_SETTLED_REQUEST_CASES_SQL = `
  UPDATE paid_benchmark_request_cases
  SET status = 'failed', reason = ?5, updated_at = ?2
  WHERE rowid IN (
    SELECT request_case.rowid
    FROM json_each(?4) AS target
    CROSS JOIN benchmark_case_runs AS case_run
    CROSS JOIN paid_benchmark_request_cases AS request_case
    WHERE ${closeTargetKeyPredicate}
      AND case_run.status = 'failed'
      AND case_run.settlement_id = ?3
      AND case_run.executor_run_id = ?1
      AND case_run.executor_token = json_extract(target.value, '$.token')
      AND case_run.generation = CAST(json_extract(target.value, '$.generation') AS INTEGER)
      AND request_case.engine_identity = case_run.engine_identity
      AND request_case.model = case_run.model
      AND request_case.variant = case_run.variant
      AND request_case.rep = case_run.rep
      AND request_case.case_id = case_run.case_id
      AND ${mutableRequestCaseDisplayGuardSql('request_case', 'case_run.generation')}
  )
`;

/**
 * The three statements that close orphaned generations of a settled run in one D1 batch:
 * the case run, its payers, and its staged request rows. Every statement is driven from the
 * same JSON targets and seeks by primary key, so no statement scans a table.
 */
export function closeOrphanedSettledCaseRunStatements(
  db: D1Database,
  input: {
    runId: string;
    settlementId: string;
    reason: string;
    targets: readonly OrphanedSettledCaseRunTarget[];
    /** The engine recovery would use now; a retired engine's pending output is not recoverable. */
    currentEngineIdentity: string;
    now?: number;
  }
): D1PreparedStatement[] {
  const now = input.now ?? Date.now();
  const at = iso(now);
  const cutoffIso = settledPendingRecoveryCutoffIso(now);
  const targets = JSON.stringify(
    input.targets.map(target => ({
      engineIdentity: target.engineIdentity,
      model: target.model,
      variant: target.variant,
      rep: target.rep,
      caseId: target.caseId,
      generation: target.generation,
      token: target.token,
    }))
  );
  return [
    db
      .prepare(CLOSE_ORPHANED_SETTLED_CASE_RUN_SQL)
      .bind(
        input.runId,
        at,
        input.settlementId,
        targets,
        input.reason,
        input.currentEngineIdentity,
        cutoffIso,
        now
      ),
    db
      .prepare(CLOSE_ORPHANED_SETTLED_PAYERS_SQL)
      .bind(input.runId, at, input.settlementId, targets),
    db
      .prepare(CLOSE_ORPHANED_SETTLED_REQUEST_CASES_SQL)
      .bind(input.runId, at, input.settlementId, targets, input.reason),
  ];
}

/**
 * The exact open generations of one settled run whose durable output recovery can still
 * grade: current engine, inside the recovery window, no result yet, and a gradeable
 * pending payload. An empty answer means recovery has nothing left to wait for.
 */
export const LIST_LIVE_PENDING_RECOVERY_FOR_RUN_SQL = `
  SELECT case_run.model, case_run.variant, case_run.rep, case_run.case_id
  FROM benchmark_case_runs AS case_run
  WHERE case_run.executor_run_id = ?1
    AND case_run.status = 'running'
    AND case_run.result_usable = 0
    AND case_run.executor_token IS NOT NULL
    AND NOT EXISTS (
      SELECT 1 FROM case_results AS result
      WHERE result.run_id = ?1
        AND result.model = case_run.model
        AND result.variant = case_run.variant
        AND result.rep = case_run.rep
        AND result.case_id = case_run.case_id
    )
    AND EXISTS (
      SELECT 1 FROM pending_decider_outputs AS pending
      WHERE pending.run_id = ?1
        AND pending.model = case_run.model
        AND pending.variant = case_run.variant
        AND pending.rep = case_run.rep
        AND pending.case_id = case_run.case_id
        AND ${livePendingRecoveryCondition({ caseRunAlias: 'case_run', pendingAlias: 'pending', engineParam: '?2', cutoffParam: '?3', nowParam: '?4' })}
    )
`;

export type LivePendingRecoveryRow = {
  model: string;
  variant: string;
  rep: number;
  case_id: string;
};

export async function listLivePendingRecoveryForRun(
  db: D1Database,
  runId: string,
  currentEngineIdentity: string,
  now: number = Date.now()
): Promise<LivePendingRecoveryRow[]> {
  const rows = await db
    .prepare(LIST_LIVE_PENDING_RECOVERY_FOR_RUN_SQL)
    .bind(runId, currentEngineIdentity, settledPendingRecoveryCutoffIso(now), now)
    .all<LivePendingRecoveryRow>();
  return rows.results;
}

/**
 * The one completion transition a settled scheduler run may make. It refuses while any
 * scheduled work could still settle, while recovery still owes a failed chunk's lane death,
 * or while ANY generation this run owns is still open without its result — completing then
 * would strand that generation under a terminal run (a later attempt gets
 * `PaidCaseAttachedError` and the run refuses cancellation). Leaving the run `running` keeps
 * the settled-run sweep retrying it, so recovery grades or closes the generation first and
 * the next pass completes the run, even across an engine rollover.
 */
export const COMPLETE_SETTLED_SCHEDULER_RUN_SQL = `
  UPDATE benchmark_runs
  SET status = 'completed', completed_at = ?
  WHERE id = ? AND status = 'running'
    AND NOT EXISTS (
      SELECT 1 FROM scheduler_chunks AS chunk
      WHERE chunk.run_id = benchmark_runs.id AND ${SCHEDULER_UNSETTLED_CHUNK_PREDICATE}
    )
    AND NOT EXISTS (
      SELECT 1 FROM scheduler_chunks AS failed_chunk
      WHERE failed_chunk.run_id = benchmark_runs.id
        AND ${SCHEDULER_UNRECORDED_FAILED_CHUNK_PREDICATE}
    )
    AND NOT EXISTS (
      SELECT 1 FROM benchmark_case_runs AS orphan
      WHERE orphan.executor_run_id = benchmark_runs.id
        AND orphan.status = 'running'
        AND orphan.result_usable = 0
        AND orphan.executor_token IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM case_results AS result
          WHERE result.run_id = benchmark_runs.id
            AND result.model = orphan.model
            AND result.variant = orphan.variant
            AND result.rep = orphan.rep
            AND result.case_id = orphan.case_id
        )
    )
`;

/** Whether {@link COMPLETE_SETTLED_SCHEDULER_RUN_SQL} completed the run. */
export async function completeSettledSchedulerRun(
  db: D1Database,
  runId: string,
  now: number = Date.now()
): Promise<boolean> {
  const result = await db.prepare(COMPLETE_SETTLED_SCHEDULER_RUN_SQL).bind(iso(now), runId).run();
  return (result.meta.changes ?? 0) > 0;
}

/**
 * Statement 1 of {@link discardPendingOutputAndCloseOwnedGenerationStatements}: close the
 * exact generation a run still owns when recovery discards its only durable output, leaving
 * `executor_run_id`, `executor_token` and `generation` intact. It only applies once the run
 * is terminal or the lane has dead-lettered, and never while a chunk of that lane is active.
 */
export const CLOSE_DISCARDED_CASE_RUN_SQL = `
  UPDATE benchmark_case_runs
  SET status = 'failed', failure_reason = ?1, settled_at = ?2, settlement_id = ?3, updated_at = ?2
  WHERE engine_identity = ?4 AND model = ?5 AND variant = ?6 AND rep = ?7 AND case_id = ?8
    AND status = 'running' AND result_usable = 0
    AND executor_run_id = ?9 AND executor_token = ?10 AND generation = ?11
    AND NOT EXISTS (
      SELECT 1 FROM case_results AS result
      WHERE result.run_id = ?9 AND result.model = ?5 AND result.variant = ?6
        AND result.rep = ?7 AND result.case_id = ?8
    )
    AND EXISTS (
      SELECT 1 FROM benchmark_runs AS run
      WHERE run.id = ?9
        AND (run.status != 'running' OR EXISTS (
          SELECT 1 FROM run_lane_failures AS failure
          WHERE failure.run_id = run.id AND failure.model = ?5
            AND failure.variant = ?6 AND failure.rep = ?7)
          OR ${SCHEDULER_SETTLED_RUN_PREDICATE})
    )
    AND NOT EXISTS (
      SELECT 1 FROM scheduler_chunks AS chunk
      WHERE chunk.status = 'active' AND chunk.run_id = ?9
        AND chunk.model = ?5 AND chunk.variant = ?6 AND chunk.rep = ?7
    )
`;

/** Statement 2 of the discarded-output close: the closed generation's payers. */
export const CLOSE_DISCARDED_PAYERS_SQL = `
  UPDATE benchmark_case_payers
  SET status = 'closed', updated_at = ?1
  WHERE engine_identity = ?2 AND model = ?3 AND variant = ?4 AND rep = ?5 AND case_id = ?6
    AND generation = ?7
    AND status IN ('eligible', 'accepted')
    AND EXISTS (
      SELECT 1 FROM benchmark_case_runs AS case_run
      WHERE case_run.engine_identity = ?2 AND case_run.model = ?3
        AND case_run.variant = ?4 AND case_run.rep = ?5 AND case_run.case_id = ?6
        AND case_run.status = 'failed' AND case_run.settlement_id = ?8
    )
`;

/** Statement 3 of the discarded-output close: the closed generation's staged request row. */
export const CLOSE_DISCARDED_REQUEST_CASES_SQL = `
  UPDATE paid_benchmark_request_cases
  SET status = 'failed', reason = ?1, updated_at = ?2
  FROM benchmark_case_runs AS case_run
  WHERE paid_benchmark_request_cases.engine_identity = ?3
    AND paid_benchmark_request_cases.model = ?4
    AND paid_benchmark_request_cases.variant = ?5
    AND paid_benchmark_request_cases.rep = ?6
    AND paid_benchmark_request_cases.case_id = ?7
    AND case_run.engine_identity = ?3 AND case_run.model = ?4
    AND case_run.variant = ?5 AND case_run.rep = ?6 AND case_run.case_id = ?7
    AND case_run.status = 'failed' AND case_run.settlement_id = ?8
    AND ${mutableRequestCaseDisplayGuardSql('paid_benchmark_request_cases', 'case_run.generation')}
`;

/**
 * The atomic batch that drops one pending output recovery can never grade and, when the run
 * still owns its generation, closes that exact generation (case run, payers, staged request
 * row). Without the close, a completed run would keep the generation `running` forever.
 */
export function discardPendingOutputAndCloseOwnedGenerationStatements(
  db: D1Database,
  input: {
    runId: string;
    engineIdentity: string;
    model: string;
    variant: string;
    rep: number;
    caseId: string;
    reason: string;
    owned: { token: string; generation: number } | null;
    now?: number;
  }
): D1PreparedStatement[] {
  const at = iso(input.now ?? Date.now());
  const statements = [
    db
      .prepare(
        `DELETE FROM pending_decider_outputs
        WHERE run_id = ? AND model = ? AND variant = ? AND case_id = ? AND rep = ?`
      )
      .bind(input.runId, input.model, input.variant, input.caseId, input.rep),
  ];
  if (!input.owned) return statements;
  const key = [input.engineIdentity, input.model, input.variant, input.rep, input.caseId] as const;
  const settlementId = settledMissingSettlementId(input.runId);
  statements.push(
    db
      .prepare(CLOSE_DISCARDED_CASE_RUN_SQL)
      .bind(
        input.reason,
        at,
        settlementId,
        ...key,
        input.runId,
        input.owned.token,
        input.owned.generation
      ),
    db.prepare(CLOSE_DISCARDED_PAYERS_SQL).bind(at, ...key, input.owned.generation, settlementId),
    db.prepare(CLOSE_DISCARDED_REQUEST_CASES_SQL).bind(input.reason, at, ...key, settlementId)
  );
  return statements;
}

// ---------------------------------------------------------------------------
// Quotes and requests
// ---------------------------------------------------------------------------

export async function createPaidBenchmarkQuote(
  db: D1Database,
  input: {
    id: string;
    owner: PaidCreditOwner;
    organizationId?: string | null;
    router: string;
    routerId: string;
    poolVersion: string;
    engineIdentity: string;
    context: string;
    plan: string;
    estimateMicrodollars: number;
    maximumMicrodollars: number;
    planCases: number;
    expiresAt: string;
    now?: number;
  }
): Promise<void> {
  const at = iso(input.now ?? Date.now());
  // Bound unstarted quote retention in the same D1 transaction as the insert: expired
  // unstarted quotes for this owner can never be started, and a burst of quotes must not
  // grow the shared database without bound. Started quotes are never touched, and the new
  // quote is preserved explicitly so identical timestamps cannot evict it.
  await db.batch([
    db
      .prepare(
        `DELETE FROM paid_benchmark_quotes
        WHERE owner_type = ? AND owner_id = ?
          AND started_request_id IS NULL AND expires_at <= ?`
      )
      .bind(input.owner.ownerType, input.owner.ownerId, at),
    db
      .prepare(
        `INSERT INTO paid_benchmark_quotes (
          id, owner_type, owner_id, organization_id, router, router_id, pool_version,
          engine_identity, context, plan, estimate_microdollars, maximum_microdollars,
          plan_cases, expires_at, created_at, updated_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(
        input.id,
        input.owner.ownerType,
        input.owner.ownerId,
        input.organizationId ?? null,
        input.router,
        input.routerId,
        input.poolVersion,
        input.engineIdentity,
        input.context,
        input.plan,
        input.estimateMicrodollars,
        input.maximumMicrodollars,
        input.planCases,
        input.expiresAt,
        at,
        at
      ),
    // Keep the new quote plus the newest other unstarted quote for this owner's pool.
    db
      .prepare(
        `DELETE FROM paid_benchmark_quotes
        WHERE owner_type = ? AND owner_id = ? AND router_id = ?
          AND started_request_id IS NULL AND id != ?
          AND id NOT IN (
            SELECT id FROM paid_benchmark_quotes
            WHERE owner_type = ? AND owner_id = ? AND router_id = ?
              AND started_request_id IS NULL AND id != ?
            ORDER BY created_at DESC, id DESC
            LIMIT 1
          )`
      )
      .bind(
        input.owner.ownerType,
        input.owner.ownerId,
        input.routerId,
        input.id,
        input.owner.ownerType,
        input.owner.ownerId,
        input.routerId,
        input.id
      ),
    // Keep the new quote plus the nine newest other unstarted quotes for this owner.
    db
      .prepare(
        `DELETE FROM paid_benchmark_quotes
        WHERE owner_type = ? AND owner_id = ?
          AND started_request_id IS NULL AND id != ?
          AND id NOT IN (
            SELECT id FROM paid_benchmark_quotes
            WHERE owner_type = ? AND owner_id = ?
              AND started_request_id IS NULL AND id != ?
            ORDER BY created_at DESC, id DESC
            LIMIT 9
          )`
      )
      .bind(
        input.owner.ownerType,
        input.owner.ownerId,
        input.id,
        input.owner.ownerType,
        input.owner.ownerId,
        input.id
      ),
  ]);
}

export async function readPaidBenchmarkQuote(
  db: D1Database,
  quoteId: string
): Promise<PaidBenchmarkQuoteRow | null> {
  return db
    .prepare(`SELECT * FROM paid_benchmark_quotes WHERE id = ?`)
    .bind(quoteId)
    .first<PaidBenchmarkQuoteRow>();
}

/** Delete quotes nobody can start any more (expired and unstarted). */
export async function deleteExpiredPaidBenchmarkQuotes(
  db: D1Database,
  input: { before: number; limit?: number }
): Promise<number> {
  const result = await db
    .prepare(
      `DELETE FROM paid_benchmark_quotes
      WHERE id IN (
        SELECT id FROM paid_benchmark_quotes
        WHERE expires_at <= ? AND started_request_id IS NULL LIMIT ?
      )`
    )
    .bind(iso(input.before), Math.min(Math.max(input.limit ?? 100, 1), 500))
    .run();
  return result.meta.changes ?? 0;
}

/**
 * Consume a quote and create its request in one batch: the quote is bound to owner, pool
 * version, engine identity, case plan and maximum, so a start can never price one case
 * set and run another. The request starts `preparing`; activation needs a full stage.
 *
 * Result indexes: [0] quote consume, [1] request insert. Both are no-ops when another
 * live request holds the pool, so a losing start leaves the quote usable.
 */
export function startPaidBenchmarkRequestStatements(
  db: D1Database,
  input: { quoteId: string; requestId: string; actorUserId: string; now?: number }
): D1PreparedStatement[] {
  const at = iso(input.now ?? Date.now());
  return [
    // Consume the quote only when this start can actually create its request: a losing
    // a race must not poison the quote (a later authorized start may use it).
    db
      .prepare(
        `UPDATE paid_benchmark_quotes
        SET started_request_id = ?, updated_at = ?
        WHERE id = ? AND started_request_id IS NULL AND expires_at > ?
          AND NOT EXISTS (
            SELECT 1 FROM paid_benchmark_requests AS live
            WHERE live.router_id = paid_benchmark_quotes.router_id
              AND live.status IN ${PAID_BENCHMARK_ACTIVE_REQUEST_STATUSES_SQL}
          )`
      )
      .bind(input.requestId, at, input.quoteId, at),
    db
      .prepare(
        `INSERT INTO paid_benchmark_requests (
          id, owner_type, owner_id, organization_id, router, router_id, pool_version,
          engine_identity, status, quote_id, estimate_microdollars, maximum_microdollars,
          charged_microdollars, plan_cases, staged_cases, pause_reason, actor_user_id,
          context, created_at, updated_at
        )
        SELECT ?, owner_type, owner_id, organization_id, router, router_id, pool_version,
          engine_identity, 'preparing', id, estimate_microdollars, maximum_microdollars,
          0, plan_cases, 0, NULL, ?, context, ?, ?
        FROM paid_benchmark_quotes
        WHERE id = ? AND started_request_id = ?
          -- One live request per saved pool: the partial unique index is the backstop,
          -- this predicate keeps a losing race a no-op instead of a batch error.
          AND NOT EXISTS (
            SELECT 1 FROM paid_benchmark_requests AS live
            WHERE live.router_id = paid_benchmark_quotes.router_id
              AND live.status IN ${PAID_BENCHMARK_ACTIVE_REQUEST_STATUSES_SQL}
          )`
      )
      .bind(input.requestId, input.actorUserId, at, at, input.quoteId, input.requestId),
  ];
}

export async function readPaidBenchmarkRequest(
  db: D1Database,
  requestId: string
): Promise<PaidBenchmarkRequestRow | null> {
  return db
    .prepare('SELECT * FROM paid_benchmark_requests WHERE id = ?')
    .bind(requestId)
    .first<PaidBenchmarkRequestRow>();
}

export type ActiveRequestLiveness = {
  /** Any canonical display row still queued or running. */
  live: boolean;
  /** Any canonical display row done or reused (a usable result exists). */
  usable: boolean;
  /** Still waiting in migration 0046's one-time display backfill queue. */
  backfillQueued: boolean;
};

/**
 * Canonical live condition for a `queued`/`running` display row joined to its canonical
 * `benchmark_case_runs` row. With the recorded status still live, the canonical status is
 * live exactly while the run is missing, queued or running; a settled, failed, paused or
 * cancelled run moved the row off the live state in the canonical writers.
 */
function activeRequestCaseCanonicalLiveSql(requestCaseAlias: string, runAlias: string): string {
  const rc = requestCaseAlias;
  const run = runAlias;
  return `${rc}.status IN ('queued', 'running')
    AND (${run}.status IS NULL OR ${run}.status IN ('queued', 'running'))`;
}

/**
 * Canonical usable condition for a `queued`/`running`/`failed` display row joined to its
 * canonical `benchmark_case_runs` row: a recorded `failed` row is promoted only by a usable
 * terminal run, and a live display row whose run became terminal usable maps to `done`.
 * Recorded `done`/`reused` rows are covered by the no-join covering probe, and recorded
 * `paused` rows are never usable.
 */
function activeRequestCaseCanonicalUsableSql(requestCaseAlias: string, runAlias: string): string {
  const rc = requestCaseAlias;
  const run = runAlias;
  return `${rc}.status IN ('queued', 'running', 'failed')
    AND ${run}.status IN ('settled', 'failed') AND ${run}.result_usable = 1`;
}

/**
 * Bounded canonical status probes for an active request: whether any display row is still
 * live, and whether any usable display row exists. The recorded `done`/`reused`, display
 * live/failed and backfill probes are no-join covering seeks on
 * `IX_paid_benchmark_request_cases_status` / the backfill primary key, and the canonical live
 * probe stops at the first queued/running row (one index seek plus one canonical key seek).
 *
 * The canonical usable fallback is evaluated separately and only for requests with no
 * canonical live row remaining, so a wide request in its normal in-flight state never walks
 * its staged rows to prove the absence of a usable row on every reconcile tick. Once the
 * last live row settles, one fallback probe decides a stale mirrored done and the request
 * leaves the active set.
 */
export async function readActiveRequestLiveness(
  db: D1Database,
  requestId: string
): Promise<ActiveRequestLiveness> {
  const join = `LEFT JOIN benchmark_case_runs AS run ON ${liveRequestCaseRunJoinSql('rc', 'run')}`;
  const row = await db
    .prepare(
      `SELECT
        EXISTS (SELECT 1 FROM paid_benchmark_request_cases AS rc
          WHERE rc.request_id = ?1 AND rc.status IN ('done', 'reused')) AS recorded_usable,
        EXISTS (SELECT 1 FROM paid_benchmark_request_cases AS rc
          WHERE rc.request_id = ?1 AND rc.status IN ('queued', 'running')) AS display_live,
        EXISTS (SELECT 1 FROM paid_benchmark_request_cases AS rc
          WHERE rc.request_id = ?1 AND rc.status = 'failed') AS display_failed,
        EXISTS (SELECT 1 FROM paid_benchmark_request_cases AS rc
          ${join}
          WHERE rc.request_id = ?1 AND ${activeRequestCaseCanonicalLiveSql('rc', 'run')}) AS live,
        EXISTS (SELECT 1 FROM paid_benchmark_display_backfill
          WHERE request_id = ?1) AS backfill_queued`
    )
    .bind(requestId)
    .first<{
      recorded_usable: number | null;
      display_live: number | null;
      display_failed: number | null;
      live: number | null;
      backfill_queued: number | null;
    }>();
  const live = Number(row?.live ?? 0) > 0;
  const backfillQueued = Number(row?.backfill_queued ?? 0) > 0;
  let usable = Number(row?.recorded_usable ?? 0) > 0;
  // A failed or stale queued/running mirror can still hide a usable canonical result. Only
  // probe that fallback once no canonical live row remains: while live, settlement ignores
  // `usable`, and walking the staged rows every tick is the D1 overload this avoids.
  if (
    !live &&
    !usable &&
    (Number(row?.display_live ?? 0) > 0 || Number(row?.display_failed ?? 0) > 0)
  ) {
    const derived = await db
      .prepare(
        `SELECT EXISTS (SELECT 1 FROM paid_benchmark_request_cases AS rc
          ${join}
          WHERE rc.request_id = ?1 AND ${activeRequestCaseCanonicalUsableSql('rc', 'run')}) AS usable`
      )
      .bind(requestId)
      .first<{ usable: number | null }>();
    usable = Number(derived?.usable ?? 0) > 0;
  }
  return { live, usable, backfillQueued };
}

/**
 * Batched {@link readActiveRequestLiveness}: one bounded query returns each request's
 * covering probes and canonical live existence check, keyed by request id, and the canonical
 * usable fallback runs only for finishing requests with no live row left. Requests with no
 * rows default to all-false.
 */
export async function readActiveRequestLivenessBatch(
  db: D1Database,
  requestIds: readonly string[]
): Promise<Map<string, ActiveRequestLiveness>> {
  const liveness = new Map<string, ActiveRequestLiveness>();
  const ids = [...new Set(requestIds)];
  if (ids.length === 0) return liveness;
  const join = `LEFT JOIN benchmark_case_runs AS run ON ${liveRequestCaseRunJoinSql('rc', 'run')}`;
  const rows = await db
    .prepare(
      `SELECT
        ids.value AS request_id,
        EXISTS (SELECT 1 FROM paid_benchmark_request_cases AS rc
          WHERE rc.request_id = ids.value AND rc.status IN ('done', 'reused')) AS recorded_usable,
        EXISTS (SELECT 1 FROM paid_benchmark_request_cases AS rc
          WHERE rc.request_id = ids.value AND rc.status IN ('queued', 'running')) AS display_live,
        EXISTS (SELECT 1 FROM paid_benchmark_request_cases AS rc
          WHERE rc.request_id = ids.value AND rc.status = 'failed') AS display_failed,
        EXISTS (SELECT 1 FROM paid_benchmark_request_cases AS rc
          ${join}
          WHERE rc.request_id = ids.value
            AND ${activeRequestCaseCanonicalLiveSql('rc', 'run')}) AS live,
        EXISTS (SELECT 1 FROM paid_benchmark_display_backfill AS backfill
          WHERE backfill.request_id = ids.value) AS backfill_queued
      FROM json_each(?) AS ids`
    )
    .bind(JSON.stringify(ids))
    .all<{
      request_id: string;
      recorded_usable: number | null;
      display_live: number | null;
      display_failed: number | null;
      live: number | null;
      backfill_queued: number | null;
    }>();
  const usableFallbackIds: string[] = [];
  for (const row of rows.results) {
    const live = Number(row.live ?? 0) > 0;
    const recordedUsable = Number(row.recorded_usable ?? 0) > 0;
    liveness.set(row.request_id, {
      live,
      usable: recordedUsable,
      backfillQueued: Number(row.backfill_queued ?? 0) > 0,
    });
    if (
      !live &&
      !recordedUsable &&
      (Number(row.display_live ?? 0) > 0 || Number(row.display_failed ?? 0) > 0)
    )
      usableFallbackIds.push(row.request_id);
  }
  for (const id of ids)
    if (!liveness.has(id)) liveness.set(id, { live: false, usable: false, backfillQueued: false });
  if (usableFallbackIds.length === 0) return liveness;
  const fallback = await db
    .prepare(
      `SELECT
        ids.value AS request_id,
        EXISTS (SELECT 1 FROM paid_benchmark_request_cases AS rc
          ${join}
          WHERE rc.request_id = ids.value
            AND ${activeRequestCaseCanonicalUsableSql('rc', 'run')}) AS usable
      FROM json_each(?) AS ids`
    )
    .bind(JSON.stringify(usableFallbackIds))
    .all<{ request_id: string; usable: number | null }>();
  for (const row of fallback.results) {
    const current = liveness.get(row.request_id);
    if (current && Number(row.usable ?? 0) > 0) current.usable = true;
  }
  return liveness;
}

/**
 * Activate a request once its approved plan is fully staged. No hold and no outbox row:
 * per-model usage is billed just-in-time, so activation only makes its cases claimable.
 */
export function activatePaidBenchmarkRequestStatements(
  db: D1Database,
  input: { requestId: string; now?: number }
): D1PreparedStatement[] {
  const at = iso(input.now ?? Date.now());
  return [
    db
      .prepare(
        `UPDATE paid_benchmark_requests
        SET status = 'active', activated_at = ?, updated_at = ?
        WHERE id = ? AND status = 'preparing' AND plan_cases > 0
          AND staged_cases = plan_cases`
      )
      .bind(at, at, input.requestId),
  ];
}

/**
 * Close a request from any live state: detach its payer rows so no new assignment picks
 * it, cancel the case runs it was alone in paying (a durable cancellation intent for
 * each), and mark its case rows. `pause_reason` distinguishes a billing pause
 * (`no_funds`) from an owner pause; the case-level close reason distinguishes an
 * explicit cancel from a pause.
 */
function closeRequestStatements(
  db: D1Database,
  input: {
    requestId: string;
    status: 'paused' | 'completed' | 'failed';
    reason?: string | null;
    retryable?: boolean;
    pauseReason?: PaidBenchmarkPauseReason | null;
    requestCaseStatus: PaidBenchmarkRequestCaseRowStatus;
    now?: number;
  }
): D1PreparedStatement[] {
  const nowMs = input.now ?? Date.now();
  const at = iso(nowMs);
  const statusAssertion =
    input.status === 'failed'
      ? `failure_reason = ?, failure_retryable = ?`
      : input.status === 'paused'
        ? `paused_at = ?`
        : `completed_at = ?`;
  const statusBindings: Array<string | number | null> =
    input.status === 'failed' ? [input.reason ?? null, input.retryable ? 1 : 0] : [at];
  const closeId = `close:${input.requestId}`;
  const terminalSql = canonicalTerminalRequestCaseValuesSql('run', PAID_CASE_UNUSABLE_REASON_SQL);
  return [
    db
      .prepare(
        `UPDATE paid_benchmark_requests SET status = ?, ${statusAssertion},
          pause_reason = ?, updated_at = ?
        WHERE id = ? AND status IN ${PAID_BENCHMARK_ACTIVE_REQUEST_STATUSES_SQL}`
      )
      .bind(input.status, ...statusBindings, input.pauseReason ?? null, at, input.requestId),
    db
      .prepare(
        `UPDATE benchmark_case_payers SET status = 'detached', reason = ?, updated_at = ?
        WHERE request_id = ? AND status = 'eligible'`
      )
      .bind(input.reason ?? null, at, input.requestId),
    db
      .prepare(
        `UPDATE benchmark_case_runs
        SET status = ?, failure_reason = ?, settled_at = ?, settlement_id = ?,
          updated_at = ?
        -- Drive from the closing request's staged rows by primary key instead of scanning
        -- every globally live uncovered case run.
        WHERE (engine_identity, model, variant, rep, case_id) IN (
            SELECT mine.engine_identity, mine.model, mine.variant, mine.rep, mine.case_id
            FROM paid_benchmark_request_cases AS mine
            WHERE mine.request_id = ?
          )
          -- Unary + keeps the planner on the driving primary-key seek instead of a
          -- status-index scan across every live uncovered run.
          AND +status IN ('queued', 'running') AND platform_covered = 0
          -- No other live payer and no platform cover: this request owned the slot. A
          -- preparing sibling already staged this slot and counts it in staged_cases, so
          -- closing one request must never cancel work its sibling is about to activate.
          AND NOT EXISTS (
            SELECT 1 FROM paid_benchmark_request_cases AS other
            JOIN paid_benchmark_requests AS request ON request.id = other.request_id
            WHERE other.engine_identity = benchmark_case_runs.engine_identity
              AND other.model = benchmark_case_runs.model
              AND other.variant = benchmark_case_runs.variant
              AND other.rep = benchmark_case_runs.rep
              AND other.case_id = benchmark_case_runs.case_id
              AND other.status IN ('queued', 'running')
              AND request.status IN ${PAID_BENCHMARK_ACTIVE_REQUEST_STATUSES_SQL} AND other.request_id <> ?
          )
          AND NOT EXISTS (
            SELECT 1 FROM benchmark_case_payers AS payer
            WHERE payer.engine_identity = benchmark_case_runs.engine_identity
              AND payer.model = benchmark_case_runs.model
              AND payer.variant = benchmark_case_runs.variant
              AND payer.rep = benchmark_case_runs.rep
              AND payer.case_id = benchmark_case_runs.case_id
              AND payer.generation = benchmark_case_runs.generation
              AND payer.status = 'eligible' AND payer.request_id <> ?
          )`
      )
      .bind(
        input.pauseReason === 'no_funds' ? 'paused' : 'cancelled',
        input.reason ?? null,
        at,
        closeId,
        at,
        input.requestId,
        input.requestId,
        input.requestId
      ),
    db
      .prepare(
        `INSERT INTO paid_benchmark_cancellations (
          engine_identity, model, variant, rep, case_id, generation, executor_run_id,
          executor_token, status, attempts, available_at, created_at, updated_at
        )
        SELECT engine_identity, model, variant, rep, case_id, generation, executor_run_id,
          executor_token, 'pending', 0, ?, ?, ?
        FROM benchmark_case_runs
        WHERE status = ? AND settlement_id = ?
          AND executor_run_id IS NOT NULL AND executor_token IS NOT NULL
        ON CONFLICT DO NOTHING`
      )
      .bind(
        nowMs,
        nowMs,
        nowMs,
        input.pauseReason === 'no_funds' ? 'paused' : 'cancelled',
        closeId
      ),
    db
      .prepare(
        `WITH derived AS (
          SELECT rc.request_id AS request_id, rc.engine_identity AS engine_identity,
            rc.model AS model, rc.variant AS variant, rc.rep AS rep, rc.case_id AS case_id,
            CASE WHEN run.status IN ('settled', 'failed') THEN
              ${terminalSql.statusSql}
            END AS derived_status,
            CASE WHEN run.status IN ('settled', 'failed') THEN
              ${terminalSql.reasonSql}
            END AS derived_reason
          FROM paid_benchmark_request_cases AS rc
          LEFT JOIN benchmark_case_runs AS run ON ${liveRequestCaseRunJoinSql('rc', 'run')}
          WHERE rc.request_id = ?1 AND rc.status IN ('queued', 'running')
        )
        UPDATE paid_benchmark_request_cases AS rc
        SET status = COALESCE(derived.derived_status, ?2),
          reason = CASE WHEN derived.derived_status IS NOT NULL THEN derived.derived_reason
            ELSE ?3 END,
          updated_at = ?4
        FROM derived
        WHERE derived.request_id = rc.request_id
          AND derived.engine_identity = rc.engine_identity
          AND derived.model = rc.model AND derived.variant = rc.variant
          AND derived.rep = rc.rep AND derived.case_id = rc.case_id`
      )
      .bind(input.requestId, input.requestCaseStatus, input.reason ?? null, at),
    // A recorded failed display row is promoted only when its canonical run later proves
    // usable, matching the incremental display writers; the close must preserve that too.
    db
      .prepare(
        `UPDATE paid_benchmark_request_cases AS rc
        SET status = ${terminalSql.statusSql}, reason = ${terminalSql.reasonSql},
          updated_at = ?
        FROM benchmark_case_runs AS run
        WHERE rc.request_id = ? AND rc.status = 'failed'
          AND ${liveRequestCaseRunJoinSql('rc', 'run')}
          AND run.status IN ('settled', 'failed') AND run.result_usable = 1`
      )
      .bind(at, input.requestId),
  ];
}

export function pausePaidBenchmarkRequestStatements(
  db: D1Database,
  input: {
    requestId: string;
    reason: PaidBenchmarkPauseReason;
    now?: number;
  }
): D1PreparedStatement[] {
  return closeRequestStatements(db, {
    requestId: input.requestId,
    status: 'paused',
    reason: input.reason,
    pauseReason: input.reason,
    requestCaseStatus: 'paused',
    now: input.now,
  });
}

export function completePaidBenchmarkRequestStatements(
  db: D1Database,
  input: { requestId: string; now?: number }
): D1PreparedStatement[] {
  return closeRequestStatements(db, {
    ...input,
    status: 'completed',
    requestCaseStatus: 'paused',
  });
}

export function failPaidBenchmarkRequestStatements(
  db: D1Database,
  input: { requestId: string; reason: string; retryable: boolean; now?: number }
): D1PreparedStatement[] {
  return closeRequestStatements(db, {
    ...input,
    status: 'failed',
    requestCaseStatus: 'failed',
  });
}

/**
 * Bring one request's **display** rows in line with the canonical case runs.
 *
 * `paid_benchmark_request_cases` is the console and aggregation view; `benchmark_case_runs`
 * is the measurement. A case that has conclusively finished unusable — `settled` with
 * `result_usable = 0`, or `failed` — must not leave its display row `queued`, or the request
 * waits forever on work nobody can measure any more. This is the only reconciliation that
 * turns a measured slot into `done`.
 *
 * Only a terminal canonical state can move a row: `queued`, `running`, `paused` and
 * `cancelled` runs are never read here, so a transient stop is never reported as terminal.
 *
 * The two statements split by what the row is now, so repeated passes do no work:
 * - `[0]` promotes an already `failed` row to `done` only when its run later proves usable —
 *   a shared result that lands after the slot was written stays reusable;
 * - `[1]` moves a `queued`/`running` row to its terminal display state, and never re-rewrites
 *   a row it already settled.
 *
 * The reason comes from the run's own controlled `failure_reason`, else
 * {@link PAID_CASE_UNUSABLE_REASON}. Raw scored errors stay in `case_results` as diagnostics
 * and are never copied to this user-facing row. No statement charges or creates work.
 */
export function syncPaidRequestCaseDisplayStatements(
  db: D1Database,
  input: { requestId: string; now?: number }
): D1PreparedStatement[] {
  const at = iso(input.now ?? Date.now());
  const caseKeyJoin = liveRequestCaseRunJoinSql('rc', 'run');
  const terminalSql = canonicalTerminalRequestCaseValuesSql('run', PAID_CASE_UNUSABLE_REASON_SQL);
  const terminal = canonicalRequestCaseDisplayTransitionSql({
    requestCaseAlias: 'rc',
    canonicalGenerationSql: 'run.generation',
    ...canonicalTerminalRequestCaseValuesSql('run', '?'),
    updatedAtSql: '?',
  });
  return [
    // A terminal row whose measurement later proves usable. Only `failed` is a candidate, and
    // only a usable run matches, so a settled row is never touched again.
    db
      .prepare(
        `UPDATE paid_benchmark_request_cases AS rc
        SET status = ${terminalSql.statusSql}, reason = ${terminalSql.reasonSql},
          updated_at = ?
        FROM benchmark_case_runs AS run
        WHERE ${caseKeyJoin}
          AND rc.request_id = ? AND run.status IN ('settled', 'failed')
          AND run.result_usable = 1
          AND ${mutableRequestCaseDisplayGuardSql('rc', 'run.generation', "('failed')")}`
      )
      .bind(at, input.requestId),
    // A live display row whose canonical run is already terminal.
    db
      .prepare(
        `UPDATE paid_benchmark_request_cases AS rc
        ${terminal.setSql}
        FROM benchmark_case_runs AS run
        WHERE ${caseKeyJoin}
          AND rc.request_id = ? AND run.status IN ('settled', 'failed')
          AND ${terminal.guardSql}`
      )
      .bind(PAID_CASE_UNUSABLE_REASON, at, input.requestId),
  ];
}

/**
 * Drain one bounded page of the migration one-time display-backfill queue. Each queued
 * request is reconciled in its own small batch and removed only after that batch commits, so
 * a populated database is repaired a request at a time across scheduled ticks instead of one
 * migration-wide display-table scan. Terminal requests keep their frozen rows and only leave
 * the queue.
 */
export const PAID_DISPLAY_BACKFILL_BATCH = 10;
function queuedDisplayBackfillStatements(
  db: D1Database,
  row: { request_id: string; status: string | null },
  now?: number
): D1PreparedStatement[] {
  const live = isPaidBenchmarkLiveRequestStatus(row.status);
  return [
    ...(live
      ? syncPaidRequestCaseDisplayStatements(db, {
          requestId: row.request_id,
          now,
        })
      : []),
    db
      .prepare('DELETE FROM paid_benchmark_display_backfill WHERE request_id = ?')
      .bind(row.request_id),
  ];
}
export async function drainPaidDisplayBackfill(
  db: D1Database,
  options: { limit?: number; now?: number } = {}
): Promise<number> {
  const rows = await db
    .prepare(
      `SELECT backfill.request_id, request.status
      FROM paid_benchmark_display_backfill AS backfill
      LEFT JOIN paid_benchmark_requests AS request ON request.id = backfill.request_id
      ORDER BY backfill.request_id
      LIMIT ?`
    )
    .bind(options.limit ?? PAID_DISPLAY_BACKFILL_BATCH)
    .all<{ request_id: string; status: string | null }>();
  for (const row of rows.results) {
    // One queue row's failure must not abort the page or the reconcile tick that called it:
    // log and leave that row queued for the next pass while the rest still drain.
    try {
      await db.batch(queuedDisplayBackfillStatements(db, row, options.now));
    } catch (error) {
      console.error(
        JSON.stringify({
          event: 'benchmark_paid_display_backfill_row_failed',
          requestId: row.request_id,
          error: formatError(error).error,
        })
      );
    }
  }
  return rows.results.length;
}

/**
 * Repair one request's display rows immediately when it is still queued by migration 0046,
 * then remove it from the queue. Settlement calls this before reading liveness so a request
 * beyond the bounded drain page (or settled from a progress poll) can never make its
 * complete/fail decision from pre-migration display rows.
 */
export async function backfillPaidRequestDisplaysIfQueued(
  db: D1Database,
  input: { requestId: string; now?: number }
): Promise<boolean> {
  const row = await db
    .prepare(
      `SELECT backfill.request_id, request.status
      FROM paid_benchmark_display_backfill AS backfill
      LEFT JOIN paid_benchmark_requests AS request ON request.id = backfill.request_id
      WHERE backfill.request_id = ?`
    )
    .bind(input.requestId)
    .first<{ request_id: string; status: string | null }>();
  if (!row) return false;
  await db.batch(queuedDisplayBackfillStatements(db, row, input.now));
  return true;
}

/**
 * The five statements that fail one paid request and release only the work it alone paid for.
 * The request update carries `input.guardSql`; every later statement is conditioned on that
 * exact close having committed, so a guard that deferred can never leave a partial effect.
 */
function guardedPaidRequestFailStatements(
  db: D1Database,
  input: {
    requestId: string;
    reason: string;
    guardSql: string;
    guardParams: readonly (string | number | null)[];
    /** Whether the owner may confirm the same plan again. Defaults to retryable. */
    retryable?: boolean;
    now?: number;
  }
): D1PreparedStatement[] {
  const nowMs = input.now ?? Date.now();
  const at = iso(nowMs);
  const closeId = `close:${input.requestId}`;
  const reason = input.reason;
  const retryable = input.retryable ?? true;
  const closedHere = `EXISTS (
    SELECT 1 FROM paid_benchmark_requests AS closed
    WHERE closed.id = ? AND closed.status = 'failed' AND closed.failure_reason = ?
  )`;
  return [
    db
      .prepare(
        `UPDATE paid_benchmark_requests
        SET status = 'failed', failure_reason = ?, failure_retryable = ?, pause_reason = NULL,
          updated_at = ?
        WHERE id = ? AND status IN ${PAID_BENCHMARK_ACTIVE_REQUEST_STATUSES_SQL} AND (${input.guardSql})`
      )
      .bind(reason, retryable ? 1 : 0, at, input.requestId, ...input.guardParams),
    db
      .prepare(
        `UPDATE benchmark_case_payers SET status = 'detached', reason = ?, updated_at = ?
        WHERE request_id = ? AND status = 'eligible' AND ${closedHere}`
      )
      .bind(reason, at, input.requestId, input.requestId, reason),
    db
      .prepare(
        `UPDATE benchmark_case_runs
        SET status = 'cancelled', failure_reason = ?, settled_at = ?, settlement_id = ?,
          updated_at = ?
        -- The closed request is the driving row: the primary key picks exactly the case
        -- runs it staged, so a guard that deferred never reads the case-run table.
        WHERE (engine_identity, model, variant, rep, case_id) IN (
            SELECT mine.engine_identity, mine.model, mine.variant, mine.rep, mine.case_id
            FROM paid_benchmark_requests AS closed
            JOIN paid_benchmark_request_cases AS mine ON mine.request_id = closed.id
            WHERE closed.id = ? AND closed.status = 'failed'
              AND closed.failure_reason = ?
          )
          AND status IN ('queued', 'running') AND platform_covered = 0
          -- Another live payer, a preparing sibling's staged slot, or an eligible other
          -- payer keeps the generation.
          AND NOT EXISTS (
            SELECT 1 FROM paid_benchmark_request_cases AS other
            JOIN paid_benchmark_requests AS other_request ON other_request.id = other.request_id
            WHERE other.engine_identity = benchmark_case_runs.engine_identity
              AND other.model = benchmark_case_runs.model
              AND other.variant = benchmark_case_runs.variant
              AND other.rep = benchmark_case_runs.rep
              AND other.case_id = benchmark_case_runs.case_id
              AND other.status IN ('queued', 'running')
              AND other_request.status IN ${PAID_BENCHMARK_ACTIVE_REQUEST_STATUSES_SQL} AND other.request_id <> ?
          )
          AND NOT EXISTS (
            SELECT 1 FROM benchmark_case_payers AS payer
            WHERE payer.engine_identity = benchmark_case_runs.engine_identity
              AND payer.model = benchmark_case_runs.model
              AND payer.variant = benchmark_case_runs.variant
              AND payer.rep = benchmark_case_runs.rep
              AND payer.case_id = benchmark_case_runs.case_id
              AND payer.generation = benchmark_case_runs.generation
              AND payer.status = 'eligible' AND payer.request_id <> ?
          )
          AND ${closedHere}`
      )
      .bind(
        reason,
        at,
        closeId,
        at,
        input.requestId,
        reason,
        input.requestId,
        input.requestId,
        input.requestId,
        reason
      ),
    db
      .prepare(
        // The closed request this function just wrote drives the insert: a guard that
        // deferred yields no closed row, so no cancellation intent is even considered.
        `INSERT INTO paid_benchmark_cancellations (
          engine_identity, model, variant, rep, case_id, generation, executor_run_id,
          executor_token, status, attempts, available_at, created_at, updated_at
        )
        SELECT run.engine_identity, run.model, run.variant, run.rep, run.case_id,
          run.generation, run.executor_run_id, run.executor_token, 'pending', 0, ?, ?, ?
        FROM paid_benchmark_requests AS closed
        CROSS JOIN benchmark_case_runs AS run
        WHERE closed.id = ? AND closed.status = 'failed' AND closed.failure_reason = ?
          AND run.status = 'cancelled' AND run.settlement_id = ?
          AND run.executor_run_id IS NOT NULL AND run.executor_token IS NOT NULL
        ON CONFLICT DO NOTHING`
      )
      .bind(nowMs, nowMs, nowMs, input.requestId, reason, closeId),
    db
      .prepare(
        `UPDATE paid_benchmark_request_cases SET status = 'failed', reason = ?, updated_at = ?
        WHERE request_id = ? AND status IN ('queued', 'running') AND ${closedHere}`
      )
      .bind(reason, at, input.requestId, input.requestId, reason),
  ];
}

/**
 * Promote a display slot whose usable result already sits under this request's own run.
 * `initializeScheduledRun` can copy a historical result into the paid run after staging and
 * before chunks execute, so the canonical case run legitimately stays `queued` while the work
 * is done. Counting that row as live would fail a run that actually completed; `done` is the
 * state the display sync writes for a result that arrived after staging.
 */
function promoteCopiedRunResultStatement(
  db: D1Database,
  input: { requestId: string; runId: string; now?: number }
): D1PreparedStatement {
  return db
    .prepare(
      `UPDATE paid_benchmark_request_cases AS rc
      SET status = 'done', reason = NULL, updated_at = ?
      WHERE rc.request_id = ? AND rc.status IN ('queued', 'running')
        AND EXISTS (
          SELECT 1 FROM case_results AS res
          WHERE res.run_id = ? AND res.model = rc.model AND res.variant = rc.variant
            AND res.case_id = rc.case_id AND res.rep = rc.rep
            AND ${usableGradedResultSql('res')}
        )`
    )
    .bind(iso(input.now ?? Date.now()), input.requestId, input.runId);
}

/**
 * Close an active request whose own deterministic run is terminal, as one atomic decision.
 *
 * `finishPaidBenchmarkRequest` first syncs display rows and counts them, then reads the run
 * status. Those reads race the final settle: a case can finish and the run complete between
 * them, so a count-based close could fail a request whose work actually completed (and skip
 * its pins). The decision therefore commits inside one batch that re-proves every condition
 * against the state it writes:
 *
 * - `syncPaidRequestCaseDisplayStatements` runs first in the same transaction, so every
 *   canonical result that just became terminal promotes its display row before the guard.
 * - the request fails only while (a) its own run is `failed`/`completed`, (b) live display
 *   rows still remain after that sync, (c) no live canonical or successor work owns any of
 *   those rows, and (d) no gradable pending output waits for a slot.
 *
 * Condition (c) defers while a successor run is finalizing a shared slot: paid finalization
 * releases its incomplete profiles before marking the run completed, so a successor can claim
 * them and execute the same canonical case keys — including while it retries initialization
 * with a `failed` profile row of its own. Cancelling those rows would strip work that is still
 * running and could still make the slot usable. Condition (d) defers while a terminal or
 * successor run still has a pending output recovery can grade; cancelling its `running`
 * canonical row would block the owned-generation check from settling it. Outputs recovery will
 * never grade (an exact unavailable model) are excluded so they cannot defer the close forever.
 *
 * Every statement after the guarded request update is conditioned on that exact close having
 * committed (`closedHere`), so none can fire for a request the guard deferred. `done`,
 * `reused` and `paused` rows, other payers' `benchmark_case_runs`, and receipts stay untouched,
 * and a deferred request simply waits for the next pass.
 */
export function closeTerminalIncompletePaidRequestStatements(
  db: D1Database,
  input: {
    requestId: string;
    router: string;
    runId: string;
    /** The engine recovery currently scans; outputs of retired engines are never graded. */
    currentEngineIdentity: string;
    reason: string;
    now?: number;
  }
): D1PreparedStatement[] {
  const reason = input.reason;
  // A live canonical or successor executor still owns one of the request's remaining slots:
  // it is `running` under a live executor run, a profile of the exact pair is `running` or
  // `failed` under a live run (initialization retries keep a failed row), or a live scheduler
  // chunk of the exact pair is queued/active.
  const noLiveCanonicalWork = `NOT EXISTS (
    SELECT 1 FROM paid_benchmark_request_cases AS pending_row
    JOIN benchmark_case_runs AS pending_run
      ON pending_run.engine_identity = pending_row.engine_identity
      AND pending_run.model = pending_row.model
      AND pending_run.variant = pending_row.variant
      AND pending_run.rep = pending_row.rep
      AND pending_run.case_id = pending_row.case_id
    WHERE pending_row.request_id = ? AND pending_row.status IN ('queued', 'running')
      AND (
        (
          pending_run.status = 'running'
          AND pending_run.executor_run_id IS NOT NULL
          AND EXISTS (
            SELECT 1 FROM benchmark_runs AS executor_run
            WHERE executor_run.id = pending_run.executor_run_id
              AND ${liveBenchmarkRunSql('executor_run')}
          )
        )
        OR (
          pending_run.status IN ('queued', 'running')
          AND EXISTS (
            SELECT 1 FROM benchmark_profiles AS owning_profile
            JOIN benchmark_runs AS owner_run ON owner_run.id = owning_profile.run_id
            WHERE owning_profile.router = ?
              AND owning_profile.engine_identity = pending_run.engine_identity
              AND owning_profile.model = pending_run.model
              AND owning_profile.variant = pending_run.variant
              AND owning_profile.status IN ('running', 'failed')
              AND ${liveBenchmarkRunSql('owner_run')}
          )
        )
        OR (
          pending_run.status IN ('queued', 'running')
          AND EXISTS (
            SELECT 1 FROM scheduler_chunks AS live_chunk
            JOIN benchmark_runs AS chunk_run ON chunk_run.id = live_chunk.run_id
            WHERE ${liveBenchmarkRunSql('chunk_run')}
              AND chunk_run.router = ?
              AND chunk_run.engine_identity = pending_run.engine_identity
              AND live_chunk.model = pending_run.model
              AND live_chunk.variant = pending_run.variant
              AND live_chunk.status ${LIVE_BENCHMARK_CHUNK_STATUS_SQL}
          )
        )
      )
  )`;
  // A pending output recovery can still grade for a remaining slot. Once its `case_results`
  // row exists it is no longer pending work, and a permanently unrecoverable payload is never
  // gradable, so neither defers the close.
  const noRecoverablePendingOutput = `NOT EXISTS (
    SELECT 1 FROM paid_benchmark_request_cases AS output_row
    JOIN pending_decider_outputs AS pending_output
      ON pending_output.model = output_row.model
      AND pending_output.variant = output_row.variant
      AND pending_output.case_id = output_row.case_id
      AND pending_output.rep = output_row.rep
    JOIN benchmark_runs AS output_run ON output_run.id = pending_output.run_id
    WHERE output_row.request_id = ? AND output_row.status IN ('queued', 'running')
      AND output_run.router = ?
      AND output_run.engine_identity = ?
      AND output_run.engine_identity = output_row.engine_identity
      AND NOT EXISTS (
        SELECT 1 FROM case_results AS settled_result
        WHERE settled_result.run_id = pending_output.run_id
          AND settled_result.model = pending_output.model
          AND settled_result.variant = pending_output.variant
          AND settled_result.case_id = pending_output.case_id
          AND settled_result.rep = pending_output.rep
      )
      AND ${recoverablePendingOutputPayloadSql('pending_output')}
  )`;
  return [
    ...syncPaidRequestCaseDisplayStatements(db, { requestId: input.requestId, now: input.now }),
    // A reused result copied into this run after staging is done work even though its
    // canonical case run stayed queued; promote it before the guard so it is not counted live.
    promoteCopiedRunResultStatement(db, {
      requestId: input.requestId,
      runId: input.runId,
      now: input.now,
    }),
    ...guardedPaidRequestFailStatements(db, {
      requestId: input.requestId,
      reason,
      guardSql: `EXISTS (
          SELECT 1 FROM benchmark_runs AS terminal_run
          WHERE terminal_run.id = ? AND terminal_run.status IN ('failed', 'completed')
        )
        AND EXISTS (
          SELECT 1 FROM paid_benchmark_request_cases AS live_row
          WHERE live_row.request_id = ? AND live_row.status IN ('queued', 'running')
        )
        AND ${noLiveCanonicalWork}
        AND ${noRecoverablePendingOutput}`,
      guardParams: [
        input.runId,
        input.requestId,
        input.requestId,
        input.router,
        input.router,
        input.requestId,
        input.router,
        input.currentEngineIdentity,
      ],
      now: input.now,
    }),
  ];
}

/**
 * Durably refuse a confirmed plan that names a permanently unavailable pair, in the same
 * guarded shape as the terminal close. The write commits only while no launcher has committed
 * this run and at least one refused pair is still unavailable; otherwise the refusal is stale,
 * so the caller re-reads the state instead of failing a request whose work was re-admitted or
 * already started. Only this request's rows move, and its charged amount is preserved.
 */
export function failUnavailablePaidRequestStatements(
  db: D1Database,
  input: {
    requestId: string;
    runId: string;
    router: string;
    engineIdentity: string;
    repetitions: number;
    /** Refused pairs, storage variant keys ('' = default). */
    pairs: readonly { model: string; variant: string }[];
    reason: string;
    now?: number;
  }
): D1PreparedStatement[] {
  return guardedPaidRequestFailStatements(db, {
    requestId: input.requestId,
    reason: input.reason,
    // Re-admitting the same pair fixes a retry; the plan itself is what cannot complete, so
    // the owner needs a fresh estimate.
    retryable: false,
    guardSql: `NOT EXISTS (
        SELECT 1 FROM benchmark_runs AS committed_run WHERE committed_run.id = ?
      )
      AND EXISTS (
        SELECT 1 FROM benchmark_profiles AS unavailable_pair
        WHERE unavailable_pair.router = ? AND unavailable_pair.engine_identity = ?
          AND ${permanentProfileFailureSql('unavailable_pair')}
          AND (unavailable_pair.model || char(31) || unavailable_pair.variant)
            IN (SELECT value FROM json_each(?))
      )`,
    guardParams: [
      input.runId,
      input.router,
      input.engineIdentity,
      JSON.stringify(input.pairs.map(pair => `${pair.model}\u001f${pair.variant}`)),
    ],
    now: input.now,
  });
}

/**
 * Covered pairs of one request whose live slots still lack a latched platform case run.
 *
 * A paired quote can promise Kilo coverage either because the platform owns the registry row
 * at launch or because the case runs were already latched. If ownership disappeared and a
 * live covered slot was never latched, the launch cannot cover that slot and must ask the
 * owner for a fresh estimate instead of leaving the staged work without a run.
 */
export async function readCoveredPairsNeedingOwnership(
  db: D1Database,
  input: {
    requestId: string;
    engineIdentity: string;
    /** Storage-form variant keys ('' = default). */
    pairs: readonly { model: string; variant: string }[];
  }
): Promise<Array<{ model: string; variant: string }>> {
  if (input.pairs.length === 0) return [];
  const rows = await db
    .prepare(
      `SELECT json_extract(wanted.value, '$.model') AS model,
        json_extract(wanted.value, '$.variant') AS variant
      FROM json_each(?) AS wanted
      WHERE EXISTS (
        SELECT 1 FROM paid_benchmark_request_cases AS rc
        WHERE rc.request_id = ? AND rc.engine_identity = ?
          AND rc.model = json_extract(wanted.value, '$.model')
          AND rc.variant = json_extract(wanted.value, '$.variant')
          AND rc.covered_by_kilo = 1
          AND rc.status IN ('queued', 'running')
          AND NOT EXISTS (
            SELECT 1 FROM benchmark_case_runs AS run
            WHERE run.engine_identity = rc.engine_identity
              AND run.model = rc.model AND run.variant = rc.variant
              AND run.rep = rc.rep AND run.case_id = rc.case_id
              AND run.platform_covered = 1
          )
      )`
    )
    .bind(
      JSON.stringify(input.pairs.map(pair => ({ model: pair.model, variant: pair.variant }))),
      input.requestId,
      input.engineIdentity
    )
    .all<{ model: string; variant: string }>();
  return rows.results;
}

/**
 * Fail a confirmed request whose covered slots lost platform ownership before launch.
 *
 * The close is retryable and asks for a fresh estimate: a new quote re-prices the affected
 * pairs as user-paid work. The guard keeps a concurrent launcher that committed the run row
 * authoritative and re-proves in the same write that at least one named covered slot still
 * lacks both platform ownership and a latched platform case run, so restored coverage or a
 * fresh latch defers the refusal instead of failing live work. The same batch releases any
 * uncommitted profile claims for this run id once the close commits, so a concurrent launcher
 * can neither commit a run for the failed request nor leave its claims stuck.
 */
export function failCoverageLostPaidRequestStatements(
  db: D1Database,
  input: {
    requestId: string;
    runId: string;
    router: string;
    engineIdentity: string;
    repetitions: number;
    /** Storage-form variant keys ('' = default). */
    pairs: readonly { model: string; variant: string }[];
    reason: string;
    now?: number;
  }
): D1PreparedStatement[] {
  const nowMs = input.now ?? Date.now();
  const at = iso(nowMs);
  const stillLost = `EXISTS (
    SELECT 1 FROM paid_benchmark_request_cases AS lost_case
    WHERE lost_case.request_id = ? AND lost_case.engine_identity = ?
      AND lost_case.covered_by_kilo = 1
      AND lost_case.status IN ('queued', 'running')
      AND (lost_case.model || char(31) || lost_case.variant)
        IN (SELECT value FROM json_each(?))
      AND NOT EXISTS (
        SELECT 1 FROM benchmark_case_runs AS latched_run
        WHERE latched_run.engine_identity = lost_case.engine_identity
          AND latched_run.model = lost_case.model
          AND latched_run.variant = lost_case.variant
          AND latched_run.rep = lost_case.rep
          AND latched_run.case_id = lost_case.case_id
          AND latched_run.platform_covered = 1
      )
      AND NOT EXISTS (
        SELECT 1 FROM benchmark_profiles AS active_profile
        WHERE active_profile.router = ?
          AND active_profile.engine_identity = ?
          AND active_profile.repetitions = ?
          AND active_profile.model = lost_case.model
          AND active_profile.variant = lost_case.variant
          AND ${activePlatformRequestedProfileSql('active_profile')}
      )
  )`;
  const statements = guardedPaidRequestFailStatements(db, {
    requestId: input.requestId,
    reason: input.reason,
    retryable: true,
    guardSql: `NOT EXISTS (
        SELECT 1 FROM benchmark_runs AS committed_run WHERE committed_run.id = ?
      )
      AND ${stillLost}`,
    guardParams: [
      input.runId,
      input.requestId,
      input.engineIdentity,
      JSON.stringify(input.pairs.map(pair => `${pair.model}\u001f${pair.variant}`)),
      input.router,
      input.engineIdentity,
      input.repetitions,
    ],
    now: nowMs,
  });
  statements.push(
    db
      .prepare(
        // Only after this exact close committed, and only while this run id has no committed
        // run row, so a concurrent launcher's uncommitted claims go back to the queue.
        `UPDATE benchmark_profiles
        SET status = 'pending', run_id = NULL, updated_at = ?
        WHERE run_id = ? AND status = 'running'
          AND NOT EXISTS (SELECT 1 FROM benchmark_runs WHERE id = ?)
          AND EXISTS (
            SELECT 1 FROM paid_benchmark_requests AS closed
            WHERE closed.id = ? AND closed.status = 'failed' AND closed.failure_reason = ?
          )`
      )
      .bind(at, input.runId, input.runId, input.requestId, input.reason)
  );
  return statements;
}

const PROGRESS_CASE_STATUSES = PaidBenchmarkCaseStatusSchema.options;
export type PaidProgressUsageRow = {
  engine_identity: string;
  model: string;
  variant: string;
  rep: number;
  case_id: string;
  billed: number;
  billed_microdollars: number;
  covered: number;
  covered_microdollars: number;
};

export type PaidProgressCaseRow = {
  engine_identity: string;
  model: string;
  variant: string;
  rep: number;
  case_id: string;
  status: PaidBenchmarkRequestCaseRowStatus;
  covered_by_kilo: number;
  reason: string | null;
};

export type PaidProgressPageSummary = {
  counts: Record<PaidBenchmarkCaseStatus, number>;
  usageByCase: ReadonlyMap<string, PaidProgressUsageRow>;
  totals: {
    billed: number;
    billedMicrodollars: number;
    covered: number;
    coveredMicrodollars: number;
  };
  page: readonly PaidProgressCaseRow[];
  nextCursor: string | null;
};

export type PaidProgressSnapshotBatch<TRequest> =
  | { status: 'empty' }
  | {
      status: 'ready';
      request: TRequest;
      summary: PaidProgressPageSummary;
      extraResults: readonly unknown[];
    };

export type PaidProgressCaseProjection = {
  id: string;
  model: string;
  variant: string | null;
  caseId: string;
  repetition: number;
  status: PaidBenchmarkRequestCaseRowStatus;
  billedModelRequests: number;
  kiloCoveredModelRequests: number;
  kiloCoveredMicrodollars: number;
  coveredByKilo: boolean;
  chargedMicrodollars: number;
  reason: string | null;
};

export type PaidProgressCursorRow = {
  engine_identity: string;
  model: string;
  variant: string;
  rep: number;
  case_id: string;
};

export function encodeProgressCursor(row: PaidProgressCursorRow): string {
  return encodeURIComponent(
    JSON.stringify([row.engine_identity, row.model, row.variant, row.rep, row.case_id])
  );
}

export function decodeProgressCursor(cursor: string): [string, string, string, number, string] {
  const parsed: unknown = JSON.parse(decodeURIComponent(cursor));
  if (
    !Array.isArray(parsed) ||
    parsed.length !== 5 ||
    typeof parsed[0] !== 'string' ||
    typeof parsed[1] !== 'string' ||
    typeof parsed[2] !== 'string' ||
    !Number.isSafeInteger(parsed[3]) ||
    typeof parsed[4] !== 'string'
  )
    throw new Error('invalid paid benchmark cursor');
  return [parsed[0], parsed[1], parsed[2], parsed[3] as number, parsed[4]];
}

/**
 * Shared recursive pair skip-scan over the requested rows' staged cases. Materializes only
 * `(request_id, engine_identity, model, variant)` pairs that have both a live staged row
 * and at least one covered receipt, so unrelated historical receipts are never scanned.
 * Both the request progress reader and the admin coverage query use this exact CTE.
 */
export function paidCoveragePairsCteSql(requestFilterSql: string): string {
  return `WITH RECURSIVE req_pairs(request_id, engine_identity, model, variant) AS (
    SELECT r.id, first_rc.engine_identity, first_rc.model, first_rc.variant
    FROM paid_benchmark_requests AS r
    JOIN paid_benchmark_request_cases AS first_rc ON first_rc.rowid = (
      SELECT rc0.rowid FROM paid_benchmark_request_cases AS rc0
      WHERE rc0.request_id = r.id
      ORDER BY rc0.engine_identity, rc0.model, rc0.variant
      LIMIT 1
    )
    WHERE ${requestFilterSql}
    UNION ALL
    SELECT next_rc.request_id, next_rc.engine_identity, next_rc.model, next_rc.variant
    FROM req_pairs AS p
    JOIN paid_benchmark_request_cases AS next_rc ON next_rc.rowid = COALESCE(
      (SELECT rc2.rowid FROM paid_benchmark_request_cases AS rc2
       WHERE rc2.request_id = p.request_id
         AND rc2.engine_identity = p.engine_identity
         AND rc2.model = p.model
         AND rc2.variant > p.variant
       ORDER BY rc2.variant LIMIT 1),
      (SELECT rc2.rowid FROM paid_benchmark_request_cases AS rc2
       WHERE rc2.request_id = p.request_id
         AND rc2.engine_identity = p.engine_identity
         AND rc2.model > p.model
       ORDER BY rc2.model, rc2.variant LIMIT 1),
      (SELECT rc2.rowid FROM paid_benchmark_request_cases AS rc2
       WHERE rc2.request_id = p.request_id
         AND rc2.engine_identity > p.engine_identity
       ORDER BY rc2.engine_identity, rc2.model, rc2.variant LIMIT 1)
    )
  ),
  covered_pairs(request_id, engine_identity, model, variant) AS MATERIALIZED (
    SELECT p.request_id, p.engine_identity, p.model, p.variant
    FROM req_pairs AS p
    WHERE EXISTS (
      SELECT 1 FROM paid_benchmark_request_cases AS live
      WHERE live.request_id = p.request_id
        AND live.model = p.model
        AND live.variant = p.variant
        AND live.status IN ('queued', 'running', 'done', 'failed', 'paused')
    )
    AND EXISTS (
      SELECT 1 FROM paid_attempt_usage AS u0
      WHERE u0.platform_covered = 1
        AND u0.engine_identity = p.engine_identity
        AND u0.model = p.model
        AND u0.variant = p.variant
    )
  )`;
}

// state leads so SQLite can seek IX_paid_model_requests_state.
export function outstandingPermitPredicateSql(
  alias: string,
  ownerTypeSql: string,
  ownerIdSql: string,
  excludeIdSql: string
): string {
  return `${alias}.state = 'admitted' AND ${alias}.platform_covered = 0 AND ${alias}.owner_type = ${ownerTypeSql} AND ${alias}.owner_id = ${ownerIdSql} AND ${alias}.id <> ${excludeIdSql}`;
}

export function coveredPairReceiptsFromSql(usageAlias: string): string {
  return `FROM covered_pairs AS p
  CROSS JOIN paid_benchmark_request_cases AS rc
    ON rc.request_id = p.request_id
    AND rc.engine_identity = p.engine_identity
    AND rc.model = p.model
    AND rc.variant = p.variant
    AND rc.status <> 'reused'
    AND rc.generation IS NOT NULL
  CROSS JOIN paid_attempt_usage AS ${usageAlias}
    ON ${usageAlias}.engine_identity = rc.engine_identity
    AND ${usageAlias}.model = rc.model
    AND ${usageAlias}.variant = rc.variant
    AND ${usageAlias}.rep = rc.rep
    AND ${usageAlias}.case_id = rc.case_id
    AND ${usageAlias}.platform_covered = 1
    -- The generation THIS request's row joined, never the run's current one.
    AND ${usageAlias}.generation = rc.generation`;
}

/**
 * Per-case usage for one request, merging this request's own user receipts and Kilo's
 * cover of the cases it shares. Covered receipts carry no paying pool request, so shared
 * coverage is found by case key through a materialized pair skip-scan gated to this
 * request's genuinely non-reused pairs; unrelated covered receipts are never scanned.
 */
export function perCaseUsageCoverageSql(requestFilterSql: string): string {
  return `${paidCoveragePairsCteSql(requestFilterSql)}
  SELECT usage.engine_identity, usage.model, usage.variant, usage.rep,
    usage.case_id, COUNT(*) AS billed,
    COALESCE(SUM(usage.microdollars), 0) AS billed_microdollars,
    0 AS covered, 0 AS covered_microdollars
  FROM paid_attempt_usage AS usage
  WHERE usage.request_id = ?1 AND usage.platform_covered = 0
  GROUP BY usage.engine_identity, usage.model, usage.variant, usage.rep, usage.case_id
  UNION ALL
  -- Genuine live Kilo coverage for a case this request shares: a covered receipt
  -- carries no paying pool request, so it is found by the case key. The staged row
  -- must not be 'reused' (a historical result is not live coverage), and the partial
  -- index keeps this a seek.
  SELECT usage.engine_identity, usage.model, usage.variant, usage.rep,
    usage.case_id, 0, 0, COUNT(*), SUM(usage.microdollars)
  ${coveredPairReceiptsFromSql('usage')}
  GROUP BY usage.engine_identity, usage.model, usage.variant, usage.rep, usage.case_id`;
}

/** Project one staged case row with its merged usage into the shared case shape. */
export function paidProgressCaseProjection(
  row: PaidProgressCaseRow,
  usageByCase: ReadonlyMap<string, PaidProgressUsageRow>
): PaidProgressCaseProjection {
  const caseId = paidCaseRunId({
    engineIdentity: row.engine_identity,
    model: row.model,
    variant: row.variant,
    rep: row.rep,
    caseId: row.case_id,
  });
  const caseUsage = usageByCase.get(caseId);
  return {
    id: caseId,
    model: row.model,
    variant: row.variant === '' ? null : row.variant,
    caseId: row.case_id,
    repetition: row.rep,
    status: row.status,
    billedModelRequests: Number(caseUsage?.billed ?? 0),
    kiloCoveredModelRequests: Number(caseUsage?.covered ?? 0),
    kiloCoveredMicrodollars: Number(caseUsage?.covered_microdollars ?? 0),
    // The quote's promise or a covered receipt this row actually shares. A case that
    // only carries the staged default was never covered.
    coveredByKilo: row.covered_by_kilo === 1 || Number(caseUsage?.covered ?? 0) > 0,
    // This owner's own receipts for this case, never the Kilo amount: `charged` and
    // `covered` are disjoint branches, so nothing is counted twice.
    chargedMicrodollars: Number(caseUsage?.billed_microdollars ?? 0),
    reason: wireCaseReason(row.reason),
  };
}

/**
 * Run the shared six-statement progress snapshot batch: the caller's request statement
 * first, the shared counts/live case page/usage statements, then the caller's extra
 * statements, all in one D1 transaction. Returns the decoded cursor guard result and the
 * merged page summary without interpreting the caller's request row.
 */
export async function readPaidProgressSnapshotBatch<TRequest>(
  db: D1Database,
  input: {
    requestId: string;
    cursor?: string;
    limit?: number;
    requestStatement: D1PreparedStatement;
    extraStatements: readonly D1PreparedStatement[];
  }
): Promise<PaidProgressSnapshotBatch<TRequest>> {
  const limit = Math.min(Math.max(input.limit ?? 50, 1), 100);
  // A malformed cursor on a missing request must still answer `empty` (a 404), not a 500: the
  // decode error only means something once the request is known to exist.
  let cursor: ReturnType<typeof decodeProgressCursor> | null = null;
  if (input.cursor) {
    try {
      cursor = decodeProgressCursor(input.cursor);
    } catch (error) {
      const exists = await readPaidBenchmarkRequest(db, input.requestId);
      if (!exists) return { status: 'empty' };
      throw error;
    }
  }
  const cursorPredicate = cursor
    ? `AND (
        rc.engine_identity > ? OR
        (rc.engine_identity = ? AND (
          rc.model > ? OR
          (rc.model = ? AND (
            rc.variant > ? OR
            (rc.variant = ? AND (rc.rep > ? OR (rc.rep = ? AND rc.case_id > ?)))
          ))
        ))
      )`
    : '';
  const cursorBindings = cursor
    ? [
        cursor[0],
        cursor[0],
        cursor[1],
        cursor[1],
        cursor[2],
        cursor[2],
        cursor[3],
        cursor[3],
        cursor[4],
      ]
    : [];
  // One D1 batch runs every read in a single transaction, so the request row, the counts and
  // the case page are one snapshot: no concurrent settle can land between them.
  const liveStatus = liveRequestCaseStatusSql('rc', 'req', 'run');
  const liveReason = liveRequestCaseReasonSql('rc', 'req', 'run');
  const runJoin = liveRequestCaseRunJoinSql('rc', 'run');
  const countsSql = requestCaseStatusCountsSql({ requestFilterSql: 'rc.request_id = ?1' });
  const batchResults = await db.batch([
    input.requestStatement,
    db.prepare(countsSql).bind(input.requestId),
    db
      .prepare(
        `SELECT rc.engine_identity, rc.model, rc.variant, rc.rep, rc.case_id,
          ${liveStatus} AS status, rc.covered_by_kilo, ${liveReason} AS reason
        FROM paid_benchmark_request_cases AS rc
        JOIN paid_benchmark_requests AS req ON req.id = rc.request_id
        LEFT JOIN benchmark_case_runs AS run ON ${runJoin}
        WHERE rc.request_id = ? ${cursorPredicate}
        ORDER BY rc.engine_identity, rc.model, rc.variant, rc.rep, rc.case_id LIMIT ?`
      )
      .bind(input.requestId, ...cursorBindings, limit + 1),
    db.prepare(perCaseUsageCoverageSql('r.id = ?1')).bind(input.requestId),
    ...input.extraStatements,
  ]);
  const request = batchResults[0]?.results[0] as TRequest | undefined;
  if (!request) return { status: 'empty' };
  const countRows = batchResults[1] as
    | { results: { status: PaidBenchmarkRequestCaseRowStatus; count: number }[] }
    | undefined;
  const caseRows =
    (batchResults[2] as { results: PaidProgressCaseRow[] } | undefined)?.results ?? [];
  const usageRows =
    (batchResults[3] as { results: PaidProgressUsageRow[] } | undefined)?.results ?? [];
  // The aggregate is two indexed branches (own charges, shared Kilo coverage), so a case
  // can appear twice: merge by case, summing the disjoint counters.
  const usageByCase = new Map<string, PaidProgressUsageRow>();
  for (const row of usageRows) {
    const id = paidCaseRunId({
      engineIdentity: row.engine_identity,
      model: row.model,
      variant: row.variant,
      rep: row.rep,
      caseId: row.case_id,
    });
    const existing = usageByCase.get(id);
    if (!existing) {
      usageByCase.set(id, { ...row });
      continue;
    }
    existing.billed += Number(row.billed);
    existing.billed_microdollars += Number(row.billed_microdollars);
    existing.covered += Number(row.covered);
    existing.covered_microdollars += Number(row.covered_microdollars);
  }
  const totals = [...usageByCase.values()].reduce(
    (sum, row) => ({
      billed: sum.billed + Number(row.billed),
      billedMicrodollars: sum.billedMicrodollars + Number(row.billed_microdollars),
      covered: sum.covered + Number(row.covered),
      coveredMicrodollars: sum.coveredMicrodollars + Number(row.covered_microdollars),
    }),
    { billed: 0, billedMicrodollars: 0, covered: 0, coveredMicrodollars: 0 }
  );
  const countMap: Partial<Record<string, number>> = {};
  for (const row of countRows?.results ?? [])
    countMap[row.status] = (countMap[row.status] ?? 0) + Number(row.count);
  const counts = Object.fromEntries(
    PROGRESS_CASE_STATUSES.map(status => [status, countMap[status] ?? 0])
  ) as Record<PaidBenchmarkCaseStatus, number>;
  const page = caseRows.slice(0, limit);
  return {
    status: 'ready',
    request,
    summary: {
      counts,
      usageByCase,
      totals,
      page,
      nextCursor:
        caseRows.length > limit && page.length > 0
          ? encodeProgressCursor(page[page.length - 1])
          : null,
    },
    extraResults: batchResults.slice(4),
  };
}

/** The contract progress view plus the one-time display backfill queue state. */
export type PaidBenchmarkProgressSnapshot = {
  progress: PaidBenchmarkProgress;
  /** Still waiting in migration 0046's one-time display backfill queue. */
  displayBackfillQueued: boolean;
};

/**
 * The contract progress view: request totals, per-status counts and a page of case
 * rows. `reservedMicrodollars` is 0 under just-in-time billing; `chargedMicrodollars`
 * is the accepted usage the native writer billed.
 */
export async function readPaidBenchmarkProgress(
  db: D1Database,
  input: {
    requestId: string;
    cursor?: string;
    limit?: number;
  }
): Promise<PaidBenchmarkProgress> {
  return (await readPaidBenchmarkProgressSnapshot(db, input)).progress;
}

export async function readPaidBenchmarkProgressSnapshot(
  db: D1Database,
  input: {
    requestId: string;
    cursor?: string;
    limit?: number;
  }
): Promise<PaidBenchmarkProgressSnapshot> {
  const result = await readPaidProgressSnapshotBatch<
    PaidBenchmarkRequestRow & { display_backfill_queued?: number | null }
  >(db, {
    requestId: input.requestId,
    cursor: input.cursor,
    limit: input.limit,
    requestStatement: db
      .prepare(
        `SELECT request.*,
          EXISTS (SELECT 1 FROM paid_benchmark_display_backfill AS backfill
            WHERE backfill.request_id = request.id) AS display_backfill_queued
        FROM paid_benchmark_requests AS request WHERE request.id = ?`
      )
      .bind(input.requestId),
    extraStatements: [
      // Admitted calls this request owns (`model.pool_request_id`), without a native
      // receipt yet. `admitted` is only the small in-flight set, so
      // IX_paid_model_requests_state bounds it. Kilo-covered calls are excluded because
      // Kilo, not the owner, owes them.
      db
        .prepare(
          `SELECT COUNT(*) AS owner_pending FROM paid_model_requests AS model
          WHERE model.state = 'admitted' AND model.platform_covered = 0
            AND model.pool_request_id = ?`
        )
        .bind(input.requestId),
      // Paused models belong to the same snapshot as the request status above, so a
      // request that pauses during this read never misses its affected models.
      db
        .prepare(
          `SELECT DISTINCT model FROM paid_benchmark_request_cases
          WHERE request_id = ? AND status = 'paused'
          ORDER BY model`
        )
        .bind(input.requestId),
    ],
  });
  if (result.status === 'empty') {
    return { progress: { status: 'empty' }, displayBackfillQueued: false };
  }
  const { request, summary, extraResults } = result;
  const displayBackfillQueued = Number(request.display_backfill_queued ?? 0) > 0;
  const pending = extraResults[0] as { results: { owner_pending: number | null }[] } | undefined;
  const pausedModels = extraResults[1] as { results: { model: string }[] } | undefined;
  const pendingRows = pending?.results ?? [];
  const fields = {
    id: request.id,
    estimateMicrodollars: request.estimate_microdollars,
    maximumMicrodollars: request.maximum_microdollars,
    chargedMicrodollars: summary.totals.billedMicrodollars,
    billedModelRequests: summary.totals.billed,
    kiloCoveredModelRequests: summary.totals.covered,
    kiloCoveredMicrodollars: summary.totals.coveredMicrodollars,
    pendingModelRequests: Number(pendingRows[0]?.owner_pending ?? 0),
    counts: summary.counts,
    cases: summary.page.map(row => paidProgressCaseProjection(row, summary.usageByCase)),
    nextCursor: summary.nextCursor,
  };
  let progress: PaidBenchmarkProgress;
  switch (request.status) {
    case 'preparing':
      progress = { status: 'preparing', ...fields };
      break;
    case 'active':
      progress = { status: 'active', ...fields };
      break;
    case 'completed':
      progress = { status: 'completed', ...fields };
      break;
    case 'paused': {
      // Every affected model, not only the first case page: the UI needs the full set
      // to explain a payment pause. Bounded by the request index, no extra storage.
      progress = {
        status: 'paused',
        ...fields,
        reason: request.pause_reason === 'no_funds' ? 'insufficient funds' : null,
        pausedModels: (pausedModels?.results ?? []).map(row => row.model),
      };
      break;
    }
    case 'failed':
      progress = {
        status: 'failed',
        ...fields,
        reason: request.failure_reason ?? 'benchmark request failed',
        retryable: request.failure_retryable === 1,
      };
      break;
    default:
      progress = { status: 'preparing', ...fields };
  }
  return { progress, displayBackfillQueued };
}

// ---------------------------------------------------------------------------
// Pins outbox (bookkeeping only, amount 0)
// ---------------------------------------------------------------------------

export async function claimPaidBillingOutbox(
  db: D1Database,
  input: { limit: number; now?: number }
): Promise<PaidBillingOutboxRow[]> {
  const rows = await db
    .prepare(
      `SELECT * FROM paid_benchmark_billing_outbox AS intent
      WHERE intent.status = 'pending' AND intent.available_at <= ?
        AND NOT EXISTS (
          SELECT 1 FROM paid_benchmark_billing_outbox AS earlier
          WHERE earlier.request_id = intent.request_id AND earlier.status = 'pending'
            AND earlier.seq < intent.seq
        )
      ORDER BY intent.seq LIMIT ?`
    )
    .bind(input.now ?? Date.now(), Math.min(Math.max(input.limit, 1), 500))
    .all<PaidBillingOutboxRow>();
  return rows.results;
}

export async function markPaidBillingOutboxDelivered(
  db: D1Database,
  input: { ids: readonly string[]; now?: number }
): Promise<void> {
  if (input.ids.length === 0) return;
  const nowMs = input.now ?? Date.now();
  await db
    .prepare(
      `UPDATE paid_benchmark_billing_outbox
      SET status = 'delivered', delivered_at = ?, updated_at = ?, last_error = NULL
      WHERE status = 'pending' AND id IN (${input.ids.map(() => '?').join(', ')})`
    )
    .bind(nowMs, nowMs, ...input.ids)
    .run();
}

export async function failPaidBillingOutbox(
  db: D1Database,
  input: { id: string; error: string; resetOnReasonChange?: boolean; now?: number }
): Promise<void> {
  const nowMs = input.now ?? Date.now();
  const error = input.error.slice(0, 500);
  await db
    .prepare(
      `UPDATE paid_benchmark_billing_outbox
      SET attempts = 1 + CASE WHEN ?1 AND last_error IS NOT ?2 THEN 0 ELSE attempts END,
        available_at = ?3 + MIN(3600000, 60000 * (
          1 << MIN(CASE WHEN ?1 AND last_error IS NOT ?2 THEN 0 ELSE attempts END, 6)
        )),
        last_error = ?2, updated_at = ?3
      WHERE id = ?4 AND status = 'pending'`
    )
    .bind(input.resetOnReasonChange === true ? 1 : 0, error, nowMs, input.id)
    .run();
}
