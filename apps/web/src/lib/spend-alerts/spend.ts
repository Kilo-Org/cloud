import 'server-only';

import { sql, type SQL } from 'drizzle-orm';
import type { DrizzleConnection } from '@kilocode/web-shared/lib/drizzle';
import { isSalesDemoSettings } from '@/lib/organizations/sales-demo-settings';
import { ORGANIZATION_SCOPE_PREFIX, PERSONAL_SCOPE_PREFIX, parseSpendAlertScopeKey } from './scope';

const HOUR_MS = 3_600_000;
const BASELINE_HOURS = 14 * 24;
// Require a full day's worth of populated, completed hours before trusting the p95.
const BASELINE_MIN_BUCKETS = 24;

type SpendTotals = {
  currentHourMicrodollars: number;
  baselineHourlyMicrodollars: number | null;
  windowMicrodollars: Record<number, number>;
};

type SpendRow = {
  scope_key: string;
  current_hour: string;
  baseline_buckets: string;
  baseline: number | null;
  window_24: string;
  window_168: string;
  window_720: string;
};

// Keep personal and organization predicates separate so each branch can use
// its payer/time index. A user's organization charges never count as personal.
function payerSpend(kind: 'personal' | 'organization', ids: string[], start: Date, now: Date): SQL {
  const personal = kind === 'personal';
  const payers = personal
    ? sql`SELECT ${PERSONAL_SCOPE_PREFIX}::text || u.id AS scope_key, u.id, u.user_numeric_id AS numeric_id
          FROM kilocode_users u WHERE u.id = ANY(${sql.param(ids)}::text[])`
    : sql`SELECT ${ORGANIZATION_SCOPE_PREFIX}::text || o.id AS scope_key, o.id,
            CASE WHEN NOT ${isSalesDemoSettings(sql`o.settings`)} THEN o.organization_numeric_id END AS numeric_id
          FROM organizations o WHERE o.id = ANY(${sql.param(ids)}::uuid[])`;
  const hourlyPayer = personal
    ? sql`h.user_numeric_id = p.numeric_id AND h.organization_numeric_id IS NULL`
    : sql`h.organization_numeric_id = p.numeric_id`;
  const rawPayer = personal
    ? sql`mu.kilo_user_id = p.id AND mu.organization_id IS NULL`
    : sql`mu.organization_id = p.id`;
  const computeKey = personal
    ? sql`${PERSONAL_SCOPE_PREFIX}::text || c.user_id`
    : sql`${ORGANIZATION_SCOPE_PREFIX}::text || c.organization_id`;
  const computePayer = personal
    ? sql`c.user_id = ANY(${sql.param(ids)}::text[])`
    : sql`c.organization_id = ANY(${sql.param(ids)}::uuid[])`;

  return sql`
    SELECT p.scope_key, charges.hour, charges.cost
    FROM (${payers}) p
    CROSS JOIN LATERAL (
      SELECT rolled.hour, rolled.cost FROM (
        SELECT h.hour, sum(h.cost_microdollars) AS cost
        FROM usage_hourly h
        WHERE ${hourlyPayer} AND h.hour >= ${start} AND h.hour < ${now}
        GROUP BY h.hour
      ) rolled JOIN built USING (hour)
      UNION ALL
      SELECT raw.hour, raw.cost
      FROM (
        SELECT lo, hi FROM gaps WHERE p.numeric_id IS NOT NULL
        UNION ALL
        -- Demo usage is replaced on reset and never included in usage_hourly.
        SELECT ${start}::timestamptz, NULL::timestamptz WHERE p.numeric_id IS NULL
      ) live
      CROSS JOIN LATERAL (
        SELECT date_trunc('hour', mu.created_at, 'UTC') AS hour, sum(mu.cost) AS cost
        FROM microdollar_usage mu
        WHERE ${rawPayer} AND mu.created_at >= live.lo
          AND mu.created_at < coalesce(live.hi, 'infinity'::timestamptz)
          AND mu.created_at <= ${now}
        GROUP BY 1
      ) raw
    ) charges
    UNION ALL
    SELECT ${computeKey}, date_trunc('hour', c.created_at, 'UTC'), sum(c.amount_microdollars)
    FROM compute_usage_charge c
    WHERE ${computePayer} AND c.created_at >= ${start} AND c.created_at <= ${now}
    GROUP BY 1, 2`;
}

