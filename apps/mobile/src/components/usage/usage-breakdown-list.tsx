import { type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { EmptyState } from '@/components/empty-state';
import { QueryError } from '@/components/query-error';
import { Card } from '@/components/ui/card';
import { type LucideIcon, Rows3 } from '@/components/ui/icons';
import { KvRow } from '@/components/ui/kv-row';
import { RowGroup } from '@/components/ui/row-group';
import { RowSkeleton } from '@/components/ui/row-skeleton';
import { Section } from '@/components/ui/section';
import { Text } from '@/components/ui/text';
import { useIsLargeFontScale } from '@/lib/font-scale/system-font-scale-context';
import { formatPercent } from '@/lib/format';

import { selectUsageErrorView } from './usage-error-view';
import { formatUsageCost, humanizeDimension } from './usage-format';

const SKELETON_ROWS = [0, 1, 2] as const;

type UsageBreakdownEntry = {
  key: string;
  label: string;
  value: number;
  percentage: number;
};

type UsageBreakdownListProps = {
  title: string;
  entries: readonly UsageBreakdownEntry[];
  /**
   * Feature and mode keys are slugs that read as words; model keys are ids
   * (`anthropic/claude-sonnet-4`), and web renders those verbatim.
   */
  humanize?: boolean;
  isLoading?: boolean;
  error?: unknown;
  onRetry?: () => void;
  isRetrying?: boolean;
  /** When supplied, an empty list renders a centered, titled empty state inside a card. */
  emptyTitle?: string;
  /** Glyph for the empty state; defaults to the generic ranked-list glyph. */
  emptyIcon?: LucideIcon;
  /** Clamps long row labels to this many lines; defaults to the row's usual single line. */
  labelLines?: 1 | 2;
};

/**
 * The cost leaders for one dimension. Each row names the model or feature, its
 * cost and its share of the returned rows — the same three facts web's
 * breakdown columns carry.
 */
export function UsageBreakdownList({
  title,
  entries,
  humanize = false,
  isLoading = false,
  error,
  onRetry,
  isRetrying = false,
  emptyTitle,
  emptyIcon = Rows3,
  labelLines,
}: Readonly<UsageBreakdownListProps>) {
  const { i18n } = useTranslation();
  const stacked = useIsLargeFontScale();
  const errorView = error === undefined || error === null ? null : selectUsageErrorView(error);

  let body: ReactNode = null;
  if (errorView !== null) {
    body = (
      <QueryError
        variant={errorView.variant}
        onRetry={errorView.showRetry ? onRetry : undefined}
        isRetrying={isRetrying}
        placement="top"
        compact
      />
    );
  } else if (isLoading) {
    body = (
      <RowGroup>
        {SKELETON_ROWS.map(row => (
          <RowSkeleton key={row} rowFrame trailingValue stack={stacked} />
        ))}
      </RowGroup>
    );
  } else if (entries.length > 0) {
    body = (
      <RowGroup>
        {entries.map(entry => (
          <KvRow
            key={entry.key}
            label={humanize ? humanizeDimension(entry.label, i18n.language) : entry.label}
            // A model id can be long; the cost and the share are the columns a
            // reader compares, so the name yields its width to them.
            labelShrink
            labelClassName="text-foreground"
            labelNumberOfLines={labelLines}
            value={formatUsageCost(entry.value, i18n.language)}
            valueFace="numeric"
            trailing={
              <Text variant="caption" className="w-12 shrink-0 text-right tabular-nums text-ink2">
                {formatPercent(entry.percentage, i18n.language)}
              </Text>
            }
          />
        ))}
      </RowGroup>
    );
  } else if (emptyTitle !== undefined) {
    body = (
      <Card>
        <EmptyState icon={emptyIcon} title={emptyTitle} placement="static" align="center" />
      </Card>
    );
  }

  if (body === null) {
    return null;
  }

  return <Section label={title}>{body}</Section>;
}
