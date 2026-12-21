import { and, eq, gte, lt, sql } from 'drizzle-orm';
import type * as z from 'zod';
import { organizations, usage_hourly_hours } from '@kilocode/db/schema';
import type { DrizzleConnection } from '@kilocode/web-shared/lib/drizzle';
import type { UsageStatsSchema } from '@kilocode/web-shared/lib/organizations/organization-types';
import { ORGANIZATION_USAGE_WINDOW_DAYS } from '@kilocode/web-shared/lib/organizations/organization-usage-window';
import {
  loadDailyDays,
  planRollupSegments,
  usageSourceSql,
  type HourWindow,
} from '@/lib/usage-analytics/query';
import { isSalesDemoSettings } from './sales-demo-settings';

const HOUR_MS = 60 * 60 * 1000;
// Keep the cutoff in PostgreSQL, including its sub-millisecond precision.
const cutoff = sql`now() - ${ORGANIZATION_USAGE_WINDOW_DAYS} * interval '1 day'`;

async function completedHourWindows(tx: DrizzleConnection): Promise<HourWindow[]> {
  const hours = await tx
    .select({ hour: usage_hourly_hours.hour })
    .from(usage_hourly_hours)
    .where(
      and(
        gte(usage_hourly_hours.hour, cutoff),
        lt(usage_hourly_hours.hour, sql`date_trunc('hour', now(), 'UTC')`)
      )
    )
    .orderBy(usage_hourly_hours.hour);

  const windows: HourWindow[] = [];
  for (const { hour } of hours) {
    const ms = Date.parse(hour);
    const start = new Date(ms).toISOString();
    const end = new Date(ms + HOUR_MS).toISOString();
    const previous = windows.at(-1);
    if (previous?.end === start) previous.end = end;
    else windows.push({ start, end });
  }
  return windows;
}

function rawSums(organizationId: string, start?: string, end?: string) {
  return sql`
    SELECT sum(mu.cost) AS cost, count(*) AS requests,
      sum(mu.input_tokens) AS input_tokens, sum(mu.output_tokens) AS output_tokens
    FROM microdollar_usage mu
    WHERE mu.organization_id = ${organizationId}::uuid
      AND mu.created_at >= ${start === undefined ? cutoff : sql`${start}::timestamptz`}
      ${end === undefined ? sql`` : sql`AND mu.created_at < ${end}::timestamptz`}
  `;
}

/** Read the summary in one snapshot so completion markers and rollup rows agree. */
export async function readOrganizationUsageSummary(tx: DrizzleConnection, organizationId: string) {
  const [organization] = await tx
    .select({
      numericId: organizations.organization_numeric_id,
      isSalesDemo: isSalesDemoSettings(sql`${organizations.settings}`),
    })
    .from(organizations)
    .where(eq(organizations.id, organizationId));

  // Sales demo rows are omitted from the rollups and can be deleted and reseeded at any time.
  const windows = organization && !organization.isSalesDemo ? await completedHourWindows(tx) : [];
  const parts = [];
  let rawStart: string | undefined;
  for (const window of windows) {
    parts.push(rawSums(organizationId, rawStart, window.start));
    rawStart = window.end;
  }
  // The old summary has no upper bound: in particular, demos seed later hours of today.
  parts.push(rawSums(organizationId, rawStart));

  const first = windows[0];
  const last = windows.at(-1);
  if (organization && first && last) {
    const dailyDays = await loadDailyDays(tx, { start: first.start, end: last.end });
    const rollup = windows.flatMap(window => planRollupSegments(window, dailyDays));
    const { from } = usageSourceSql({ rollup, live: null }, () => [
      sql`u.organization_numeric_id = ${organization.numericId}`,
    ]);
    parts.push(sql`
      SELECT sum(u.cost_microdollars), sum(u.request_count),
        sum(u.input_tokens), sum(u.output_tokens)
      FROM ${from}
    `);
  }

  const { rows } = await tx.execute<z.infer<typeof UsageStatsSchema>>(sql`
    SELECT
      COALESCE(sum(cost)::float8, 0) AS "totalCost",
      COALESCE(sum(requests)::float8, 0) AS "totalRequestCount",
      COALESCE(sum(input_tokens)::float8, 0) AS "totalInputTokens",
      COALESCE(sum(output_tokens)::float8, 0) AS "totalOutputTokens"
    FROM (${sql.join(parts, sql` UNION ALL `)}) totals
  `);
  return rows[0];
}
