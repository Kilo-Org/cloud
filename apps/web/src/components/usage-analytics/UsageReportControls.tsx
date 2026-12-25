'use client';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  DIMENSION_LABELS,
  GRANULARITY_LABELS,
  USAGE_DIMENSIONS,
  metricLabelForCostSource,
  type CostSource,
  type Dimension,
  type Granularity,
  type MetricKey,
} from './types';

export const METRIC_OPTIONS: MetricKey[] = [
  'cost',
  'requests',
  'tokens',
  'inputTokens',
  'outputTokens',
  'costPerRequest',
  'tokensPerRequest',
  'errorRate',
  'avgLatencyMs',
  'avgGenerationTimeMs',
  'cacheHitRatio',
  'outputInputRatio',
];

const GROUP_BY_OPTIONS: (Dimension | 'none')[] = [
  'none',
  ...USAGE_DIMENSIONS.filter(dimension => dimension !== 'user'),
];

export type UsageReportControlsProps = {
  chartMetric: MetricKey;
  onChartMetricChange: (value: MetricKey) => void;
  costSource: CostSource;
  granularity: Granularity;
  onGranularityChange: (value: Granularity) => void;
  granularityOptions: Granularity[];
  groupBy: Dimension | 'none';
  onGroupByChange: (value: Dimension | 'none') => void;
  /** Offers the User grouping, for views that span several users. */
  canGroupByUser: boolean;
};

/**
 * Metric, granularity and grouping, shown on the panels they shape. Trends and
 * the detailed table share granularity and grouping; only Trends has a metric.
 */
export function UsageReportControls({
  chartMetric,
  onChartMetricChange,
  costSource,
  granularity,
  onGranularityChange,
  granularityOptions,
  groupBy,
  onGroupByChange,
  canGroupByUser,
  showMetric = false,
}: UsageReportControlsProps & { showMetric?: boolean }) {
  const groupByOptions = canGroupByUser ? [...GROUP_BY_OPTIONS, 'user' as const] : GROUP_BY_OPTIONS;
  return (
    <div className="flex flex-wrap items-center gap-2">
      {showMetric && (
        <ControlSelect
          label="Metric"
          value={chartMetric}
          options={METRIC_OPTIONS}
          labelFor={metric => metricLabelForCostSource(metric, costSource)}
          onChange={onChartMetricChange}
        />
      )}
      <ControlSelect
        label="Granularity"
        value={granularity}
        options={granularityOptions}
        labelFor={value => GRANULARITY_LABELS[value]}
        onChange={onGranularityChange}
      />
      <ControlSelect
        label="Group by"
        value={groupBy}
        options={groupByOptions}
        labelFor={value => (value === 'none' ? 'None' : DIMENSION_LABELS[value])}
        onChange={onGroupByChange}
      />
    </div>
  );
}

function ControlSelect<T extends string>({
  label,
  value,
  options,
  labelFor,
  onChange,
}: {
  label: string;
  value: T;
  options: readonly T[];
  labelFor: (value: T) => string;
  onChange: (value: T) => void;
}) {
  return (
    <Select
      value={value}
      onValueChange={next => {
        const option = options.find(o => o === next);
        if (option) onChange(option);
      }}
    >
      <SelectTrigger
        size="sm"
        className="pointer-coarse:min-h-11"
        aria-label={`${label}: ${labelFor(value)}`}
      >
        <span className="text-muted-foreground">{label}</span>
        <SelectValue>{labelFor(value)}</SelectValue>
      </SelectTrigger>
      <SelectContent>
        {options.map(option => (
          <SelectItem key={option} value={option}>
            {labelFor(option)}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
