import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { sql } from 'drizzle-orm';
import { TAXONOMY_ROUTE_KEYS } from '@kilocode/auto-routing-contracts';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import {
  getSavingsBenchmark,
  type SavingsBenchmark,
} from '@kilocode/web-shared/lib/ai-gateway/auto-routing-savings-benchmark';
import { catalogFixture, storeCatalog } from '@/tests/helpers/paid-eligibility.helper';
import { insertUsageHourly, recordUsageHours } from '@/tests/helpers/usage-hourly.helper';
import { readEligibleModelSpend } from './eligible-model-spend';
import { getSavingsBaseline, SavingsBaselineError } from './savings-baseline';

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

function usage(model: string, cost: number, hour = '2026-11-20T10:00:00.000Z') {
  return insertUsageHourly({ hour, provider: 'openrouter', model, cost });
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
  jest.spyOn(global, 'fetch').mockRejectedValue(new Error('No upstream reads allowed'));
  await recordUsageHours('2026-11-07T00:00:00.000Z', '2026-12-09T00:00:00.000Z');
  await storeCatalog(catalogFixture(['vendor/a', 'vendor/b', 'vendor/c']));
  readBenchmark.mockReset();
  readBenchmark.mockResolvedValue(covering(['vendor/a', 'vendor/b', 'vendor/c']));
  readSpend.mockClear();
});

afterEach(() => {
  expect(global.fetch).not.toHaveBeenCalled();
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

  test('excludes free and stealth spend before ranking, and only a first-place tie has no baseline', async () => {
    const f = catalogFixture(['vendor/a', 'vendor/b', 'vendor/hidden', 'vendor/a:free']);
    f.stats = f.stats.map(row => ({ ...row, isStealth: row.openrouterId === 'vendor/hidden' }));
    await storeCatalog(f);
    readBenchmark.mockResolvedValue(covering(['vendor/a', 'vendor/b', 'vendor/hidden']));
    await usage('vendor/hidden', 9_000);
    await usage('vendor/a:free', 9_000);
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
    // No eligible paid model.
    await storeCatalog(catalogFixture([]));
    expect(await baselineModel()).toBeNull();
    expect(readBenchmark).not.toHaveBeenCalled();
    await storeCatalog(catalogFixture(['vendor/a', 'vendor/b']));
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

  test('a private custom model with the top spend never becomes the baseline', async () => {
    const definition = {
      display_name: 'Private custom',
      context_length: 10000,
      max_completion_tokens: 1000,
      base_url: 'https://example.test/v1',
      model_id: 'upstream',
      organization_ids: ['00000000-0000-4000-8000-000000000001'],
      pricing: [
        {
          start_context_length: 0,
          pricing: {
            prompt_per_million: 1,
            completion_per_million: 0,
            input_cache_read_per_million: null,
            input_cache_write_per_million: null,
          },
        },
      ],
    };
    const f = catalogFixture(['vendor/a', 'vendor/b']);
    f.customModels.push({ public_id: 'custom/private', definition });
    f.stats.push({ openrouterId: 'custom/private', isStealth: false });
    await storeCatalog(f);
    readBenchmark.mockResolvedValue(covering(['custom/private', 'vendor/a', 'vendor/b']));
    await usage('custom/private', 100);
    await usage('vendor/a', 50);
    await usage('vendor/b', 20);
    expect(await baselineModel()).toBe('vendor/a');
  });

  test('an unbuilt hour in the window rejects with the coverage code', async () => {
    await usage('vendor/a', 50);
    await db.execute(sql`DELETE FROM usage_hourly_hours WHERE hour = ${LAST_HOUR}::timestamptz`);
    await expect(baselineModel()).rejects.toEqual(new SavingsBaselineError('coverage'));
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

  test('catalog, spend and reportEnd failures reject before the benchmark read', async () => {
    const unavailable = catalogFixture(['vendor/a']);
    unavailable.stats = [];
    await storeCatalog(unavailable);
    const rejection = baselineModel();
    await expect(rejection).rejects.toEqual(new SavingsBaselineError('catalog'));
    await expect(rejection).rejects.not.toHaveProperty('cause');
    expect(readSpend).not.toHaveBeenCalled();

    await storeCatalog(catalogFixture(['vendor/a']));
    readSpend.mockRejectedValueOnce(new Error('canceling statement due to statement timeout'));
    await expect(baselineModel()).rejects.toEqual(new SavingsBaselineError('spend'));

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

  test('a stealth Vercel-only model with a distinct served id is never the baseline', async () => {
    const f = catalogFixture(['vendor/a']);
    f.models.vercel = [
      {
        id: 'alibaba/hidden',
        name: 'alibaba/hidden',
        type: 'language',
        modalities: { input: ['text'], output: ['text'] },
      },
    ];
    f.endpoints.vercel.set('alibaba/hidden', {
      data: { endpoints: [{ pricing: { prompt: '1', completion: '0' } }] },
    });
    f.stats.push({ openrouterId: 'qwen/hidden', isStealth: true });
    await storeCatalog(f);
    await insertUsageHourly({
      hour: '2026-11-20T10:00:00.000Z',
      provider: 'vercel',
      model: 'alibaba/hidden',
      cost: 9000,
    });
    await usage('vendor/a', 5);
    readBenchmark.mockResolvedValue(covering(['vendor/a', 'qwen/hidden']));
    expect(await baselineModel()).toBe('vendor/a');
  });
});
