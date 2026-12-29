import { describe, expect, test } from 'vitest';

import { type UsageBenchmarkCharges } from '@/lib/hooks/use-usage-analytics';

import { benchmarkChargeRows, shouldShowBenchmarkCharges } from './benchmark-charges';

const ROUTER_A = '00000000-0000-4000-8000-000000000001';
const ROUTER_B = '00000000-0000-4000-8000-000000000002';

function output(overrides: Partial<UsageBenchmarkCharges> = {}): UsageBenchmarkCharges {
  return {
    status: 'ok',
    totalCostMicrodollars: 2_000_000,
    totalRequestCount: 10,
    hasMorePools: false,
    pools: [
      {
        projectId: `Auto-routing benchmarks / user/faq-bot/${ROUTER_A}`,
        poolSlug: 'faq-bot',
        routerId: ROUTER_A,
        poolScope: 'user',
        costMicrodollars: 2_000_000,
        requestCount: 10,
        models: [
          { model: 'acme/model-a', costMicrodollars: 1_000_000, requestCount: 6 },
          { model: 'acme/model-b', costMicrodollars: 500_000, requestCount: 2 },
        ],
        otherModelsCostMicrodollars: 500_000,
        otherModelsRequestCount: 2,
      },
    ],
    ...overrides,
  };
}

describe('benchmarkChargeRows', () => {
  test('returns no rows for absent or empty output', () => {
    expect(benchmarkChargeRows(undefined)).toEqual([]);
    expect(benchmarkChargeRows(output({ status: 'empty', pools: [] }))).toEqual([]);
  });

  test('reads pool totals from the server instead of re-summing models', () => {
    const rows = benchmarkChargeRows(output());
    expect(rows.map(row => row.kind)).toEqual(['pool', 'model', 'model', 'other']);
    expect(rows[0]).toMatchObject({
      key: `Auto-routing benchmarks / user/faq-bot/${ROUTER_A}`,
      label: 'faq-bot',
      costMicrodollars: 2_000_000,
      requestCount: 10,
    });
    expect(rows[1]).toMatchObject({
      key: `Auto-routing benchmarks / user/faq-bot/${ROUTER_A}:acme/model-a`,
      label: 'acme/model-a',
      costMicrodollars: 1_000_000,
      requestCount: 6,
    });
    expect(rows[3]).toMatchObject({
      key: `Auto-routing benchmarks / user/faq-bot/${ROUTER_A}:other`,
      costMicrodollars: 500_000,
      requestCount: 2,
    });
  });

  test('adds the other-models row whenever either remainder field is non-zero', () => {
    const base = output().pools[0];
    if (base === undefined) {
      throw new Error('expected fixture pool');
    }
    const zeroRemainder = benchmarkChargeRows(
      output({
        pools: [
          {
            ...base,
            otherModelsCostMicrodollars: 0,
            otherModelsRequestCount: 0,
          },
        ],
      })
    );
    expect(zeroRemainder.filter(row => row.kind === 'other')).toHaveLength(0);

    const requestOnlyRemainder = benchmarkChargeRows(
      output({
        pools: [
          {
            ...base,
            otherModelsCostMicrodollars: 0,
            otherModelsRequestCount: 1,
          },
        ],
      })
    );
    expect(requestOnlyRemainder.filter(row => row.kind === 'other')).toHaveLength(1);
  });

  test('disambiguates duplicate pool slugs with a short router id suffix', () => {
    const base = output().pools[0];
    if (base === undefined) {
      throw new Error('expected fixture pool');
    }
    const rows = benchmarkChargeRows(
      output({
        pools: [
          base,
          {
            ...base,
            projectId: `Auto-routing benchmarks / org/faq-bot/${ROUTER_B}`,
            routerId: ROUTER_B,
            poolScope: 'org',
          },
          {
            ...base,
            projectId: `Auto-routing benchmarks / org/unique/${ROUTER_B}`,
            poolSlug: 'unique',
            routerId: ROUTER_B,
          },
        ],
      })
    );
    const poolRows = rows.filter(row => row.kind === 'pool');
    expect(poolRows.map(row => row.label)).toEqual([
      `faq-bot (${ROUTER_A.slice(-8)})`,
      `faq-bot (${ROUTER_B.slice(-8)})`,
      'unique',
    ]);
    expect(new Set(poolRows.map(row => row.label)).size).toBe(3);
    expect(new Set(poolRows.map(row => row.key)).size).toBe(3);
  });
});

describe('shouldShowBenchmarkCharges', () => {
  test('shows a successful populated read even without an error', () => {
    expect(shouldShowBenchmarkCharges(output(), null)).toBe(true);
  });

  test('shows the section when the benchmark widget fails', () => {
    const failure = { data: { code: 'INTERNAL_SERVER_ERROR', message: 'failed' } };
    expect(shouldShowBenchmarkCharges(output({ status: 'empty', pools: [] }), failure)).toBe(true);
    expect(shouldShowBenchmarkCharges(undefined, failure)).toBe(true);
  });

  test('stays hidden for an empty read without an error', () => {
    expect(shouldShowBenchmarkCharges(output({ status: 'empty', pools: [] }), null)).toBe(false);
    expect(shouldShowBenchmarkCharges(undefined, null)).toBe(false);
  });
});
