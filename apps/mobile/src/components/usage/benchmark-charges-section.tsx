import { type ReactNode, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { EmptyState } from '@/components/empty-state';
import { QueryError } from '@/components/query-error';
import { Gauge } from '@/components/ui/icons';
import { RowFrame } from '@/components/ui/row-frame';
import { RowGroup } from '@/components/ui/row-group';
import { RowSkeleton } from '@/components/ui/row-skeleton';
import { Section } from '@/components/ui/section';
import { Text } from '@/components/ui/text';
import { isolateLtrBidiText } from '@/lib/bidi';
import { formatNumber } from '@/lib/format';
import { type UsageBenchmarkCharges } from '@/lib/hooks/use-usage-analytics';

import { type BenchmarkChargeRow, benchmarkChargeRows } from './benchmark-charges';
import { selectUsageErrorView } from './usage-error-view';
import { formatBenchmarkCost } from './usage-format';

const SKELETON_ROWS = [0, 1, 2, 3, 4];

function BenchmarkChargeRowView({ row }: Readonly<{ row: BenchmarkChargeRow }>) {
  const { t, i18n } = useTranslation();
  const isPool = row.kind === 'pool';
  const title = row.kind === 'other' ? t('usage.benchmarkCharges.otherModels') : row.label;
  const requests = t('usage.benchmarkCharges.requests', {
    count: row.requestCount,
    displayCount: formatNumber(row.requestCount, i18n.language),
  });
  return (
    <RowFrame
      // The rail indents concrete models under their pool and shows they are
      // part of that pool's subtotal rather than additive top-level charges.
      leading={
        isPool ? undefined : <View className="w-0.5 self-stretch rounded-full bg-muted-soft" />
      }
      title={title}
      titleBadge={
        isPool ? (
          <View className="rounded-full border border-border bg-hair-soft px-2 py-0.5">
            <Text variant="caption" className="text-ink2">
              {t('usage.benchmarkCharges.pool')}
            </Text>
          </View>
        ) : undefined
      }
      titleClassName={isPool ? 'font-semibold text-foreground' : 'font-normal text-ink2'}
      subtitle={{ text: requests, className: 'text-ink2' }}
      trailing={{
        kind: 'value',
        text: isolateLtrBidiText(formatBenchmarkCost(row.costMicrodollars, i18n.language)),
        face: 'numeric',
        className: isPool ? 'font-semibold' : undefined,
      }}
    />
  );
}

type BenchmarkChargeGroup = Readonly<{
  key: string;
  rows: BenchmarkChargeRow[];
}>;

function groupBenchmarkChargeRows(rows: BenchmarkChargeRow[]): BenchmarkChargeGroup[] {
  const groups: { key: string; rows: BenchmarkChargeRow[] }[] = [];
  for (const row of rows) {
    if (row.kind === 'pool') {
      groups.push({ key: row.poolProjectId, rows: [row] });
    } else {
      const current = groups.at(-1);
      if (current !== undefined) {
        current.rows.push(row);
      }
    }
  }
  return groups;
}

type BenchmarkChargesSectionProps = Readonly<{
  data: UsageBenchmarkCharges | undefined;
  error: unknown;
  loading?: boolean;
  isRetrying?: boolean;
  onRetry?: () => void;
}>;

/**
 * Read-only auto-routing benchmark charges: each measured pool with its
 * concrete-model split, grouped inside the ordinary usage view so benchmark
 * spend is one billing category with the rest of the caller's usage. Loading,
 * empty, error-with-retry and populated states share the section's frame so a
 * swap never shifts the screen.
 */
export function BenchmarkChargesSection({
  data,
  error,
  loading = false,
  isRetrying = false,
  onRetry,
}: BenchmarkChargesSectionProps) {
  const { t } = useTranslation();
  const groups = useMemo(() => groupBenchmarkChargeRows(benchmarkChargeRows(data)), [data]);
  const errorView = error === null || error === undefined ? null : selectUsageErrorView(error);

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
          <RowSkeleton key={row} subtitle shortSubtitle trailingValue rowFrame />
        ))}
      </RowGroup>
    );
  } else if (groups.length === 0) {
    body = (
      <EmptyState
        icon={Gauge}
        title={t('usage.benchmarkCharges.emptyTitle')}
        description={t('usage.benchmarkCharges.emptyDescription')}
        placement="top"
        align="start"
        compact
      />
    );
  } else {
    body = (
      <View className="gap-2">
        {groups.map(group => (
          <RowGroup key={group.key}>
            {group.rows.map(row => (
              <BenchmarkChargeRowView key={row.key} row={row} />
            ))}
          </RowGroup>
        ))}
      </View>
    );
  }

  return (
    <Section label={t('usage.benchmarkCharges.title')}>
      <Text variant="caption" className="text-ink2">
        {t('usage.benchmarkCharges.description')}
      </Text>
      {body}
      {errorView === null && !loading && data?.hasMorePools === true && (
        <Text variant="caption" className="text-ink2">
          {t('usage.benchmarkCharges.truncated')}
        </Text>
      )}
    </Section>
  );
}
