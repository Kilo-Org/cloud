import { type UsageBenchmarkCharges } from '@/lib/hooks/use-usage-analytics';

/** One rendered row: a pool, one of its concrete models, or its folded remainder. */
export type BenchmarkChargeRow = {
  /** Stable row key; the full project id keeps pools that share a slug distinct. */
  key: string;
  kind: 'pool' | 'model' | 'other';
  label: string;
  costMicrodollars: number;
  requestCount: number;
  poolProjectId: string;
};

/**
 * Short enough to disambiguate a duplicate slug without crowding the row title.
 * The id's trailing digits differ across pools, whereas generated ids share a
 * long prefix.
 */
const ROUTER_ID_SUFFIX_LENGTH = 8;

/**
 * Flattens the server's pool tree into rows: each pool, then its listed
 * concrete models, then an "other models" remainder when charges remain.
 *
 * Pool totals are read straight from the server payload rather than re-summed
 * from the model rows, so each pool reconciles with the same project's usage
 * elsewhere in the dashboard. Pools that share a slug carry a short router id
 * suffix so their rows stay visually distinct.
 */
export function benchmarkChargeRows(
  output: UsageBenchmarkCharges | undefined
): BenchmarkChargeRow[] {
  if (output === undefined || output.status === 'empty') {
    return [];
  }
  const slugCounts = new Map<string, number>();
  for (const pool of output.pools) {
    slugCounts.set(pool.poolSlug, (slugCounts.get(pool.poolSlug) ?? 0) + 1);
  }
  return output.pools.flatMap(pool => {
    const duplicateSlug = (slugCounts.get(pool.poolSlug) ?? 0) > 1;
    const label = duplicateSlug
      ? `${pool.poolSlug} (${pool.routerId.slice(-ROUTER_ID_SUFFIX_LENGTH)})`
      : pool.poolSlug;
    const rows: BenchmarkChargeRow[] = [
      {
        key: pool.projectId,
        kind: 'pool',
        label,
        costMicrodollars: pool.costMicrodollars,
        requestCount: pool.requestCount,
        poolProjectId: pool.projectId,
      },
    ];
    for (const model of pool.models) {
      rows.push({
        key: `${pool.projectId}:${model.model}`,
        kind: 'model',
        label: model.model,
        costMicrodollars: model.costMicrodollars,
        requestCount: model.requestCount,
        poolProjectId: pool.projectId,
      });
    }
    if (pool.otherModelsCostMicrodollars !== 0 || pool.otherModelsRequestCount !== 0) {
      rows.push({
        key: `${pool.projectId}:other`,
        kind: 'other',
        label: '',
        costMicrodollars: pool.otherModelsCostMicrodollars,
        requestCount: pool.otherModelsRequestCount,
        poolProjectId: pool.projectId,
      });
    }
    return rows;
  });
}

/**
 * Mirrors the web usage dashboard's visibility rule: the section appears only
 * for a successful non-empty read or a failed one, staying hidden for an empty
 * period without errors.
 */
export function shouldShowBenchmarkCharges(
  output: UsageBenchmarkCharges | undefined,
  error: unknown
): boolean {
  return output?.status === 'ok' || (error !== null && error !== undefined);
}
