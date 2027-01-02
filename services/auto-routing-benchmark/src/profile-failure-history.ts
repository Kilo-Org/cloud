import {
  BENCHMARK_PROFILE_FAILURE_REASON_MAX_LENGTH,
  type AutoRouter,
  type BenchmarkPair,
} from '@kilocode/auto-routing-contracts';
import { getTableColumns, sql, type SQL } from 'drizzle-orm';
import type { DrizzleD1Database } from 'drizzle-orm/d1';
import { caseResults, profileAttemptHistory } from './db-schema';
import {
  deciderRunScopeSql,
  isUsableGradedResult,
  usableGradedResultSql,
} from './case-reuse-predicates';
import { liveBenchmarkChunksExistSql } from './profile-entry-claims';
import {
  GATEWAY_MISCONFIGURED_FAILURE_CLASS,
  PROFILE_FAILURE_BUDGET,
  type ProfileFailure,
} from './profile-failure';
import { variantToStorage } from './reasoning-effort';

/**
 * Outcome semantics of `profile_attempt_history` (declared in `db-schema.ts`):
 * - `progress` — the run produced at least one newly completed valid case for the pair
 *   (a valid score of zero counts; a copied/reused row never does).
 * - `failed` — an actual attempt failed and produced no newly completed valid case.
 * - `reset` — explicit re-admission. It is not an attempt: it only moves the streak's
 *   lower bound forward.
 *
 * Cancelled runs, runs that were not attempted, operator-fenced legacy work and runs
 * whose only results were copied from earlier runs are never recorded; they neither
 * extend nor break the streak.
 *
 * Only proven attempts enter the table: a finalization that saw the run's own durable
 * results (and lane-failure evidence) calls {@link settleProfileRunAttempts}. Nothing is
 * inferred from `run_models.enqueued` rows, and nothing from `scheduler_executions`,
 * which the scheduler prunes after a day. Attempts made before the table existed are
 * unknown, not assumed: they keep the profile's stored status exactly, never extend a
 * ledger streak, and never make a pair permanent. The migration is create-only and there
 * is no history backfill.
 */
export const PROFILE_ATTEMPT_OUTCOMES = ['progress', 'failed', 'reset'] as const;
export type ProfileAttemptOutcome = (typeof PROFILE_ATTEMPT_OUTCOMES)[number];

export type CaseResultRow = typeof caseResults.$inferSelect;

/** Every `case_results` column in schema declaration order. */
export const CASE_RESULT_COLUMNS = Object.keys(
  getTableColumns(caseResults)
) as readonly (keyof CaseResultRow)[];

const CASE_RESULT_IDENTITY_COLUMNS = new Set<string>([
  'run_id',
  'model',
  'variant',
  'case_id',
  'rep',
]);

/**
 * Every `case_results` column a prior result copy preserves: both reuse paths copy the
 * source row column for column and only replace `run_id`. Identity columns
 * (run_id/model/variant/case_id/rep) are compared separately, and the copy-provenance
 * marker `copied_from_prior` is excluded so legacy equality checks compare only the
 * measurement content. Two rows are the same stored measurement exactly when these
 * values are equal.
 */
export const COPIED_CASE_RESULT_COLUMNS = CASE_RESULT_COLUMNS.filter(
  column => !CASE_RESULT_IDENTITY_COLUMNS.has(column) && column !== 'copied_from_prior'
);

/** A case result that is a real measurement: a wrong answer (score 0) is still valid. */
export function isValidNewCaseResult(
  row: Pick<CaseResultRow, 'error' | 'timed_out' | 'exit_code'>
) {
  return isUsableGradedResult(row);
}

/** `case_results` identity beyond `run_id`: one measured slot of one pair. */
export type CopiedCaseSlotRow = Pick<CaseResultRow, 'model' | 'variant' | 'case_id' | 'rep'>;

/**
 * Every copied column compared between the current run's row and the candidate source
 * row. Derived from {@link COPIED_CASE_RESULT_COLUMNS}, so a future result column cannot
 * escape copy detection here.
 */
const COPIED_COLUMNS_MATCH_SQL = COPIED_CASE_RESULT_COLUMNS.map(
  column => `prev.${column} IS curr.${column}`
).join('\n      AND ');

