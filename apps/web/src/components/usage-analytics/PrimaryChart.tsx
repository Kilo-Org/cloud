'use client';
import { useMemo } from 'react';
import { Skeleton } from '@/components/ui/skeleton';
import {
  Area,
  AreaChart,
  CartesianGrid,
  type DotItemDotProps,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { isDateOnlyString } from '@/lib/utils';
import { UsagePanelError } from './UsagePanelError';
import { OTHER_COLOR, colorForIndex as paletteColorForIndex } from './colors';
import { formatMetric } from './format';
import type { DateRange, UsageCoverage } from './hooks';
import { buildTrendData, OTHER_KEY } from './trend-data';
import {
  metricLabelForCostSource,
  type CostSource,
  type Granularity,
  type MetricKey,
  type PeriodOption,
  type UsageTimeseries,
} from './types';

// An isolated measurement between two gaps has no line segment to draw.
function isolatedDot({ points, index, cx, cy, stroke }: DotItemDotProps) {
  if (cx == null || cy == null || points[index - 1]?.y != null || points[index + 1]?.y != null) {
    return null;
  }
  return <circle cx={cx} cy={cy} r={3} fill={stroke} />;
}

type PrimaryChartProps = {
  metric: MetricKey;
  costSource: CostSource;
  data: UsageTimeseries | undefined;
  dateRange: DateRange;
  coverage: UsageCoverage | null | undefined;
  loading: boolean;
  splitByLabel?: string;
  /** Optional transform applied to series keys when labeling (legend + tooltip). */
  seriesLabelFor?: (key: string) => string;
  /**
   * Selected period. Used together with `granularity` to pick the right
   * X-axis tick format.
   */
  period: PeriodOption;
  /** Effective granularity of the fetched data. */
  granularity: Granularity;
  /** Series the report is filtered to. */
  selectedSeries?: readonly string[];
  /** Toggles a filter on the clicked series. */
  onToggleSeries?: (key: string) => void;
  isError?: boolean;
  onRetry?: () => void;
};

export function PrimaryChart({
  metric,
  costSource,
  data,
  dateRange,
  coverage,
  loading,
  splitByLabel,
  seriesLabelFor,
  period,
  granularity,
  selectedSeries,
  onToggleSeries,
  isError = false,
  onRetry,
}: PrimaryChartProps) {
  const { chartData, seriesKeys, otherCount } = useMemo(
    () => buildTrendData(data, metric, dateRange, coverage),
    [data, metric, dateRange, coverage]
  );

  const yFormatter = (v: number) => formatMetric(metric, v);
  const xFormatter = (v: string) => {
    const d = new Date(v);
    if (Number.isNaN(d.getTime())) return v;

    if (granularity === 'hour') {
      // Single-day periods: show only the hour in the viewer's local zone.
      // Multi-day hourly (e.g. Past Week): show abbreviated date + hour so
      // the viewer can distinguish which day each bucket belongs to.
      if (period === 'today' || period === 'yesterday') {
        return d.toLocaleTimeString('en-US', { hour: 'numeric', hour12: true });
      }
      return d.toLocaleString('en-US', {
        month: 'short',
        day: 'numeric',
        hour: 'numeric',
        hour12: true,
      });
    }

    // Day / week / month granularity: date label only.
    const options: Intl.DateTimeFormatOptions = {
      month: 'short',
      day: 'numeric',
    };
    if (isDateOnlyString(v)) options.timeZone = 'UTC';
    return d.toLocaleDateString('en-US', options);
  };

  const labelForKey = (key: string) => {
    if (key === 'value') return metricLabelForCostSource(metric, costSource);
    if (key === OTHER_KEY) return `Other (${otherCount})`;
    const resolved = seriesLabelFor ? seriesLabelFor(key) : key;
    return resolved || '—';
  };

  const colorForIndex = (i: number, key: string) =>
    key === OTHER_KEY ? OTHER_COLOR : paletteColorForIndex(i);

  const hasSplit = seriesKeys.length > 1;
  const hiddenCount = seriesKeys.includes(OTHER_KEY) ? 0 : otherCount;

  if (isError && data === undefined) {
    return <UsagePanelError message="Trends could not be loaded." onRetry={onRetry} />;
  }

  return (
    <div className="flex flex-col gap-3">
      {splitByLabel && (
        <div className="text-muted-foreground text-xs">
          Split by {splitByLabel}
          {hiddenCount > 0 &&
            `, showing ${seriesKeys.length} of ${seriesKeys.length + hiddenCount}`}
        </div>
      )}
      <div className="h-[300px] w-full">
        {loading ? (
          <Skeleton className="h-full w-full" />
        ) : chartData.length === 0 ? (
          <div className="text-muted-foreground flex h-full items-center justify-center">
            No data for the selected period.
          </div>
        ) : (
          <ResponsiveContainer width="100%" height="100%">
            <AreaChart data={chartData} margin={{ top: 10, right: 10, left: 0, bottom: 0 }}>
              <defs>
                {!hasSplit &&
                  seriesKeys.map((k, i) => (
                    <linearGradient key={k} id={`gradient-${i}`} x1="0" y1="0" x2="0" y2="1">
                      <stop offset="5%" stopColor={colorForIndex(i, k)} stopOpacity={0.6} />
                      <stop offset="95%" stopColor={colorForIndex(i, k)} stopOpacity={0} />
                    </linearGradient>
                  ))}
              </defs>
              <CartesianGrid strokeDasharray="3 3" stroke="rgba(255,255,255,0.06)" />
              <XAxis
                dataKey="datetime"
                tickFormatter={xFormatter}
                stroke="currentColor"
                fontSize={12}
                minTickGap={24}
              />
              <YAxis tickFormatter={yFormatter} stroke="currentColor" fontSize={12} width={80} />
              <Tooltip
                contentStyle={{
                  backgroundColor: 'rgba(17, 24, 39, 0.95)',
                  border: '1px solid rgba(255,255,255,0.08)',
                  borderRadius: 6,
                  fontSize: 12,
                }}
                labelFormatter={v => {
                  const s = String(v);
                  const d = new Date(s);
                  if (Number.isNaN(d.getTime())) return s;
                  if (isDateOnlyString(s)) {
                    return d.toLocaleDateString('en-US', {
                      year: 'numeric',
                      month: 'short',
                      day: 'numeric',
                      timeZone: 'UTC',
                    });
                  }
                  return d.toLocaleString();
                }}
                formatter={value => yFormatter(Number(value))}
                itemSorter={item => -(Number(item.value) || 0)}
              />
              {seriesKeys.map((key, i) => (
                <Area
                  key={key}
                  type="monotone"
                  dataKey={key}
                  stroke={colorForIndex(i, key)}
                  fill={hasSplit ? 'none' : `url(#gradient-${i})`}
                  strokeWidth={2}
                  isAnimationActive={false}
                  name={labelForKey(key)}
                  dot={isolatedDot}
                  activeDot={hasSplit ? { r: 3 } : { r: 4 }}
                />
              ))}
            </AreaChart>
          </ResponsiveContainer>
        )}
      </div>
      {/* A series filter can leave one series, whose legend item clears the filter. */}
      {(hasSplit || !!selectedSeries?.length) && !loading && chartData.length > 0 && (
        <ul className="flex flex-wrap gap-x-4 gap-y-1 text-xs">
          {seriesKeys.map((key, i) => (
            <li key={key}>
              <LegendItem
                color={colorForIndex(i, key)}
                label={labelForKey(key)}
                selected={selectedSeries?.includes(key) ?? false}
                onClick={
                  onToggleSeries && key && key !== OTHER_KEY ? () => onToggleSeries(key) : undefined
                }
              />
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function LegendItem({
  color,
  label,
  selected,
  onClick,
}: {
  color: string;
  label: string;
  selected: boolean;
  onClick?: () => void;
}) {
  const content = (
    <>
      <span className="h-2.5 w-2.5 shrink-0 rounded-sm" style={{ backgroundColor: color }} />
      <span className={selected ? 'text-foreground' : 'text-muted-foreground'}>{label}</span>
    </>
  );
  if (!onClick) return <span className="flex items-center gap-1.5 px-1 py-0.5">{content}</span>;
  return (
    <button
      type="button"
      aria-pressed={selected}
      onClick={onClick}
      className="hover:bg-surface-hover focus-visible:ring-ring flex cursor-pointer items-center gap-1.5 rounded px-1 py-0.5 text-left focus-visible:ring-2 focus-visible:outline-none pointer-coarse:min-h-11"
    >
      {content}
    </button>
  );
}
