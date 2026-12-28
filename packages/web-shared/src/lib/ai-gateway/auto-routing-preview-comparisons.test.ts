import {
  AutoRoutingPreviewComparisonsSchema,
  AutoRoutingPreviewResponseSchema,
  type AutoRoutingPreviewComparisonContext,
} from '@kilocode/auto-routing-contracts';
import { getPreviewCandidateComparisons } from '@kilocode/web-shared/lib/ai-gateway/auto-routing-preview-comparisons';

const context: AutoRoutingPreviewComparisonContext = {
  tableVersion: 'published-v1',
  tableGeneratedAt: '2026-12-01T00:00:00.000Z',
  minAccuracy: 0.8,
  eligibleCandidates: [
    { model: 'vendor/model', variant: 'high', accuracy: 0.8, avgCostUsd: 0.012, benchmarkRuns: 36 },
    { model: 'vendor/free', variant: null, accuracy: 0, avgCostUsd: 0, benchmarkRuns: 0 },
    {
      model: 'vendor/model',
      variant: 'medium',
      accuracy: null,
      avgCostUsd: null,
      benchmarkRuns: null,
    },
    { model: 'vendor/model', variant: 'high', accuracy: 0.8, avgCostUsd: 0.5, benchmarkRuns: 99 },
  ],
  currentModel: null,
};
const allowAll = jest.fn(async (_ids: readonly string[]) => new Set<string>());
const preview = {
  comparisonContext: context,
  predictedModel: { model: 'vendor/model', variant: 'high' },
  currentModel: null,
  deniedModels: allowAll,
};

beforeEach(() => allowAll.mockClear());

it('labels the numbers the worker decided from, in routing order and unique by pair', async () => {
  const result = await getPreviewCandidateComparisons(preview);
  expect(result).toEqual({
    status: 'available',
    tableVersion: 'published-v1',
    tableGeneratedAt: '2026-12-01T00:00:00.000Z',
    candidates: [
      {
        model: 'vendor/model',
        variant: 'high',
        avgCostUsdPerBenchmarkCase: 0.012,
        taskFit: 'meets_threshold',
        benchmarkRuns: 36,
        predicted: true,
        current: false,
      },
      {
        model: 'vendor/free',
        variant: null,
        avgCostUsdPerBenchmarkCase: 0,
        taskFit: 'below_threshold',
        benchmarkRuns: 0,
        predicted: false,
        current: false,
      },
      {
        model: 'vendor/model',
        variant: 'medium',
        avgCostUsdPerBenchmarkCase: null,
        taskFit: null,
        benchmarkRuns: null,
        predicted: false,
        current: false,
      },
    ],
  });
  expect(AutoRoutingPreviewComparisonsSchema.parse(result)).toEqual(result);
});

it("applies the caller's routing policy to the worker's candidates", async () => {
  const deniedModels = jest.fn(async () => new Set(['vendor/model']));
  const result = await getPreviewCandidateComparisons({ ...preview, deniedModels });
  expect(deniedModels).toHaveBeenCalledWith([
    'vendor/model',
    'vendor/free',
    'vendor/model',
    'vendor/model',
  ]);
  expect(result).toMatchObject({
    status: 'available',
    candidates: [{ model: 'vendor/free', variant: null }],
  });
});

it('appends the verified current model with the numbers the worker sent for it', async () => {
  const result = await getPreviewCandidateComparisons({
    ...preview,
    comparisonContext: {
      ...context,
      eligibleCandidates: [],
      currentModel: {
        model: 'vendor/current',
        variant: null,
        accuracy: 0.9,
        avgCostUsd: 0.035,
        benchmarkRuns: 12,
      },
    },
    currentModel: { model: 'vendor/current', variant: null },
  });
  expect(result).toMatchObject({
    status: 'available',
    candidates: [
      {
        model: 'vendor/current',
        variant: null,
        avgCostUsdPerBenchmarkCase: 0.035,
        taskFit: 'meets_threshold',
        benchmarkRuns: 12,
        predicted: false,
        current: true,
      },
    ],
  });
});

it('marks the exact current pair in place and keeps other variants separate', async () => {
  const result = await getPreviewCandidateComparisons({
    ...preview,
    currentModel: { model: 'vendor/model', variant: 'medium' },
  });
  if (result.status !== 'available') throw new Error('expected comparisons');
  expect(result.candidates.filter(candidate => candidate.current)).toEqual([
    expect.objectContaining({ model: 'vendor/model', variant: 'medium' }),
  ]);
  expect(result.candidates).toHaveLength(3);
});

it('does not append a current model the worker did not measure or did not echo', async () => {
  for (const measured of [
    null,
    { model: 'vendor/other', variant: null, accuracy: 0.9, avgCostUsd: 0.1, benchmarkRuns: 3 },
  ]) {
    const result = await getPreviewCandidateComparisons({
      ...preview,
      comparisonContext: { ...context, eligibleCandidates: [], currentModel: measured },
      currentModel: { model: 'vendor/current', variant: null },
    });
    expect(result).toMatchObject({ status: 'available', candidates: [] });
  }
});

it('reports a known empty candidate list as available with no rows', async () => {
  await expect(
    getPreviewCandidateComparisons({
      ...preview,
      comparisonContext: { ...context, eligibleCandidates: [] },
    })
  ).resolves.toMatchObject({ status: 'available', candidates: [] });
});

it('returns null coverage for a worker that predates it and keeps the numbers', async () => {
  const older = AutoRoutingPreviewResponseSchema.shape.comparisonContext.parse({
    tableVersion: 'published-v1',
    minAccuracy: 0.8,
    eligibleCandidates: [{ model: 'vendor/model', variant: 'high', accuracy: 0.8, avgCostUsd: 0 }],
    currentModel: null,
  });
  await expect(
    getPreviewCandidateComparisons({ ...preview, comparisonContext: older ?? null })
  ).resolves.toEqual({
    status: 'available',
    tableVersion: 'published-v1',
    tableGeneratedAt: null,
    candidates: [
      {
        model: 'vendor/model',
        variant: 'high',
        avgCostUsdPerBenchmarkCase: 0,
        taskFit: 'meets_threshold',
        benchmarkRuns: null,
        predicted: true,
        current: false,
      },
    ],
  });
});

it('reports no_comparison_context when the worker sent none', async () => {
  await expect(
    getPreviewCandidateComparisons({ ...preview, comparisonContext: null })
  ).resolves.toEqual({ status: 'unavailable', reason: 'no_comparison_context' });
  expect(allowAll).not.toHaveBeenCalled();
});

it('reports no_benchmark_numbers for a worker that predates them, never a stale number', async () => {
  const legacy = AutoRoutingPreviewResponseSchema.shape.comparisonContext.parse({
    tableVersion: 'published-v1',
    eligibleCandidates: [{ model: 'vendor/model', variant: 'high' }],
  });
  await expect(
    getPreviewCandidateComparisons({ ...preview, comparisonContext: legacy })
  ).resolves.toEqual({ status: 'unavailable', reason: 'no_benchmark_numbers' });
  expect(allowAll).not.toHaveBeenCalled();
});

it('reports policy_check_failed without exposing the error', async () => {
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    const result = await getPreviewCandidateComparisons({
      ...preview,
      deniedModels: async () => {
        throw new Error('private details');
      },
    });
    expect(result).toEqual({ status: 'unavailable', reason: 'policy_check_failed' });
    expect(warn).toHaveBeenCalledWith('Auto routing preview comparison candidates unavailable', {
      reason: 'policy_failed',
    });
  } finally {
    warn.mockRestore();
  }
});