/**
 * Distinct `(model, variant, case_id, rep)` valid slots of one run that were copied from
 * a stored measurement in a strictly earlier decider run of the same router and engine.
 *
 * Marked rows (`copied_from_prior = 1`) are read directly. Only legacy rows whose marker
 * is null are compared against history: `run_pairs` derives those rows' pairs with the
 * `run_id` prefix of the `case_results` PK and drives the join, so an empty `run_pairs`
 * (a fully marked run) never seeks a historical run; `prev_run` seeks the partial covering
 * `IX_benchmark_runs_decider_settled_engine_started`, `prev` seeks `(run_id, model, variant)`
 * on the same PK, and `curr` probes the full five-column PK. The `EXISTS (SELECT 1 FROM
 * run_pairs)` guard makes the skip explicit, while comparing the copied columns inside
 * SQLite avoids returning historical result bodies over the wire and keeps the whole
 * answer in one statement for a single-snapshot batch.
 *
 * Binds, in order: two current `run_id` values (marked rows and legacy pairs), `router`,
 * `engine_identity`, the current `run_id` (comparison anchor), the current `run_id`
 * (current run's rows).
 */
export const COPIED_VALID_CASE_SLOTS_SQL = `WITH marked(model, variant, case_id, rep) AS MATERIALIZED (
    SELECT DISTINCT model, variant, case_id, rep
    FROM case_results
    WHERE case_results.run_id = ? AND ${usableGradedResultSql('case_results')}
      AND case_results.copied_from_prior = 1
  ),
  run_pairs(model, variant) AS MATERIALIZED (
    SELECT DISTINCT model, variant
    FROM case_results
    WHERE case_results.run_id = ? AND ${usableGradedResultSql('case_results')}
      AND case_results.copied_from_prior IS NULL
  )
  SELECT model, variant, case_id, rep FROM marked
  UNION
  SELECT DISTINCT curr.model, curr.variant, curr.case_id, curr.rep
  FROM run_pairs AS pair
  CROSS JOIN benchmark_runs AS prev_run
  CROSS JOIN case_results AS prev
  CROSS JOIN case_results AS curr
  WHERE EXISTS (SELECT 1 FROM run_pairs)
    AND ${deciderRunScopeSql({ runAlias: 'prev_run', routerSql: '?', engineIdentitySql: '?' })}
    AND (prev_run.started_at, prev_run.id) < (
      SELECT started_at, id FROM benchmark_runs WHERE id = ?
    )
    AND prev.run_id = prev_run.id
    AND prev.model = pair.model
    AND prev.variant = pair.variant
    AND ${usableGradedResultSql('prev')}
    AND curr.run_id = ?
    AND curr.model = prev.model
    AND curr.variant = prev.variant
    AND curr.case_id = prev.case_id
    AND curr.rep = prev.rep
    AND curr.copied_from_prior IS NULL
    AND ${usableGradedResultSql('curr')}
    AND ${COPIED_COLUMNS_MATCH_SQL}`;

/** Dedup key of one measured slot; matches the projection of the slots statement. */
export function copiedCaseSlotKey(
  model: string,
  variant: string,
  caseId: string,
  rep: number
): string {
  return JSON.stringify([model, variant, caseId, rep]);
}

/** The slots read for one run. Built as a statement so it can share a D1 snapshot batch. */
export function copiedValidCaseSlotsStatement(
  db: D1Database,
  input: { runId: string; router: AutoRouter; engineIdentity: string }
): D1PreparedStatement {
  return db
    .prepare(COPIED_VALID_CASE_SLOTS_SQL)
    .bind(input.runId, input.runId, input.router, input.engineIdentity, input.runId, input.runId);
}

/** Set of {@link copiedCaseSlotKey} values from the slots statement's rows. */
export function parseCopiedValidCaseSlots(rows: readonly CopiedCaseSlotRow[]): Set<string> {
  return new Set(rows.map(row => copiedCaseSlotKey(row.model, row.variant, row.case_id, row.rep)));
}

/**
 * Why an attempt was not recorded. None of these extend or break the streak, and none
 * of them is treated as progress.
 */
export const PROFILE_ATTEMPT_SKIP_REASONS = [
  /** The run never enqueued the pair (carried/skipped entry). */
  'not_attempted',
  /** Paused, cancelled, or an operator fence stopped the work. */
  'cancelled',
  /** Billing admission failed for the new paid flow: no model call happened. */
  'payer_failure',
  /** The Gateway configuration refused dispatch, so there is no model outcome. */
  'server_misconfigured',
  /** Operator-fenced legacy work: not this flow's attempt. */
  'fenced',
  /** The run only reused earlier results; a copy is not new progress. */
  'copied_only',
  /** No fresh valid case and no settled failure: nothing to record yet. */
  'not_settled',
] as const;
export type ProfileAttemptSkipReason = (typeof PROFILE_ATTEMPT_SKIP_REASONS)[number];

export type ProfileAttemptClassification =
  | { kind: 'progress'; freshValid: number; copiedValid: number }
  | { kind: 'failed'; failure: ProfileFailure; freshValid: 0; copiedValid: number }
  | { kind: 'skip'; reason: ProfileAttemptSkipReason };

