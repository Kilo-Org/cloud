import 'server-only';

import { sql } from 'drizzle-orm';
import { isVirtualAutoModelId } from '@kilocode/auto-routing-contracts';
import { readDb } from '@kilocode/web-shared/lib/drizzle';
import {
  loadDailyDays,
  planRollupSegments,
  USAGE_DIMENSIONS,
  usageSourceSql,
  type HourWindow,
} from '@/lib/usage-analytics/query';
import { ROUTING_CLASSIFIER_MODEL } from '@/lib/usage-analytics/auto-routing-usage-cohort';
import { timedUsageQuery } from '@/lib/usage-query';

const HOUR_MS = 60 * 60 * 1000;
// The 10-second report budget, rather than the 20 seconds the admin scope allows by default.
const TIMEOUT_MS = 10_000;
// The gateway records a private custom model's usage under this provider; a public one is
// recorded as `custom-public` and a partner as `partner`.
const PRIVATE_CUSTOM_PROVIDER = 'custom';
// Auto routing bills its own charges under `auto-routing/*` IDs: classifier charges
// (`ROUTING_CLASSIFIER_MODEL`) and benchmark grader charges (`auto-routing/grader`), so the prefix
// covers both rather than the classifier constant alone.
const AUTO_ROUTING_PREFIX = 'auto-routing/';

/** Billed microdollars per model; a missing model has none. */
export type ModelSpend = ReadonlyMap<string, bigint>;

/** Whether billed spend attributed to `model` can rank. */
function isRankable(model: string): boolean {
  return !(
    model.startsWith(AUTO_ROUTING_PREFIX) ||
    isVirtualAutoModelId(model) ||
    model.toLowerCase().endsWith(':batch')
  );
}

/**
 * Kilo-wide billed microdollars (`cost_microdollars`) per model over a whole-hour window, from the
 * usage rollups. Every hour of the window must be built into `usage_hourly`, otherwise the read
 * returns `coverage` rather than a partial total. A failed read, or one over the 10-second report
 * budget, rejects.
 *
 * The read has no user or organization scope: it sums personal, organization and accountless
 * usage alike, with what the rollups leave out (sales demo and unmapped organizations). A row is
 * attributed like the Usage model dimension (`USAGE_DIMENSIONS.model`): the requested model, or
 * the served one for routed models. Free rows (`is_free`), rows recorded under the private `custom`
 * provider and rows served by the auto routing classifier never count; a row without a provider
 * does. Spend attributed to auto routing classifier or grader charges, to a virtual `kilo-auto/*`
 * model or to a `:batch` model is left out. It reads only the usage rollups, so a billed model
 * under a normal id ranks even without model stats.
 */
export async function readEligibleModelSpend(window: HourWindow): Promise<ModelSpend | 'coverage'> {
  const hours = (Date.parse(window.end) - Date.parse(window.start)) / HOUR_MS;

  // Coverage, the daily days and the rows are read in one snapshot, so a rebuild in between
  // cannot make a covered window sum a different generation of its hours.
  const read = await timedUsageQuery(
    {
      db: readDb,
      route: 'savings-baseline',
      queryLabel: 'eligible-model-spend',
      scope: 'admin',
      timeoutMs: TIMEOUT_MS,
      period: `${window.start}/${window.end}`,
      omitErrorMessage: true,
      snapshot: true,
    },
    async tx => {
      const coverage = await tx.execute<{ hours: number }>(sql`
        SELECT count(*)::int AS hours
        FROM usage_hourly_hours
        WHERE hour >= ${window.start}::timestamptz AND hour < ${window.end}::timestamptz
      `);
      if (coverage.rows[0]?.hours !== hours) return 'coverage' as const;
      const segments = planRollupSegments(window, await loadDailyDays(tx, window));
      const source = usageSourceSql({ rollup: segments, live: null }, () => [
        sql`NOT u.is_free`,
        // A classifier charge never counts, whichever model it is attributed to. NOT EXISTS keeps
        // rows without a served model when the classifier has no usage_model row.
        sql`NOT EXISTS (
          SELECT 1 FROM usage_model c
          WHERE c.usage_model = ${ROUTING_CLASSIFIER_MODEL} AND c.usage_model_id = u.model_id
        )`,
      ]);
      // Spend is grouped by model id first, so the model lookup only touches grouped rows.
      const result = await tx.execute<{ model: string; spend: string }>(sql`
        WITH agg AS (
          SELECT ${USAGE_DIMENSIONS.model.idSql('rollup')} AS model_id,
            SUM(u.cost_microdollars) AS spend
          FROM ${source.from}
          LEFT JOIN usage_provider p ON p.usage_provider_id = u.provider_id
          WHERE p.usage_provider IS DISTINCT FROM ${PRIVATE_CUSTOM_PROVIDER}
          GROUP BY 1
        )
        SELECT m.usage_model AS model, agg.spend::text AS spend
        FROM agg
        JOIN usage_model m ON m.usage_model_id = agg.model_id
      `);
      return result.rows;
    }
  );
  if (typeof read === 'string') return read;

  const totals = new Map<string, bigint>();
  for (const row of read) {
    if (isRankable(row.model)) totals.set(row.model, BigInt(row.spend));
  }
  return totals;
}
