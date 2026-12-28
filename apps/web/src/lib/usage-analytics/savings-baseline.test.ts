import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { inArray, sql } from 'drizzle-orm';
import { TAXONOMY_ROUTE_KEYS } from '@kilocode/auto-routing-contracts';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import {
  getSavingsBenchmark,
  type SavingsBenchmark,
} from '@kilocode/web-shared/lib/ai-gateway/auto-routing-savings-benchmark';
import { ai_gateway_config, ai_gateway_metadata_cache, modelStats } from '@kilocode/db/schema';
import { OPENROUTER } from '@kilocode/web-shared/lib/ai-gateway/providers/definitions/openrouter';
import { gatewayModelEndpointsUrl } from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-model-metadata';
import { insertTestModelStats } from '@/tests/helpers/model-stats.helper';
import { insertUsageHourly, recordUsageHours } from '@/tests/helpers/usage-hourly.helper';
import { readEligibleModelSpend } from './eligible-model-spend';
import { getSavingsBaseline, SavingsBaselineError } from './savings-baseline';
import { baselineWindow } from './savings-baseline-policy';

jest.mock('@kilocode/web-shared/lib/ai-gateway/auto-routing-savings-benchmark', () => ({
  getSavingsBenchmark: jest.fn(),
}));

jest.mock('./eligible-model-spend', () => {
  const actual = jest.requireActual<{ readEligibleModelSpend: typeof readEligibleModelSpend }>(
    './eligible-model-spend'
  );
  return { ...actual, readEligibleModelSpend: jest.fn(actual.readEligibleModelSpend) };
});

const REPORT_END = new Date('2026-12-08T12:34:56Z');
const LAST_HOUR = '2026-12-07T23:00:00.000Z';
const readBenchmark = jest.mocked(getSavingsBenchmark);
const readSpend = jest.mocked(readEligibleModelSpend);

function usage(
  model: string,
  cost: number,
  hour = '2026-11-20T10:00:00.000Z',
  provider: string | null = 'openrouter'
) {
  return insertUsageHourly({ hour, provider, model, cost });
}

function benchmark(
  routes: Partial<SavingsBenchmark['subtasks']>,
  router: SavingsBenchmark['router'] = 'frontier'
): SavingsBenchmark {
  return {
    router,
    version: 'published-v1',
    publishedAt: null,
    minAccuracy: 0.8,
    subtasks: Object.fromEntries(
      TAXONOMY_ROUTE_KEYS.map(route => [route, routes[route] ?? []])
    ) as SavingsBenchmark['subtasks'],
  };
}

/** A published default pair for each of `models` in every subtask. */
function covering(models: string[], router: SavingsBenchmark['router'] = 'frontier') {
  return benchmark(
    Object.fromEntries(
      TAXONOMY_ROUTE_KEYS.map(route => [
        route,
        models.map(model => ({ model, variant: null, accuracy: 0.9, avgCostUsd: 0.1 })),
      ])
    ),
    router
  );
}

async function baselineModel() {
  return (await getSavingsBaseline({ reportEnd: REPORT_END, router: 'frontier' }))?.model ?? null;
}

