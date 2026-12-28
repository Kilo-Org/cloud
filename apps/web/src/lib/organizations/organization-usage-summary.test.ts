import { beforeEach, describe, expect, test } from '@jest/globals';
import { eq, inArray, sql, type SQL } from 'drizzle-orm';
import {
  microdollar_usage,
  microdollar_usage_metadata,
  organizations,
  usage_hourly,
  usage_hourly_hours,
} from '@kilocode/db/schema';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createSessionCallerForUser } from '@/routers/test-utils';
import { insertUsageHourly, recordUsageHours } from '@/tests/helpers/usage-hourly.helper';
import { rebuildUsageDailyDay } from '@/lib/usage-daily-rollup';
import { rebuildUsageHourlyHour } from '@/lib/usage-hourly-rollup';
import {
  provisionUsageDailyPartitions,
  provisionUsageHourlyPartitions,
} from '@/lib/usage-partitions';
import { ROUTING_CLASSIFIER_MODEL } from '@/lib/usage-analytics/auto-routing-usage-cohort';
import { ORGANIZATION_USAGE_WINDOW_DAYS } from '@kilocode/web-shared/lib/organizations/organization-usage-window';
import { readOrganizationUsageSummary } from './organization-usage-summary';
import { demoOrganizationSettings } from './sales-demo-settings';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const dayStart = Math.floor(Date.now() / DAY_MS) * DAY_MS;
const iso = (ms: number) => new Date(ms).toISOString();

function usage(organizationId: string | null, createdAt: string | SQL, cost: number) {
  return {
    organization_id: organizationId,
    // None of these rows belong to a current member or even to a mapped account.
    kilo_user_id: 'anon:usage-summary-test',
    created_at: createdAt,
    cost,
    input_tokens: cost + 5,
    output_tokens: cost + 10,
    cache_write_tokens: 400,
    cache_hit_tokens: 500,
  };
}

describe('organizations.usageStats', () => {
  beforeEach(async () => {
    await cleanupDbForTest();
  });

  test('combines current days, rebuilt hours, an internal gap, and the live edges for just the requested organization', async () => {
    const owner = await insertTestUser();
    const org = await createTestOrganization('Usage summary', owner.id, 0);
    const child = await createTestOrganization('Child', owner.id, 0);
    await db
      .update(organizations)
      .set({ parent_organization_id: org.id })
      .where(eq(organizations.id, child.id));

    const currentDay = dayStart - 3 * DAY_MS;
    const staleDay = dayStart - 2 * DAY_MS;
    const gap = dayStart - DAY_MS;
    // These can be in the prior month, outside the partitions provisioned by Jest.
    expect((await provisionUsageHourlyPartitions(db, new Date(currentDay))).errors).toEqual([]);
    expect((await provisionUsageDailyPartitions(db, new Date(currentDay))).errors).toEqual([]);

    const byokId = crypto.randomUUID();
    const covered = await db
      .insert(microdollar_usage)
      .values([
        {
          ...usage(org.id, iso(currentDay), 100),
          model: ROUTING_CLASSIFIER_MODEL,
          has_error: true,
        },
        { ...usage(org.id, iso(currentDay), 0), id: byokId },
        usage(org.id, iso(staleDay), 20),
        usage(org.id, iso(gap + HOUR_MS), 40),
        usage(child.id, iso(currentDay), 1_000),
        usage(null, iso(currentDay), 2_000),
      ])
      .returning({ id: microdollar_usage.id });
    await db.insert(microdollar_usage_metadata).values({
      id: byokId,
      created_at: iso(currentDay),
      market_cost: 9_999,
      is_user_byok: true,
    });

    for (const day of [currentDay, staleDay]) {
      await recordUsageHours(iso(day), iso(day + DAY_MS));
      await rebuildUsageHourlyHour(iso(day), { db });
      await rebuildUsageDailyDay(iso(day).slice(0, 10), { db });
    }
    await rebuildUsageHourlyHour(iso(gap + HOUR_MS), { db });

    const [rebuilt] = await db
      .insert(microdollar_usage)
      .values(usage(org.id, iso(staleDay), 25))
      .returning({ id: microdollar_usage.id });
    await rebuildUsageHourlyHour(iso(staleDay), { db });

    await db
      .insert(microdollar_usage)
      .values([
        usage(org.id, sql`now() - interval '29 days'`, 50),
        usage(org.id, iso(gap), 30),
        usage(org.id, sql`now()`, 60),
        usage(child.id, sql`now()`, 3_000),
      ]);
    // A row in the hour without its completion marker must not count.
    await insertUsageHourly({
      hour: iso(gap),
      organizationNumericId: org.organization_numeric_id,
      cost: 9_999,
    });

    const caller = await createSessionCallerForUser(owner.id);
    const summary = () => caller.organizations.usageStats({ organizationId: org.id });
    const expected = {
      totalCost: 325,
      totalRequestCount: 8,
      totalInputTokens: 365,
      totalOutputTokens: 405,
    };
    expect(await summary()).toEqual(expected);

    // The same totals must come from the daily rollup and the eligible hourly
    // rows even when their raw rows (and the daily rollup's source hour) differ.
    await db
      .delete(microdollar_usage)
      .where(inArray(microdollar_usage.id, [...covered.map(row => row.id), rebuilt.id]));
    await db
      .update(usage_hourly)
      .set({ cost_microdollars: 9_999 })
      .where(eq(usage_hourly.hour, iso(currentDay)));
    expect(await summary()).toEqual(expected);
  });

  test('includes the precise rolling cutoff and skips older usage in the same hour', async () => {
    const owner = await insertTestUser();
    const org = await createTestOrganization('Exact cutoff', owner.id, 0);
    await db.transaction(async tx => {
      const cutoff = sql`now() - ${ORGANIZATION_USAGE_WINDOW_DAYS} * interval '1 day'`;
      await tx
        .insert(microdollar_usage)
        .values([
          usage(org.id, sql`${cutoff} - interval '1 microsecond'`, 100),
          usage(org.id, cutoff, 10),
        ]);
      // The cutoff hour is marked built, but it cannot answer a partial-hour query.
      await tx.execute(sql`
        INSERT INTO usage_hourly_hours (hour, rows)
        SELECT date_trunc('hour', ${cutoff}, 'UTC'), 0
        WHERE date_trunc('hour', ${cutoff}, 'UTC') < ${cutoff}
      `);
      await tx.insert(usage_hourly_hours).values({
        hour: sql`date_trunc('hour', now() - interval '29 days', 'UTC')`,
        rows: 0,
      });
      expect(await readOrganizationUsageSummary(tx, org.id)).toEqual({
        totalCost: 10,
        totalRequestCount: 1,
        totalInputTokens: 15,
        totalOutputTokens: 20,
      });
    });
  });

  test('reads seeded sales-demo history and future-dated usage from raw rows', async () => {
    const owner = await insertTestUser();
    const org = await createTestOrganization(
      'Sales demo',
      owner.id,
      0,
      demoOrganizationSettings(new Date())
    );
    const hour = dayStart - DAY_MS;
    await recordUsageHours(iso(hour), iso(hour + HOUR_MS));
    await db
      .insert(microdollar_usage)
      .values([usage(org.id, iso(hour), 10), usage(org.id, sql`now() + interval '1 hour'`, 20)]);

    const caller = await createSessionCallerForUser(owner.id);
    expect(await caller.organizations.usageStats({ organizationId: org.id })).toEqual({
      totalCost: 30,
      totalRequestCount: 2,
      totalInputTokens: 40,
      totalOutputTokens: 50,
    });
  });
});
