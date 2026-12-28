import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { sql } from 'drizzle-orm';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import { rebuildUsageDailyDay } from '@/lib/usage-daily-rollup';
import {
  insertUsageHourly,
  recordUsageHours,
  type UsageHourlyFixture,
} from '@/tests/helpers/usage-hourly.helper';
import { timedUsageQuery } from '@/lib/usage-query';
import type * as UsageQuery from '@/lib/usage-query';
import { readEligibleModelSpend } from './eligible-model-spend';
import { baselineWindow } from './savings-baseline-policy';

jest.mock('@/lib/usage-query', () => {
  const actual = jest.requireActual<typeof UsageQuery>('@/lib/usage-query');
  return { ...actual, timedUsageQuery: jest.fn(actual.timedUsageQuery) };
});

const WINDOW = { start: '2026-11-08T00:00:00.000Z', end: '2026-12-08T00:00:00.000Z' };
const FIRST_HOUR = WINDOW.start;
const LAST_HOUR = '2026-12-07T23:00:00.000Z';

function usage(fixture: Partial<UsageHourlyFixture> & { model: string | null; cost: number }) {
  return insertUsageHourly({
    hour: '2026-11-20T10:00:00.000Z',
    provider: 'openrouter',
    ...fixture,
  });
}

async function spend() {
  const result = await readEligibleModelSpend(WINDOW);
  return typeof result === 'string'
    ? result
    : Object.fromEntries([...result].map(([model, total]) => [model, String(total)]));
}

