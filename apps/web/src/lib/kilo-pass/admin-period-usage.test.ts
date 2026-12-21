import { beforeEach, describe, expect, test } from '@jest/globals';
import { eq, inArray, sql, type SQL } from 'drizzle-orm';
import {
  credit_transactions,
  kilo_pass_issuance_items,
  kilo_pass_issuances,
  kilo_pass_subscriptions,
  microdollar_usage,
  microdollar_usage_metadata,
  usage_hourly,
  usage_hourly_hours,
} from '@kilocode/db/schema';
import { cleanupDbForTest, db, type DrizzleConnection } from '@kilocode/web-shared/lib/drizzle';
import {
  KiloPassCadence,
  KiloPassIssuanceItemKind,
  KiloPassIssuanceSource,
  KiloPassTier,
} from '@kilocode/web-shared/lib/kilo-pass/enums';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { rebuildUsageDailyDay } from '@/lib/usage-daily-rollup';
import { rebuildUsageHourlyHour } from '@/lib/usage-hourly-rollup';
import {
  provisionUsageDailyPartitions,
  provisionUsageHourlyPartitions,
} from '@/lib/usage-partitions';
import { createSessionCallerForUser } from '@/routers/test-utils';
import { insertUsageHourly, recordUsageHours } from '@/tests/helpers/usage-hourly.helper';
import { readAdminKiloPassUsageMicrodollars } from './admin-period-usage';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const today = Math.floor(Date.now() / DAY) * DAY;
const iso = (ms: number) => new Date(ms).toISOString();

function usage(userId: string, createdAt: string | SQL, cost: number, organizationId?: string) {
  return {
    kilo_user_id: userId,
    organization_id: organizationId,
    created_at: createdAt,
    cost,
    input_tokens: 1,
    output_tokens: 1,
    cache_write_tokens: 0,
    cache_hit_tokens: 0,
  };
}

async function rawTotal(tx: DrizzleConnection, userId: string, start: string) {
  const { rows } = await tx.execute<{ total: string }>(sql`
    SELECT coalesce(sum(cost), 0) AS total FROM microdollar_usage
    WHERE kilo_user_id = ${userId} AND organization_id IS NULL
      AND created_at >= ${start}::timestamptz AND created_at < now()
  `);
  return Number(rows[0].total);
}

