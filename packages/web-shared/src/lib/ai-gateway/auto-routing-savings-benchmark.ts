import {
  DEFAULT_AUTO_ROUTER,
  TAXONOMY_ROUTE_KEYS,
  type AutoRouter,
  type TaxonomyRouteKey,
} from '@kilocode/auto-routing-contracts';
import { getBenchmarkRoutingTable } from '@kilocode/web-shared/lib/ai-gateway/auto-routing-benchmark-admin-client';

export type SavingsBenchmarkCandidate = {
  model: string;
  variant: string | null;
  /**
   * Published score in [0, 1] that routing ranks by. For Efficient and Frontier it is pooled:
   * the route's mean case score with partial credit, shrunk toward the pair's router-wide
   * average when the route has few cases. Held routes may still carry older unpooled values.
   */
  accuracy: number;
  /** Average measured USD per benchmark case; not a token-price estimate. */
  avgCostUsd: number;
};

export type SavingsBenchmark = {
  router: AutoRouter;
  version: string;
  publishedAt: string | null;
  minAccuracy: number;
  /** Missing measurements have an empty list, never an invented zero-cost candidate. */
  subtasks: Record<TaxonomyRouteKey, SavingsBenchmarkCandidate[]>;
};

/**
 * Read one published Efficient or Frontier snapshot for a savings report.
 * A missing publication returns null; a failed or invalid read rejects so a report cannot
 * confuse an outage with missing benchmark coverage. Baseline selection belongs to callers.
 */
export async function getSavingsBenchmark(
  router: AutoRouter = DEFAULT_AUTO_ROUTER
): Promise<SavingsBenchmark | null> {
  const result = await getBenchmarkRoutingTable(router, AbortSignal.timeout(3_000));
  if (result.status !== 200 || !('table' in result.body)) {
    throw new Error(`Savings benchmark unavailable for ${router} (status ${result.status})`);
  }
  const { table, publishedAt } = result.body;
  if (table === null) return null;

  const subtasks = Object.fromEntries(
    TAXONOMY_ROUTE_KEYS.map(route => [
      route,
      (table.routes[route] ?? []).map(candidate => ({
        model: candidate.model,
        variant: candidate.variant ?? candidate.reasoningEffort ?? null,
        accuracy: candidate.accuracy,
        avgCostUsd: candidate.avgCostUsd,
      })),
    ])
  ) as SavingsBenchmark['subtasks'];

  return { router, version: table.version, publishedAt, minAccuracy: table.minAccuracy, subtasks };
}