beforeEach(async () => {
  await cleanupDbForTest();
  jest.mocked(timedUsageQuery).mockClear();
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
    // BYOK rows contribute exactly what was billed.
    await usage({ model: 'vendor/a', cost: 3, isUserByok: true, marketCost: 9_000 });
    // The hours just outside the half-open window do not count.
    await usage({ model: 'vendor/a', cost: 1_000, hour: '2026-11-07T23:00:00.000Z' });
    await usage({ model: 'vendor/a', cost: 1_000, hour: '2026-12-08T00:00:00.000Z' });

    expect(await spend()).toEqual({ 'vendor/a': '178' });
  });

  test('reads in one snapshot within the 10-second report budget', async () => {
    await usage({ model: 'vendor/a', cost: 5 });
    expect(await spend()).toEqual({ 'vendor/a': '5' });
    expect(jest.mocked(timedUsageQuery)).toHaveBeenCalledTimes(1);
    const { scope, timeoutMs, snapshot } = jest.mocked(timedUsageQuery).mock.calls[0][0];
    expect({ scope, timeoutMs, snapshot }).toEqual({
      scope: 'admin',
      timeoutMs: 10_000,
      snapshot: true,
    });
  });

  test('groups many rows per model into the same totals', async () => {
    const expected = new Map<string, number>();
    const add = (model: string, cost: number) =>
      expected.set(model, (expected.get(model) ?? 0) + cost);
    for (let i = 0; i < 60; i++) {
      const hour = new Date(Date.parse('2026-11-19T00:00:00.000Z') + i * 3_600_000).toISOString();
      const providers = ['openrouter', 'vercel', null, 'custom-public', 'partner'] as const;
      await usage({ model: 'vendor/a', cost: 10 + i, hour, provider: providers[i % 5] });
      add('vendor/a', 10 + i);
      await usage({ model: 'vendor/a', cost: 2, hour, userNumericId: 100 + i });
      add('vendor/a', 2);
      // Rows served by different ids that the model dimension credits to one requested model.
      await usage({ model: `qwen/paid-${i % 3}`, requestedModel: 'qwen/paid', cost: 7, hour });
      add('qwen/paid', 7);
      await usage({ model: 'vendor/b', cost: i, hour, organizationNumericId: (i % 4) + 1 });
      add('vendor/b', i);
      await usage({ model: 'vendor/b', cost: 9_000, hour, provider: 'custom' });
      await usage({ model: 'vendor/c', cost: 9_000, hour, isFree: true });
    }
    // Part of the rows is read from a built daily day.
    await rebuildUsageDailyDay('2026-11-20', { db });
    expect(await spend()).toEqual(
      Object.fromEntries([...expected].map(([model, total]) => [model, String(total)]))
    );
  });

  test('free rows never count, whatever they cost', async () => {
    await usage({ model: 'vendor/a', cost: 5 });
    await usage({ model: 'vendor/a', cost: 9_000, isFree: true });
    await usage({ model: 'vendor/b', cost: 9_000, isFree: true });
    expect(await spend()).toEqual({ 'vendor/a': '5' });
  });

  test('attributes a row like the Usage model dimension', async () => {
    // The requested model, also for a Vercel row with a distinct served id.
    await usage({
      model: 'alibaba/paid',
      requestedModel: 'qwen/paid',
      cost: 70,
      provider: 'vercel',
    });
    await usage({ model: 'qwen/paid-2026', requestedModel: 'qwen/paid', cost: 5 });
    // Routed requests are credited to the model that served them.
    await usage({ model: 'vendor/a', requestedModel: '~vendor/latest', cost: 3 });
    await usage({ model: 'vendor/a', requestedModel: 'openrouter/auto', cost: 2 });
    // A row without a requested model falls back to the served one.
    await usage({ model: 'vendor/b', requestedModel: null, cost: 11 });
    expect(await spend()).toEqual({ 'qwen/paid': '75', 'vendor/a': '5', 'vendor/b': '11' });
  });

  test('combines normalized router and alias spend with direct spend before ranking', async () => {
    const model = 'openai/gpt-6.2-sol';
    await usage({ requestedModel: model, model, cost: 10 });
    await usage({
      requestedModel: '~openai/gpt-sol-latest',
      model: 'global.openai.gpt-6.2-sol',
      cost: 5,
    });
    await usage({
      requestedModel: 'nvidia/switchyard',
      model: 'openai/gpt-6.2-sol-20261117',
      cost: 8,
    });
    expect(await spend()).toEqual({ [model]: '23' });
  });

  test('excludes private custom usage by its recorded provider and counts every other provider', async () => {
    await usage({ model: 'custom/model', cost: 400, provider: 'custom' });
    await usage({ model: 'kilo/custom/model', cost: 300, provider: 'custom' });
    await usage({ model: 'custom/model', cost: 30, provider: 'custom-public' });
    await usage({ model: 'custom/model', cost: 7, provider: null });
    await usage({ model: 'vendor/a', cost: 2, provider: 'partner' });
    expect(await spend()).toEqual({ 'custom/model': '37', 'vendor/a': '2' });
  });

  test('leaves out auto routing classifier charges, virtual kilo-auto models and batch models', async () => {
    await usage({ model: 'vendor/a', cost: 5 });
    await usage({
      model: 'auto-routing/classifier',
      requestedModel: 'kilo-auto/frontier',
      cost: 9,
    });
    // A classifier charge attributed to its requested model is still left out.
    await usage({ model: 'auto-routing/classifier', requestedModel: 'vendor/a', cost: 9 });
    await usage({ model: 'auto-routing/grader', requestedModel: null, cost: 9 });
    await usage({ model: 'kilo-auto/frontier', requestedModel: null, cost: 9 });
    await usage({ model: 'Kilo-Auto/efficient', cost: 9 });
    await usage({ model: 'vendor/a:batch', cost: 9 });
    await usage({ model: 'vendor/b:BATCH', cost: 9 });
    expect(await spend()).toEqual({ 'vendor/a': '5' });
  });

  test('a row without a served model counts whether or not the classifier has a usage_model row', async () => {
    await usage({ model: null, requestedModel: 'vendor/a', cost: 5 });
    expect(await spend()).toEqual({ 'vendor/a': '5' });
    // Once the classifier has a usage_model row, its charges are still left out.
    await usage({ model: 'auto-routing/classifier', requestedModel: 'vendor/a', cost: 9 });
    expect(await spend()).toEqual({ 'vendor/a': '5' });
  });

  test('keeps integer totals exact beyond the safe JavaScript range', async () => {
    await usage({ model: 'vendor/a', cost: 1 });
    await usage({ model: 'vendor/a', cost: 1, hour: LAST_HOUR });
    await db.execute(sql`UPDATE usage_hourly SET cost_microdollars = 9007199254740993`);
    expect(await spend()).toEqual({ 'vendor/a': '18014398509481986' });
  });

  test('reads built daily days in the same totals', async () => {
    await usage({ model: 'vendor/a', cost: 11, hour: '2026-11-20T01:00:00.000Z' });
    await usage({ model: 'vendor/a', cost: 13, hour: '2026-11-20T22:00:00.000Z' });
    await usage({ model: 'vendor/a', cost: 17, hour: '2026-11-21T05:00:00.000Z' });
    await usage({ model: 'vendor/a', cost: 9_000, hour: '2026-11-20T03:00:00.000Z', isFree: true });
    await rebuildUsageDailyDay('2026-11-20', { db });
    expect(await spend()).toEqual({ 'vendor/a': '41' });
    // Only the daily copy changes, so the total proves that day is read from `usage_daily`.
    await db.execute(sql`UPDATE usage_daily SET cost_microdollars = cost_microdollars * 1000`);
    expect(await spend()).toEqual({ 'vendor/a': '24017' });
  });

  test('an unbuilt hour anywhere in the window makes the totals unavailable', async () => {
    await usage({ model: 'vendor/a', cost: 5 });
    for (const hour of [FIRST_HOUR, '2026-11-25T13:00:00.000Z', LAST_HOUR]) {
      await db.execute(sql`DELETE FROM usage_hourly_hours WHERE hour = ${hour}::timestamptz`);
      expect(await spend()).toBe('coverage');
      await recordUsageHours(hour, new Date(Date.parse(hour) + 3_600_000).toISOString());
    }
    expect(await spend()).toEqual({ 'vendor/a': '5' });
    // Hours outside the window do not affect its coverage.
    await db.execute(
      sql`DELETE FROM usage_hourly_hours WHERE hour = '2026-12-08T00:00:00Z'::timestamptz`
    );
    expect(await spend()).toEqual({ 'vendor/a': '5' });
  });
});