export type ProfileAttemptClassificationInput = {
  /** `run_models.enqueued` for this run's pair. */
  enqueued: boolean;
  /** Set when the pause/cancel path stopped this pair's work (paid flow, caller abort). */
  cancelled: boolean;
  /**
   * Set when the new paid flow refused or failed to admit/reserve for this pair's case
   * runs. No model call happened, so it is neither an attempt nor a failure of the model.
   */
  payerFailure: boolean;
  /** Set on operator-fenced legacy work. */
  fenced: boolean;
  /** The run settled this pair as failed, or null when it completed it. */
  failure: ProfileFailure | null;
  freshValid: number;
  copiedValid: number;
};

/**
 * One attempt's outcome for the permanent-failure rule. A settled failure with at least
 * one newly completed valid case is progress: the streak restarts even though the entry
 * still fails (a dead lane, a partial measurement). A copied result never restarts it.
 *
 * Admission and billing are not model failures: a payer failure (insufficient credit, a
 * refused reservation, a failed paid admission) means no inference was requested, so it is
 * skipped like a cancellation and never counts toward the model's streak.
 */
export function classifyProfileAttempt(
  input: ProfileAttemptClassificationInput
): ProfileAttemptClassification {
  if (input.fenced) return { kind: 'skip', reason: 'fenced' };
  if (!input.enqueued) return { kind: 'skip', reason: 'not_attempted' };
  if (input.cancelled) return { kind: 'skip', reason: 'cancelled' };
  if (input.payerFailure) return { kind: 'skip', reason: 'payer_failure' };
  if (input.freshValid > 0) {
    return { kind: 'progress', freshValid: input.freshValid, copiedValid: input.copiedValid };
  }
  if (input.failure) {
    return {
      kind: 'failed',
      failure: input.failure,
      freshValid: 0,
      copiedValid: input.copiedValid,
    };
  }
  if (input.copiedValid > 0) return { kind: 'skip', reason: 'copied_only' };
  return { kind: 'skip', reason: 'not_settled' };
}

export type ProfileFailurePair = {
  router: AutoRouter;
  model: string;
  /** Storage-form variant. */
  variant: string;
  engineIdentity: string;
};

/**
 * Failed attempts in the current streak, counted across repetition counts, ending with
 * the attempt just recorded. The streak starts after the newest `progress`/`reset` marker
 * for the pair at this engine — progress being any run that completed a new valid case,
 * reset being an explicit re-admission. Nothing row-local bounds the streak: a row's
 * `first_failed_at` belongs to one repetition count, and counting from it would drop
 * failures recorded on a sibling repetition row.
 */
export function profileFailureStreakExpression(pair: ProfileFailurePair): SQL<number> {
  const latestMarker = (outcome: 'progress' | 'reset', column: 'attempted_at' | 'run_id') => sql`
    (SELECT marker.${sql.raw(column)}
     FROM ${profileAttemptHistory} AS marker
     WHERE marker.router = attempt.router
       AND marker.model = attempt.model
       AND marker.variant = attempt.variant
       AND marker.engine_identity = attempt.engine_identity
       AND marker.outcome = '${sql.raw(outcome)}'
     ORDER BY marker.attempted_at DESC, marker.run_id DESC
     LIMIT 1)`;
  // Each marker outcome is a separate DESC LIMIT 1 seek so the covering index
  // (pair, outcome, attempted_at, run_id) supplies the newest marker for both
  // without a temp sort, and the row-value predicate keeps the failed-attempt scan
  // on the same index as a (attempted_at, run_id) range seek.
  return sql<number>`(
    SELECT COUNT(*) FROM ${profileAttemptHistory} AS attempt
    WHERE attempt.router = ${pair.router}
      AND attempt.model = ${pair.model}
      AND attempt.variant = ${pair.variant}
      AND attempt.engine_identity = ${pair.engineIdentity}
      AND attempt.outcome = 'failed'
      AND (attempt.attempted_at, attempt.run_id) > (
        SELECT
          CASE
            WHEN p.progress_at IS NULL AND p.reset_at IS NULL THEN ''
            WHEN p.reset_at IS NULL THEN p.progress_at
            WHEN p.progress_at IS NULL THEN p.reset_at
            WHEN (p.progress_at, p.progress_run_id) >= (p.reset_at, p.reset_run_id)
              THEN p.progress_at
            ELSE p.reset_at
          END,
          CASE
            WHEN p.progress_at IS NULL AND p.reset_at IS NULL THEN ''
            WHEN p.reset_at IS NULL THEN p.progress_run_id
            WHEN p.progress_at IS NULL THEN p.reset_run_id
            WHEN (p.progress_at, p.progress_run_id) >= (p.reset_at, p.reset_run_id)
              THEN p.progress_run_id
            ELSE p.reset_run_id
          END
        FROM (
          SELECT
            ${latestMarker('progress', 'attempted_at')} AS progress_at,
            ${latestMarker('progress', 'run_id')} AS progress_run_id,
            ${latestMarker('reset', 'attempted_at')} AS reset_at,
            ${latestMarker('reset', 'run_id')} AS reset_run_id
        ) AS p
      )
  )`;
}

