import type {
  AutoRouter,
  BenchmarkPair,
  RefreshBenchmarkProfilesResponse,
} from '@kilocode/auto-routing-contracts';
import type { z } from 'zod';
import { isExactModelUnavailableResult } from './cli-runner';
import { benchmarkPairUnavailability, type BenchmarkModelCatalogSchema } from './platform-models';
import { profileAdmissionResetBatchStatement } from './profile-failure-history';
import { variantFromStorage, variantToStorage } from './reasoning-effort';

type RefreshInput = {
  router: AutoRouter;
  engineIdentity: string;
  repetitions: number;
  entries: readonly BenchmarkPair[];
  mode: 'refresh' | 'repair_unavailable' | 'readmit';
};

type RefreshSelectionEntry = {
  model: string;
  variant: string;
  available: boolean;
  failureClass: string | null;
  failureReason: string | null;
  repairRunId: string | null;
};

type RefreshedRow = {
  model: string;
  variant: string;
  status: 'pending' | 'failed' | 'unavailable';
};

type RecordedLookupResult = {
  run_id: string;
  model: string;
  variant: string;
  error: string;
  output_prefix: string | null;
  cost_usd: number | null;
  timed_out: number;
};

export class ProfileRefreshConflictError extends Error {
  constructor() {
    super('Selected profiles are running. Wait for them to finish before refreshing.');
    this.name = 'ProfileRefreshConflictError';
  }
}

