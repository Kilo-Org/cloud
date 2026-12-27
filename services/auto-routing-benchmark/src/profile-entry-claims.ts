import { sql, type SQL, type SQLWrapper } from 'drizzle-orm';

type LiveBenchmarkChunkRawScope = {
  router: string;
  model: string;
  variant: string;
  engineIdentity: string;
  repetitions: string;
};

type LiveBenchmarkChunkQueryScope = {
  router: string | SQLWrapper;
  model: string | SQLWrapper;
  variant: string | SQLWrapper;
  engineIdentity: string | SQLWrapper;
  repetitions: number | string | SQLWrapper;
};

/** The canonical status filter for scheduler chunks that still own a pair's next attempt. */
export const LIVE_BENCHMARK_CHUNK_STATUS_SQL = `IN ('queued', 'active')`;

type PredicatePart<T> = { text: string } | { value: T };

/**
 * Canonical live benchmark-chunk predicate parts for a decider pair. Kept as ordered
 * tagged parts so both the Drizzle expression and raw positional SQL render the exact
 * same clause from one definition without confusing SQL text with bound values.
 */
function liveBenchmarkChunkPredicateParts<V>(scope: {
  router: V;
  model: V;
  variant: V;
  engineIdentity: V;
  repetitions: V;
}): Array<PredicatePart<V>> {
  return [
    {
      text: `EXISTS (
    SELECT 1 FROM scheduler_chunks AS live_chunk
    JOIN benchmark_runs AS live_run ON live_run.id = live_chunk.run_id
    WHERE live_run.router = `,
    },
    { value: scope.router },
    {
      text: `
      AND live_run.kind = 'decider'
      AND live_run.engine_identity = `,
    },
    { value: scope.engineIdentity },
    {
      text: `
      AND live_run.repetitions = `,
    },
    { value: scope.repetitions },
    {
      text: `
      AND live_chunk.model = `,
    },
    { value: scope.model },
    {
      text: `
      AND live_chunk.variant = `,
    },
    { value: scope.variant },
    {
      text: `
      AND live_chunk.status ${LIVE_BENCHMARK_CHUNK_STATUS_SQL}
  )`,
    },
  ];
}

/**
 * Raw SQL form of the live benchmark-chunk predicate for positional `db.prepare`
 * statements. Each field is a trusted SQL expression or placeholder (never user data).
 */
export function liveBenchmarkChunksExistSql(scope: LiveBenchmarkChunkRawScope): string {
  return liveBenchmarkChunkPredicateParts(scope)
    .map(part => ('text' in part ? part.text : part.value))
    .join('');
}

export function noLiveBenchmarkChunks(scope: LiveBenchmarkChunkQueryScope): SQL {
  const parts = liveBenchmarkChunkPredicateParts(scope).map(part =>
    'text' in part ? sql.raw(part.text) : sql`${part.value}`
  );
  return sql`NOT ${sql.join(parts, sql``)}`;
}
