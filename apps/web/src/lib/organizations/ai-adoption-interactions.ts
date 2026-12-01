import { sql } from 'drizzle-orm';

import { AUTOCOMPLETE_MODEL } from '@kilocode/web-shared/lib/constants';
import type { DrizzleConnection } from '@kilocode/web-shared/lib/drizzle';
import { isSalesDemoSettings } from '@/lib/organizations/sales-demo-settings';
import { USAGE_HOURLY_START } from '@/lib/usage-hourly-rollup';

const HOUR_MS = 60 * 60 * 1000;
const SETTLED_LAG_MS = 5 * HOUR_MS;
const MAX_RAW_TAIL_MS = 8 * HOUR_MS;

export class AdoptionInteractionsUnavailableError extends Error {
  constructor() {
    super('AI adoption interactions are unavailable for this range');
    this.name = 'AdoptionInteractionsUnavailableError';
  }
}

type InteractionRow = {
  userId: string | null;
  date: string | null;
  requestCount: string | null;
  available: boolean;
};

function parseAlignedHour(value: string): number | null {
  const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:\d{2})$/.exec(
    value
  );
  if (!match || /[1-9]/.test((match[2] ?? '').slice(3))) return null;
  const local = `${match[1]}.${(match[2] ?? '').slice(0, 3).padEnd(3, '0')}Z`;
  const localMs = Date.parse(local);
  if (!Number.isFinite(localMs) || new Date(localMs).toISOString() !== local) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && ms % HOUR_MS === 0 ? ms : null;
}

/** Reads completed hours and a bounded, inclusive raw tail on the supplied connection. */
export async function getAgentInteractionsPerDay(
  organizationId: string,
  startDate: string,
  endDate: string,
  fromDb: DrizzleConnection
): Promise<{ userId: string; date: string; requestCount: number }[]> {
  const startMs = parseAlignedHour(startDate);
  const endMs = parseAlignedHour(endDate);
  if (startMs === null || endMs === null || startMs > endMs) {
    throw new AdoptionInteractionsUnavailableError();
  }

  const settledMs = Math.floor((Date.now() - SETTLED_LAG_MS) / HOUR_MS) * HOUR_MS;
  const seamMs = Math.max(startMs, Math.min(endMs, settledMs));
  if (endMs - seamMs > MAX_RAW_TAIL_MS) {
    throw new AdoptionInteractionsUnavailableError();
  }
  if (startMs < seamMs && startMs < Date.parse(USAGE_HOURLY_START)) {
    throw new AdoptionInteractionsUnavailableError();
  }

  const start = new Date(startMs).toISOString();
  const seam = new Date(seamMs).toISOString();
  const end = new Date(endMs).toISOString();

  const expectedHours = (seamMs - startMs) / HOUR_MS;
  // The checks and data must share one statement snapshot: otherwise a rebuild
  // could replace a checked hour before the reader consumes it.
  // Userless/orphaned dimensions are conservatively unavailable because they
  // cannot be attributed or classified. Demo history may have been excluded.
  const result = await fromDb.execute<InteractionRow>(sql`
    WITH scope AS MATERIALIZED (
      SELECT o.id, o.organization_numeric_id, o.created_at
      FROM organizations o
      WHERE o.id = ${organizationId}
        AND o.organization_numeric_id IS NOT NULL
        AND NOT ${isSalesDemoSettings(sql.raw('o.settings'))}
        AND NOT (o.settings ? 'sales_demo_last_reset_at')
        AND NOT EXISTS (
          SELECT 1 FROM organization_memberships m
          JOIN kilocode_users u ON u.id = m.kilo_user_id
          WHERE m.organization_id = o.id AND u.is_bot = false AND u.user_numeric_id IS NULL
        )
    ), coverage AS MATERIALIZED (
      SELECT count(*) AS hours, min(built_at) AS first_build
      FROM usage_hourly_hours
      WHERE hour >= ${start}::timestamptz AND hour < ${seam}::timestamptz
        AND hour = date_trunc('hour', hour AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'
    ), eligible AS MATERIALIZED (
      SELECT scope.id, scope.organization_numeric_id
      FROM scope CROSS JOIN coverage
      WHERE coverage.hours = ${expectedHours}
        AND (${expectedHours} = 0 OR scope.created_at <= coverage.first_build)
        AND NOT EXISTS (
          SELECT 1 FROM usage_hourly h
          WHERE h.organization_numeric_id = scope.organization_numeric_id
            AND h.hour >= ${start}::timestamptz AND h.hour < ${seam}::timestamptz
            AND (h.user_numeric_id IS NULL OR NOT EXISTS (
              SELECT 1 FROM kilocode_users u WHERE u.user_numeric_id = h.user_numeric_id
            ) OR (h.model_id IS NOT NULL AND NOT EXISTS (
              SELECT 1 FROM usage_model model WHERE model.usage_model_id = h.model_id
            )))
        )
    )
    SELECT NULL::text AS "userId", NULL::text AS date, NULL::text AS "requestCount",
      EXISTS (SELECT 1 FROM eligible) AS available
    UNION ALL
    SELECT u.id, to_char(h.hour AT TIME ZONE 'UTC', 'YYYY-MM-DD'),
      sum(h.request_count)::text, true
    FROM usage_hourly h
    JOIN eligible e ON e.organization_numeric_id = h.organization_numeric_id
    JOIN kilocode_users u ON u.user_numeric_id = h.user_numeric_id
    JOIN usage_model model ON model.usage_model_id = h.model_id
    WHERE h.hour >= ${start}::timestamptz AND h.hour < ${seam}::timestamptz
      AND model.usage_model <> ${AUTOCOMPLETE_MODEL}
      AND u.is_bot = false
      AND EXISTS (
        SELECT 1 FROM organization_memberships m
        WHERE m.organization_id = e.id AND m.kilo_user_id = u.id
      )
    GROUP BY 1, 2
    UNION ALL
    SELECT mu.kilo_user_id AS "userId",
      to_char(mu.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS date,
      count(*)::text AS "requestCount", true
    FROM microdollar_usage mu
    JOIN eligible e ON e.id = mu.organization_id
    WHERE mu.organization_id = ${organizationId}
      AND mu.created_at >= ${seam}::timestamptz AND mu.created_at <= ${end}::timestamptz
      AND mu.model <> ${AUTOCOMPLETE_MODEL}
      AND EXISTS (
        SELECT 1 FROM organization_memberships m
        JOIN kilocode_users u ON u.id = m.kilo_user_id
        WHERE m.organization_id = e.id
          AND m.kilo_user_id = mu.kilo_user_id AND u.is_bot = false
      )
    GROUP BY 1, 2
  `);

  if (result.rows.some(row => !row.available)) {
    throw new AdoptionInteractionsUnavailableError();
  }
  const byUser = new Map<string, Map<string, number>>();
  for (const row of result.rows) {
    if (row.userId === null || row.date === null || row.requestCount === null) continue;
    let byDate = byUser.get(row.userId);
    if (!byDate) {
      byDate = new Map();
      byUser.set(row.userId, byDate);
    }
    byDate.set(row.date, (byDate.get(row.date) ?? 0) + Number(row.requestCount));
  }
  return Array.from(byUser, ([userId, dates]) =>
    Array.from(dates, ([date, requestCount]) => ({ userId, date, requestCount }))
  ).flat();
}