export type ProfileAttemptRowInput = {
  pair: ProfileFailurePair;
  runId: string;
  repetitions: number;
  outcome: ProfileAttemptOutcome;
  failure: ProfileFailure | null;
  attemptedAt: string;
};

function attemptRow(input: ProfileAttemptRowInput) {
  return {
    router: input.pair.router,
    model: input.pair.model,
    variant: input.pair.variant,
    engine_identity: input.pair.engineIdentity,
    run_id: input.runId,
    repetitions: input.repetitions,
    outcome: input.outcome,
    failure_class: input.failure?.failureClass ?? null,
    failure_reason:
      input.failure?.reason?.slice(0, BENCHMARK_PROFILE_FAILURE_REASON_MAX_LENGTH) ?? null,
    attempted_at: input.attemptedAt,
  };
}

/** Idempotent attempt insert: the same run finalized twice records one attempt. */
export function profileAttemptInsertStatement(
  orm: DrizzleD1Database,
  input: ProfileAttemptRowInput
) {
  return orm.insert(profileAttemptHistory).values(attemptRow(input)).onConflictDoNothing();
}

/** Running/queued-chunk guard for requested pairs (`?1` router, `?2` engine, `?3` reps, `?4` selection). */
export const PROFILE_REFRESH_RUNNING_CONFLICT_SQL = `EXISTS (
  SELECT 1 FROM json_each(?4) AS checked
  CROSS JOIN benchmark_profiles AS running ON running.router = ?1
    AND running.model = json_extract(checked.value, '$.model')
    AND running.variant = json_extract(checked.value, '$.variant')
    AND running.engine_identity = ?2 AND running.repetitions = ?3
  WHERE running.status = 'running' OR ${liveBenchmarkChunksExistSql({
    router: 'running.router',
    model: 'running.model',
    variant: 'running.variant',
    engineIdentity: 'running.engine_identity',
    repetitions: 'running.repetitions',
  })})`;
/** Shared row-selection predicate; `readmit` only takes failed/unavailable, repair proves `repairRunIdSql`. */
export function profileAdmissionSelectionWhereSql(repairRunIdSql: string): string {
  return `CASE WHEN ?5 = 'readmit' THEN +profile.status IN ('failed', 'unavailable')
      ELSE +profile.status != 'running' END AND NOT (${PROFILE_REFRESH_RUNNING_CONFLICT_SQL})
    AND (?5 IN ('refresh', 'readmit') OR profile.run_id = ${repairRunIdSql})`;
}
/** Shared reset-marker key: `admit:<admittedAt>:<batchId>:<model>:<variant>`. */
export const profileAdmissionResetRunIdSql = (
  at: string,
  batch: string,
  model: string,
  variant: string
): string => `'admit:' || ${at} || ':' || ${batch} || ':' || ${model} || ':' || ${variant}`;
export type ProfileAdmissionResetBatchInput = {
  router: AutoRouter;
  engineIdentity: string;
  repetitions: number;
  mode: 'refresh' | 'repair_unavailable' | 'readmit';
  /** JSON array of requested entries with `model`, `variant`, `available`, `repairRunId`. */
  selectionJson: string;
  admittedAt: string;
  batchId: string;
};

const PROFILE_ADMISSION_RESET_BATCH_SQL = `
INSERT INTO profile_attempt_history (
  router, model, variant, engine_identity, run_id, repetitions, outcome,
  failure_class, failure_reason, attempted_at
)
SELECT profile.router, profile.model, profile.variant, profile.engine_identity,
  ${profileAdmissionResetRunIdSql('?6', '?7', 'profile.model', 'profile.variant')},
  profile.repetitions, 'reset', NULL, NULL, ?6
FROM json_each(?4) AS requested
CROSS JOIN benchmark_profiles AS profile
  ON profile.router = ?1
 AND profile.model = json_extract(requested.value, '$.model')
 AND profile.variant = json_extract(requested.value, '$.variant')
 AND profile.engine_identity = ?2
 AND profile.repetitions = ?3
WHERE json_extract(requested.value, '$.available') = 1
  AND ${profileAdmissionSelectionWhereSql("json_extract(requested.value, '$.repairRunId')")}
ON CONFLICT (router, model, variant, engine_identity, run_id) DO NOTHING`;

