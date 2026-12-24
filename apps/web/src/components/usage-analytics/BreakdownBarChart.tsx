'use client';
import { useMemo } from 'react';
import { Skeleton } from '@/components/ui/skeleton';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { cn } from '@/lib/utils';
import { breakdownShares, type CappedTotal } from './breakdown-total';
import { PALETTE } from './colors';
import { formatDollarsFromMicrodollars } from './format';
import { BreakdownEmptyState } from './BreakdownEmptyState';
import type { Dimension, PeriodOption, UsageBreakdown } from './types';

type BreakdownBarChartProps = {
  title: string;
  dimension: Dimension;
  data: UsageBreakdown | undefined;
  /** Most rows the breakdown can return; also how many rows loading reserves. */
  limit: number;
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

const ROW_CLASS =
  'relative flex h-8 w-full items-center gap-3 overflow-hidden rounded px-2 text-left text-xs pointer-coarse:h-11';

export function BreakdownBarChart({
  title,
  dimension,
  data,
  limit,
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
}: BreakdownBarChartProps) {
  const { items, total, remainder, max } = useMemo(() => {
    const items = (data?.breakdown ?? []).map(item => ({
      key: item.key,
      label:
        item.label && item.label !== item.key
          ? item.label
          : labelFor
            ? labelFor(item.key)
            : item.label || item.key || '(unknown)',
      value: item.value,
    }));
    const { total, remainder } = breakdownShares(
      items.map(item => item.value),
      cappedTotal
    );
    return { items, total, remainder, max: Math.max(remainder, ...items.map(i => i.value)) };
  }, [data, labelFor, cappedTotal]);

  const rowContent = (label: string, value: number) => (
    <>
      <span
        aria-hidden="true"
        className="absolute inset-y-0 left-0 rounded opacity-25"
        style={{ width: `${max > 0 ? (value / max) * 100 : 0}%`, backgroundColor: PALETTE[0] }}
      />
      <span className="relative min-w-0 flex-1 truncate font-medium" title={label}>
        {label}
      </span>
      {total !== null && total > 0 && (
        <span className="text-muted-foreground relative shrink-0 tabular-nums">
          {((value / total) * 100).toFixed(1)}%
        </span>
      )}
      <span className="relative shrink-0 font-mono tabular-nums">
        {formatDollarsFromMicrodollars(value)}
      </span>
    </>
  );

  return (
    <Card>
      <CardHeader className="pb-2">
        <CardTitle className="text-base">
          {title}
          {cappedTotal !== undefined && (
            <span className="text-muted-foreground ml-2 text-sm font-normal">
              Top {items.length}
            </span>
          )}
        </CardTitle>
      </CardHeader>
      <CardContent className="pt-3">
        {isError && data === undefined ? (
          <BreakdownEmptyState kind="error" dimension={dimension} onRetry={onRetry} />
        ) : loading ? (
          // Reserving the most rows the breakdown can return means the card never
          // grows, and pushes nothing down, when the data arrives.
          <div role="status" aria-label={`Loading ${title}`} className="flex flex-col gap-1">
            <span className="sr-only">Loading {title}…</span>
            {Array.from({ length: limit }).map((_, i) => (
              <Skeleton key={i} className="h-8 w-full pointer-coarse:h-11" />
            ))}
          </div>
        ) : items.length === 0 ? (
          <BreakdownEmptyState
            kind="empty"
            dimension={dimension}
            period={period}
            hasActiveFilters={hasActiveFilters}
            onExpandPeriod={onExpandPeriod}
            onClearFilters={onClearFilters}
          />
        ) : (
          <ul className="flex flex-col gap-1">
            {items.map(item => {
              const selected = selectedValues?.includes(item.key) ?? false;
              return (
                <li key={item.key}>
                  {onToggleValue && item.key ? (
                    <button
                      type="button"
                      aria-pressed={selected}
                      onClick={() => onToggleValue(dimension, item.key)}
                      className={cn(
                        ROW_CLASS,
                        'hover:bg-surface-hover focus-visible:ring-ring cursor-pointer transition-colors focus-visible:ring-2 focus-visible:outline-none motion-reduce:transition-none',
                        selected && 'ring-link ring-1'
                      )}
                    >
                      {rowContent(item.label, item.value)}
                    </button>
                  ) : (
                    <div className={ROW_CLASS}>{rowContent(item.label, item.value)}</div>
                  )}
                </li>
              );
            })}
            {remainder > 0 && (
              <li>
                <div className={cn(ROW_CLASS, 'text-muted-foreground')}>
                  {rowContent('Other', remainder)}
                </div>
              </li>
            )}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}
