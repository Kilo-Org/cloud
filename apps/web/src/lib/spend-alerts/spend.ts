import 'server-only';

import { sql, type SQL } from 'drizzle-orm';
import type { DrizzleConnection } from '@kilocode/web-shared/lib/drizzle';
import { logExceptInTest, warnExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import { getPostgresErrorCode } from '@/lib/db-errors';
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
  compute_rows: string;
  live_rows: string;
  hourly_rows: string;
  current_hour: string;
  baseline_buckets: string;
  baseline: number | null;
  window_24: string;
  window_168: string;
  window_720: string;
};

// Keep personal and organization predicates separate so each branch can use
// its payer/time index. A user's organization charges never count as personal.
function payerQueryParts(kind: 'personal' | 'organization', ids: string[]) {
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

  return { payers, hourlyPayer, rawPayer, computeKey, computePayer };
}

// Keep personal and organization predicates separate so each branch can use
// its payer/time index. A user's organization charges never count as personal.
function payerSpend(kind: 'personal' | 'organization', ids: string[], start: Date, now: Date): SQL {
  const { payers, hourlyPayer, rawPayer, computeKey, computePayer } = payerQueryParts(kind, ids);

  return sql`
    SELECT p.scope_key, charges.hour, charges.cost, charges.hourly_rows, charges.live_rows, 0 AS compute_rows
    FROM (${payers}) p
    CROSS JOIN LATERAL (
      SELECT rolled.hour, rolled.cost, rolled.hourly_rows, 0 AS live_rows FROM (
        SELECT h.hour, sum(h.cost_microdollars) AS cost, count(*) AS hourly_rows
        FROM usage_hourly h
        WHERE ${hourlyPayer} AND h.hour >= ${start} AND h.hour < ${now}
        GROUP BY h.hour
      ) rolled JOIN built USING (hour)
      UNION ALL
      SELECT raw.hour, raw.cost, 0, raw.live_rows
      FROM (
        SELECT greatest(lo, ${start}) AS lo, hi FROM gaps
        WHERE p.numeric_id IS NOT NULL AND (hi IS NULL OR hi > ${start})
        UNION ALL
        -- Demo usage is replaced on reset and never included in usage_hourly.
        SELECT ${start}::timestamptz, NULL::timestamptz WHERE p.numeric_id IS NULL
      ) live
      CROSS JOIN LATERAL (
        SELECT date_trunc('hour', mu.created_at, 'UTC') AS hour, sum(mu.cost) AS cost, count(*) AS live_rows
        FROM microdollar_usage mu
        WHERE ${rawPayer} AND mu.created_at >= live.lo
          AND mu.created_at < coalesce(live.hi, 'infinity'::timestamptz)
          AND mu.created_at <= ${now}
        GROUP BY 1
      ) raw
    ) charges
    UNION ALL
    SELECT ${computeKey}, date_trunc('hour', c.created_at, 'UTC'), sum(c.amount_microdollars), 0, 0, count(*)
    FROM compute_usage_charge c
    WHERE ${computePayer} AND c.created_at >= ${start} AND c.created_at <= ${now}
    GROUP BY 1, 2`;
}

type PartialWindow = { hours: number; since: Date; upper: Date };