/**
 * Pre-update form of the reset markers for a bulk admission: evaluate the same row
 * selection the batch's UPDATE will apply inside the same transaction BEFORE that UPDATE.
 * One set-based statement covers every requested pair, so a concurrent writer that moved
 * any requested row out of the selection (or into a running/chunked state) inserts nothing.
 * The row's existence is positive proof that THIS batch re-admitted it.
 */
export function profileAdmissionResetBatchStatement(
  db: D1Database,
  input: ProfileAdmissionResetBatchInput
): D1PreparedStatement {
  return db
    .prepare(PROFILE_ADMISSION_RESET_BATCH_SQL)
    .bind(
      input.router,
      input.engineIdentity,
      input.repetitions,
      input.selectionJson,
      input.mode,
      input.admittedAt,
      input.batchId
    );
}

export type SettleProfileAttempt = {
  entry: BenchmarkPair;
  /** `run_models.enqueued`: false for a skipped/carried entry, which is not an attempt. */
  enqueued?: boolean;
  /** Set when the run settled this entry as failed; null when it completed the entry. */
  failure: ProfileFailure | null;
  cancelled?: boolean;
  /** Paid admission/billing failed before inference: not an attempt, not a model failure. */
  payerFailure?: boolean;
  /** A Gateway configuration stop counts only if another case produced fresh progress. */
  gatewayMisconfigured?: boolean;
  fenced?: boolean;
};

export type SettleProfileRunAttemptsRow = Pick<
  CaseResultRow,
  | 'model'
  | 'variant'
  | 'case_id'
  | 'rep'
  | 'error'
  | 'timed_out'
  | 'exit_code'
  | 'copied_from_prior'
>;

export type SettleProfileRunAttemptsInput = {
  runId: string;
  router: AutoRouter;
  engineIdentity: string;
  repetitions: number;
  nowIso?: string;
  /** This run's case results (`getCaseResults`). */
  rows: readonly SettleProfileRunAttemptsRow[];
  /**
   * Valid slots copied from earlier runs, read from the same D1 snapshot as `rows`
   * (`getCaseResultsWithCopiedSlots`). When supplied, settling issues no extra read.
   */
  copiedSlots?: ReadonlySet<string>;
  /** Every enqueued entry of the run, with its settled failure if it has one. */
  attempts: readonly SettleProfileAttempt[];
};

export type SettledProfileAttempt = {
  entry: BenchmarkPair;
  outcome: ProfileAttemptOutcome | 'skip';
  reason?: ProfileAttemptSkipReason;
  freshValid: number;
  copiedValid: number;
  permanent: boolean;
};

type SettlementUpdateKind = 'gateway_skip' | 'progress' | 'failed';

type SettlementAttemptInsert = {
  model: string;
  variant: string;
  outcome: ProfileAttemptOutcome;
  failure_class: string | null;
  failure_reason: string | null;
};

type SettlementProfileUpdate = {
  model: string;
  variant: string;
  kind: SettlementUpdateKind;
  failure_class: string;
  failure_reason: string;
  terminal: 0 | 1;
  model_increment: 0 | 1;
};

const TERMINAL_PROFILE_FAILURE_CLASSES = new Set<ProfileFailure['failureClass']>([
  'catalog_absent',
  'context_too_small',
  'model_not_found',
  'unsupported',
]);

const MODEL_PROFILE_FAILURE_CLASSES = new Set<ProfileFailure['failureClass']>([
  'provider_unavailable',
  'model_resolution',
]);

function truncatedFailureReason(failure: ProfileFailure): string {
  return failure.reason.slice(0, BENCHMARK_PROFILE_FAILURE_REASON_MAX_LENGTH);
}

function profileFailureTierFlags(failureClass: ProfileFailure['failureClass']): {
  terminal: 0 | 1;
  modelIncrement: 0 | 1;
} {
  if (TERMINAL_PROFILE_FAILURE_CLASSES.has(failureClass)) return { terminal: 1, modelIncrement: 0 };
  return {
    terminal: 0,
    modelIncrement: MODEL_PROFILE_FAILURE_CLASSES.has(failureClass) ? 1 : 0,
  };
}

