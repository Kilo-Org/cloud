import { describe, expect, it } from '@jest/globals';
import type { RequestLogRow } from '@/components/organizations/request-logs/RequestLogDetailsSheet';
import {
  autoModelPeriodDateRange,
  buildComparisonOptions,
  buildCumulativeCostSeries,
  buildSimpleUsageBars,
  buildStackedTaskUsage,
  buildTaskModelRows,
  computeBenchmarkQualitySummary,
  filterAutoModelRequests,
  strategyFilterModels,
  subtaskLabel,
  taskLabel,
  type AutoRoutingDailySavings,
  type AutoRoutingSummary,
  type AutoRoutingTable,
} from './auto-model-dashboard-data';

const SAMPLE_SUMMARY: AutoRoutingSummary = {
  costMicrodollars: 3_500_000_000,
  requestCount: 30_000,
  inputTokens: 0,
  outputTokens: 0,
  cacheWriteTokens: 0,
  cacheHitTokens: 0,
  errorCount: 100,
  cancelledCount: 0,
  totalLatencyMs: 0,
  totalGenerationTimeMs: 0,
  latencyCount: 0,
  generationTimeCount: 0,
  totalTokens: 0,
  distinctUsers: 64,
  errorRate: 0.003,
  avgLatencyMs: 0,
  avgGenerationTimeMs: 0,
  costPerRequest: 116_666,
  tokensPerRequest: 0,
  cacheHitRatio: 0,
  outputInputRatio: 0,
  effectiveGranularity: 'day',
  usageSelection: {
    auto: {
      requestCount: 18_930,
      costMicrodollars: 2_412_000_000,
      errorCount: 20,
      costPerRequest: 127_416,
      requestsWithoutErrors: 18_910,
      distinctUsers: 41,
    },
    manual: {
      requestCount: 10_000,
      costMicrodollars: 1_000_000_000,
      errorCount: 80,
      costPerRequest: 100_000,
      requestsWithoutErrors: 9_920,
      distinctUsers: 50,
    },
    unknown: {
      requestCount: 1_000,
      costMicrodollars: 80_000_000,
      errorCount: 0,
      costPerRequest: 80_000,
      requestsWithoutErrors: 1_000,
      distinctUsers: 5,
    },
    classifier: {
      requestCount: 70,
      costMicrodollars: 8_000_000,
      errorCount: 0,
      costPerRequest: 114_285,
      requestsWithoutErrors: 70,
    },
  },
};

const SAMPLE_SAVINGS: AutoRoutingDailySavings = {
  dataAvailableSince: '2026-12-01T00:00:00.000Z',
  days: [
    { day: '2026-12-10', coveredHours: 24, expectedHours: 24, partial: false },
    { day: '2026-12-11', coveredHours: 12, expectedHours: 24, partial: true },
  ],
  cells: [
    {
      day: '2026-12-10',
      subtask: 'implementation/feature_development',
      router: 'efficient',
      answerCount: 100,
      billedCostMicrodollars: 3_000_000,
      baselineCostMicrodollars: 8_000_000,
      savingsMicrodollars: 5_000_000,
      cumulativeSavingsMicrodollars: 5_000_000,
    },
    {
      day: '2026-12-11',
      subtask: 'debugging/bug_fixing',
      router: 'frontier',
      answerCount: 50,
      billedCostMicrodollars: 4_000_000,
      baselineCostMicrodollars: 6_000_000,
      savingsMicrodollars: 2_000_000,
      cumulativeSavingsMicrodollars: 2_000_000,
    },
  ],
  notEstimatedCostMicrodollars: 500_000,
  baselines: [
    {
      router: 'efficient',
      benchmarkVersion: 'v1',
      minAccuracy: 0.8,
      subtasks: [
        {
          subtask: 'implementation/feature_development',
          accuracy: 0.88,
          costPerAnswerMicrodollars: 80_000,
        },
      ],
    },
    {
      router: 'frontier',
      benchmarkVersion: 'v1',
      minAccuracy: 0.85,
      subtasks: [
        {
          subtask: 'debugging/bug_fixing',
          accuracy: 0.91,
          costPerAnswerMicrodollars: 120_000,
        },
      ],
    },
  ],
  baselineUnavailableReason: null,
};

