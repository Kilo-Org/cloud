import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { sql } from 'drizzle-orm';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import { rebuildUsageDailyDay } from '@/lib/usage-daily-rollup';
import {
  insertUsageHourly,
  recordUsageHours,
  type UsageHourlyFixture,
} from '@/tests/helpers/usage-hourly.helper';
import { readEligibleModelSpend } from './eligible-model-spend';
import { baselineWindow } from './savings-baseline-policy';

const WINDOW = { start: '2026-11-08T00:00:00.000Z', end: '2026-12-08T00:00:00.000Z' };
const FIRST_HOUR = WINDOW.start;
const LAST_HOUR = '2026-12-07T23:00:00.000Z';

function usage(fixture: Partial<UsageHourlyFixture> & { model: string; cost: number }) {
  return insertUsageHourly({
    hour: '2026-11-20T10:00:00.000Z',
    provider: 'openrouter',
    ...fixture,
  });
}

async function spendOf(models: string[], vercelServedIds: Record<string, string> = {}) {
  const spend = await readEligibleModelSpend(WINDOW, {
    models: new Set(models),
    vercelServedIds: new Map(Object.entries(vercelServedIds)),
  });
  return spend && Object.fromEntries([...spend].map(([model, total]) => [model, String(total)]));
}

beforeEach(async () => {
  await cleanupDbForTest();
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  // A day of built hours on each side, so only the window's bounds exclude their usage.
  await recordUsageHours('2026-11-07T00:00:00.000Z', '2026-12-09T00:00:00.000Z');
});

afterEach(() => {
  jest.restoreAllMocks();
});

test('the policy window is exactly the 720 hours the reader requires', () => {
  expect(baselineWindow(new Date('2026-12-08T12:34:56Z'))).toEqual(WINDOW);
});

describe('readEligibleModelSpend', () => {
  test('sums Kilo-wide billed spend for every scope inside the 30 complete UTC days', async () => {
    // Personal, two organizations, and accountless usage all count: the read has no scope.
    await usage({ model: 'vendor/a', cost: 100, hour: FIRST_HOUR, userNumericId: 1 });
    await usage({ model: 'vendor/a', cost: 40, userNumericId: 2, organizationNumericId: 7 });
    await usage({ model: 'vendor/a', cost: 10, userNumericId: 3, organizationNumericId: 8 });
    await usage({ model: 'vendor/a', cost: 25, hour: LAST_HOUR, userNumericId: null });
    // BYOK and free-flagged rows contribute exactly what was billed.
    await usage({ model: 'vendor/a', cost: 3, isUserByok: true, marketCost: 9_000 });
    await usage({ model: 'vendor/a', cost: 0, isFree: true, marketCost: 9_000 });
    // The hours just outside the half-open window do not count.
    await usage({ model: 'vendor/a', cost: 1_000, hour: '2026-11-07T23:00:00.000Z' });
    await usage({ model: 'vendor/a', cost: 1_000, hour: '2026-12-08T00:00:00.000Z' });

    expect(await spendOf(['vendor/a', 'vendor/c'])).toEqual({ 'vendor/a': '178' });
  });

  test('credits free, stealth and other ineligible usage to no model', async () => {
    await usage({ model: 'vendor/a', cost: 5 });
    await usage({ model: 'vendor/a:free', cost: 9_000 });
    await usage({ model: 'stealth/hidden', cost: 9_000 });
    await usage({ model: 'vendor/hidden-stealth', cost: 9_000 });
    await usage({ model: 'vendor/a-batch', cost: 9_000, provider: 'vercel' });
    expect(await spendOf(['vendor/a'])).toEqual({ 'vendor/a': '5' });
  });

  test('credits a provider-scoped Vercel served id only on Vercel rows', async () => {
    await usage({ model: 'alibaba/paid', cost: 70, provider: 'vercel' });
    await usage({ model: 'alibaba/paid', cost: 9_000, provider: 'openrouter' });
    await usage({ model: 'qwen/paid', cost: 5, provider: 'openrouter' });
    await usage({ model: 'vendor/a', cost: 2, provider: 'vercel' });
    expect(await spendOf(['qwen/paid', 'vendor/a'], { 'alibaba/paid': 'qwen/paid' })).toEqual({
      'qwen/paid': '75',
      'vendor/a': '2',
    });
  });

  test('keeps integer totals exact beyond the safe JavaScript range', async () => {
    await usage({ model: 'vendor/a', cost: 1 });
    await usage({ model: 'vendor/a', cost: 1, hour: LAST_HOUR });
    await db.execute(sql`UPDATE usage_hourly SET cost_microdollars = 9007199254740993`);
    expect(await spendOf(['vendor/a'])).toEqual({ 'vendor/a': '18014398509481986' });
  });

  test('reads built daily days in the same totals', async () => {
    await usage({ model: 'vendor/a', cost: 11, hour: '2026-11-20T01:00:00.000Z' });
    await usage({ model: 'vendor/a', cost: 13, hour: '2026-11-20T22:00:00.000Z' });
    await usage({ model: 'vendor/a', cost: 17, hour: '2026-11-21T05:00:00.000Z' });
    await rebuildUsageDailyDay('2026-11-20', { db });
    expect(await spendOf(['vendor/a'])).toEqual({ 'vendor/a': '41' });
    // Only the daily copy changes, so the total proves that day is read from `usage_daily`.
    await db.execute(sql`UPDATE usage_daily SET cost_microdollars = cost_microdollars * 1000`);
    expect(await spendOf(['vendor/a'])).toEqual({ 'vendor/a': '24017' });
  });

  test('an unbuilt hour anywhere in the window makes the totals unavailable', async () => {
    await usage({ model: 'vendor/a', cost: 5 });
    for (const hour of [FIRST_HOUR, '2026-11-25T13:00:00.000Z', LAST_HOUR]) {
      await db.execute(sql`DELETE FROM usage_hourly_hours WHERE hour = ${hour}::timestamptz`);
      expect(await spendOf(['vendor/a'])).toBeNull();
      await recordUsageHours(hour, new Date(Date.parse(hour) + 3_600_000).toISOString());
    }
    expect(await spendOf(['vendor/a'])).toEqual({ 'vendor/a': '5' });
    // Hours outside the window do not affect its coverage.
    await db.execute(
      sql`DELETE FROM usage_hourly_hours WHERE hour = '2026-12-08T00:00:00Z'::timestamptz`
    );
    expect(await spendOf(['vendor/a'])).toEqual({ 'vendor/a': '5' });
  });

  test('an empty population reads no rows', async () => {
    await usage({ model: 'vendor/a', cost: 5 });
    expect(await spendOf([])).toEqual({});
  });
});
