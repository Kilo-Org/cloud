import { beforeEach, describe, expect, test } from '@jest/globals';
import { and, eq, inArray, isNull, sql, type SQL } from 'drizzle-orm';
import {
  credit_transactions,
  kilo_pass_issuance_items,
  kilo_pass_issuances,
  kilo_pass_subscriptions,
  microdollar_usage,
  microdollar_usage_metadata,
  usage_daily,
  usage_hourly,
  usage_hourly_hours,
  usage_hourly_late_arrivals,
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
import {
  readAdminKiloPassUsageMicrodollars,
  readKiloPassPeriodInferenceMicrodollars,
} from './admin-period-usage';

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

async function rawTotalInWindow(tx: DrizzleConnection, userId: string, start: string, end: string) {
  const { rows } = await tx.execute<{ total: string }>(sql`
    SELECT coalesce(sum(cost), 0) AS total FROM microdollar_usage
    WHERE kilo_user_id = ${userId} AND organization_id IS NULL
      AND created_at >= ${start}::timestamptz AND created_at < ${end}::timestamptz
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

describe('readKiloPassPeriodInferenceMicrodollars', () => {
  beforeEach(async () => {
    await cleanupDbForTest();
  });

  const read = (userId: string, start: string, end: string) =>
    db.transaction(
      tx =>
        readKiloPassPeriodInferenceMicrodollars(tx, {
          userId,
          startInclusiveIso: start,
          endExclusiveIso: end,
        }),
      { isolationLevel: 'repeatable read', accessMode: 'read only' }
    );

  test('combines built days, built hours, gaps and raw edges for an explicit future end', async () => {
    const user = await insertTestUser();
    const other = await insertTestUser();
    const org = await createTestOrganization('Test', other.id, 0);
    const startDay = today - 5 * DAY;
    const day1 = today - 4 * DAY;
    const day2 = today - 3 * DAY;
    const day3 = today - 2 * DAY;
    const startMs = startDay + 30 * 60_000;
    const endMs = today + 2 * DAY;
    const start = iso(startMs);
    const end = iso(endMs);
    expect((await provisionUsageHourlyPartitions(db, new Date(startMs))).errors).toEqual([]);
    expect((await provisionUsageDailyPartitions(db, new Date(startMs))).errors).toEqual([]);

    await db
      .insert(microdollar_usage)
      .values([
        usage(user.id, iso(startMs - 1_000), 97_000_000),
        usage(user.id, iso(startDay + 45 * 60_000), 10_001),
      ]);
    const coveredHours = await db
      .insert(microdollar_usage)
      .values([
        usage(user.id, iso(startDay + HOUR + 10 * 60_000), 100_003),
        usage(user.id, iso(startDay + HOUR + 20 * 60_000), 90_000_000, org.id),
        usage(user.id, iso(startDay + 2 * HOUR + 20 * 60_000), 200_007),
        usage(other.id, iso(startDay + 2 * HOUR + 30 * 60_000), 90_000_000),
        usage(user.id, iso(startDay + 3 * HOUR + 30 * 60_000), 300_011),
        usage(user.id, iso(startDay + 5 * HOUR + 25 * 60_000), 500_017),
      ])
      .returning({ id: microdollar_usage.id });
    const coveredDays = await db
      .insert(microdollar_usage)
      .values([
        usage(user.id, iso(day1 + 10 * HOUR), 600_019),
        usage(user.id, iso(day1 + 10 * HOUR + 1_000), 90_000_000, org.id),
        usage(other.id, iso(day1 + 10 * HOUR + 2_000), 90_000_000),
        usage(user.id, iso(day2 + 15 * HOUR), 700_023),
      ])
      .returning({ id: microdollar_usage.id });
    const coveredDay3 = await db
      .insert(microdollar_usage)
      .values([
        usage(user.id, iso(day3 + 10 * 60_000), 800_029),
        usage(user.id, iso(day3 + HOUR + 20 * 60_000), 900_031),
        usage(user.id, iso(day3 + 3 * HOUR + 30 * 60_000), 1_000_037),
      ])
      .returning({ id: microdollar_usage.id });
    await db
      .insert(microdollar_usage)
      .values([
        usage(user.id, iso(startDay + 4 * HOUR + 15 * 60_000), 400_013),
        usage(user.id, iso(day3 + 11 * HOUR + 45 * 60_000), 1_100_041),
        usage(user.id, sql`now()`, 1_200_043),
        usage(user.id, iso(endMs - 60_000), 1_300_047),
        usage(user.id, iso(endMs), 99_000_000),
        usage(user.id, iso(endMs + HOUR), 98_000_000),
      ]);

    for (const hourMs of [
      startDay + HOUR,
      startDay + 2 * HOUR,
      startDay + 3 * HOUR,
      startDay + 5 * HOUR,
      day3,
      day3 + HOUR,
      day3 + 3 * HOUR,
    ]) {
      await rebuildUsageHourlyHour(iso(hourMs), { db });
    }
    for (const [day, hourMs] of [
      [day1, day1 + 10 * HOUR],
      [day2, day2 + 15 * HOUR],
    ] as const) {
      await recordUsageHours(iso(day), iso(day + DAY));
      await rebuildUsageHourlyHour(iso(hourMs), { db });
      await rebuildUsageDailyDay(iso(day).slice(0, 10), { db });
    }

    const expected = 9_110_322;
    expect(await db.transaction(tx => rawTotalInWindow(tx, user.id, start, end))).toBe(expected);
    expect(await read(user.id, start, end)).toBe(expected);

    // Deleting the covered raw rows and marking the rollups proves the rollups answered,
    // while the leading, gap and trailing raw edges still come from raw usage.
    await db.delete(microdollar_usage).where(
      inArray(
        microdollar_usage.id,
        [...coveredHours, ...coveredDays, ...coveredDay3].map(row => row.id)
      )
    );
    const hourlyWindow = [
      startDay + HOUR,
      startDay + 2 * HOUR,
      startDay + 3 * HOUR,
      startDay + 5 * HOUR,
      day3,
      day3 + HOUR,
      day3 + 3 * HOUR,
    ].map(iso);
    await db
      .update(usage_hourly)
      .set({ cost_microdollars: 1_000 })
      .where(
        and(
          eq(usage_hourly.user_numeric_id, user.user_numeric_id),
          isNull(usage_hourly.organization_numeric_id),
          inArray(usage_hourly.hour, hourlyWindow)
        )
      );
    await db
      .update(usage_daily)
      .set({ cost_microdollars: 2_000 })
      .where(
        and(
          eq(usage_daily.user_numeric_id, user.user_numeric_id),
          isNull(usage_daily.organization_numeric_id),
          inArray(usage_daily.day, [iso(day1).slice(0, 10), iso(day2).slice(0, 10)])
        )
      );

    expect(await read(user.id, start, end)).toBe(4_021_145);
  });

  test('keeps the exact historical partial-hour upper bound and excludes the hour it cuts', async () => {
    const user = await insertTestUser();
    const day = today - 3 * DAY;
    expect((await provisionUsageHourlyPartitions(db, new Date(day))).errors).toEqual([]);
    const start = iso(day);
    const endMs = day + 12 * HOUR + 30 * 60_000;
    const end = iso(endMs);
    const covered = await db
      .insert(microdollar_usage)
      .values([
        usage(user.id, iso(day - 1_000), 97_000_000),
        usage(user.id, iso(day + HOUR + 10 * 60_000), 111_111),
        usage(user.id, iso(day + 11 * HOUR + 50 * 60_000), 222_222),
      ])
      .returning({ id: microdollar_usage.id });
    await db
      .insert(microdollar_usage)
      .values([
        usage(user.id, iso(day + 5 * HOUR + 15 * 60_000), 444_444),
        usage(user.id, iso(day + 12 * HOUR + 5 * 60_000), 333_333),
        usage(user.id, sql`${end}::timestamptz - interval '1 microsecond'`, 555_555),
        usage(user.id, end, 99_000_000),
        usage(user.id, iso(endMs + 60_000), 98_000_000),
      ]);

    await rebuildUsageHourlyHour(iso(day + HOUR), { db });
    await rebuildUsageHourlyHour(iso(day + 11 * HOUR), { db });
    // The hour the window cuts at noon is marked and holds a bogus rollup row; neither may count.
    await db.insert(usage_hourly_hours).values({ hour: iso(day + 12 * HOUR), rows: 0 });
    await insertUsageHourly({
      hour: iso(day + 12 * HOUR),
      userNumericId: user.user_numeric_id,
      cost: 90_000_000,
    });

    const expected = 1_666_665;
    expect(await db.transaction(tx => rawTotalInWindow(tx, user.id, start, end))).toBe(expected);
    expect(await read(user.id, start, end)).toBe(expected);

    await db.delete(microdollar_usage).where(
      inArray(
        microdollar_usage.id,
        covered.map(row => row.id)
      )
    );
    await db
      .update(usage_hourly)
      .set({ cost_microdollars: 1_000 })
      .where(
        and(
          eq(usage_hourly.user_numeric_id, user.user_numeric_id),
          isNull(usage_hourly.organization_numeric_id),
          inArray(usage_hourly.hour, [iso(day + HOUR), iso(day + 11 * HOUR)])
        )
      );
    expect(await read(user.id, start, end)).toBe(1_335_332);

    expect(await read(user.id, end, end)).toBe(0);
    expect(await read(user.id, end, start)).toBe(0);
  });

  test('reads an hour with a pending late arrival from raw usage until it is rebuilt', async () => {
    const user = await insertTestUser();
    const day = today - 2 * DAY;
    expect((await provisionUsageHourlyPartitions(db, new Date(day))).errors).toEqual([]);
    const hourMs = day + HOUR;
    const hour = iso(hourMs);
    const start = iso(day);
    const end = iso(day + 3 * HOUR);
    await db.insert(microdollar_usage).values(usage(user.id, iso(hourMs + 10 * 60_000), 1_000_000));
    await rebuildUsageHourlyHour(hour, { db });
    await db.insert(microdollar_usage).values(usage(user.id, iso(hourMs + 40 * 60_000), 2_000_000));
    await db.insert(usage_hourly_late_arrivals).values({ hour });
    // A stale rollup row must not answer while the hour is queued for rebuild.
    await db
      .update(usage_hourly)
      .set({ cost_microdollars: 90_000_000 })
      .where(
        and(
          eq(usage_hourly.user_numeric_id, user.user_numeric_id),
          isNull(usage_hourly.organization_numeric_id),
          eq(usage_hourly.hour, hour)
        )
      );
    expect(await read(user.id, start, end)).toBe(3_000_000);

    // Once rebuilt, the hour leaves the queue and the rollup answers without raw rows.
    await rebuildUsageHourlyHour(hour, { db });
    await db.delete(microdollar_usage).where(eq(microdollar_usage.kilo_user_id, user.id));
    expect(await read(user.id, start, end)).toBe(3_000_000);
  });
});