function profileFailureStreakRawSql(scope: {
  routerSql: string;
  modelSql: string;
  variantSql: string;
  engineIdentitySql: string;
}): string {
  const latestMarker = (outcome: 'progress' | 'reset', column: 'attempted_at' | 'run_id') => `(
    SELECT marker.${column}
    FROM profile_attempt_history AS marker
    WHERE marker.router = ${scope.routerSql}
      AND marker.model = ${scope.modelSql}
      AND marker.variant = ${scope.variantSql}
      AND marker.engine_identity = ${scope.engineIdentitySql}
      AND marker.outcome = '${outcome}'
    ORDER BY marker.attempted_at DESC, marker.run_id DESC
    LIMIT 1)`;
  return `(
    SELECT COUNT(*) FROM profile_attempt_history AS attempt
    WHERE attempt.router = ${scope.routerSql}
      AND attempt.model = ${scope.modelSql}
      AND attempt.variant = ${scope.variantSql}
      AND attempt.engine_identity = ${scope.engineIdentitySql}
      AND attempt.outcome = 'failed'
      AND (attempt.attempted_at, attempt.run_id) > (
        SELECT
          CASE
            WHEN p.progress_at IS NULL AND p.reset_at IS NULL THEN ''
            WHEN p.reset_at IS NULL THEN p.progress_at
            WHEN p.progress_at IS NULL THEN p.reset_at
            WHEN (p.progress_at, p.progress_run_id) >= (p.reset_at, p.reset_run_id)
              THEN p.progress_at
            ELSE p.reset_at
          END,
          CASE
            WHEN p.progress_at IS NULL AND p.reset_at IS NULL THEN ''
            WHEN p.reset_at IS NULL THEN p.progress_run_id
            WHEN p.progress_at IS NULL THEN p.reset_run_id
            WHEN (p.progress_at, p.progress_run_id) >= (p.reset_at, p.reset_run_id)
              THEN p.progress_run_id
            ELSE p.reset_run_id
          END
        FROM (
          SELECT
            ${latestMarker('progress', 'attempted_at')} AS progress_at,
            ${latestMarker('progress', 'run_id')} AS progress_run_id,
            ${latestMarker('reset', 'attempted_at')} AS reset_at,
            ${latestMarker('reset', 'run_id')} AS reset_run_id
        ) AS p
      )
  )`;
}

const SETTLEMENT_ATTEMPT_INSERT_SQL = `INSERT INTO profile_attempt_history (
  router, model, variant, engine_identity, run_id, repetitions, outcome,
  failure_class, failure_reason, attempted_at
)
SELECT ?1, json_extract(attempt.value, '$.model'), json_extract(attempt.value, '$.variant'),
  ?2, ?3, ?4, json_extract(attempt.value, '$.outcome'),
  json_extract(attempt.value, '$.failure_class'),
  json_extract(attempt.value, '$.failure_reason'), ?5
FROM json_each(?6) AS attempt
WHERE json_extract(attempt.value, '$.outcome') IN ('progress', 'failed')
ON CONFLICT (router, model, variant, engine_identity, run_id) DO NOTHING`;

function settlementProfileUpdateSql(): string {
  const streak = profileFailureStreakRawSql({
    routerSql: '?1',
    modelSql: 'selected.model',
    variantSql: 'selected.variant',
    engineIdentitySql: '?2',
  });
  return `WITH selected AS MATERIALIZED (
    SELECT
      json_extract(entry.value, '$.model') AS model,
      json_extract(entry.value, '$.variant') AS variant,
      json_extract(entry.value, '$.kind') AS kind,
      json_extract(entry.value, '$.failure_class') AS failure_class,
      json_extract(entry.value, '$.failure_reason') AS failure_reason,
      json_extract(entry.value, '$.terminal') AS terminal,
      json_extract(entry.value, '$.model_increment') AS model_increment
    FROM json_each(?6) AS entry
  )
  UPDATE benchmark_profiles AS profile
  SET
    failure_class = selected.failure_class,
    failure_reason = selected.failure_reason,
    updated_at = ?5,
    completed_at = ?5,
    failure_attempts = CASE
      WHEN selected.kind = 'gateway_skip' THEN profile.failure_attempts
      WHEN selected.kind = 'progress' THEN 0
      ELSE ${streak}
    END,
    model_failure_attempts = CASE
      WHEN selected.kind = 'gateway_skip' THEN profile.model_failure_attempts
      WHEN selected.kind = 'progress' THEN 0
      WHEN selected.terminal = 1 THEN profile.model_failure_attempts
      ELSE profile.model_failure_attempts + selected.model_increment
    END,
    first_failed_at = CASE
      WHEN selected.kind = 'gateway_skip' THEN profile.first_failed_at
      WHEN selected.kind = 'progress' THEN
        CASE WHEN selected.terminal = 1 THEN COALESCE(profile.first_failed_at, ?5) ELSE ?5 END
      WHEN selected.terminal = 1 THEN COALESCE(profile.first_failed_at, ?5)
      WHEN (${streak}) > 0 THEN COALESCE(profile.first_failed_at, ?5)
      ELSE ?5
    END,
    status = CASE
      WHEN selected.kind = 'gateway_skip' THEN 'failed'
      WHEN selected.terminal = 1 THEN 'unavailable'
      WHEN selected.kind = 'progress' THEN 'failed'
      WHEN (${streak}) >= ${PROFILE_FAILURE_BUDGET} THEN 'unavailable'
      ELSE 'failed'
    END,
    retry_after = CASE
      WHEN selected.kind = 'gateway_skip'
        THEN strftime('%Y-%m-%dT%H:%M:%fZ', ?5, '+1 hours')
      WHEN selected.terminal = 1 THEN NULL
      WHEN selected.kind = 'progress'
        THEN strftime('%Y-%m-%dT%H:%M:%fZ', ?5, '+1 hours')
      WHEN (${streak}) >= ${PROFILE_FAILURE_BUDGET} THEN NULL
      ELSE strftime('%Y-%m-%dT%H:%M:%fZ', ?5,
        '+' || MIN(24, 1 << MAX(0, (${streak}) - 1)) || ' hours')
    END
  FROM selected
  WHERE profile.router = ?1
    AND profile.model = selected.model
    AND profile.variant = selected.variant
    AND profile.engine_identity = ?2
    AND profile.repetitions = ?3
    AND profile.run_id = ?4
    AND +profile.status = 'running'`;
}

