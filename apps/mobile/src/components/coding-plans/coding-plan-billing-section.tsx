import { type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { EmptyState } from '@/components/empty-state';
import { Button } from '@/components/ui/button';
import { Receipt } from '@/components/ui/icons';
import { KvRow } from '@/components/ui/kv-row';
import { RowGroup } from '@/components/ui/row-group';
import { RowSkeleton } from '@/components/ui/row-skeleton';
import { Section } from '@/components/ui/section';
import { Text } from '@/components/ui/text';
import { type CodingPlanBillingEntry } from '@/lib/billing/coding-plans';
import { formatDate, formatPrefixedUsd } from '@/lib/format';
import { parseTimestamp } from '@/lib/utils';

import { SectionError } from './coding-plan-detail-sections';

function formatBillingAmount(amountMicrodollars: number, locale: string): string {
  const amount = Math.abs(amountMicrodollars) / 1_000_000;
  return formatPrefixedUsd(amount, locale, {
    minimumFractionDigits: Number.isInteger(amount) ? 0 : 2,
    maximumFractionDigits: 2,
  });
}

function BillingEntryRow({ entry }: Readonly<{ entry: CodingPlanBillingEntry }>) {
  const { i18n } = useTranslation();
  const date = formatDate(parseTimestamp(entry.date), i18n.language, { dateStyle: 'medium' });
  return (
    <KvRow
      label={entry.description}
      labelShrink
      value={formatBillingAmount(entry.amountMicrodollars, i18n.language)}
      valueFace="numeric"
      trailing={<Text variant="caption">{date}</Text>}
    />
  );
}

export function BillingSection({
  entries,
  hasMore,
  isPending,
  isError,
  isFetchingNextPage,
  isFetchNextPageError,
  isPermanentError,
  isRetrying,
  onRetry,
  onLoadMore,
}: Readonly<{
  entries: readonly CodingPlanBillingEntry[];
  hasMore: boolean;
  isPending: boolean;
  isError: boolean;
  isFetchingNextPage: boolean;
  isFetchNextPageError: boolean;
  isPermanentError: boolean;
  isRetrying: boolean;
  onRetry: () => void;
  onLoadMore: () => void;
}>) {
  const { t } = useTranslation();
  let body: ReactNode = null;
  if (isPending) {
    body = (
      <RowGroup>
        <RowSkeleton />
        <RowSkeleton />
      </RowGroup>
    );
  } else if (isError && entries.length === 0) {
    body = (
      <SectionError
        message={t('kiloPass.manage.billingHistoryError')}
        onRetry={isPermanentError ? undefined : onRetry}
        isRetrying={isRetrying}
      />
    );
  } else if (entries.length === 0) {
    body = (
      <EmptyState
        placement="top"
        align="start"
        icon={Receipt}
        title={t('kiloPass.manage.billingHistoryEmpty')}
        description={t('credits.history.emptyDescription')}
      />
    );
  } else {
    body = (
      <RowGroup>
        {entries.map(entry => (
          <BillingEntryRow key={entry.id} entry={entry} />
        ))}
      </RowGroup>
    );
  }
  return (
    <Section label={t('kiloPass.manage.billingHistory')}>
      {body}
      {hasMore && !isFetchNextPageError ? (
        <Button
          variant="outline"
          size="sm"
          loading={isFetchingNextPage}
          onPress={onLoadMore}
          accessibilityLabel={t('common.loadMore')}
        >
          <Text>{t('common.loadMore')}</Text>
        </Button>
      ) : null}
      {isFetchNextPageError ? (
        <SectionError
          message={t('common.couldNotLoadMore')}
          onRetry={isPermanentError ? undefined : onLoadMore}
          isRetrying={isFetchingNextPage}
        />
      ) : null}
    </Section>
  );
}