export async function refreshCurrentProfiles(
  db: D1Database,
  input: RefreshInput,
  catalog: z.infer<typeof BenchmarkModelCatalogSchema>,
  nowIso = new Date().toISOString()
): Promise<RefreshBenchmarkProfilesResponse> {
  if (input.entries.length === 0) {
    return { refreshed: [], unavailable: [], skipped: [], refusals: [] };
  }
  const checked = input.entries.map(entry => ({
    entry,
    failure: benchmarkPairUnavailability(catalog, entry),
  }));
  const failureByPair = new Map(
    checked.map(({ entry, failure }) => [
      JSON.stringify([entry.model, variantToStorage(entry.variant)]),
      failure,
    ])
  );
  const deduped = new Map<string, RefreshSelectionEntry>();
  for (const { entry, failure } of checked) {
    const model = entry.model;
    const variant = variantToStorage(entry.variant);
    const key = JSON.stringify([model, variant]);
    if (deduped.has(key)) continue;
    deduped.set(key, {
      model,
      variant,
      available: failure === null,
      failureClass: failure?.failureClass ?? null,
      failureReason: failure?.reason ?? null,
      repairRunId: null,
    });
  }
  let entries = [...deduped.values()];
  let selectionJson = JSON.stringify(entries);
  let bindings = [input.router, input.engineIdentity, input.repetitions, selectionJson] as const;
  const runningConflictSql = `EXISTS (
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
  )`;
  const runningSql = `SELECT 1 WHERE ${runningConflictSql}`;
  if (input.mode === 'repair_unavailable') {
    const repairRows = (
      await db
        .prepare(`SELECT DISTINCT result.run_id, result.model, result.variant, result.error,
          result.output_prefix, result.cost_usd, result.timed_out
        FROM benchmark_profiles AS profile
        JOIN json_each(?4) AS requested
          ON profile.model = json_extract(requested.value, '$.model')
          AND profile.variant = json_extract(requested.value, '$.variant')
        JOIN case_results AS result
          ON result.run_id = profile.run_id AND result.model = profile.model
          AND result.variant = profile.variant
        WHERE profile.router = ?1 AND profile.engine_identity = ?2
          AND profile.repetitions = ?3 AND result.error IS NOT NULL`)
        .bind(...bindings)
        .all<RecordedLookupResult>()
    ).results.filter(row =>
      isExactModelUnavailableResult(
        {
          text: row.output_prefix ?? '',
          stderrTail: row.error,
          costUsd: row.cost_usd,
          timedOut: row.timed_out !== 0,
        },
        row.model
      )
    );
    const repairRunIdByPair = new Map<string, string>();
    for (const row of repairRows) {
      repairRunIdByPair.set(JSON.stringify([row.model, row.variant]), row.run_id);
    }
    entries = entries.map(entry => ({
      ...entry,
      repairRunId: repairRunIdByPair.get(JSON.stringify([entry.model, entry.variant])) ?? null,
    }));
    selectionJson = JSON.stringify(entries);
    bindings = [input.router, input.engineIdentity, input.repetitions, selectionJson] as const;
  }
  const requestedSelectionCte = `WITH requested AS MATERIALIZED (
    SELECT json_extract(value, '$.model') AS model,
      json_extract(value, '$.variant') AS variant,
      json_extract(value, '$.available') AS available,
      json_extract(value, '$.failureReason') AS failureReason,
      json_extract(value, '$.failureClass') AS failureClass,
      json_extract(value, '$.repairRunId') AS repairRunId
    FROM json_each(?4)
  )`;
  const selectionWhereSql = `CASE WHEN ?5 = 'readmit'
      THEN +profile.status IN ('failed', 'unavailable')
      ELSE +profile.status != 'running' END
    AND NOT (${runningConflictSql})
    AND (?5 IN ('refresh', 'readmit') OR profile.run_id = requested.repairRunId)`;
  const selectionJoinSql = `FROM requested
    CROSS JOIN benchmark_profiles AS profile
      ON profile.router = ?1
     AND profile.model = requested.model
     AND profile.variant = requested.variant
     AND profile.engine_identity = ?2
     AND profile.repetitions = ?3`;
  const selectionTargetSql = `FROM requested
    WHERE profile.rowid IN (
      SELECT selected.rowid FROM benchmark_profiles AS selected
      WHERE selected.router = ?1
        AND selected.model = requested.model
        AND selected.variant = requested.variant
        AND selected.engine_identity = ?2
        AND selected.repetitions = ?3
    )`;
  const selectionBindings = [
    input.router,
    input.engineIdentity,
    input.repetitions,
    selectionJson,
    input.mode,
  ] as const;
  const readmitted = entries.filter(
    entry => entry.available && (input.mode !== 'repair_unavailable' || entry.repairRunId !== null)
  );
  // A reset marker must commit with the re-admission: the UPDATE's streak read uses the
  // row's pre-update first_failed_at, which this update clears to NULL. It runs FIRST,
  // guarded by the UPDATE's own row selection, so its row is positive proof that THIS
  // batch matched the current row — never a wall-clock stamp a concurrent writer can pass.
  const batchId = crypto.randomUUID();
  const batchStatements: D1PreparedStatement[] = [];
  if (readmitted.length > 0) {
    batchStatements.push(
      profileAdmissionResetBatchStatement(db, {
        router: input.router,
        engineIdentity: input.engineIdentity,
        repetitions: input.repetitions,
        mode: input.mode,
        selectionJson,
        admittedAt: nowIso,
        batchId,
      })
    );
  }
  // A readmit must prove this batch matched the current row before clearing a sibling;
  // a generic refresh keeps its catalog-based clear even with no current repetition row.
  const siblingProofSql =
    input.mode === 'readmit'
      ? `      AND EXISTS (
        SELECT 1 FROM profile_attempt_history AS history
        WHERE history.router = ?1 AND history.model = profile.model
          AND history.variant = profile.variant
          AND history.engine_identity = ?2
          AND history.run_id = 'admit:' || ?5 || ':' || ?7 || ':' ||
            profile.model || ':' || profile.variant
          AND history.outcome = 'reset'
      )`
      : '';
  // The failure streak is scope (router, model, effort, engine) across repetition
  // counts, so a re-admission must clear the pair's PERMANENT verdict at every
  // repetition count of this engine. Otherwise a stale permanent verdict on a row the
  // current config no longer selects returns as a veto if the repetition count changes
  // back. Retryable rows are left alone: their window and history still mean what they
  // said, and nothing uses them as a veto. Only available pairs are cleared (a catalog
  // refusal is not a re-admission), and no invalidation stamp is written, so compatible
  // results stay reusable. The reset row of THIS batch is the proof the current row was
  // matched: a pair another writer moved out of the selection clears no sibling.
  batchStatements.push(
    db
      .prepare(`${requestedSelectionCte} UPDATE benchmark_profiles AS profile SET
      status = 'pending', failure_reason = NULL, failure_class = NULL,
      failure_attempts = 0, model_failure_attempts = 0, first_failed_at = NULL,
      retry_after = NULL, run_id = NULL, completed_at = NULL,
      requested_at = ?5, updated_at = ?5
    FROM requested
    WHERE profile.rowid IN (
      SELECT sibling.rowid FROM benchmark_profiles AS sibling
      WHERE sibling.router = ?1
        AND sibling.model = requested.model
        AND sibling.variant = requested.variant
        AND sibling.engine_identity = ?2
        AND sibling.repetitions <> ?3
    )
      AND +profile.status = 'unavailable'
      AND +requested.available = 1
      AND (?6 IN ('refresh', 'readmit') OR requested.repairRunId IS NOT NULL)
      AND NOT (${runningConflictSql})
      AND NOT EXISTS (
        SELECT 1 FROM scheduler_chunks AS chunk
        WHERE chunk.run_id = profile.run_id
          AND chunk.model = profile.model
          AND chunk.variant = profile.variant
          AND chunk.status IN ('queued', 'active')
      )
${siblingProofSql}`)
      .bind(
        input.router,
        input.engineIdentity,
        input.repetitions,
        selectionJson,
        nowIso,
        input.mode,
        ...(input.mode === 'readmit' ? [batchId] : [])
      )
  );
  // A pair the drain could not run is refused. An already failed row is left exactly as it
  // is, so its failure history and its previous results stay; any other row fails
  // permanently with the drain's reason, before any paid call. Re-admitting a runnable pair
  // clears the failure history, so the retry budgets start over.
  let refusedIndex = -1;
  if (entries.some(entry => !entry.available)) {
    refusedIndex = batchStatements.length;
    batchStatements.push(
      db
        .prepare(`${requestedSelectionCte} SELECT profile.model, profile.variant, profile.status
      ${selectionJoinSql}
      WHERE ${selectionWhereSql}
        AND requested.available = 0
        AND profile.status IN ('failed', 'unavailable')`)
        .bind(...selectionBindings)
    );
  }
  batchStatements.push(
    db
      .prepare(`${requestedSelectionCte} UPDATE benchmark_profiles AS profile SET
      status = CASE WHEN requested.available = 1 THEN 'pending' ELSE 'unavailable' END,
      failure_reason = CASE WHEN requested.available = 1 THEN NULL ELSE requested.failureReason END,
      failure_class = CASE WHEN requested.available = 1 THEN NULL ELSE requested.failureClass END,
      failure_attempts = CASE WHEN requested.available = 1 THEN 0 ELSE 1 END,
      model_failure_attempts = 0,
      first_failed_at = CASE WHEN requested.available = 1 THEN NULL ELSE ?6 END,
      retry_after = NULL,
      run_id = NULL,
      completed_at = CASE WHEN requested.available = 1 THEN NULL ELSE ?6 END,
      requested_at = ?6, updated_at = ?6,
      invalidated_at = CASE WHEN ?5 = 'refresh'
        AND profile.status NOT IN ('failed', 'unavailable') THEN ?6 ELSE profile.invalidated_at END
    ${selectionTargetSql}
      AND ${selectionWhereSql}
      AND (+requested.available = 1
        OR +profile.status NOT IN ('failed', 'unavailable'))
    RETURNING model, variant, status`)
      .bind(...selectionBindings, nowIso)
  );
  const updatedIndex = batchStatements.length - 1;
  // The conflict probe rides in the same batch as the writes, so detection and every guard
  // observe one snapshot: a conflict still refuses the whole batch with no partial changes.
  const conflictIndex = batchStatements.length;
  batchStatements.push(db.prepare(runningSql).bind(...bindings));
  const batchResults = await db.batch(batchStatements);
  if ((batchResults[conflictIndex]?.results?.length ?? 0) > 0) {
    throw new ProfileRefreshConflictError();
  }
  const updatedResult = batchResults[updatedIndex];
  const updated = { results: (updatedResult?.results ?? []) as RefreshedRow[] };
  const refusedRows =
    refusedIndex >= 0 ? ((batchResults[refusedIndex]?.results ?? []) as RefreshedRow[]) : [];
  const result = { results: [...updated.results, ...refusedRows] };
  const changed = new Set(result.results.map(row => JSON.stringify([row.model, row.variant])));
  const refreshed: BenchmarkPair[] = [];
  const unavailable: BenchmarkPair[] = [];
  const refusals: NonNullable<RefreshBenchmarkProfilesResponse['refusals']> = [];
  for (const row of result.results) {
    const pair = { model: row.model, variant: variantFromStorage(row.variant) };
    const failure = failureByPair.get(JSON.stringify([row.model, row.variant]));
    if (!failure) {
      refreshed.push(pair);
      continue;
    }
    unavailable.push(pair);
    refusals.push({ entry: pair, failureClass: failure.failureClass, reason: failure.reason });
  }
  return {
    refreshed,
    unavailable,
    skipped: input.entries.filter(
      entry => !changed.has(JSON.stringify([entry.model, variantToStorage(entry.variant)]))
    ),
    refusals,
  };
}
