import { fromMicrodollars } from '@kilocode/app-shared/utils';
import { type inferRouterInputs, type MobileRouter } from '@kilocode/trpc/mobile';

import { formatNumber, formatPrefixedMoney, formatPrefixedUsd } from '@/lib/format';
import { type UsageCostSource } from '@/lib/hooks/usage-window';
import { computeHourlyUsdFromCentsPerSecond } from '@/lib/session-compute-total';

/** Every trend metric the usage analytics API accepts. */
export type UsageMetric =
  inferRouterInputs<MobileRouter>['usageAnalytics']['getTimeseries']['metric'];

/** The trend metrics in picker order, matching web's report controls. */
export const USAGE_METRIC_OPTIONS = [
  { value: 'cost' },
  { value: 'requests' },
  { value: 'tokens' },
  { value: 'inputTokens' },
  { value: 'outputTokens' },
  { value: 'errorRate' },
  { value: 'avgLatencyMs' },
  { value: 'avgGenerationTimeMs' },
  { value: 'costPerRequest' },
  { value: 'tokensPerRequest' },
  { value: 'cacheHitRatio' },
  { value: 'outputInputRatio' },
] as const satisfies readonly { value: UsageMetric }[];

const METRIC_LABEL_KEYS = {
  cost: 'common.cost',
  requests: 'organization.usageStats.requests',
  tokens: 'codeReviewer.reviewDetail.tokens',
  inputTokens: 'organization.usageStats.inputTokens',
  outputTokens: 'organization.usageStats.outputTokens',
  errorRate: 'usage.trend.metrics.errorRate',
  avgLatencyMs: 'usage.trend.metrics.avgLatencyMs',
  avgGenerationTimeMs: 'usage.trend.metrics.avgGenerationTimeMs',
  costPerRequest: 'usage.trend.metrics.costPerRequest',
  tokensPerRequest: 'usage.trend.metrics.tokensPerRequest',
  cacheHitRatio: 'usage.trend.metrics.cacheHitRatio',
  outputInputRatio: 'usage.trend.metrics.outputInputRatio',
} as const satisfies Record<UsageMetric, string>;

/** The label key for a trend metric, naming the market basis for its cost measures. */
export function usageMetricLabelKey(metric: UsageMetric, costSource: UsageCostSource): string {
  if (costSource === 'market') {
    if (metric === 'cost') {
      return 'usage.trend.metrics.marketCost';
    }
    if (metric === 'costPerRequest') {
      return 'usage.trend.metrics.marketCostPerRequest';
    }
  }
  return METRIC_LABEL_KEYS[metric];
}

/**
 * A compute charge in web's six-digit precision. Sub-cent segments are real
 * charges, so the row keeps all six fraction digits instead of rounding a real
 * charge to a zero balance.
 */
export function formatComputeAmount(microdollars: number, locale: string): string {
  return formatPrefixedUsd(fromMicrodollars(microdollars), locale, {
    minimumFractionDigits: 6,
    maximumFractionDigits: 6,
  });
}

/** The hourly rate a compute charge row was billed at, matching the session compute sheet. */
export function formatComputeHourlyRate(rateCentsPerSecond: number, locale: string): string {
  return formatPrefixedMoney(computeHourlyUsdFromCentsPerSecond(rateCentsPerSecond), locale);
}

/**
 * A cost in the shape its own scale reads: the warehouse stores microdollars
 * and web's usage dashboard shows dollars, so the same conversion keeps the two
 * surfaces telling the same number.
 */
export function formatUsageCost(value: number, locale: string): string {
  return formatPrefixedMoney(fromMicrodollars(value), locale);
}

/**
 * A per-request average, which is usually a fraction of a cent: web formats
 * this one field with four fraction digits (`formatMicrodollars(value, 4)`), so
 * four digits keep a real $0.0043 from reading as no cost. The symbol leads like
 * every other amount on the screen.
 */
export function formatUsageCostPrecise(value: number, locale: string): string {
  return formatPrefixedUsd(fromMicrodollars(value), locale, {
    minimumFractionDigits: 4,
    maximumFractionDigits: 4,
  });
}

/**
 * A trend value in its own unit: money uses the usage screen's cost shapes,
 * volumes use compact counts, ratios use percentages and rates use milliseconds
 * or seconds, matching web's `formatMetric`.
 */
export function formatUsageMetric(metric: UsageMetric, value: number, locale: string): string {
  switch (metric) {
    case 'cost': {
      return formatUsageCost(value, locale);
    }
    case 'costPerRequest': {
      return formatUsageCostPrecise(value, locale);
    }
    case 'requests': {
      return formatNumber(Math.round(value), locale);
    }
    case 'tokens':
    case 'inputTokens':
    case 'outputTokens': {
      return formatNumber(value, locale, { notation: 'compact', maximumFractionDigits: 1 });
    }
    case 'errorRate':
    case 'cacheHitRatio': {
      return formatNumber(value, locale, { style: 'percent', maximumFractionDigits: 1 });
    }
    case 'avgLatencyMs':
    case 'avgGenerationTimeMs': {
      if (value >= 1000) {
        return `${formatNumber(value / 1000, locale, {
          minimumFractionDigits: 2,
          maximumFractionDigits: 2,
        })}s`;
      }
      return `${formatNumber(Math.round(value), locale)}ms`;
    }
    case 'tokensPerRequest': {
      return formatNumber(Math.round(value), locale);
    }
    case 'outputInputRatio': {
      return `${formatNumber(value, locale, {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      })}x`;
    }
    default: {
      return formatNumber(value, locale);
    }
  }
}

/**
 * Turns a dimension key into a label. The warehouse stores slug-ish feature and
 * mode names (`code-review`, `smoke_mode`), and web's dashboard title-cases them
 * for display. Casing follows the reader's language: a Turkish `i` upper-cases
 * to `İ`, which a bare `toUpperCase()` would get wrong.
 */
export function humanizeDimension(value: string, locale: string): string {
  if (!value) {
    return value;
  }
  return value
    .replaceAll(/[-_]+/g, ' ')
    .split(' ')
    .filter(Boolean)
    .map(word => word.charAt(0).toLocaleUpperCase(locale) + word.slice(1).toLocaleLowerCase(locale))
    .join(' ');
}