const SAMPLE_TABLE: AutoRoutingTable = {
  effectiveGranularity: 'day',
  rows: [
    {
      datetime: '2026-12-10T00:00:00.000Z',
      dimensions: {
        taskType: 'implementation',
        subtaskType: 'feature_development',
        model: 'deepseek/deepseek-v3',
      },
      costMicrodollars: 3_000_000,
      requestCount: 100,
      inputTokens: 0,
      outputTokens: 0,
      cacheWriteTokens: 0,
      cacheHitTokens: 0,
      errorCount: 0,
    },
    {
      datetime: '2026-12-11T00:00:00.000Z',
      dimensions: {
        taskType: 'implementation',
        subtaskType: 'code_generation',
        model: 'anthropic/claude-sonnet-4.6',
      },
      costMicrodollars: 2_000_000,
      requestCount: 50,
      inputTokens: 0,
      outputTokens: 0,
      cacheWriteTokens: 0,
      cacheHitTokens: 0,
      errorCount: 0,
    },
    {
      datetime: '2026-12-11T00:00:00.000Z',
      dimensions: {
        taskType: 'unknown',
        subtaskType: 'unknown',
        model: 'anthropic/claude-sonnet-4.6',
      },
      costMicrodollars: 500_000,
      requestCount: 50,
      inputTokens: 0,
      outputTokens: 0,
      cacheWriteTokens: 0,
      cacheHitTokens: 0,
      errorCount: 0,
    },
  ],
};

