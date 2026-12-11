import { describe, expect, it } from 'vitest';
import {
  AutoRoutingPreviewComparisonContextSchema,
  AutoRoutingPreviewComparisonsSchema,
  AutoRoutingPreviewComparisonUnavailableReasonSchema,
  AutoRoutingPreviewRequestSchema,
  AutoRoutingPreviewResponseSchema,
} from './index';

const measured = { model: 'vendor/model', variant: 'high', accuracy: 0.8, avgCostUsd: 0 };
const context = {
  tableVersion: 'v1',
  minAccuracy: 0.7,
  eligibleCandidates: [measured, { ...measured, variant: null, accuracy: null, avgCostUsd: null }],
  currentModel: null,
};
const readContext = (value: unknown) =>
  AutoRoutingPreviewResponseSchema.shape.comparisonContext.parse(value);

describe('preview comparison context', () => {
  it('reads the numbers a worker decided from, including a measured zero', () => {
    expect(AutoRoutingPreviewComparisonContextSchema.parse(context)).toEqual(context);
    expect(readContext(context)).toEqual(context);
  });

  it('reads a context without numbers, or with invalid numbers, as numberless', () => {
    const numberless = {
      tableVersion: 'v1',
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
});

describe('AutoRoutingPreviewComparisonsSchema', () => {
  const available = {
    status: 'available',
    tableVersion: 'v1',
    candidates: [
      {
        model: 'vendor/model',
        variant: null,
        avgCostUsdPerBenchmarkCase: 0,
        taskFit: 'below_threshold',
        predicted: true,
        current: false,
      },
      {
        model: 'vendor/model',
        variant: 'high',
        avgCostUsdPerBenchmarkCase: null,
        taskFit: null,
        predicted: false,
        current: true,
      },
    ],
  };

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

  it('rejects a bare null, an unknown reason and a negative cost', () => {
    for (const value of [
      null,
      { status: 'unavailable', reason: 'version_mismatch' },
      {
        ...available,
        candidates: [{ ...available.candidates[0], avgCostUsdPerBenchmarkCase: -1 }],
      },
    ]) {
      expect(AutoRoutingPreviewComparisonsSchema.safeParse(value).success).toBe(false);
    }
  });

  it('describes the consumer caveats', () => {
    const json = JSON.stringify(AutoRoutingPreviewComparisonsSchema.toJSONSchema());
    expect(json).toContain('Zero is a measured value');
    expect(json).toContain('measured more than once');
    expect(json).toContain('pooled estimate');
    expect(json).toContain('unpooled');
  });
});