beforeEach(async () => {
  await cleanupDbForTest();
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  await recordUsageHours('2026-11-07T00:00:00.000Z', '2026-12-09T00:00:00.000Z');
  readBenchmark.mockReset();
  readBenchmark.mockResolvedValue(covering(['vendor/a', 'vendor/b', 'vendor/c']));
  readSpend.mockClear();
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('getSavingsBaseline', () => {
  test('matches the ranked model in each subtask of one published snapshot, with its bar', async () => {
    await usage('vendor/a', 30);
    await usage('vendor/b', 20);
    const winner = { model: 'vendor/a', variant: null, accuracy: 0.9, avgCostUsd: 0.25 };
    readBenchmark.mockResolvedValue(
      benchmark({
        'implementation/code_generation': [
          { model: 'vendor/a', variant: 'high', accuracy: 0.95, avgCostUsd: 0.5 },
          winner,
        ],
        // A covered lower-ranked model never stands in for the baseline model.
        'debugging/bug_fixing': [
          { model: 'vendor/b', variant: null, accuracy: 0.9, avgCostUsd: 0.1 },
        ],
      })
    );
    const result = await getSavingsBaseline({ reportEnd: REPORT_END, router: 'frontier' });
    expect(readBenchmark.mock.calls).toEqual([['frontier']]);
    expect(result).toMatchObject({
      model: 'vendor/a',
      router: 'frontier',
      benchmarkVersion: 'published-v1',
      minAccuracy: 0.8,
    });
    expect(result?.subtasks['implementation/code_generation']).toBe(winner);
    expect(result?.subtasks['debugging/bug_fixing']).toBeNull();
    expect(Object.keys(result?.subtasks ?? {})).toEqual(TAXONOMY_ROUTE_KEYS);
  });

  test('excludes free spend before ranking, and only a first-place tie has no baseline', async () => {
    await insertUsageHourly({
      hour: '2026-11-20T10:00:00.000Z',
      model: 'vendor/c',
      cost: 9_000,
      isFree: true,
    });
    await usage('vendor/a', 50);
    await usage('vendor/b', 50);
    expect(await baselineModel()).toBeNull();
    await usage('vendor/b', 1, LAST_HOUR);
    expect(await baselineModel()).toBe('vendor/b');
    // Spend outside the window cannot change the rank.
    await usage('vendor/a', 500, '2026-12-08T00:00:00.000Z');
    expect(await baselineModel()).toBe('vendor/b');
  });

  test('each no-baseline case is null, and a rank without an answer skips the benchmark', async () => {
    // No positive spend.
    expect(await baselineModel()).toBeNull();
    // Spend only on usage that never ranks.
    await usage('auto-routing/classifier', 30);
    await usage('vendor/a:batch', 30);
    await usage('vendor/a', 30, undefined, 'custom');
    expect(await baselineModel()).toBeNull();
    expect(readBenchmark).not.toHaveBeenCalled();
    await usage('vendor/a', 30);
    await usage('vendor/b', 20);
    // No published benchmark.
    readBenchmark.mockResolvedValue(null);
    expect(await baselineModel()).toBeNull();
    // The ranked model has no default pair in any subtask; a covered runner-up does not count.
    readBenchmark.mockResolvedValue(
      benchmark({
        'implementation/code_generation': [
          { model: 'vendor/a', variant: 'high', accuracy: 0.9, avgCostUsd: 0.5 },
          { model: 'vendor/b', variant: null, accuracy: 0.9, avgCostUsd: 0.1 },
        ],
      })
    );
    expect(await baselineModel()).toBeNull();
  });

  test('private custom spend never ranks, and public custom spend under the same id does', async () => {
    // No custom model definition is read; only the provider recorded with its usage counts.
    readBenchmark.mockResolvedValue(covering(['custom/model', 'kilo/custom/model', 'vendor/a']));
    await usage('custom/model', 400, undefined, 'custom');
    await usage('kilo/custom/model', 300, undefined, 'custom');
    await usage('custom/model', 30, undefined, 'custom-public');
    await usage('vendor/a', 50);
    expect(await baselineModel()).toBe('vendor/a');
    await usage('custom/model', 30, LAST_HOUR, 'custom-public');
    expect(await baselineModel()).toBe('custom/model');
  });

  test('partner spend and spend without a provider rank', async () => {
    await usage('vendor/a', 30, undefined, 'partner');
    await usage('vendor/a', 30, undefined, null);
    await usage('vendor/b', 50);
    expect(await baselineModel()).toBe('vendor/a');
  });

  test('the same spend picks the same winner whatever the pricing, availability, Vercel overrides and model stats', async () => {
    await usage('vendor/a', 50);
    await usage('vendor/b', 20);
    await insertUsageHourly({
      hour: '2026-11-20T10:00:00.000Z',
      provider: 'vercel',
      model: 'alibaba/x',
      requestedModel: 'vendor/c',
      cost: 10,
    });
    const window = baselineWindow(REPORT_END);
    const expected = new Map([
      ['vendor/a', BigInt(50)],
      ['vendor/b', BigInt(20)],
      ['vendor/c', BigInt(10)],
    ]);
    const unchanged = async () => {
      expect(await baselineModel()).toBe('vendor/a');
      expect(await readEligibleModelSpend(window)).toEqual(expected);
    };
    await unchanged();
    // Today the winner is free, unavailable and overridden, and the others are remapped.
    await db.insert(ai_gateway_config).values({
      id: 1,
      config: {},
      custom_pricing: { free_models: ['vendor/a'], expensive_models: ['vendor/b'] },
      unavailable_models: { models: ['vendor/a'] },
      vercel_model_id_overrides: {
        overrides: [
          { openrouter_model_id: 'vendor/a', vercel_model_id: 'vendor/b' },
          { openrouter_model_id: 'vendor/b', vercel_model_id: 'alibaba/x' },
        ],
      },
    });
    await unchanged();
    // Its stored provider price is now zero.
    await db.insert(ai_gateway_metadata_cache).values({
      url: gatewayModelEndpointsUrl(OPENROUTER, 'vendor/a'),
      data: { data: { endpoints: [{ pricing: { prompt: '0', completion: '0' } }] } },
    });
    await unchanged();
    // `insertTestModelStats` stores every row as not stealth, so the flags are set explicitly.
    const setStealth = async (ids: string[], isStealth: boolean) => {
      const updated = await db
        .update(modelStats)
        .set({ isStealth })
        .where(inArray(modelStats.openrouterId, ids))
        .returning({ id: modelStats.openrouterId });
      expect(updated).toHaveLength(ids.length);
    };
    // The winner has no model stats, and the others are flagged stealth.
    await insertTestModelStats({ openrouterId: 'vendor/b' });
    await insertTestModelStats({ openrouterId: 'vendor/c' });
    await setStealth(['vendor/b', 'vendor/c'], true);
    await unchanged();
    // The winner is flagged stealth, and the others are not.
    await insertTestModelStats({ openrouterId: 'vendor/a' });
    await setStealth(['vendor/a'], true);
    await setStealth(['vendor/b', 'vendor/c'], false);
    await unchanged();
  });

  test('an unbuilt hour in the window rejects with the coverage code', async () => {
    await usage('vendor/a', 50);
    await db.execute(sql`DELETE FROM usage_hourly_hours WHERE hour = ${LAST_HOUR}::timestamptz`);
    const rejection = baselineModel();
    await expect(rejection).rejects.toEqual(new SavingsBaselineError('coverage'));
    await expect(rejection).rejects.toHaveProperty(
      'message',
      'Savings baseline window not fully built'
    );
    expect(readBenchmark).not.toHaveBeenCalled();
  });

  test('a benchmark read failure rejects with the original error', async () => {
    await usage('vendor/a', 50);
    for (const failure of [
      new Error('Savings benchmark unavailable for frontier (status 503)'),
      new DOMException('The operation was aborted due to timeout', 'TimeoutError'),
    ]) {
      readBenchmark.mockRejectedValueOnce(failure);
      await expect(baselineModel()).rejects.toBe(failure);
    }
  });

  test('spend and reportEnd failures reject before the benchmark read', async () => {
    await usage('vendor/a', 50);
    readSpend.mockRejectedValueOnce(new Error('canceling statement due to statement timeout'));
    const rejection = baselineModel();
    await expect(rejection).rejects.toEqual(new SavingsBaselineError('spend'));
    await expect(rejection).rejects.toHaveProperty('message', 'Savings baseline spend read failed');
    await expect(rejection).rejects.not.toHaveProperty('cause');

    await expect(
      getSavingsBaseline({ reportEnd: new Date('invalid'), router: 'frontier' })
    ).rejects.toThrow(RangeError);
    expect(readBenchmark).not.toHaveBeenCalled();
  });

  test('concurrent reads for both routers share one rank and read each benchmark once', async () => {
    await usage('vendor/a', 50);
    readBenchmark.mockImplementation(async router => covering(['vendor/a'], router));
    const [frontier, efficient] = await Promise.all([
      getSavingsBaseline({ reportEnd: REPORT_END, router: 'frontier' }),
      getSavingsBaseline({ reportEnd: REPORT_END, router: 'efficient' }),
    ]);
    expect([frontier?.router, efficient?.router]).toEqual(['frontier', 'efficient']);
    expect([frontier?.model, efficient?.model]).toEqual(['vendor/a', 'vendor/a']);
    expect(readSpend).toHaveBeenCalledTimes(1);
    expect(readBenchmark.mock.calls).toEqual([['frontier'], ['efficient']]);
    // A settled rank is not reused.
    await getSavingsBaseline({ reportEnd: REPORT_END, router: 'frontier' });
    expect(readSpend).toHaveBeenCalledTimes(2);
  });

  test('concurrent reads of different windows rank separately', async () => {
    await usage('vendor/a', 50, '2026-11-20T10:00:00.000Z');
    await usage('vendor/b', 80, LAST_HOUR);
    const [earlier, later] = await Promise.all([
      getSavingsBaseline({ reportEnd: new Date('2026-12-07T12:00:00Z'), router: 'frontier' }),
      getSavingsBaseline({ reportEnd: REPORT_END, router: 'frontier' }),
    ]);
    expect([earlier?.model, later?.model]).toEqual(['vendor/a', 'vendor/b']);
    expect(readSpend.mock.calls.map(([window]) => window.end).sort()).toEqual([
      '2026-12-07T00:00:00.000Z',
      '2026-12-08T00:00:00.000Z',
    ]);
  });

  test('a failed rank is not reused by a later read of the same window', async () => {
    await usage('vendor/a', 50);
    readSpend.mockRejectedValueOnce(new Error('canceling statement due to statement timeout'));
    await expect(baselineModel()).rejects.toEqual(new SavingsBaselineError('spend'));
    expect(await baselineModel()).toBe('vendor/a');
    expect(readSpend).toHaveBeenCalledTimes(2);
  });

  test('a Vercel row with a distinct served id ranks under its requested id', async () => {
    // The served id is benchmarked too, so served-model attribution would make it win.
    await insertUsageHourly({
      hour: '2026-11-20T10:00:00.000Z',
      provider: 'vercel',
      model: 'alibaba/x',
      requestedModel: 'qwen/x',
      cost: 9000,
    });
    await usage('alibaba/x', 5);
    readBenchmark.mockResolvedValue(covering(['qwen/x', 'alibaba/x']));
    expect(await baselineModel()).toBe('qwen/x');
  });
});