const SETTLEMENT_PROFILE_UPDATE_SQL = settlementProfileUpdateSql();

const SETTLEMENT_PERMANENT_LOOKUP_SQL = `SELECT model, variant FROM benchmark_profiles
WHERE run_id = ?1 AND status = 'unavailable'`;

/**
 * The one call a decider run makes at finalization, before `markProfilesReadyForRun`:
 * it records one attempt per enqueued entry from the run's own results, applies the
 * failure transition with the aggregate consecutive-failure streak, and returns which
 * pairs became permanent. Safe to call twice: attempt inserts are keyed by run id and
 * every profile UPDATE keeps the `run_id` + `status='running'` no-clobber guard.
 *
 * Entries it skips (not attempted, cancelled, fenced, copied only) write nothing, so
 * they neither extend nor break the streak.
 */
export async function settleProfileRunAttempts(
  db: D1Database,
  input: SettleProfileRunAttemptsInput
): Promise<SettledProfileAttempt[]> {
  const nowIso = input.nowIso ?? new Date().toISOString();
  const rowsByEntry = new Map<string, SettleProfileRunAttemptsRow[]>();
  for (const row of input.rows) {
    const key = JSON.stringify([row.model, row.variant]);
    const list = rowsByEntry.get(key);
    if (list) list.push(row);
    else rowsByEntry.set(key, [row]);
  }

  // Skipped entries (not attempted, cancelled, payer failure, fenced) own no rows: they
  // never read history and never count as progress or a failure.
  const attemptRows = input.attempts.map(attempt => {
    const variant = variantToStorage(attempt.entry.variant);
    const skipped =
      attempt.enqueued === false ||
      attempt.cancelled === true ||
      attempt.payerFailure === true ||
      attempt.fenced === true;
    return {
      attempt,
      variant,
      rows: skipped ? [] : (rowsByEntry.get(JSON.stringify([attempt.entry.model, variant])) ?? []),
    };
  });

  // `getCaseResultsWithCopiedSlots` hands over slots read in the same D1 snapshot as
  // `rows`; a caller that passed nothing can use the per-row provenance marker when every
  // valid row carries one, and only legacy rows without a marker fall back to one history
  // read here. A run with no valid row asks for none at all.
  const validRows = attemptRows.flatMap(item => item.rows).filter(isValidNewCaseResult);
  const markedCopiedSlots =
    validRows.length > 0 && validRows.every(row => row.copied_from_prior !== null)
      ? new Set(
          validRows
            .filter(row => row.copied_from_prior === 1)
            .map(row => copiedCaseSlotKey(row.model, row.variant, row.case_id, row.rep))
        )
      : null;
  const copiedSlots =
    input.copiedSlots ??
    markedCopiedSlots ??
    (validRows.length > 0
      ? parseCopiedValidCaseSlots(
          (
            await copiedValidCaseSlotsStatement(db, {
              runId: input.runId,
              router: input.router,
              engineIdentity: input.engineIdentity,
            }).all<CopiedCaseSlotRow>()
          ).results
        )
      : new Set<string>());

  const assessments = attemptRows.map(({ attempt, variant, rows }) => {
    let freshValid = 0;
    let copiedValid = 0;
    for (const row of rows) {
      if (!isValidNewCaseResult(row)) continue;
      if (copiedSlots.has(copiedCaseSlotKey(row.model, row.variant, row.case_id, row.rep))) {
        copiedValid += 1;
      } else {
        freshValid += 1;
      }
    }
    return { attempt, variant, freshValid, copiedValid };
  });

  const settled: SettledProfileAttempt[] = [];
  const attemptInserts: SettlementAttemptInsert[] = [];
  const profileUpdates: SettlementProfileUpdate[] = [];
  const insertedPairs = new Set<string>();
  const updatedPairs = new Set<string>();

  for (const { attempt, variant, freshValid, copiedValid } of assessments) {
    const classification = classifyProfileAttempt({
      enqueued: attempt.enqueued !== false,
      cancelled: attempt.cancelled === true,
      payerFailure: attempt.payerFailure === true,
      fenced: attempt.fenced === true,
      failure: attempt.gatewayMisconfigured ? null : attempt.failure,
      freshValid,
      copiedValid,
    });
    const pairKey = JSON.stringify([attempt.entry.model, variant]);
    if (classification.kind === 'skip') {
      if (attempt.gatewayMisconfigured && attempt.failure && !updatedPairs.has(pairKey)) {
        // Do not advance either counter or permit the ready sweep to publish a partial pair.
        updatedPairs.add(pairKey);
        profileUpdates.push({
          model: attempt.entry.model,
          variant,
          kind: 'gateway_skip',
          failure_class: GATEWAY_MISCONFIGURED_FAILURE_CLASS,
          failure_reason: truncatedFailureReason(attempt.failure),
          terminal: 0,
          model_increment: 0,
        });
      }
      settled.push({
        entry: attempt.entry,
        outcome: 'skip',
        reason: attempt.gatewayMisconfigured
          ? GATEWAY_MISCONFIGURED_FAILURE_CLASS
          : classification.reason,
        freshValid,
        copiedValid,
        permanent: false,
      });
      continue;
    }
    if (!insertedPairs.has(pairKey)) {
      insertedPairs.add(pairKey);
      const failure = classification.kind === 'failed' ? classification.failure : null;
      attemptInserts.push({
        model: attempt.entry.model,
        variant,
        outcome: classification.kind,
        failure_class: failure?.failureClass ?? null,
        failure_reason: failure ? truncatedFailureReason(failure) : null,
      });
    }
    if (classification.kind === 'failed') {
      if (!updatedPairs.has(pairKey)) {
        updatedPairs.add(pairKey);
        const tier = profileFailureTierFlags(classification.failure.failureClass);
        profileUpdates.push({
          model: attempt.entry.model,
          variant,
          kind: 'failed',
          failure_class: classification.failure.failureClass,
          failure_reason: truncatedFailureReason(classification.failure),
          terminal: tier.terminal,
          model_increment: tier.modelIncrement,
        });
      }
    } else if (attempt.failure && !updatedPairs.has(pairKey)) {
      // The entry still fails, but the run completed new valid cases: the streak restarts
      // and the row keeps its failure reason with a fresh one-hour retry window.
      updatedPairs.add(pairKey);
      const tier = profileFailureTierFlags(attempt.failure.failureClass);
      profileUpdates.push({
        model: attempt.entry.model,
        variant,
        kind: 'progress',
        failure_class: attempt.gatewayMisconfigured
          ? GATEWAY_MISCONFIGURED_FAILURE_CLASS
          : attempt.failure.failureClass,
        failure_reason: truncatedFailureReason(attempt.failure),
        terminal: attempt.gatewayMisconfigured ? 0 : tier.terminal,
        model_increment: 0,
      });
    }
    settled.push({
      entry: attempt.entry,
      outcome: classification.kind,
      freshValid,
      copiedValid,
      permanent: false,
    });
  }

  const needsPermanent = settled.some(item => item.outcome === 'failed');
  const batchStatements: D1PreparedStatement[] = [];
  if (attemptInserts.length > 0) {
    batchStatements.push(
      db
        .prepare(SETTLEMENT_ATTEMPT_INSERT_SQL)
        .bind(
          input.router,
          input.engineIdentity,
          input.runId,
          input.repetitions,
          nowIso,
          JSON.stringify(attemptInserts)
        )
    );
  }
  if (profileUpdates.length > 0) {
    batchStatements.push(
      db
        .prepare(SETTLEMENT_PROFILE_UPDATE_SQL)
        .bind(
          input.router,
          input.engineIdentity,
          input.repetitions,
          input.runId,
          nowIso,
          JSON.stringify(profileUpdates)
        )
    );
  }
  if (needsPermanent) {
    batchStatements.push(db.prepare(SETTLEMENT_PERMANENT_LOOKUP_SQL).bind(input.runId));
  }
  if (batchStatements.length > 0) {
    const results = await db.batch(batchStatements);
    if (needsPermanent) {
      const permanentRows = (results[results.length - 1]?.results ?? []) as {
        model: string;
        variant: string;
      }[];
      const permanentKeys = new Set(
        permanentRows.map(row => JSON.stringify([row.model, row.variant]))
      );
      for (const item of settled) {
        item.permanent = permanentKeys.has(
          JSON.stringify([item.entry.model, variantToStorage(item.entry.variant)])
        );
      }
    }
  }
  return settled;
}
