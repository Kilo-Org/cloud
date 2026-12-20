'use client';

import { AlertCircle, BarChart3 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { DIMENSION_LABELS, PERIOD_LABELS, type Dimension, type PeriodOption } from './types';

/**
 * The next wider reporting window offered from an empty state, or `undefined`
 * when the widest window (`1y`) is already selected.
 */
export function nextWiderPeriod(period: PeriodOption | undefined): PeriodOption | undefined {
  switch (period) {
    case 'today':
    case 'yesterday':
      return '7d';
    case '7d':
      return '30d';
    case '30d':
      return '1y';
    case '1y':
    case undefined:
      return undefined;
  }
  return undefined;
}

export type BreakdownEmptyStateProps = {
  kind: 'empty' | 'error';
  dimension: Dimension;
  period?: PeriodOption;
  hasActiveFilters?: boolean;
  onExpandPeriod?: (nextPeriod: PeriodOption) => void;
  onClearFilters?: () => void;
  /** Only provided for retryable errors; omit to hide the retry action. */
  onRetry?: () => void;
};

/**
 * Compact empty/error state rendered directly inside a breakdown card's
 * `CardContent` (never a nested card), sized to its content rather than the
 * chart's fixed body height.
 */
export function BreakdownEmptyState({
  kind,
  dimension,
  period,
  hasActiveFilters = false,
  onExpandPeriod,
  onClearFilters,
  onRetry,
}: BreakdownEmptyStateProps) {
  const noun = DIMENSION_LABELS[dimension].toLowerCase();
  const periodLabel = period ? PERIOD_LABELS[period] : undefined;
  const widerPeriod = kind === 'empty' ? nextWiderPeriod(period) : undefined;
  const canWiden = kind === 'empty' && widerPeriod !== undefined && onExpandPeriod !== undefined;

  if (kind === 'error') {
    return (
      <div
        role="alert"
        className="flex flex-col items-center justify-center gap-3 px-1 py-8 text-center"
      >
        <div className="bg-muted/40 flex size-10 items-center justify-center rounded-full">
          <AlertCircle className="text-muted-foreground size-5" aria-hidden="true" />
        </div>
        <div className="flex max-w-md flex-col gap-1">
          <h3 className="text-foreground text-sm font-semibold">Couldn&apos;t load {noun} usage</h3>
          <p className="text-muted-foreground text-sm">
            {onRetry
              ? 'This is not an empty period. Try loading the breakdown again.'
              : 'This is not an empty period. Refresh the page or try again later.'}
          </p>
        </div>
        {onRetry && (
          <Button
            variant="secondary"
            size="sm"
            className="min-h-11 motion-reduce:transition-none"
            onClick={onRetry}
          >
            Try again
          </Button>
        )}
      </div>
    );
  }

  const heading = hasActiveFilters
    ? `No ${noun} usage matches your filters`
    : periodLabel
      ? `No ${noun} usage in ${periodLabel}`
      : `No ${noun} usage recorded`;
  const body = hasActiveFilters
    ? periodLabel
      ? `No ${noun} usage was found in ${periodLabel} with the active filters.`
      : 'No usage matches the active filters.'
    : periodLabel
      ? canWiden
        ? `Nothing was recorded in ${periodLabel}. Try a wider date range to see earlier usage.`
        : `Nothing was recorded in ${periodLabel}.`
      : canWiden
        ? 'Try a wider date range to see usage across more of your history.'
        : 'No usage has been recorded yet.';

  return (
    <div className="flex flex-col items-center justify-center gap-3 px-1 py-8 text-center">
      <div className="bg-muted/40 flex size-10 items-center justify-center rounded-full">
        <BarChart3 className="text-muted-foreground size-5" aria-hidden="true" />
      </div>
      <div className="flex max-w-md flex-col gap-1">
        <h3 className="text-foreground text-sm font-semibold">{heading}</h3>
        <p className="text-muted-foreground text-sm">{body}</p>
      </div>
      {hasActiveFilters && onClearFilters ? (
        <Button
          variant="secondary"
          size="sm"
          className="min-h-11 motion-reduce:transition-none"
          onClick={onClearFilters}
        >
          Clear filters
        </Button>
      ) : widerPeriod && onExpandPeriod ? (
        <Button
          variant="secondary"
          size="sm"
          className="min-h-11 motion-reduce:transition-none"
          onClick={() => {
            if (widerPeriod && onExpandPeriod) onExpandPeriod(widerPeriod);
          }}
        >
          View {PERIOD_LABELS[widerPeriod]}
        </Button>
      ) : null}
    </div>
  );
}
