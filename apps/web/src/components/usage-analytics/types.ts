import type { inferRouterOutputs } from '@trpc/server';
import type { RootRouter } from '@/routers/root-router';
import {
  AccountTypeSchema,
  CostSourceSchema,
  type AccountType,
  type CostSource,
  type Dimension as RouterDimension,
  type Granularity,
  type Metric,
} from '@/routers/usage-analytics-schemas';

export type PeriodOption = 'today' | 'yesterday' | '7d' | '30d' | '1y';

export type { CostSource, Granularity };

/**
 * Tabs of the usage page. `feature-adoption` and `ai-usage` exist only for
 * enterprise organizations; elsewhere `overview` is the usage tab itself.
 */
export type UsageView = 'overview' | 'feature-adoption' | 'ai-usage' | 'compute' | 'spend-alerts';

export const VALID_PERIODS: readonly PeriodOption[] = ['today', 'yesterday', '7d', '30d', '1y'];

export const VALID_USAGE_VIEWS: readonly UsageView[] = [
  'overview',
  'feature-adoption',
  'ai-usage',
  'compute',
  'spend-alerts',
];

export type Dimension = Exclude<RouterDimension, 'autoModel' | 'provider'>;

export type MetricKey = Metric;

/** Which accounts organization-wide usage covers. */
export type AccountFilter = 'all' | AccountType;

export const ACCOUNT_FILTER_LABELS: Record<AccountFilter, string> = {
  all: 'All Accounts',
  people: 'People Only',
  bots: 'Bots Only',
};

export function parseAccountFilter(value: string | null): AccountFilter {
  const parsed = AccountTypeSchema.safeParse(value);
  return parsed.success ? parsed.data : 'all';
}

export type FilterDirection = 'include' | 'exclude';

export type DimensionFilter = {
  dimension: Dimension;
  direction: FilterDirection;
  value: string;
};

type RouterOutputs = inferRouterOutputs<RootRouter>;

export type UsageSummary = RouterOutputs['usageAnalytics']['getSummary'];

export type UsageTimeseries = RouterOutputs['usageAnalytics']['getTimeseries'];

export type UsageBreakdown = RouterOutputs['usageAnalytics']['getBreakdown'];

export type UsageTable = RouterOutputs['usageAnalytics']['getTable'];

export type BenchmarkChargesOutput = RouterOutputs['usageAnalytics']['getBenchmarkCharges'];

export type BenchmarkPoolCharge = BenchmarkChargesOutput['pools'][number];

export const PERIOD_LABELS: Record<PeriodOption, string> = {
  today: 'Today',
  yesterday: 'Yesterday',
  '7d': 'Past Week',
  '30d': 'Past Month',
  '1y': 'Past Year',
};

export const DIMENSION_LABELS: Record<Dimension, string> = {
  feature: 'Feature',
  model: 'Model',
  mode: 'Mode',
  user: 'User',
  inferenceProvider: 'Provider',
  project: 'Project',
};

/** UI dimensions in display order, derived from the exhaustive label registry. */
export const USAGE_DIMENSIONS: readonly Dimension[] = Object.keys(DIMENSION_LABELS) as Dimension[];

export const GRANULARITY_LABELS: Record<Granularity, string> = {
  hour: 'Hour',
  day: 'Day',
  week: 'Week',
  month: 'Month',
};

export const COST_SOURCE_LABELS: Record<CostSource, string> = {
  cost: 'Billed Cost',
  market: 'Market Estimate',
};

export function parseCostSource(
  value: string | null | undefined,
  fallback: CostSource = 'cost'
): CostSource {
  const parsed = CostSourceSchema.safeParse(value);
  return parsed.success ? parsed.data : fallback;
}

export const METRIC_LABELS: Record<MetricKey, string> = {
  cost: 'Cost',
  requests: 'Requests',
  tokens: 'Tokens',
  inputTokens: 'Input Tokens',
  outputTokens: 'Output Tokens',
  costPerRequest: 'Cost / Request',
  tokensPerRequest: 'Tokens / Request',
  errorRate: 'Error Rate',
  avgLatencyMs: 'Avg Latency',
  avgGenerationTimeMs: 'Avg Generation Time',
  cacheHitRatio: 'Cache Hit Ratio',
  outputInputRatio: 'Output / Input Ratio',
};

/** UI metrics in display order, derived from the exhaustive label registry. */
export const METRIC_OPTIONS: readonly MetricKey[] = Object.keys(METRIC_LABELS) as MetricKey[];

export function metricLabelForCostSource(metric: MetricKey, costSource: CostSource): string {
  if (costSource === 'market') {
    if (metric === 'cost') return 'Estimated Market Cost';
    if (metric === 'costPerRequest') return 'Estimated Market Cost / Request';
  }
  return METRIC_LABELS[metric];
}
