import {
  buildBenchmarkModelTotals,
  compareBenchmarkModelTotals,
  type BenchmarkModelTotals,
  type BenchmarkRunTotals,
} from '@kilocode/auto-routing-contracts';
import { listRunModelTotals, listRunTotals, type RunModelTotalsRow, type RunTotalsRow } from './db';
import { variantFromStorage } from './reasoning-effort';

/**
 * Cost and case tallies for every run among `runIds`, keyed by run id. A run
 * with no graded case is absent; a run whose cases reported no cost carries a
 * null total rather than a made-up zero.
 */
export async function loadRunTotals(
  db: D1Database,
  runIds: readonly string[]
): Promise<Map<string, BenchmarkRunTotals>> {
  return buildRunTotals(await listRunTotals(db, runIds));
}

/** Turn aggregate rows into the per-run totals map the admin list returns. */
export function buildRunTotals(rows: readonly RunTotalsRow[]): Map<string, BenchmarkRunTotals> {
  return new Map(
    rows.map(row => [
      row.runId,
      {
        totalCostUsd: row.totalCostUsd,
        measuredCases: row.measuredCases,
        erroredCases: row.erroredCases,
      },
    ])
  );
}

/** Per-pair accuracy and cost means behind the route rows, for one run. */
export async function loadRunModelTotals(
  db: D1Database,
  runId: string
): Promise<BenchmarkModelTotals[]> {
  return (await listRunModelTotals(db, runId))
    .map(modelTotalsFromRow)
    .toSorted(compareBenchmarkModelTotals);
}

function modelTotalsFromRow(row: RunModelTotalsRow): BenchmarkModelTotals {
  return buildBenchmarkModelTotals({
    model: row.model,
    variant: variantFromStorage(row.variant),
    scoreSum: row.scoreSum,
    cases: row.cases,
    routeHits: row.routeHits,
    routeGraded: row.routeGraded,
    costSum: row.costSum,
    costedCases: row.costedCases,
    errors: row.errors,
    timeouts: row.timeouts,
  });
}