/**
 * One statement sees completion markers, repairs and both ledgers in the same
 * snapshot. Read only the holes between trusted hours live, including the open
 * hour. Collapse adjacent holes into one range even during a rollup outage.
 */
export async function readSpendTotals(
  db: Pick<DrizzleConnection, 'execute'>,
  scopeKeys: string[],
  now: Date,
  { includeMonthly = false }: { includeMonthly?: boolean } = {}
): Promise<Map<string, SpendTotals>> {
  const users: string[] = [];
  const orgs: string[] = [];
  for (const key of new Set(scopeKeys)) {
    const scope = parseSpendAlertScopeKey(key);
    if (scope?.type === 'personal') users.push(scope.userId);
    if (scope?.type === 'organization') orgs.push(scope.organizationId);
  }
  const hour = new Date(Math.floor(now.getTime() / HOUR_MS) * HOUR_MS);
  // Thresholds exclude the lower boundary; the p95 includes it at an exact hour.
  const start = new Date(hour.getTime() - (includeMonthly ? 720 - 1 : BASELINE_HOURS) * HOUR_MS);
  const since = (hours: number) => new Date(now.getTime() - hours * HOUR_MS);
  const sources: SQL[] = [];
  if (users.length) sources.push(payerSpend('personal', users, start, now));
  if (orgs.length) sources.push(payerSpend('organization', orgs, start, now));
  const totals = new Map<string, SpendTotals>();
  if (!sources.length) return totals;

  const { rows } = await db.execute<SpendRow>(sql`
    WITH built AS MATERIALIZED (
      SELECT h.hour FROM usage_hourly_hours h
      WHERE h.hour >= ${start} AND h.hour < ${hour}
        AND NOT EXISTS (SELECT FROM usage_hourly_late_arrivals a WHERE a.hour = h.hour)
    ), gaps AS MATERIALIZED (
      SELECT lo, hi FROM (
        SELECT coalesce(lag(hour) OVER (ORDER BY hour) + interval '1 hour', ${start}) AS lo,
               hour AS hi
        -- NULL sorts last and gives the live tail an open upper bound. With no
        -- completion markers that tail spans the entire requested window.
        FROM (SELECT hour FROM built UNION ALL SELECT NULL::timestamptz) boundaries
      ) ranges WHERE lo < hi OR hi IS NULL
    ), buckets AS (
      SELECT scope_key, hour, sum(cost) AS cost
      FROM (${sql.join(sources, sql` UNION ALL `)}) spend
      GROUP BY scope_key, hour
    )
    SELECT scope_key,
      coalesce(sum(cost) FILTER (WHERE hour = ${hour}), 0) AS current_hour,
      coalesce(sum(cost) FILTER (WHERE hour > ${since(24)}), 0) AS window_24,
      coalesce(sum(cost) FILTER (WHERE hour > ${since(168)}), 0) AS window_168,
      coalesce(sum(cost) FILTER (WHERE hour > ${since(720)}), 0) AS window_720,
      count(*) FILTER (WHERE hour >= ${since(BASELINE_HOURS)} AND hour < ${hour}) AS baseline_buckets,
      percentile_cont(0.95) WITHIN GROUP (ORDER BY cost)
        FILTER (WHERE hour >= ${since(BASELINE_HOURS)} AND hour < ${hour}) AS baseline
    FROM buckets GROUP BY scope_key
  `);
  for (const row of rows) {
    const windows: Record<number, number> = {
      24: Number(row.window_24),
      168: Number(row.window_168),
    };
    if (includeMonthly) windows[720] = Number(row.window_720);
    totals.set(row.scope_key, {
      currentHourMicrodollars: Number(row.current_hour),
      baselineHourlyMicrodollars:
        row.baseline === null || Number(row.baseline_buckets) < BASELINE_MIN_BUCKETS
          ? null
          : Math.round(Number(row.baseline)),
      windowMicrodollars: windows,
    });
  }
  return totals;
}
