'use client';
import { useMemo, useState } from 'react';
import { Skeleton } from '@/components/ui/skeleton';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Cell, Pie, PieChart, ResponsiveContainer, Tooltip } from 'recharts';
import { cn } from '@/lib/utils';
import { breakdownShares, type CappedTotal } from './breakdown-total';
import { OTHER_COLOR, PALETTE } from './colors';
import { formatDollarsFromMicrodollars } from './format';
import { BreakdownEmptyState } from './BreakdownEmptyState';
import type { Dimension, PeriodOption, UsageBreakdown } from './types';

const TOP_N = 8;
const OTHER_KEY = '__other__';

type BreakdownPieChartProps = {
  title: string;
  dimension: Dimension;
  data: UsageBreakdown | undefined;
  cappedTotal?: CappedTotal;
  loading: boolean;
  labelFor?: (value: string) => string;
  /** Values the report is filtered to. */
  selectedValues?: readonly string[];
  /** Toggles a filter on the clicked value. */
  onToggleValue?: (dimension: Dimension, value: string) => void;
  period?: PeriodOption;
  hasActiveFilters?: boolean;
  onExpandPeriod?: (nextPeriod: PeriodOption) => void;
  onClearFilters?: () => void;
  isError?: boolean;
  /** Only provided for retryable errors; omit to hide the retry action. */
  onRetry?: () => void;
};

type Slice = {
  key: string;
  label: string;
  value: number;
  /** Null when the scope's total is not known. */
  percentage: number | null;
  color: string;
};

