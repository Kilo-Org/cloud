import { describe, expect, it } from 'vitest';
import {
  AutoRoutingPreviewComparisonContextSchema,
  AutoRoutingPreviewComparisonsSchema,
  AutoRoutingPreviewComparisonUnavailableReasonSchema,
  AutoRoutingPreviewRequestSchema,
  AutoRoutingPreviewResponseSchema,
} from './index';

const measured = {
  model: 'vendor/model',
  variant: 'high',
  accuracy: 0.8,
  avgCostUsd: 0,
  benchmarkRuns: 0,
};
const unmeasured = { ...measured, variant: null, accuracy: null, avgCostUsd: null };
const context = {
  tableVersion: 'v1',
  tableGeneratedAt: '2026-12-01T00:00:00.000Z',
  minAccuracy: 0.7,
  eligibleCandidates: [measured, { ...unmeasured, benchmarkRuns: null }],
  currentModel: { ...measured, benchmarkRuns: 36 },
};
const readContext = (value: unknown) =>
  AutoRoutingPreviewResponseSchema.shape.comparisonContext.parse(value);

describe('preview comparison context', () => {
  it('reads the numbers a worker decided from, including a measured zero', () => {
    expect(AutoRoutingPreviewComparisonContextSchema.parse(context)).toEqual(context);
    expect(readContext(context)).toEqual(context);
  });

  it('reads coverage an older worker did not send as null and keeps its numbers', () => {
    const { benchmarkRuns: _runs, ...older } = measured;
    expect(
      readContext({
        tableVersion: 'v1',
        minAccuracy: 0.7,
        eligibleCandidates: [older],
        currentModel: older,
      })
    ).toEqual({
      tableVersion: 'v1',
      tableGeneratedAt: null,
      minAccuracy: 0.7,
      eligibleCandidates: [{ ...older, benchmarkRuns: null }],
      currentModel: { ...older, benchmarkRuns: null },
    });
  });

  it('reads a context without numbers, or with invalid numbers, as numberless', () => {
    const numberless = {
      tableVersion: 'v1',
      tableGeneratedAt: null,
      minAccuracy: null,
      eligibleCandidates: [],
      currentModel: null,
    };
    expect(
      readContext({ tableVersion: 'v1', eligibleCandidates: [{ model: 'a/b', variant: null }] })
    ).toEqual(numberless);
    expect(
      readContext({ ...context, eligibleCandidates: [{ ...measured, accuracy: 1.5 }] })
    ).toEqual(numberless);
    expect(
      readContext({ ...context, eligibleCandidates: [{ ...measured, benchmarkRuns: 1.5 }] })
    ).toEqual(numberless);
  });

  it('reads a missing or malformed context as absent', () => {
    expect(readContext(undefined)).toBeUndefined();
    expect(readContext({ eligibleCandidates: 'nope' })).toBeUndefined();
  });

  it('accepts a verified current model on the worker request', () => {
    const request = AutoRoutingPreviewRequestSchema.shape.currentModel;
    expect(request.parse({ model: 'a/b', variant: null })).toEqual({ model: 'a/b', variant: null });
    expect(request.safeParse({ model: 'a/b' }).success).toBe(false);
  });

  it('accepts a virtual auto model as the current model on the worker request', () => {
    const request = AutoRoutingPreviewRequestSchema.shape.currentModel;
    expect(request.parse({ model: 'kilo-auto/efficient', variant: null })).toEqual({
      model: 'kilo-auto/efficient',
      variant: null,
    });
  });
});

describe('AutoRoutingPreviewComparisonsSchema', () => {
  const row = {
    model: 'vendor/model',
    variant: null,
    avgCostUsdPerBenchmarkCase: 0,
    taskFit: 'below_threshold',
    benchmarkRuns: 0,
    predicted: true,
    current: false,
  };
  const available = {
    status: 'available',
    tableVersion: 'v1',
    tableGeneratedAt: null,
    candidates: [
      row,
      {
        ...row,
        variant: 'high',
        avgCostUsdPerBenchmarkCase: null,
        taskFit: null,
        benchmarkRuns: null,
        predicted: false,
        current: true,
      },
    ],
  };
  const withCoverage = (benchmarkRuns: unknown, tableGeneratedAt: unknown) => ({
    ...available,
    tableGeneratedAt,
    candidates: [{ ...row, benchmarkRuns }],
  });

  it('parses available comparisons and each unavailable reason', () => {
    expect(AutoRoutingPreviewComparisonsSchema.parse(available)).toEqual(available);
    for (const reason of AutoRoutingPreviewComparisonUnavailableReasonSchema.options) {
      expect(AutoRoutingPreviewComparisonsSchema.parse({ status: 'unavailable', reason })).toEqual({
        status: 'unavailable',
        reason,
      });
    }
    expect(AutoRoutingPreviewComparisonUnavailableReasonSchema.options).toEqual([
      'no_comparison_context',
      'no_benchmark_numbers',
      'policy_check_failed',
    ]);
  });

  it('rejects a bare null, an unknown reason, a negative cost and missing coverage', () => {
    const { benchmarkRuns: _runs, ...withoutRuns } = row;
    const { tableGeneratedAt: _at, ...withoutGeneratedAt } = available;
    for (const value of [
      null,
      { status: 'unavailable', reason: 'version_mismatch' },
      { ...available, candidates: [{ ...row, avgCostUsdPerBenchmarkCase: -1 }] },
      { ...available, candidates: [withoutRuns] },
      withoutGeneratedAt,
      withCoverage(-1, null),
      withCoverage(2.5, null),
      withCoverage(1, ''),
    ]) {
      expect(AutoRoutingPreviewComparisonsSchema.safeParse(value).success).toBe(false);
    }
  });

  it('accepts in the public view every coverage value the worker context accepts', () => {
    const counts = [null, 0, 1, 36, Number.MAX_SAFE_INTEGER, 2 ** 53, -1, 0.5, NaN, Infinity, '3'];
    const times = [null, '2026-12-01T00:00:00.000Z', 'not a date', '', 0, undefined];
    let accepted = 0;
    for (const benchmarkRuns of counts) {
      for (const tableGeneratedAt of times) {
        const parsed = AutoRoutingPreviewComparisonContextSchema.safeParse({
          ...context,
          tableGeneratedAt,
          eligibleCandidates: [{ ...measured, benchmarkRuns }],
        });
        if (!parsed.success) continue;
        accepted++;
        const runs = parsed.data.eligibleCandidates[0]?.benchmarkRuns;
        expect(
          AutoRoutingPreviewComparisonsSchema.safeParse(
            withCoverage(runs, parsed.data.tableGeneratedAt)
          ).success
        ).toBe(true);
      }
    }
    expect(accepted).toBe(20);
  });

  it('describes the consumer caveats', () => {
    const json = JSON.stringify(AutoRoutingPreviewComparisonsSchema.toJSONSchema());
    expect(json).toContain('Zero is a measured value');
    expect(json).toContain('measured more than once');
    expect(json).toContain('pooled estimate');
    expect(json).toContain('unpooled');
    expect(json).toContain('every repetition and errored run');
    expect(json).toContain('not when any candidate was measured');
  });
});
