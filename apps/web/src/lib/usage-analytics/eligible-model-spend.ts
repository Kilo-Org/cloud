import 'server-only';

import { sql } from 'drizzle-orm';
import { readDb } from '@kilocode/web-shared/lib/drizzle';
import {
  loadDailyDays,
  planRollupSegments,
  usageSourceSql,
  type HourWindow,
} from '@/lib/usage-analytics/query';
import { timedUsageQuery } from '@/lib/usage-query';
import type { PaidEligibility } from '@/lib/usage-analytics/paid-eligibility-snapshot';

const HOUR_MS = 60 * 60 * 1000;
const VERCEL_PROVIDER = 'vercel';

/** Billed microdollars per model; a missing model has none. */
export type ModelSpend = ReadonlyMap<string, bigint>;

/**
 * Kilo-wide billed microdollars (`cost_microdollars`) per eligible model over a whole-hour window.
 * Every hour of the window must be built into `usage_hourly`; otherwise the read is unavailable
 * (null) rather than a partial total. A failed or timed-out read rejects.
 *
 * The read has no user or organization scope: it sums personal, organization and accountless
 * usage alike, with what the rollups leave out (sales demo and unmapped organizations). A row is
 * credited by its exact served model: a Vercel row through the observation's provider-scoped
 * served id first, any other row only when its model is itself eligible. Free and stealth models
 * are not eligible, so their usage is never credited.
 */
export async function readEligibleModelSpend(
  window: HourWindow,
  eligibility: PaidEligibility
): Promise<ModelSpend | null> {
  const hours = (Date.parse(window.end) - Date.parse(window.start)) / HOUR_MS;
  const served = [...new Set([...eligibility.models, ...eligibility.vercelServedIds.keys()])];

  // Coverage, the daily days and the rows are read in one snapshot, so a rebuild in between
  // cannot make a covered window sum a different generation of its hours.
  const rows = await timedUsageQuery(
    {
      db: readDb,
      route: 'savings-baseline',
      queryLabel: 'eligible-model-spend',
      scope: 'admin',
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
      if (coverage.rows[0]?.hours !== hours) return null;
      if (served.length === 0) return [];
      const segments = planRollupSegments(window, await loadDailyDays(tx, window));
      const source = usageSourceSql({ rollup: segments, live: null }, () => [
        sql`u.model_id = ANY(ARRAY(SELECT usage_model_id FROM usage_model WHERE usage_model = ANY(${sql.param(served)}::text[])))`,
      ]);
      const result = await tx.execute<{ model: string; provider: string | null; spend: string }>(
        sql`
          SELECT m.usage_model AS model, p.usage_provider AS provider,
            SUM(u.cost_microdollars)::text AS spend
          FROM ${source.from}
          JOIN usage_model m ON m.usage_model_id = u.model_id
          LEFT JOIN usage_provider p ON p.usage_provider_id = u.provider_id
          GROUP BY 1, 2
        `
      );
      return result.rows;
    }
  );
  if (rows === null) return null;

  const totals = new Map<string, bigint>();
  for (const row of rows) {
    const model =
      (row.provider === VERCEL_PROVIDER ? eligibility.vercelServedIds.get(row.model) : undefined) ??
      (eligibility.models.has(row.model) ? row.model : undefined);
    if (model === undefined) continue;
    totals.set(model, (totals.get(model) ?? BigInt(0)) + BigInt(row.spend));
  }
  return totals;
}