export function BreakdownPieChart({
  title,
  dimension,
  data,
  cappedTotal,
  loading,
  labelFor,
  selectedValues,
  onToggleValue,
  period,
  hasActiveFilters,
  onExpandPeriod,
  onClearFilters,
  isError = false,
  onRetry,
}: BreakdownPieChartProps) {
  const [hoveredKey, setHoveredKey] = useState<string | null>(null);

  const slices = useMemo<Slice[]>(() => {
    const items = data?.breakdown ?? [];
    if (items.length === 0) return [];

    const values = items.map(item => item.value);
    if (values.reduce((sum, value) => sum + value, 0) <= 0) return [];
    const { total, remainder } = breakdownShares(values, cappedTotal);
    const share = (value: number) => (total === null ? null : (value / total) * 100);

    const sorted = [...items].sort((a, b) => b.value - a.value);
    const head = sorted.slice(0, TOP_N);
    const tail = sorted.slice(TOP_N);

    const headSlices = head.map((item, i): Slice => {
      const display = labelFor ? labelFor(item.key) : item.label || item.key || '(unknown)';
      return {
        key: item.key,
        label: display,
        value: item.value,
        percentage: share(item.value),
        color: PALETTE[i % PALETTE.length],
      };
    });

    if (tail.length === 0 && remainder === 0) return headSlices;

    const otherValue = tail.reduce((s, i) => s + i.value, remainder);
    return [
      ...headSlices,
      {
        key: OTHER_KEY,
        // A capped breakdown does not say how many values it leaves out.
        label: cappedTotal === undefined ? `Other (${tail.length})` : 'Other',
        value: otherValue,
        percentage: share(otherValue),
        color: OTHER_COLOR,
      },
    ];
  }, [data, labelFor, cappedTotal]);

  const canToggle = (key: string | undefined): key is string =>
    onToggleValue !== undefined && !!key && key !== OTHER_KEY;

  return (
    <Card>
      <CardHeader className="pb-2">
        <CardTitle className="text-base">{title}</CardTitle>
      </CardHeader>
      <CardContent className="pt-3">
        {isError && data === undefined ? (
          <BreakdownEmptyState kind="error" dimension={dimension} onRetry={onRetry} />
        ) : loading ? (
          <div
            role="status"
            aria-label={`Loading ${title}`}
            className="flex flex-col items-center gap-4 sm:flex-row sm:items-center"
          >
            <span className="sr-only">Loading {title}…</span>
            <div className="flex w-full justify-center sm:w-1/2">
              <Skeleton className="aspect-square w-full max-w-[280px] rounded-full" />
            </div>
            <div className="flex w-full flex-col gap-2 sm:w-1/2">
              {Array.from({ length: 6 }).map((_, i) => (
                <Skeleton key={i} className="h-4 w-full" />
              ))}
            </div>
          </div>
        ) : slices.length === 0 ? (
          <BreakdownEmptyState
            kind="empty"
            dimension={dimension}
            period={period}
            hasActiveFilters={hasActiveFilters}
            onExpandPeriod={onExpandPeriod}
            onClearFilters={onClearFilters}
          />
        ) : (
          <div className="flex flex-col items-center gap-4 sm:flex-row sm:items-center">
            <div className="flex w-full justify-center sm:w-1/2">
              <div className="relative aspect-square w-full max-w-[280px]">
                <ResponsiveContainer width="100%" height="100%">
                  <PieChart>
                    <Pie
                      data={slices}
                      cx="50%"
                      cy="50%"
                      innerRadius="56%"
                      outerRadius="92%"
                      paddingAngle={2}
                      dataKey="value"
                      strokeWidth={0}
                      onMouseEnter={(_, i) => setHoveredKey(slices[i]?.key ?? null)}
                      onMouseLeave={() => setHoveredKey(null)}
                      onClick={(_, i) => {
                        const key = slices[i]?.key;
                        if (canToggle(key)) onToggleValue?.(dimension, key);
                      }}
                    >
                      {slices.map(slice => (
                        <Cell
                          key={slice.key}
                          fill={slice.color}
                          cursor={canToggle(slice.key) ? 'pointer' : undefined}
                        />
                      ))}
                    </Pie>
                    <Tooltip
                      contentStyle={{
                        backgroundColor: 'rgba(17, 24, 39, 0.95)',
                        border: '1px solid rgba(255,255,255,0.08)',
                        borderRadius: 6,
                        fontSize: 12,
                      }}
                      formatter={(value, _name, item) => {
                        const raw = Number(value);
                        const pct = (item?.payload as Slice | undefined)?.percentage ?? null;
                        return [
                          pct === null
                            ? formatDollarsFromMicrodollars(raw)
                            : `${formatDollarsFromMicrodollars(raw)} (${pct.toFixed(1)}%)`,
                          (item?.payload as Slice | undefined)?.label ?? '',
                        ];
                      }}
                    />
                  </PieChart>
                </ResponsiveContainer>
              </div>
            </div>
            <ul className="flex w-full min-w-0 flex-col gap-1 text-xs sm:w-1/2">
              {slices.map(slice => {
                const selected = selectedValues?.includes(slice.key) ?? false;
                const content = (
                  <>
                    <span
                      className="h-2.5 w-2.5 shrink-0 rounded-sm"
                      style={{ backgroundColor: slice.color }}
                    />
                    <span className="min-w-0 flex-1 truncate font-medium" title={slice.label}>
                      {slice.label}
                    </span>
                    {slice.percentage !== null && (
                      <span className="text-muted-foreground shrink-0">
                        {slice.percentage.toFixed(1)}%
                      </span>
                    )}
                    <span className="shrink-0 font-mono">
                      {formatDollarsFromMicrodollars(slice.value)}
                    </span>
                  </>
                );
                const rowClass = cn(
                  'flex w-full items-center gap-2 rounded px-1.5 py-1 text-left transition-colors',
                  hoveredKey === slice.key && 'bg-muted/40',
                  selected && 'ring-link ring-1'
                );
                return (
                  <li
                    key={slice.key}
                    onMouseEnter={() => setHoveredKey(slice.key)}
                    onMouseLeave={() => setHoveredKey(null)}
                  >
                    {canToggle(slice.key) ? (
                      <button
                        type="button"
                        aria-pressed={selected}
                        onClick={() => onToggleValue?.(dimension, slice.key)}
                        className={cn(
                          rowClass,
                          'focus-visible:ring-ring cursor-pointer focus-visible:ring-2 focus-visible:outline-none pointer-coarse:min-h-11'
                        )}
                      >
                        {content}
                      </button>
                    ) : (
                      <div className={rowClass}>{content}</div>
                    )}
                  </li>
                );
              })}
            </ul>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
