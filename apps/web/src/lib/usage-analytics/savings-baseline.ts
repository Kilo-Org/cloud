import {
  TAXONOMY_ROUTE_KEYS,
  type AutoRouter,
  type TaxonomyRouteKey,
} from '@kilocode/auto-routing-contracts';
import {
  getSavingsBenchmark,
  type SavingsBenchmarkCandidate,
} from '@kilocode/web-shared/lib/ai-gateway/auto-routing-savings-benchmark';
import { readEligibleModelSpend } from './eligible-model-spend';
import {
  baselineWindow,
  matchBaselineBenchmark,
  selectBaselineWinner,
  type SavingsBaselineErrorCode,
} from './savings-baseline-policy';

const FAILURE_MESSAGES: Record<SavingsBaselineErrorCode, string> = {
  spend: 'Savings baseline spend read failed',
  coverage: 'Savings baseline window not fully built',
};

/**
 * A baseline read that failed. `code` is the only reason: no upstream or database message, status
 * text or payload is carried. `spend` means the spend read failed and `coverage` that an hour of
 * the window is not built yet.
 */
export class SavingsBaselineError extends Error {
  constructor(readonly code: SavingsBaselineErrorCode) {
    super(FAILURE_MESSAGES[code]);
    this.name = 'SavingsBaselineError';
  }
}

async function readBaselineModel(window: ReturnType<typeof baselineWindow>) {
  let spend: Awaited<ReturnType<typeof readEligibleModelSpend>>;
  try {
    spend = await readEligibleModelSpend(window);
  } catch {
    throw new SavingsBaselineError('spend');
  }
  if (typeof spend === 'string') throw new SavingsBaselineError(spend);
  return selectBaselineWinner(spend);
}

// The rank does not depend on the router, so concurrent reads of one window share it.
const inFlightRanks = new Map<string, Promise<string | null>>();

function rankBaselineModel(reportEnd: Date): Promise<string | null> {
  const window = baselineWindow(reportEnd);
  let inFlight = inFlightRanks.get(window.end);
  if (!inFlight) {
    inFlight = readBaselineModel(window).finally(() => inFlightRanks.delete(window.end));
    inFlightRanks.set(window.end, inFlight);
  }
  return inFlight;
}

export type SavingsBaseline = {
  model: string;
  router: AutoRouter;
  benchmarkVersion: string;
  /** The published snapshot's accuracy bar, read from the same snapshot as `subtasks`. */
  minAccuracy: number;
  /** The baseline model's default pair per subtask; null when that pair was not measured. */
  subtasks: Record<TaxonomyRouteKey, SavingsBenchmarkCandidate | null>;
};

/**
 * The report baseline: the non-private model with the highest Kilo-wide billed spend over the
 * previous 30 complete UTC days in the usage rollups, matched against one published benchmark
 * snapshot, with that snapshot's version and `minAccuracy` bar. Spend is attributed like the Usage
 * model dimension and leaves out free rows, private custom usage, auto routing charges, virtual
 * `kilo-auto/*` and `:batch` models (see `readEligibleModelSpend`). It reads only the usage
 * rollups, so a billed model under a normal id ranks even without model stats; it is returned only
 * when the published benchmark has a default pair for it in at least one subtask. The model is
 * ranked before the benchmark is read and is never replaced by a lower-ranked model with benchmark
 * coverage. Concurrent calls for the same window share one rank.
 *
 * Returns null only when there is no baseline: no published benchmark, a first-place tie or no
 * positive eligible spend, or a ranked model without a default-pair match in any subtask of the
 * snapshot.
 *
 * Rejects when a read fails: a savings benchmark outage, timeout or invalid response rejects with
 * the benchmark read's original error, which may carry upstream detail, so callers must log it
 * server-side and never show it to users. A failed spend read or a window with an unbuilt hour
 * rejects with a payload-free `SavingsBaselineError` (`spend` or `coverage`). An invalid
 * `reportEnd` rejects with a `RangeError`. Results are not stable between reads of the same
 * window. Callers should cache results, including a short-lived cached failure, and cap retries.
 */
export async function getSavingsBaseline(options: {
  reportEnd: Date;
  router: AutoRouter;
}): Promise<SavingsBaseline | null> {
  const model = await rankBaselineModel(options.reportEnd);
  if (!model) return null;
  const benchmark = await getSavingsBenchmark(options.router);
  if (!benchmark) return null;
  const subtasks = Object.fromEntries(
    TAXONOMY_ROUTE_KEYS.map(route => [
      route,
      matchBaselineBenchmark(model, benchmark.subtasks[route]),
    ])
  ) as SavingsBaseline['subtasks'];
  if (Object.values(subtasks).every(match => match === null)) return null;
  return {
    model,
    router: benchmark.router,
    benchmarkVersion: benchmark.version,
    minAccuracy: benchmark.minAccuracy,
    subtasks,
  };
}