describe('admin.users.getKiloPassState current period usage', () => {
  beforeEach(async () => {
    await cleanupDbForTest();
  });

  test('combines current days, rebuilt hours, gaps and raw edges, rounding personal charges once', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const user = await insertTestUser({ id: 'oauth/admin-period-test' });
    const org = await createTestOrganization('Test', admin.id, 0);
    const caller = await createSessionCallerForUser(admin.id);
    const state = () => caller.admin.users.getKiloPassState({ userId: user.id });
    const [subscription] = await db
      .insert(kilo_pass_subscriptions)
      .values({
        kilo_user_id: user.id,
        stripe_subscription_id: 'sub_period',
        provider_subscription_id: 'sub_period',
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
        status: 'active',
      })
      .returning();
    expect((await state()).currentPeriodUsageUsd).toBeNull();

    const startDay = today - 4 * DAY;
    const start = `${iso(startDay).slice(0, 10)} 00:00:00.000001+00`;
    const [issuance] = await db
      .insert(kilo_pass_issuances)
      .values({
        kilo_pass_subscription_id: subscription.id,
        issue_month: `${iso(startDay).slice(0, 7)}-01`,
        source: KiloPassIssuanceSource.StripeInvoice,
      })
      .returning();
    const creditId = crypto.randomUUID();
    await db.insert(credit_transactions).values({
      id: creditId,
      kilo_user_id: user.id,
      amount_microdollars: 1_000_000,
      is_free: false,
      description: 'test base',
    });
    await db.insert(kilo_pass_issuance_items).values({
      kilo_pass_issuance_id: issuance.id,
      kind: KiloPassIssuanceItemKind.Base,
      credit_transaction_id: creditId,
      amount_usd: 1,
      created_at: start,
    });
    expect((await state()).currentPeriodUsageUsd).toBe(0);

    const current = today - 3 * DAY;
    const stale = today - 2 * DAY;
    const gap = today - DAY;
    expect((await provisionUsageHourlyPartitions(db, new Date(current))).errors).toEqual([]);
    expect((await provisionUsageDailyPartitions(db, new Date(current))).errors).toEqual([]);
    const covered = await db
      .insert(microdollar_usage)
      .values([
        usage(user.id, iso(current), 1_002_000),
        usage(user.id, iso(current), 90_000_000, org.id),
        usage(admin.id, iso(current), 90_000_000),
        usage(user.id, iso(stale), 2_002_000),
        usage(user.id, iso(stale), 90_000_000, org.id),
        usage(admin.id, iso(stale), 90_000_000),
        usage(user.id, iso(gap + HOUR), 3_000_000),
      ])
      .returning({ id: microdollar_usage.id });
    await db.insert(microdollar_usage_metadata).values({
      id: covered[0].id,
      created_at: iso(current),
      market_cost: 80_000_000,
    });
    for (const day of [current, stale]) {
      await recordUsageHours(iso(day), iso(day + DAY));
      await rebuildUsageHourlyHour(iso(day), { db });
      await rebuildUsageDailyDay(iso(day).slice(0, 10), { db });
    }
    const [extra] = await db
      .insert(microdollar_usage)
      .values(usage(user.id, iso(stale), 4_000_000))
      .returning({ id: microdollar_usage.id });
    await rebuildUsageHourlyHour(iso(stale), { db });
    await rebuildUsageHourlyHour(iso(gap + HOUR), { db });
    // Neither a marked partial hour nor an unmarked rollup row can answer this read.
    await recordUsageHours(iso(startDay), iso(startDay + HOUR));
    await insertUsageHourly({
      hour: iso(gap),
      userNumericId: user.user_numeric_id,
      cost: 90_000_000,
    });
    await db
      .insert(microdollar_usage)
      .values([
        usage(user.id, iso(startDay), 90_000_000),
        usage(user.id, start, 5_000_000),
        usage(user.id, iso(startDay + HOUR), 6_000_000),
        usage(user.id, iso(gap), 7_000_000),
        usage(user.id, sql`now()`, 1_000),
        usage(user.id, sql`now()`, 90_000_000, org.id),
        usage(admin.id, sql`now()`, 90_000_000),
        usage(user.id, sql`now() + interval '1 day'`, 90_000_000),
      ]);
    const expected = await rawTotal(db, user.id, start);
    expect(expected).toBe(28_005_000);
    expect((await state()).currentPeriodUsageUsd).toBe(Math.round(expected / 10_000) / 100);

    // Prove which sources were used, rather than also passing with an all-raw scan.
    await db.delete(microdollar_usage).where(
      inArray(
        microdollar_usage.id,
        [...covered, extra].map(row => row.id)
      )
    );
    await db
      .update(usage_hourly)
      .set({ cost_microdollars: 90_000_000 })
      .where(eq(usage_hourly.hour, iso(current)));
    expect((await state()).currentPeriodUsageUsd).toBe(28.01);
  });

  test('keeps the exact PostgreSQL upper bound even when the live hour has a marker', async () => {
    const user = await insertTestUser();
    const start = iso(today - DAY);
    await db.transaction(async tx => {
      await tx
        .insert(microdollar_usage)
        .values([
          usage(user.id, sql`now() - interval '1 microsecond'`, 123),
          usage(user.id, sql`now()`, 456),
        ]);
      const expected = await rawTotal(tx, user.id, start);
      expect(expected).toBe(123);
      expect(await readAdminKiloPassUsageMicrodollars(tx, user.id, start)).toBe(expected);
      await tx
        .insert(usage_hourly_hours)
        .values({ hour: sql`date_trunc('hour', now(), 'UTC')`, rows: 0 });
      expect(await readAdminKiloPassUsageMicrodollars(tx, user.id, start)).toBe(expected);
    });
  });

  test('falls back to raw usage for a missing numeric mapping or highly fragmented coverage', async () => {
    const user = await insertTestUser();
    const start = iso(today - 5 * DAY);
    await db.transaction(async tx => {
      await tx.insert(usage_hourly_hours).values({ hour: start, rows: 0 });
      await tx.insert(microdollar_usage).values(usage('unmapped', start, 123));
      expect(await readAdminKiloPassUsageMicrodollars(tx, 'unmapped', start)).toBe(123);
      await tx.execute(sql`
        INSERT INTO usage_hourly_hours (hour, rows)
        SELECT ${start}::timestamptz + i * interval '2 hours', 0 FROM generate_series(1, 48) i
      `);
      await tx.insert(microdollar_usage).values(usage(user.id, start, 456));
      expect(await readAdminKiloPassUsageMicrodollars(tx, user.id, start)).toBe(456);
    });
  });
});
