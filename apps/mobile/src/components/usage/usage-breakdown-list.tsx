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

const SKELETON_ROWS = [0, 1, 2, 3, 4] as const;

type UsageBreakdownEntry = {
  key: string;
  label: string;
  value: number;
  percentage: number;
};

type UsageBreakdownListProps = {
  title: string;
  entries: readonly UsageBreakdownEntry[] | undefined;
  error?: unknown;
  isFetching?: boolean;
  onRetry?: () => void;
  /**
   * Feature and mode keys are slugs that read as words; model keys are ids
   * (`anthropic/claude-sonnet-4`), and web renders those verbatim.
   */
  humanize?: boolean;
};

/**
 * The cost leaders for one dimension. Each row names the model or feature, its
 * cost and its share of the returned rows — the same three facts web's
 * breakdown columns carry. Loading, empty and error states belong to this
 * section alone so a failure here never hides a sibling breakdown.
 */
export function UsageBreakdownList({
  title,
  entries,
  error,
  isFetching = false,
  onRetry,
  humanize = false,
}: Readonly<UsageBreakdownListProps>) {
  const { t, i18n } = useTranslation();
  const errorView = error === undefined || error === null ? null : selectUsageErrorView(error);

  let body: ReactNode = null;
  if (errorView !== null) {
    body = (
      <QueryError
        variant={errorView.variant}
        onRetry={errorView.showRetry ? onRetry : undefined}
        isRetrying={isFetching}
        placement="top"
        compact
      />
    );
  } else if (entries === undefined) {
    body = (
      <RowGroup>
        {SKELETON_ROWS.map(row => (
          <RowSkeleton key={row} />
        ))}
      </RowGroup>
    );
  } else if (entries.length === 0) {
    body = (
      <EmptyState icon={Rows3} title={t('usage.breakdown.emptyTitle')} placement="top" compact />
    );
  } else {
    body = (
      <RowGroup>
        {entries.map(entry => (
          <KvRow
            key={entry.key}
            label={humanize ? humanizeDimension(entry.label, i18n.language) : entry.label}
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
        ))}
      </RowGroup>
    );
  }

  return <Section label={title}>{body}</Section>;
}
