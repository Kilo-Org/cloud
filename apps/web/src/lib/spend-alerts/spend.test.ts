const mockReadLog = jest.fn();
jest.mock('@kilocode/web-shared/lib/utils.server', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/utils.server'),
  logExceptInTest: (event: string) => mockReadLog(event),
}));

import { beforeEach, describe, expect, it } from '@jest/globals';
import { eq } from 'drizzle-orm';
import {
  cloud_billing_sku,
  compute_usage_charge,
  microdollar_usage,
  organizations,
  usage_hourly_hours,
  usage_hourly_late_arrivals,
} from '@kilocode/db/schema';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { demoOrganizationSettings } from '@/lib/organizations/sales-demo-settings';
import { provisionComputeUsageChargePartitions } from '@/lib/usage-partitions';
import { insertUsageHourly, recordUsageHours } from '@/tests/helpers/usage-hourly.helper';
import { organizationScopeKey, personalScopeKey } from './scope';
import { readSpendTotals } from './spend';

const now = new Date('2026-11-18T12:00:00Z');
const ago = (hours: number) => new Date(now.getTime() - 3_600_000 * hours).toISOString();

function request(userId: string, hoursAgo: number, cost: number, orgId?: string) {
  return {
    kilo_user_id: userId,
    organization_id: orgId ?? null,
    created_at: ago(hoursAgo),
    cost,
    input_tokens: 1,
    output_tokens: 1,
    cache_hit_tokens: 0,
    cache_write_tokens: 0,
  };
}

