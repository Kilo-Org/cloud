/**
 * Canonical readiness and run-liveness rules for benchmark profile rows.
 *
 * A profile is serving evidence only when its status is `ready` and it names a non-empty
 * measuring run. Every SQL and TypeScript reader derives its predicate here so readiness,
 * routing, remeasurement, pin publication and reopen behavior cannot disagree.
 */

/** The profile status that can serve evidence. */
export const READY_PROFILE_STATUS = 'ready';

/** The status of a benchmark run that still owns its profile rows. */
export const LIVE_BENCHMARK_RUN_STATUS = 'running';

/** The profile status that permanently blocks its benchmark pair. */
export const UNAVAILABLE_PROFILE_STATUS = 'unavailable';

/** SQL predicate: `alias.run_id` names a measuring run (non-null and non-empty). */
export function measuringRunSql(alias: string): string {
  return `${alias}.run_id IS NOT NULL AND ${alias}.run_id <> ''`;
}

/** SQL predicate: the profile row is serving evidence (`ready` with a measuring run). */
export function readyProfileSql(alias: string): string {
  return `${alias}.status = '${READY_PROFILE_STATUS}' AND ${measuringRunSql(alias)}`;
}

/**
 * SQL predicate: the profile row is a terminal (`unavailable`) verdict for its
 * `(router, engine_identity, model, variant)` pair. Repetitions are deliberately not part of
 * a terminal verdict: one terminal row blocks the pair at every repetition count, so callers
 * must never add a `repetitions` constraint to this predicate.
 */
export function terminalProfileSql(alias: string): string {
  return `${alias}.status = '${UNAVAILABLE_PROFILE_STATUS}'`;
}

/**
 * SQL predicate: a terminal (`unavailable`) profile exists for the named
 * `(router, engine_identity, model, variant)` pair, at any repetition count. Callers use
 * this to keep every row-creation and claim path honoring the pair-wide verdict.
 */
export function terminalPairVerdictSql(input: {
  router: string;
  engineIdentity: string;
  model: string;
  variant: string;
  alias?: string;
}): string {
  const alias = input.alias ?? 'terminal';
  return `EXISTS (
    SELECT 1 FROM benchmark_profiles AS ${alias}
    WHERE ${alias}.router = ${input.router}
      AND ${alias}.engine_identity = ${input.engineIdentity}
      AND ${alias}.model = ${input.model}
      AND ${alias}.variant = ${input.variant}
      AND ${terminalProfileSql(alias)}
  )`;
}

/**
 * SQL predicate: the inverse of {@link readyProfileSql} within `ready` rows — a `ready`
 * row that names no measuring run. Derived from the canonical provenance predicate so a
 * reopen can never disagree with readiness.
 */
export function unrankedReadyProfileSql(alias: string): string {
  return `${alias}.status = 'ready' AND NOT (${measuringRunSql(alias)})`;
}

/** SQL predicate: a benchmark run row that is still live. */
export function liveBenchmarkRunSql(alias: string): string {
  return `${alias}.status = '${LIVE_BENCHMARK_RUN_STATUS}'`;
}

/** Whether a stored `run_id` names a measuring run (non-null and non-empty). */
export function hasMeasuringRun(runId: string | null | undefined): runId is string {
  return typeof runId === 'string' && runId.length > 0;
}

/**
 * Whether a profile row is a live run finalizing its measurement: it is `running`, names a
 * measuring run, and that run is still live. A `running` row whose run already terminated is
 * not finalizing.
 */
export function isFinalizingProfileRow(
  row: { status: string; run_id?: string | null; runId?: string | null },
  liveRunIds: ReadonlySet<string>
): boolean {
  const runId = row.run_id ?? row.runId;
  return row.status === 'running' && hasMeasuringRun(runId) && liveRunIds.has(runId);
}

/**
 * Resolve which of `runIds` name a still live benchmark run. Reads in bounded batches so a
 * wide registry read never exceeds D1's bound-parameter ceiling.
 */
export async function resolveLiveBenchmarkRunIds(
  db: D1Database,
  runIds: readonly (string | null | undefined)[]
): Promise<Set<string>> {
  const unique = [...new Set(runIds.filter(hasMeasuringRun))];
  const live = new Set<string>();
  for (let offset = 0; offset < unique.length; offset += 50) {
    const chunk = unique.slice(offset, offset + 50);
    const rows = await db
      .prepare(
        `SELECT run.id FROM benchmark_runs AS run
        WHERE ${liveBenchmarkRunSql('run')}
          AND run.id IN (SELECT value FROM json_each(?))`
      )
      .bind(JSON.stringify(chunk))
      .all<{ id: string }>();
    for (const row of rows.results) live.add(row.id);
  }
  return live;
}
