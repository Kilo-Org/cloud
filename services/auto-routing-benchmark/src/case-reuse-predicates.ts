/**
 * Shared SQL predicates for reusable case evidence, kept standalone (no imports) so db.ts,
 * paid-benchmark-plan.ts and paid-case-store.ts all read and write against one definition.
 *
 * The reusable pending-output predicate here is deliberately distinct from settled-run
 * recovery in settled-pending-recovery.ts: this one decides whether a durable output can
 * be adopted as a paid measurement, so it requires a clean, successful result; recovery
 * also accepts a catalog-load failure.
 */

/** Decider run slots that may contribute reusable evidence (running only for adoption). */
export function deciderRunScopeSql(input: {
  runAlias?: string;
  routerSql?: string;
  engineIdentitySql: string;
  includeRunning?: boolean;
}): string {
  const run = input.runAlias ?? 'run';
  const statuses = input.includeRunning
    ? `'completed', 'failed', 'running'`
    : `'completed', 'failed'`;
  const router = input.routerSql === undefined ? '' : ` AND ${run}.router = ${input.routerSql}`;
  return `${run}.kind = 'decider' AND ${run}.status IN (${statuses})${router}
      AND ${run}.engine_identity = ${input.engineIdentitySql}`;
}

/** A profile invalidation fences every run of that exact router/engine/repetitions/model/variant. */
export function profileInvalidationFenceSql(input: {
  runAlias?: string;
  profileAlias?: string;
  routerSql: string;
  engineIdentitySql: string;
  sourceModelSql: string;
  sourceVariantSql: string;
}): string {
  const run = input.runAlias ?? 'run';
  const profile = input.profileAlias ?? 'profile';
  return `NOT EXISTS (
        SELECT 1 FROM benchmark_profiles AS ${profile}
        WHERE ${profile}.router = ${input.routerSql}
          AND ${profile}.engine_identity = ${input.engineIdentitySql}
          AND ${profile}.repetitions = ${run}.repetitions
          AND ${profile}.model = ${input.sourceModelSql}
          AND ${profile}.variant = ${input.sourceVariantSql}
          AND ${profile}.invalidated_at IS NOT NULL
          AND ${run}.started_at < ${profile}.invalidated_at
      )`;
}

/**
 * Statement-scope CTE materializing the case minimum-revision map once. Every statement that
 * uses {@link minimumPromptRevisionFloorSql} must prepend this to its WITH clause and bind the
 * JSON revision map at this placeholder.
 */
export function minimumPromptRevisionsCteSql(): string {
  return `minimum_prompt_revisions AS MATERIALIZED (
    SELECT key, value FROM json_each(?)
  )`;
}

/** A case result below its case's minimum prompt revision may never be reused. */
export function minimumPromptRevisionFloorSql(input: {
  sourceCaseIdSql: string;
  sourcePromptRevisionSql: string;
  minimumAlias?: string;
}): string {
  const minimum = input.minimumAlias ?? 'minimum';
  return `NOT EXISTS (SELECT 1 FROM minimum_prompt_revisions AS ${minimum}
        WHERE ${minimum}.key = ${input.sourceCaseIdSql}
          AND ${input.sourcePromptRevisionSql} < ${minimum}.value)`;
}

/** A graded result is reusable only when it exited cleanly and did not time out. */
export function usableGradedResultSql(alias: string): string {
  return `${alias}.error IS NULL AND ${alias}.timed_out = 0 AND ${alias}.exit_code = 0`;
}

/** TypeScript companion to {@link usableGradedResultSql}; both must stay in parity. */
export function isUsableGradedResult(row: {
  error: string | null;
  timed_out: number;
  exit_code: number | null;
}): boolean {
  return row.error === null && row.timed_out === 0 && row.exit_code === 0;
}

/** A durable pending output is reusable only when it holds a clean, successful result. */
export function reusablePendingOutputPayloadSql(alias: string): string {
  return `CASE WHEN json_valid(${alias}.payload) THEN
        json_extract(${alias}.payload, '$.result.exitCode', '$.result.timedOut',
          '$.result.unavailableModelId') IN ('[0,false,null]', '[-0,false,null]')
      ELSE 0 END`;
}

/** A pending output already has a graded case result for the same slot. */
export function pendingOutputUngradedSql(pendingAlias: string, gradedAlias = 'graded'): string {
  return `NOT EXISTS (
        SELECT 1 FROM case_results AS ${gradedAlias}
        WHERE ${gradedAlias}.run_id = ${pendingAlias}.run_id
          AND ${gradedAlias}.model = ${pendingAlias}.model
          AND ${gradedAlias}.variant = ${pendingAlias}.variant
          AND ${gradedAlias}.case_id = ${pendingAlias}.case_id
          AND ${gradedAlias}.rep = ${pendingAlias}.rep
      )`;
}
