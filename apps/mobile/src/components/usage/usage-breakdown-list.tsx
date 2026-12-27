import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { EmptyState } from '@/components/empty-state';
import { QueryError } from '@/components/query-error';
import { Card } from '@/components/ui/card';
import { KvRow } from '@/components/ui/kv-row';
import { LineChart } from '@/components/ui/icons';
import { RowGroup } from '@/components/ui/row-group';
import { type RowEllipsizeMode } from '@/components/ui/row-value';
import { RowSkeleton } from '@/components/ui/row-skeleton';
import { Section } from '@/components/ui/section';
import { SectionHeaderSkeleton } from '@/components/ui/section-header-skeleton';
import { Text } from '@/components/ui/text';
import { formatPercent } from '@/lib/format';

import { selectUsageErrorView } from './usage-error-view';
import { formatUsageCost, humanizeDimension } from './usage-format';

type UsageBreakdownEntry = {
  key: string;
  label: string;
  value: number;
  percentage: number;
};

type UsageBreakdownListProps = {
  title: string;
  entries?: readonly UsageBreakdownEntry[];
  isLoading?: boolean;
  error?: unknown;
  onRetry?: () => void;
  isRetrying?: boolean;
  /** Where the ranked label truncates on one line; use `middle` for ids. */
  labelEllipsizeMode?: RowEllipsizeMode;
  /**
   * Feature and mode keys are slugs that read as words; model keys are ids
   * (`anthropic/claude-sonnet-4`), and web renders those verbatim.
   */
  humanize?: boolean;
};

const SKELETON_ROWS = [0, 1, 2] as const;

/**
 * The cost leaders for one dimension. Each section owns its loading, empty,
 * error-with-retry and populated state so a failed read never hides a sibling.
 */
export function UsageBreakdownList({
  title,
  entries,
  isLoading = false,
  error,
  onRetry,
  isRetrying = false,
  humanize = false,
  labelEllipsizeMode,
}: Readonly<UsageBreakdownListProps>) {
  const { t, i18n } = useTranslation();
  const errorView = error === null || error === undefined ? null : selectUsageErrorView(error);

  if (errorView !== null) {
    return (
      <Section label={title}>
        <QueryError
          variant={errorView.variant}
          onRetry={errorView.showRetry ? onRetry : undefined}
          isRetrying={isRetrying}
          placement="top"
          compact
        />
      </Section>
    );
  }

  if (isLoading || entries === undefined) {
    return (
      <View className="gap-3">
        <SectionHeaderSkeleton />
        <RowGroup>
          {SKELETON_ROWS.map(row => (
            <RowSkeleton key={row} trailingValue />
          ))}
        </RowGroup>
      </View>
    );
  }

  if (entries.length === 0) {
    return (
      <Section label={title}>
        <Card>
          <EmptyState
            icon={LineChart}
            title={t('usage.breakdown.emptyTitle')}
            placement="top"
            align="start"
            compact
            compactTitleClassName="text-sm font-medium text-muted-foreground"
          />
        </Card>
      </Section>
    );
  }

  return (
    <Section label={title}>
      <RowGroup>
        {entries.map(entry => (
          <KvRow
            key={entry.key}
            label={humanize ? humanizeDimension(entry.label, i18n.language) : entry.label}
            // A model id can be long; the cost and the share are the columns a
            // reader compares, so the name yields its width to them.
            labelShrink
            labelEllipsizeMode={labelEllipsizeMode}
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
    </Section>
  );
}