describe('auto-model-dashboard-data', () => {
  it('resolves taxonomy labels and strategy filter models cleanly', () => {
    expect(taskLabel('implementation')).toBe('Implementation');
    expect(taskLabel('unknown')).toBe('Unclassified');
    expect(subtaskLabel('feature_development')).toBe('Feature Development');
    expect(strategyFilterModels('all')).toEqual(['kilo-auto/efficient', 'kilo-auto/frontier']);
    expect(strategyFilterModels('efficient')).toEqual(['kilo-auto/efficient']);
    expect(strategyFilterModels('frontier')).toEqual(['kilo-auto/frontier']);

    const range = autoModelPeriodDateRange('90d', new Date('2026-12-17T12:30:00.000Z'));
    const spanDays = (Date.parse(range.endDate) - Date.parse(range.startDate)) / (24 * 3600 * 1000);
    expect(spanDays).toBeLessThanOrEqual(91);
  });

  it('builds comparison options and cumulative savings series accurately by strategy', () => {
    const options = buildComparisonOptions({
      summary: SAMPLE_SUMMARY,
      dailySavings: SAMPLE_SAVINGS,
      strategy: 'all',
      manualModels: [
        { model: 'anthropic/claude-opus-4.6', requestCount: 500, costMicrodollars: 200_000_000 },
        { model: 'kilo-auto/efficient', requestCount: 1000, costMicrodollars: 50_000_000 },
      ],
    });

    expect(options.map(o => o.id)).toEqual([
      'benchmark',
      'manual_mix',
      'model:anthropic/claude-opus-4.6',
    ]);

    const allSeries = buildCumulativeCostSeries({
      dailySavings: SAMPLE_SAVINGS,
      strategy: 'all',
      comparison: options[0],
    });
    expect(allSeries.totalAutoBilledUsd).toBe(7);
    expect(allSeries.totalBaselineUsd).toBe(14);
    expect(allSeries.totalSavingsUsd).toBe(7);
    expect(allSeries.savingsPct).toBe(50);
    expect(allSeries.points[1]).toMatchObject({
      day: '2026-12-11',
      partial: true,
      cumAutoUsd: 7,
      cumBaselineUsd: 14,
    });

    const efficientOnly = buildCumulativeCostSeries({
      dailySavings: SAMPLE_SAVINGS,
      strategy: 'efficient',
      comparison: options[0],
    });
    expect(efficientOnly.totalAutoBilledUsd).toBe(3);
    expect(efficientOnly.totalBaselineUsd).toBe(8);
    expect(efficientOnly.totalSavingsUsd).toBe(5);
  });

  it('computes benchmark quality bar, task-model rows, and stacked task usage', () => {
    const quality = computeBenchmarkQualitySummary({
      dailySavings: SAMPLE_SAVINGS,
      strategy: 'all',
    });
    expect(quality).toEqual({
      minAccuracyPct: 80,
      weightedBaselineAccuracyPct: 89,
      costShareOfBaselinePct: 50,
    });

    const taskRows = buildTaskModelRows({
      table: SAMPLE_TABLE,
      dailySavings: SAMPLE_SAVINGS,
      strategy: 'all',
    });
    expect(taskRows).toHaveLength(1);
    expect(taskRows[0]).toMatchObject({
      taskId: 'implementation',
      label: 'Implementation',
      topModel: 'deepseek/deepseek-v3',
      requestCount: 150,
      accuracyPct: 88,
      minAccuracyPct: 80,
    });
    expect(taskRows[0]?.subtasks).toHaveLength(2);

    const stacked = buildStackedTaskUsage(SAMPLE_TABLE);
    expect(stacked.map(r => r.taskId)).toEqual(['implementation', 'unknown']);
    expect(stacked[0]?.shareOfTotalPct).toBe(75);
    expect(stacked[0]?.subtasks[0]).toMatchObject({
      subtaskId: 'feature_development',
      shareOfTaskPct: 67,
    });
    expect(stacked[1]?.isUnknown).toBe(true);
    expect(stacked[1]?.shareOfTotalPct).toBe(25);
  });

  it('builds simple usage bars and cross-filters request rows cleanly', () => {
    const bars = buildSimpleUsageBars(
      {
        breakdown: [
          { key: 'code', label: 'code', value: 70, percentage: 70 },
          { key: 'unknown', label: 'unknown', value: 30, percentage: 30 },
        ],
        totalValue: 100,
        effectiveGranularity: 'day',
      },
      'agents'
    );
    expect(bars[0]).toMatchObject({ key: 'code', label: 'Code', percentage: 70, dimmed: false });
    expect(bars[1]).toMatchObject({ key: 'unknown', label: 'Other', percentage: 30, dimmed: true });

    const rows: RequestLogRow[] = [
      {
        id: '1',
        created_at: '2026-12-11T10:00:00.000Z',
        user: { id: 'u1', name: 'Alice', email: 'a@example.com' },
        model: 'kilo-auto/efficient',
        served_model: 'deepseek/deepseek-v3',
        auto_model: 'kilo-auto/efficient',
        mode: 'code',
        task_type: 'implementation',
        subtask_type: 'feature_development',
        provider: 'DeepInfra',
        user_agent_name: 'Kilo Code',
        cost_microdollars: 3000,
        input_tokens: 100,
        output_tokens: 50,
        cache_hit_tokens: 0,
        is_user_byok: false,
        has_error: false,
        project_id: null,
        feature: 'cloud-agent',
        latency_ms: 100,
        generation_time_ms: 200,
      },
      {
        id: '2',
        created_at: '2026-12-11T09:50:00.000Z',
        user: { id: 'u2', name: 'Bob', email: 'b@example.com' },
        model: 'kilo-auto/efficient',
        served_model: 'anthropic/claude-sonnet-4.6',
        auto_model: 'kilo-auto/efficient',
        mode: 'ask',
        task_type: null,
        subtask_type: null,
        provider: 'Anthropic',
        user_agent_name: 'Kilo Code',
        cost_microdollars: 5000,
        input_tokens: 100,
        output_tokens: 50,
        cache_hit_tokens: 0,
        is_user_byok: false,
        has_error: false,
        project_id: null,
        feature: 'cloud-agent',
        latency_ms: 100,
        generation_time_ms: 200,
      },
    ];

    expect(
      filterAutoModelRequests(rows, { type: 'task', value: 'unknown', label: 'Unclassified' }).map(
        r => r.id
      )
    ).toEqual(['2']);
    expect(
      filterAutoModelRequests(rows, {
        type: 'subtask',
        value: 'feature_development',
        label: 'Feature Development',
        parentTask: 'implementation',
        parentTaskLabel: 'Implementation',
      }).map(r => r.id)
    ).toEqual(['1']);
    expect(
      filterAutoModelRequests(rows, { type: 'agent', value: 'ask', label: 'Ask' }).map(r => r.id)
    ).toEqual(['2']);
    expect(
      filterAutoModelRequests(rows, {
        type: 'model',
        value: 'deepseek/deepseek-v3',
        label: 'deepseek/deepseek-v3',
      }).map(r => r.id)
    ).toEqual(['1']);
  });
});