describe('scoped spend across historical and live usage', () => {
  beforeEach(async () => {
    await cleanupDbForTest();
  });

  it('uses only complete, clean hours and reads holes, repairs and the open hour exactly once', async () => {
    const user = await insertTestUser();
    const key = personalScopeKey(user.id);
    await recordUsageHours(ago(6), ago(0));
    await db.delete(usage_hourly_hours).where(eq(usage_hourly_hours.hour, ago(4)));
    // Even a claimed repair stays live until the replacement is visible.
    await db
      .insert(usage_hourly_late_arrivals)
      .values([{ hour: ago(2), claim_id: crypto.randomUUID() }, { hour: ago(2) }]);
    for (const hours of [2, 4, 6]) {
      await insertUsageHourly({ hour: ago(hours), userNumericId: user.user_numeric_id, cost: 10 });
    }
    await insertUsageHourly({
      hour: ago(6),
      userNumericId: user.user_numeric_id,
      model: 'free',
      isFree: true,
      cost: 2,
    });
    await db.insert(microdollar_usage).values([
      request(user.id, 6, 500), // already covered by the two historical dimensions
      request(user.id, 5, 500), // a completed empty hour is authoritative
      request(user.id, 4, 40),
      request(user.id, 2, 20),
      request(user.id, 0, 1),
      request(user.id, -0.01, 500), // future timestamp inside the same open hour
    ]);
    const read = async () => (await readSpendTotals(db, [key, key], now)).get(key);
    expect(await read()).toMatchObject({
      currentHourMicrodollars: 1,
      windowMicrodollars: { 24: 73 },
    });
    await db.delete(usage_hourly_late_arrivals).where(eq(usage_hourly_late_arrivals.hour, ago(2)));
    expect((await read())?.windowMicrodollars[24]).toBe(63);
  });

  it('separates personal and org billing, including userless org requests and demo reseeds', async () => {
    const user = await insertTestUser();
    const [org, demo] = await db
      .insert(organizations)
      .values([
        { name: 'Example', created_by_kilo_user_id: user.id },
        { name: 'Demo', created_by_kilo_user_id: user.id, settings: demoOrganizationSettings(now) },
      ])
      .returning();
    await recordUsageHours(ago(1), ago(0));
    await insertUsageHourly({ hour: ago(1), userNumericId: user.user_numeric_id, cost: 1 });
    await insertUsageHourly({
      hour: ago(1),
      userNumericId: user.user_numeric_id,
      organizationNumericId: org.organization_numeric_id,
      cost: 3,
    });
    await insertUsageHourly({
      hour: ago(1),
      organizationNumericId: org.organization_numeric_id,
      cost: 4,
    });
    await db
      .insert(microdollar_usage)
      .values([
        request(user.id, 0, 2),
        request(user.id, 0, 5, org.id),
        request(user.id, 1, 6, demo.id),
        request(user.id, 0, 7, demo.id),
      ]);
    const personal = personalScopeKey(user.id);
    const team = organizationScopeKey(org.id);
    const trial = organizationScopeKey(demo.id);
    const totals = await readSpendTotals(db, [personal, team, trial], now);
    expect(totals.get(personal)?.windowMicrodollars[24]).toBe(3);
    expect(totals.get(team)?.windowMicrodollars[24]).toBe(12);
    expect(totals.get(trial)?.windowMicrodollars[24]).toBe(13);
  });

  it('includes the partial oldest hour of each rolling window and excludes the exact cutoff', async () => {
    const user = await insertTestUser();
    const key = personalScopeKey(user.id);
    await provisionComputeUsageChargePartitions(db, new Date(now.getTime() - 720 * 3_600_000));
    const skuId = crypto.randomUUID();
    await db
      .insert(cloud_billing_sku)
      .values({ id: skuId, name: 'Test', unit: 'second', rate_cents_per_unit: '1' });

    // The 24h oldest boundary hour is built into usage_hourly; the 168h and
    // 720h ones are unbuilt live hours.
    const builtHour = ago(24);
    await recordUsageHours(builtHour, ago(23));
    await insertUsageHourly({
      hour: builtHour,
      userNumericId: user.user_numeric_id,
      cost: 9_100,
    });
    await db
      .insert(microdollar_usage)
      .values([
        request(user.id, 23.5, 100),
        request(user.id, 24, 9_000),
        request(user.id, 23, 1),
        request(user.id, 167.5, 200),
        request(user.id, 168, 9_000),
        request(user.id, 167, 2),
        request(user.id, 719.5, 400),
        request(user.id, 720, 9_000),
        request(user.id, 719, 4),
      ]);
    const computeAmounts = [10, 9_000, 1, 20, 9_000, 2, 40, 9_000, 4];
    const computeHours = [23.5, 24, 23, 167.5, 168, 167, 719.5, 720, 719];
    await db.insert(compute_usage_charge).values(
      computeHours.map((hoursAgo, index) => ({
        usage_source: 'test',
        usage_source_id: crypto.randomUUID(),
        user_id: user.id,
        cloud_billing_sku_id: skuId,
        quantity: '1',
        rate_cents_per_unit: '1',
        amount_microdollars: computeAmounts[index],
        created_at: ago(hoursAgo),
      }))
    );

    const totals = (await readSpendTotals(db, [key], now, { includeMonthly: true })).get(key);
    expect(totals?.windowMicrodollars).toEqual({ 24: 112, 168: 18_336, 720: 36_784 });
  });

  it('returns a scope whose only spend is inside the partial oldest month hour', async () => {
    const user = await insertTestUser();
    const key = personalScopeKey(user.id);
    await db
      .insert(microdollar_usage)
      .values([request(user.id, 719.5, 77), request(user.id, 720, 88)]);

    const totals = (await readSpendTotals(db, [key], now, { includeMonthly: true })).get(key);
    expect(totals).toMatchObject({
      currentHourMicrodollars: 0,
      windowMicrodollars: { 24: 0, 168: 0, 720: 77 },
    });
  });

  it('sums both ledgers before counting populated hours and computing the p95', async () => {
    const user = await insertTestUser();
    const key = personalScopeKey(user.id);
    const skuId = crypto.randomUUID();
    await provisionComputeUsageChargePartitions(db, now);
    await db
      .insert(cloud_billing_sku)
      .values({ id: skuId, name: 'Test', unit: 'second', rate_cents_per_unit: '1' });
    await recordUsageHours(ago(336), ago(0));
    // Include the lower p95 boundary and a zero-cost bucket. Multiple usage
    // dimensions in an hour must not increase its weight in the percentile.
    for (const n of [336, ...Array.from({ length: 23 }, (_, i) => i + 1)]) {
      await insertUsageHourly({
        hour: ago(n),
        userNumericId: user.user_numeric_id,
        cost: n === 336 ? 0 : 100,
      });
    }
    await db.insert(compute_usage_charge).values(
      [1, 2, 3, 3].map(n => ({
        usage_source: 'test',
        usage_source_id: crypto.randomUUID(),
        user_id: user.id,
        cloud_billing_sku_id: skuId,
        quantity: '1',
        rate_cents_per_unit: '1',
        amount_microdollars: n === 3 ? 100 : 200,
        created_at: ago(n),
      }))
    );
    await db
      .insert(microdollar_usage)
      .values([request(user.id, 0, 999), request(user.id, 719, 9), request(user.id, 720, 500)]);
    const totals = (await readSpendTotals(db, [key], now, { includeMonthly: true })).get(key);
    expect(totals).toEqual({
      currentHourMicrodollars: 999,
      baselineHourlyMicrodollars: 300,
      windowMicrodollars: { 24: 3899, 168: 3899, 720: 3908 },
    });
    const [message] = mockReadLog.mock.calls.at(-1) as [string];
    expect(JSON.parse(message)).toEqual({
      type: 'spend_alert_read',
      source: 'sweep',
      outcome: 'ok',
      windowHours: 720,
      asOf: now.toISOString(),
      users: 1,
      organizations: 0,
      durationMs: expect.any(Number),
      hourlyRows: 24,
      liveRows: 2,
      computeRows: 4,
      maxComputeRowsPerPayer: 4,
    });
  });
});
