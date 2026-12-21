import { eq, ne, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';

import { kilocode_users, organizations, usage_model } from '@kilocode/db/schema';
import { AUTOCOMPLETE_MODEL } from '@kilocode/web-shared/lib/constants';
import type { DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import {
  getAgentInteractionsPerDay as getRawAgentInteractionsPerDay,
  isActiveHumanMemberOf,
} from '@kilocode/web-shared/lib/organizations/organization-usage';
import { logExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import { isSalesDemoSettings } from '@/lib/organizations/sales-demo-settings';
import { loadDailyDays, planRollupSegments, usageSourceSql } from '@/lib/usage-analytics/query';

const HOUR_MS = 60 * 60 * 1000;

/**
 * The most recent usage read from `microdollar_usage` instead of the rollups.
 * Hours are built about three hours after they end, so this leaves the build
 * cron a few hours of lag before the chart becomes unavailable.
 */
const MAX_RAW_TAIL_MS = 8 * HOUR_MS;

/** The range has an unbuilt hour too old to read from `microdollar_usage` within the bound. */
export class AdoptionInteractionsUnavailableError extends Error {
  constructor(readonly missingHour: string) {
    super(`AI adoption interactions are unavailable: hour ${missingHour} is not built`);
    this.name = 'AdoptionInteractionsUnavailableError';
  }
}

type InteractionsPerDay = { userId: string; date: string; requestCount: number }[];

/**
 * Agent interactions per UTC day for the organization's active members over
 * `[startDate, endDate]`, both on UTC hour boundaries. Hours up to the first
 * unbuilt one come from the rollups, the rest from `microdollar_usage`, so the
 * reads never overlap. Throws `AdoptionInteractionsUnavailableError` rather than
 * read more than `MAX_RAW_TAIL_MS` of raw usage. The caller must pass a snapshot
 * transaction so daily eligibility and the rollup rows agree.
 *
 * Usage is attributed to an organization and user only after both exist, and
 * `usage_model` rows are never deleted, so for an existing organization and
 * its current members a built hour counts the same usage as
 * `microdollar_usage`, apart from rows that land after the hour is built. The
 * exception is a sales demo organization, whose synthetic usage the rollup
 * leaves out; its daily reset bounds that usage, so it is read raw. Hours built
 * while an organization was a demo stay without its usage if it stops being one.
 */
export async function getAgentInteractionsPerDay(
  organizationId: string,
  startDate: string,
  endDate: string,
  tx: DrizzleTransaction
): Promise<InteractionsPerDay> {
  const startMs = Date.parse(startDate);
  const endMs = Date.parse(endDate);
  if (!(startMs % HOUR_MS === 0 && endMs % HOUR_MS === 0 && startMs <= endMs)) {
    throw new Error('The AI adoption range must be ascending UTC hours');
  }

  const [organization] = await tx
    .select({
      numericId: organizations.organization_numeric_id,
      salesDemo: isSalesDemoSettings(sql`${organizations.settings}`),
    })
    .from(organizations)
    .where(eq(organizations.id, organizationId));
  if (!organization) return [];
  if (organization.salesDemo) {
    return await getRawAgentInteractionsPerDay(organizationId, startDate, endDate, tx);
  }

  const firstUnbuilt = await tx.execute<{ hour_ms: string | null }>(sql`
    SELECT extract(epoch FROM min(series.hour)) * 1000 AS hour_ms
    FROM generate_series(
      ${startDate}::timestamptz,
      ${endDate}::timestamptz - interval '1 hour',
      interval '1 hour'
    ) AS series(hour)
    WHERE NOT EXISTS (SELECT 1 FROM usage_hourly_hours built WHERE built.hour = series.hour)
  `);
  const firstUnbuiltMs = firstUnbuilt.rows[0]?.hour_ms;
  const seamMs = firstUnbuiltMs == null ? endMs : Number(firstUnbuiltMs);
  const seam = new Date(seamMs).toISOString();
  if (seamMs < endMs && seamMs < Date.now() - MAX_RAW_TAIL_MS) {
    throw new AdoptionInteractionsUnavailableError(seam);
  }

  const rollupStartedAt = performance.now();
  const rollup =
    startMs < seamMs
      ? await getRollupAgentInteractionsPerDay(
          organizationId,
          organization.numericId,
          startDate,
          seam,
          tx
        )
      : [];
  const rawStartedAt = performance.now();
  // The end is inclusive, so this also reads usage at exactly the end instant.
  const raw = await getRawAgentInteractionsPerDay(organizationId, seam, endDate, tx);
  logExceptInTest(
    JSON.stringify({
      type: 'ai_adoption_interactions',
      rollupHours: (seamMs - startMs) / HOUR_MS,
      rawTailHours: (endMs - seamMs) / HOUR_MS,
      rollupMs: Math.round(rawStartedAt - rollupStartedAt),
      rawMs: Math.round(performance.now() - rawStartedAt),
    })
  );

  return sumByUserAndDay([...rollup, ...raw]);
}

/** Agent interactions per UTC day from the built hours in `[startDate, endDate)`. */
async function getRollupAgentInteractionsPerDay(
  organizationId: string,
  organizationNumericId: number,
  startDate: string,
  endDate: string,
  tx: DrizzleTransaction
): Promise<InteractionsPerDay> {
  const window = { start: startDate, end: endDate };
  const rollup = planRollupSegments(window, await loadDailyDays(tx, window));
  const { from } = usageSourceSql({ rollup, live: null }, () => [
    sql`u.organization_numeric_id = ${organizationNumericId}`,
  ]);
  // Aliased so the membership subquery's own `kilocode_users` join stays correlated.
  const usageUser = alias(kilocode_users, 'usage_user');
  // The model join excludes a NULL served model, as `model <> autocomplete` does in raw usage.
  const { rows } = await tx.execute<InteractionsPerDay[number]>(sql`
    SELECT ${usageUser.id} AS "userId", DATE(u.hour AT TIME ZONE 'UTC') AS date,
      SUM(u.request_count)::float8 AS "requestCount"
    FROM ${from}
    JOIN ${kilocode_users} AS usage_user ON ${usageUser.user_numeric_id} = u.user_numeric_id
    JOIN ${usage_model} ON ${usage_model.usage_model_id} = u.model_id
    WHERE ${ne(usage_model.usage_model, AUTOCOMPLETE_MODEL)}
      AND ${isActiveHumanMemberOf(organizationId, usageUser.id, tx)}
    GROUP BY 1, 2
  `);
  return rows;
}

function sumByUserAndDay(rows: InteractionsPerDay): InteractionsPerDay {
  const sums = new Map<string, InteractionsPerDay[number]>();
  for (const row of rows) {
    const key = JSON.stringify([row.userId, row.date]);
    const sum = sums.get(key);
    if (sum) sum.requestCount += row.requestCount;
    else sums.set(key, { ...row });
  }
  return [...sums.values()];
}
