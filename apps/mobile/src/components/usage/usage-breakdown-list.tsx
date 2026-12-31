import { type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { EmptyState } from '@/components/empty-state';
import { QueryError } from '@/components/query-error';
import { Rows3 } from '@/components/ui/icons';
import { KvRow } from '@/components/ui/kv-row';
import { RowGroup } from '@/components/ui/row-group';
import { RowSkeleton } from '@/components/ui/row-skeleton';
import { Section } from '@/components/ui/section';
import { Text } from '@/components/ui/text';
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
  /** Resolves a display label for a dimension whose entries need more than the stored label. */
  labelFor?: (entry: UsageBreakdownEntry) => string;
  /** This section is waiting on its own read. */
  loading?: boolean;
  /** This section's read failed; sibling sections keep rendering their own data. */
  error?: unknown;
  /** Keeps the heading and shows the empty state when the section has no rows. */
  emptyTitle?: string;
  onRetry?: () => void;
  isRetrying?: boolean;
};

/**
 * The cost leaders for one dimension. Each row names the model, feature,
 * project or user, its cost and its share of the returned rows — the same
 * three facts web's breakdown columns carry. The section owns its loading,
 * empty, error and populated states so one failed widget never hides its
 * siblings.
 */
export function UsageBreakdownList({
  title,
  entries,
  humanize = false,
  labelFor,
  loading = false,
  error,
  emptyTitle,
  onRetry,
  isRetrying = false,
}: Readonly<UsageBreakdownListProps>) {
  const { t, i18n } = useTranslation();
  const errorView = error === null || error === undefined ? null : selectUsageErrorView(error);
  const empty = entries.length === 0;
  if (errorView === null && !loading && empty && emptyTitle === undefined) {
    return null;
  }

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
  } else if (loading) {
    body = (
      <RowGroup>
        {SKELETON_ROWS.map(row => (
          <RowSkeleton key={row} rowFrame />
        ))}
      </RowGroup>
    );
  } else if (empty) {
    body = (
      <EmptyState
        icon={Rows3}
        title={emptyTitle ?? t('usage.emptyTitle')}
        placement="top"
        align="start"
        compact
        compactTitleClassName="text-sm font-medium text-muted-foreground"
      />
    );
  } else {
    body = (
      <RowGroup>
        {entries.map(entry => {
          let label = entry.label;
          if (labelFor !== undefined) {
            label = labelFor(entry);
          } else if (humanize) {
            label = humanizeDimension(entry.label, i18n.language);
          }
          return (
            <KvRow
              key={entry.key}
              label={label}
              // A model id can be long; the cost and the share are the columns a
              // reader compares, so the name yields its width to them.
              labelShrink
              value={formatUsageCost(entry.value, i18n.language)}
              valueFace="numeric"
              trailing={
                <Text variant="caption" className="w-12 shrink-0 text-right tabular-nums">
                  {formatPercent(entry.percentage, i18n.language)}
                </Text>
              }
            />
          );
        })}
      </RowGroup>
    );
  }

  return <Section label={title}>{body}</Section>;
}