// The oldest bucket of a rolling window is only partially inside the window:
// charges in (since, first full hour) do not map to a full hour bucket, so sum
// them directly from both raw ledgers.
function payerPartialSpend(
  kind: 'personal' | 'organization',
  ids: string[],
  windows: PartialWindow[],
  now: Date
): SQL {
  const { payers, rawPayer, computeKey, computePayer } = payerQueryParts(kind, ids);
  const branches = windows.flatMap(({ hours, since, upper }) => [
    sql`SELECT p.scope_key, ${hours}::int AS window_hours, sum(raw.cost) AS cost
        FROM (${payers}) p
        CROSS JOIN LATERAL (
          SELECT mu.cost
          FROM microdollar_usage mu
          WHERE ${rawPayer} AND mu.created_at > ${since} AND mu.created_at < ${upper}
            AND mu.created_at <= ${now}
        ) raw
        GROUP BY p.scope_key`,
    sql`SELECT ${computeKey} AS scope_key, ${hours}::int AS window_hours,
          sum(c.amount_microdollars) AS cost
        FROM compute_usage_charge c
        WHERE ${computePayer} AND c.created_at > ${since} AND c.created_at < ${upper}
          AND c.created_at <= ${now}
        GROUP BY 1`,
  ]);
  return sql.join(branches, sql` UNION ALL `);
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
  {
    includeMonthly = false,
    source = 'sweep',
    monthlyScopeKeys = [],
  }: {
    includeMonthly?: boolean;
    source?: 'sweep' | 'settings';
    monthlyScopeKeys?: string[];
  } = {}
): Promise<Map<string, SpendTotals>> {
  const monthly = new Set(includeMonthly ? [...scopeKeys, ...monthlyScopeKeys] : monthlyScopeKeys);
  const standard = new Set(scopeKeys.filter(key => !monthly.has(key)));
  const users: string[] = [];
  const orgs: string[] = [];
  const monthlyUsers: string[] = [];
  const monthlyOrgs: string[] = [];
  for (const key of new Set([...standard, ...monthly])) {
    const scope = parseSpendAlertScopeKey(key);
    if (!scope) continue;
    if (scope.type === 'personal') {
      if (monthly.has(key)) monthlyUsers.push(scope.userId);
      else users.push(scope.userId);
    } else {
      if (monthly.has(key)) monthlyOrgs.push(scope.organizationId);
      else orgs.push(scope.organizationId);
    }
  }
  const hour = new Date(Math.floor(now.getTime() / HOUR_MS) * HOUR_MS);
  // Thresholds exclude the lower boundary; the p95 includes it at an exact hour.
  const hasMonthly = monthlyUsers.length > 0 || monthlyOrgs.length > 0;
  const start = new Date(hour.getTime() - (hasMonthly ? 720 - 1 : BASELINE_HOURS) * HOUR_MS);
  const standardStart = new Date(hour.getTime() - BASELINE_HOURS * HOUR_MS);
  const since = (hours: number) => new Date(now.getTime() - hours * HOUR_MS);
  const fullStart = (hours: number) => new Date(hour.getTime() - (hours - 1) * HOUR_MS);
  const partialWindows = (hoursList: number[]): PartialWindow[] =>
    hoursList.map(hours => ({ hours, since: since(hours), upper: fullStart(hours) }));
  const standardPartialWindows = partialWindows([24, 168]);
  const monthlyPartialWindows = partialWindows([24, 168, 720]);
  const sources: SQL[] = [];
  if (users.length) sources.push(payerSpend('personal', users, standardStart, now));
  if (orgs.length) sources.push(payerSpend('organization', orgs, standardStart, now));
  if (monthlyUsers.length) sources.push(payerSpend('personal', monthlyUsers, start, now));
  if (monthlyOrgs.length) sources.push(payerSpend('organization', monthlyOrgs, start, now));
  const partialSources: SQL[] = [];
  if (users.length)
    partialSources.push(payerPartialSpend('personal', users, standardPartialWindows, now));
  if (orgs.length)
    partialSources.push(payerPartialSpend('organization', orgs, standardPartialWindows, now));
  if (monthlyUsers.length)
    partialSources.push(payerPartialSpend('personal', monthlyUsers, monthlyPartialWindows, now));
  if (monthlyOrgs.length)
    partialSources.push(payerPartialSpend('organization', monthlyOrgs, monthlyPartialWindows, now));
  const totals = new Map<string, SpendTotals>();
  if (!sources.length) return totals;

  const statement = sql`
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
      SELECT scope_key, hour, sum(cost) AS cost, sum(hourly_rows) AS hourly_rows,
        sum(live_rows) AS live_rows, sum(compute_rows) AS compute_rows
      FROM (${sql.join(sources, sql` UNION ALL `)}) spend
      GROUP BY scope_key, hour
    ), partial_buckets AS (
      SELECT scope_key, window_hours, sum(cost) AS cost
      FROM (${sql.join(partialSources, sql` UNION ALL `)}) partial
      GROUP BY scope_key, window_hours
    ), partial_totals AS (
      SELECT scope_key,
        coalesce(sum(cost) FILTER (WHERE window_hours = 24), 0) AS partial_24,
        coalesce(sum(cost) FILTER (WHERE window_hours = 168), 0) AS partial_168,
        coalesce(sum(cost) FILTER (WHERE window_hours = 720), 0) AS partial_720
      FROM partial_buckets GROUP BY scope_key
    ), full_totals AS (
      SELECT scope_key,
        sum(hourly_rows) AS hourly_rows, sum(live_rows) AS live_rows, sum(compute_rows) AS compute_rows,
        coalesce(sum(cost) FILTER (WHERE hour = ${hour}), 0) AS current_hour,
        coalesce(sum(cost) FILTER (WHERE hour >= ${fullStart(24)}), 0) AS full_24,
        coalesce(sum(cost) FILTER (WHERE hour >= ${fullStart(168)}), 0) AS full_168,
        coalesce(sum(cost) FILTER (WHERE hour >= ${fullStart(720)}), 0) AS full_720,
        count(*) FILTER (WHERE hour >= ${since(BASELINE_HOURS)} AND hour < ${hour}) AS baseline_buckets,
        percentile_cont(0.95) WITHIN GROUP (ORDER BY cost)
          FILTER (WHERE hour >= ${since(BASELINE_HOURS)} AND hour < ${hour}) AS baseline
      FROM buckets GROUP BY scope_key
    )
    SELECT coalesce(f.scope_key, p.scope_key) AS scope_key,
      coalesce(f.hourly_rows, 0) AS hourly_rows,
      coalesce(f.live_rows, 0) AS live_rows,
      coalesce(f.compute_rows, 0) AS compute_rows,
      coalesce(f.current_hour, 0) AS current_hour,
      coalesce(f.baseline_buckets, 0) AS baseline_buckets,
      f.baseline AS baseline,
      coalesce(f.full_24, 0) + coalesce(p.partial_24, 0) AS window_24,
      coalesce(f.full_168, 0) + coalesce(p.partial_168, 0) AS window_168,
      coalesce(f.full_720, 0) + coalesce(p.partial_720, 0) AS window_720
    FROM full_totals f
    FULL OUTER JOIN partial_totals p ON f.scope_key = p.scope_key
  `;
  const event = {
    type: 'spend_alert_read',
    source,
    asOf: now.toISOString(),
    windowHours: hasMonthly ? 720 : BASELINE_HOURS,
    users: users.length + monthlyUsers.length,
    organizations: orgs.length + monthlyOrgs.length,
  };
  const startedAt = performance.now();
  let rows: SpendRow[];
  try {
    rows = (await db.execute<SpendRow>(statement)).rows;
  } catch (error) {
    warnExceptInTest(
      JSON.stringify({
        ...event,
        outcome: 'failed',
        durationMs: Math.round(performance.now() - startedAt),
        postgresCode: getPostgresErrorCode(error),
      })
    );
    throw error;
  }
  const durationMs = Math.round(performance.now() - startedAt);
  let hourlyRows = 0;
  let liveRows = 0;
  let computeRows = 0;
  let maxComputeRowsPerPayer = 0;
  for (const row of rows) {
    hourlyRows += Number(row.hourly_rows);
    liveRows += Number(row.live_rows);
    const charges = Number(row.compute_rows);
    computeRows += charges;
    maxComputeRowsPerPayer = Math.max(maxComputeRowsPerPayer, charges);
    const windows: Record<number, number> = {
      24: Number(row.window_24),
      168: Number(row.window_168),
    };
    if (monthly.has(row.scope_key)) windows[720] = Number(row.window_720);
    totals.set(row.scope_key, {
      currentHourMicrodollars: Number(row.current_hour),
      baselineHourlyMicrodollars:
        row.baseline === null || Number(row.baseline_buckets) < BASELINE_MIN_BUCKETS
          ? null
          : Math.round(Number(row.baseline)),
      windowMicrodollars: windows,
    });
  }
  // The counters come from the same scans. Duration covers the combined query,
  // not the compute branch alone. Never include scope keys or spend values.
  logExceptInTest(
    JSON.stringify({
      ...event,
      outcome: 'ok',
      durationMs,
      hourlyRows,
      liveRows,
      computeRows,
      maxComputeRowsPerPayer,
    })
  );
  return totals;
}
