import {
  TAXONOMY_ROUTE_KEYS,
  type AutoRouter,
  type TaxonomyRouteKey,
} from '@kilocode/auto-routing-contracts';
import {
  getSavingsBenchmark,
  type SavingsBenchmarkCandidate,
} from '@kilocode/web-shared/lib/ai-gateway/auto-routing-savings-benchmark';
import { readEligibleModelSpend, type ModelSpend } from './eligible-model-spend';
import { readPaidEligibilitySnapshot, type PaidEligibility } from './paid-eligibility-snapshot';
import {
  baselineWindow,
  matchBaselineBenchmark,
  selectBaselineWinner,
} from './savings-baseline-policy';

/**
 * A baseline read that failed. `code` is the only reason: no upstream or database message, status
 * text or payload is carried. `coverage` means an hour of the window is not built yet.
 */
export class SavingsBaselineError extends Error {
  constructor(readonly code: 'catalog' | 'spend' | 'coverage') {
    super(`Savings baseline ${code} read failed`);
    this.name = 'SavingsBaselineError';
  }
}

async function readBaselineModel(window: ReturnType<typeof baselineWindow>) {
  let eligibility: PaidEligibility;
  try {
    eligibility = await readPaidEligibilitySnapshot();
  } catch {
    throw new SavingsBaselineError('catalog');
  }
  if (eligibility.models.size === 0) return null;
  let spend: ModelSpend | null;
  try {
    spend = await readEligibleModelSpend(window, eligibility);
  } catch {
    throw new SavingsBaselineError('spend');
  }
  if (spend === null) throw new SavingsBaselineError('coverage');
  return selectBaselineWinner(spend);
}

// The rank does not depend on the router, so concurrent reads of one window share it.
const pendingRanks = new Map<string, Promise<string | null>>();

function rankBaselineModel(reportEnd: Date): Promise<string | null> {
  const window = baselineWindow(reportEnd);
  let pending = pendingRanks.get(window.end);
  if (!pending) {
    pending = readBaselineModel(window).finally(() => pendingRanks.delete(window.end));
    pendingRanks.set(window.end, pending);
  }
  return pending;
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
 * The report baseline: the currently eligible public paid model with the highest Kilo-wide billed
 * spend over the previous 30 complete UTC days, matched against one published benchmark snapshot,
 * with that snapshot's version and `minAccuracy` bar.
 * The model is ranked before the benchmark is read and is never replaced by a lower-ranked model
 * with benchmark coverage. Eligibility follows the stored provider metadata, so it is as fresh as
 * the last provider sync. Results are not stable between reads of the same window, and they do not
 * reconcile with per-model Usage totals. Concurrent calls for the same window share one rank.
 *
 * Returns null only when there is no baseline: no published benchmark, no eligible paid model, a
 * first-place tie or no positive spend, or a ranked model without a default-pair match in any
 * subtask of the snapshot.
 *
 * Rejects when a read fails: a savings benchmark outage, timeout or invalid response rejects with
 * the benchmark read's original error, which may carry upstream detail, so callers must log it
 * server-side and never show it to users. An unavailable or invalid catalog observation, a failed
 * spend read or a window with an unbuilt hour rejects with a payload-free `SavingsBaselineError`
 * (`catalog`, `spend` or `coverage`). A relevant model without a stored endpoints row is an
 * invalid catalog observation; a model that cannot count needs none. An invalid `reportEnd`
 * rejects with a `RangeError`. Callers should cache results, including a short-lived cached
 * failure, and cap retries.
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
