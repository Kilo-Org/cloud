import {
  BENCHMARK_PROFILE_FAILURE_REASON_MAX_LENGTH,
  type AutoRouter,
  type BenchmarkPair,
} from '@kilocode/auto-routing-contracts';
import { and, eq, sql, type SQL } from 'drizzle-orm';
import type { BatchItem } from 'drizzle-orm/batch';
import { drizzle, type DrizzleD1Database } from 'drizzle-orm/d1';
import { benchmarkProfiles, type caseResults, profileAttemptHistory } from './db-schema';
import {
  profileFailureAssignments,
  profileFailureResetAssignments,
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

/**
 * Every `case_results` column a prior result copy preserves: both reuse paths copy the
 * source row column for column and only replace `run_id`. Identity columns
 * (run_id/model/variant/case_id/rep) are compared separately, so two rows are the same
 * stored measurement exactly when these values are equal. A test pins this list to the
 * schema so a future result column cannot silently escape copy detection.
 */
export const COPIED_CASE_RESULT_COLUMNS = [
  'route_key',
  'score',
  'latency_ms',
  'cost_usd',
  'input_tokens',
  'cached_input_tokens',
  'output_tokens',
  'reasoning_tokens',
  'error',
  'fallback_reason',
  'route_hit',
  'retried',
  'exit_code',
  'output_prefix',
  'event_count',
  'last_event_types',
  'tool_calls',
  'tool_names',
  'step_count',
  'final_finish_reason',
  'timed_out',
  'prompt_revision',
] as const;

export type CaseResultRow = typeof caseResults.$inferSelect;

/**
 * Deterministic stored-measurement signature. A row whose signature already exists in
 * an earlier run of the same pair at the same engine is a copy: the copy paths write the
 * source values unchanged, so a genuinely new measurement cannot collide except by
 * reproducing every measured value including latency, tokens and output prefix.
 */
export function caseResultSignature(
  row: Pick<CaseResultRow, 'case_id' | 'rep' | (typeof COPIED_CASE_RESULT_COLUMNS)[number]>
): string {
  return JSON.stringify([
    row.case_id,
    row.rep,
    ...COPIED_CASE_RESULT_COLUMNS.map(column => row[column] ?? null),
  ]);
}

/** A case result that is a real measurement: a wrong answer (score 0) is still valid. */
export function isValidNewCaseResult(
  row: Pick<CaseResultRow, 'error' | 'timed_out' | 'exit_code'>
) {
  return row.error === null && row.timed_out === 0 && row.exit_code === 0;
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
 * Distinct `(model, variant, case_id, rep)` valid slots of one run that match a stored
 * measurement in a strictly earlier decider run of the same router and engine.
 *
 * Join order is load-bearing: `run_pairs` derives the run's own pairs with the
 * `run_id` prefix of the `case_results` PK, `prev_run` seeks
 * `IX_benchmark_runs_router_started`, `prev` seeks `(run_id, model, variant)` on the same
 * PK, and `curr` probes the full five-column PK. Comparing the copied columns inside
 * SQLite avoids returning historical result bodies over the wire, and deriving the pairs
 * in SQL keeps the whole answer in one statement for a single-snapshot batch.
 *
 * Binds, in order: the current `run_id` (pair source), `router`, `engine_identity`, the
 * current `run_id` (comparison anchor), the current `run_id` (current run's rows).
 */
export const COPIED_VALID_CASE_SLOTS_SQL = `WITH run_pairs(model, variant) AS MATERIALIZED (
    SELECT DISTINCT model, variant
    FROM case_results
    WHERE run_id = ? AND error IS NULL AND timed_out = 0 AND exit_code = 0
  )
  SELECT DISTINCT curr.model, curr.variant, curr.case_id, curr.rep
  FROM benchmark_runs AS prev_run
  CROSS JOIN run_pairs AS pair
  CROSS JOIN case_results AS prev
  CROSS JOIN case_results AS curr
  WHERE prev_run.router = ?
    AND prev_run.engine_identity = ?
    AND prev_run.kind = 'decider'
    AND prev_run.status IN ('completed', 'failed')
    AND (prev_run.started_at, prev_run.id) < (
      SELECT started_at, id FROM benchmark_runs WHERE id = ?
    )
    AND prev.run_id = prev_run.id
    AND prev.model = pair.model
    AND prev.variant = pair.variant
    AND prev.error IS NULL
    AND prev.timed_out = 0
    AND prev.exit_code = 0
    AND curr.run_id = ?
    AND curr.model = prev.model
    AND curr.variant = prev.variant
    AND curr.case_id = prev.case_id
    AND curr.rep = prev.rep
    AND curr.error IS NULL
    AND curr.timed_out = 0
    AND curr.exit_code = 0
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
    .bind(input.runId, input.router, input.engineIdentity, input.runId, input.runId);
}

/** Set of {@link copiedCaseSlotKey} values from the slots statement's rows. */
export function parseCopiedValidCaseSlots(rows: readonly CopiedCaseSlotRow[]): Set<string> {
  return new Set(rows.map(row => copiedCaseSlotKey(row.model, row.variant, row.case_id, row.rep)));
}

export type FreshCaseCount = { freshValid: number; copiedValid: number };

/**
 * Split a run's rows for one exact pair into newly measured valid cases and copies of
 * earlier runs' rows. Only rows with no error, no timeout and a clean exit are valid; the
 * score is irrelevant, so zero accuracy is progress. A copied row is never progress.
 */
export function splitFreshValidCases(
  rows: readonly CaseResultRow[],
  priorSignatures: ReadonlySet<string>
): FreshCaseCount {
  let freshValid = 0;
  let copiedValid = 0;
  for (const row of rows) {
    if (!isValidNewCaseResult(row)) continue;
    if (priorSignatures.has(caseResultSignature(row))) copiedValid += 1;
    else freshValid += 1;
  }
  return { freshValid, copiedValid };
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
  return sql<number>`(
    SELECT COUNT(*) FROM ${profileAttemptHistory} AS attempt
    WHERE attempt.router = ${pair.router}
      AND attempt.model = ${pair.model}
      AND attempt.variant = ${pair.variant}
      AND attempt.engine_identity = ${pair.engineIdentity}
      AND attempt.outcome = 'failed'
      AND (attempt.attempted_at || char(31) || attempt.run_id) > COALESCE((
        SELECT marker.attempted_at || char(31) || marker.run_id
        FROM ${profileAttemptHistory} AS marker
        WHERE marker.router = ${pair.router}
          AND marker.model = ${pair.model}
          AND marker.variant = ${pair.variant}
          AND marker.engine_identity = ${pair.engineIdentity}
          AND marker.outcome IN ('progress', 'reset')
        ORDER BY marker.attempted_at DESC, marker.run_id DESC
        LIMIT 1
      ), '')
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

/**
 * Explicit re-admission marker: moves the streak's lower bound forward. Not an attempt.
 * It only writes when the same batch's profile UPDATE actually re-admitted the pair: the
 * update sets `status='pending'` and stamps `requested_at`/`updated_at` with the
 * re-admission time, so a pair a concurrent claim kept out of the update gets no marker.
 * The guard deliberately ignores `invalidated_at`: re-admission must not discard
 * compatible prior results, so it no longer invalidates them.
 */
export const PROFILE_ATTEMPT_RESET_INSERT_SQL = `
INSERT INTO profile_attempt_history (
  router, model, variant, engine_identity, run_id, repetitions, outcome,
  failure_class, failure_reason, attempted_at
)
SELECT ?1, ?2, ?3, ?4, ?5, ?6, 'reset', NULL, NULL, ?7
WHERE EXISTS (
  SELECT 1 FROM benchmark_profiles
  WHERE router = ?1 AND model = ?2 AND variant = ?3
    AND engine_identity = ?4 AND repetitions = ?6
    AND status = 'pending' AND requested_at = ?7 AND updated_at = ?7
)
ON CONFLICT (router, model, variant, engine_identity, run_id) DO NOTHING`;

/**
 * The one write an explicit re-admission makes to the attempt history. It must be applied
 * in the same batch as the profile UPDATE that clears the failure history: the UPDATE's
 * streak read uses the row's pre-update `first_failed_at`, which the re-admission sets to
 * NULL, so without this marker the next failure would count the pre-admission streak.
 *
 * The post-update form checks the `requested_at`/`updated_at` stamp the batch's UPDATE
 * writes, so the marker only writes for a row carrying this stamp.
 */
export function profileAdmissionResetStatement(
  db: D1Database,
  input: ProfileFailurePair & {
    repetitions: number;
    /** The re-admission time written to the profile by the batch's UPDATE. */
    admittedAt: string;
    /** Distinguishes a re-admission from an earlier one at the same instant. */
    requestId: string;
  }
): D1PreparedStatement {
  return db
    .prepare(PROFILE_ATTEMPT_RESET_INSERT_SQL)
    .bind(
      input.router,
      input.model,
      input.variant,
      input.engineIdentity,
      `admit:${input.admittedAt}:${input.requestId}`,
      input.repetitions,
      input.admittedAt
    );
}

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
  'admit:' || ?6 || ':' || ?7 || ':' || profile.model || ':' || profile.variant,
  profile.repetitions, 'reset', NULL, NULL, ?6
FROM json_each(?4) AS requested
CROSS JOIN benchmark_profiles AS profile
  ON profile.router = ?1
 AND profile.model = json_extract(requested.value, '$.model')
 AND profile.variant = json_extract(requested.value, '$.variant')
 AND profile.engine_identity = ?2
 AND profile.repetitions = ?3
WHERE json_extract(requested.value, '$.available') = 1
  AND profile.status != 'running'
  AND NOT EXISTS (
    SELECT 1 FROM json_each(?4) AS checked
    CROSS JOIN benchmark_profiles AS running
      ON running.router = ?1
     AND running.model = json_extract(checked.value, '$.model')
     AND running.variant = json_extract(checked.value, '$.variant')
     AND running.engine_identity = ?2
     AND running.repetitions = ?3
    WHERE running.status = 'running' OR EXISTS (
      SELECT 1 FROM scheduler_chunks AS chunk
      WHERE chunk.run_id = running.run_id AND chunk.model = running.model
        AND chunk.variant = running.variant AND chunk.status IN ('queued', 'active')
    )
  )
  AND (?5 <> 'readmit' OR profile.status IN ('failed', 'unavailable'))
  AND (?5 IN ('refresh', 'readmit')
    OR profile.run_id = json_extract(requested.value, '$.repairRunId'))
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

export type SettleProfileRunAttemptsInput = {
  runId: string;
  router: AutoRouter;
  engineIdentity: string;
  repetitions: number;
  nowIso?: string;
  /** This run's case results (`getCaseResults`). */
  rows: readonly CaseResultRow[];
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
  const orm = drizzle(db);
  const rowsByEntry = new Map<string, CaseResultRow[]>();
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
  // `rows`; only a caller that passed nothing falls back to one read here, and a run with
  // no valid row asks for none at all.
  const copiedSlots =
    input.copiedSlots ??
    (attemptRows.some(item => item.rows.some(isValidNewCaseResult))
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
  const inserts: BatchItem<'sqlite'>[] = [];
  const updates: BatchItem<'sqlite'>[] = [];

  for (const { attempt, variant, freshValid, copiedValid } of assessments) {
    const pair: ProfileFailurePair = {
      router: input.router,
      model: attempt.entry.model,
      variant,
      engineIdentity: input.engineIdentity,
    };
    const ownedProfile = () =>
      and(
        eq(benchmarkProfiles.router, input.router),
        eq(benchmarkProfiles.model, attempt.entry.model),
        eq(benchmarkProfiles.variant, variant),
        eq(benchmarkProfiles.engine_identity, input.engineIdentity),
        eq(benchmarkProfiles.repetitions, input.repetitions),
        eq(benchmarkProfiles.run_id, input.runId),
        eq(benchmarkProfiles.status, 'running')
      );
    const classification = classifyProfileAttempt({
      enqueued: attempt.enqueued !== false,
      cancelled: attempt.cancelled === true,
      payerFailure: attempt.payerFailure === true,
      fenced: attempt.fenced === true,
      failure: attempt.gatewayMisconfigured ? null : attempt.failure,
      freshValid,
      copiedValid,
    });
    if (classification.kind === 'skip') {
      if (attempt.gatewayMisconfigured && attempt.failure) {
        // Do not advance either counter or permit the ready sweep to publish a partial pair.
        updates.push(
          orm
            .update(benchmarkProfiles)
            .set({
              status: 'failed',
              failure_class: 'server_misconfigured',
              failure_reason: attempt.failure.reason.slice(
                0,
                BENCHMARK_PROFILE_FAILURE_REASON_MAX_LENGTH
              ),
              completed_at: nowIso,
              updated_at: nowIso,
              retry_after: sql`strftime('%Y-%m-%dT%H:%M:%fZ', ${nowIso}, '+1 hour')`,
            })
            .where(ownedProfile())
        );
      }
      settled.push({
        entry: attempt.entry,
        outcome: 'skip',
        reason: attempt.gatewayMisconfigured ? 'server_misconfigured' : classification.reason,
        freshValid,
        copiedValid,
        permanent: false,
      });
      continue;
    }
    inserts.push(
      profileAttemptInsertStatement(orm, {
        pair,
        runId: input.runId,
        repetitions: input.repetitions,
        outcome: classification.kind,
        failure: classification.kind === 'failed' ? classification.failure : null,
        attemptedAt: nowIso,
      })
    );
    if (classification.kind === 'failed') {
      const streak = profileFailureStreakExpression(pair);
      updates.push(
        orm
          .update(benchmarkProfiles)
          .set(profileFailureAssignments(classification.failure, nowIso, streak))
          .where(ownedProfile())
      );
    } else if (attempt.failure) {
      // The entry still fails, but the run completed new valid cases: the streak restarts
      // and the row keeps its failure reason with a fresh one-hour retry window.
      updates.push(
        orm
          .update(benchmarkProfiles)
          .set({
            ...profileFailureResetAssignments,
            ...profileFailureAssignments(attempt.failure, nowIso, 0),
            ...(attempt.gatewayMisconfigured ? { failure_class: 'server_misconfigured' } : {}),
          })
          .where(ownedProfile())
      );
    }
    settled.push({
      entry: attempt.entry,
      outcome: classification.kind,
      freshValid,
      copiedValid,
      permanent: false,
    });
  }

  const statements = [...inserts, ...updates];
  // All inserts precede all streak UPDATEs, so every aggregate sees its run's attempt.
  // Chunked because one run can hold far more entries than D1 accepts in one batch.
  for (let index = 0; index < statements.length; index += 40) {
    await orm.batch(
      statements.slice(index, index + 40) as [BatchItem<'sqlite'>, ...BatchItem<'sqlite'>[]]
    );
  }

  if (settled.some(item => item.outcome === 'failed')) {
    const permanent = await orm
      .select({ model: benchmarkProfiles.model, variant: benchmarkProfiles.variant })
      .from(benchmarkProfiles)
      .where(
        and(eq(benchmarkProfiles.run_id, input.runId), eq(benchmarkProfiles.status, 'unavailable'))
      );
    const permanentKeys = new Set(permanent.map(row => JSON.stringify([row.model, row.variant])));
    for (const item of settled) {
      item.permanent = permanentKeys.has(
        JSON.stringify([item.entry.model, variantToStorage(item.entry.variant)])
      );
    }
  }
  return settled;
}
