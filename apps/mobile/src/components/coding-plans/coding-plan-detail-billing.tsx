import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { Button } from '@/components/ui/button';
import { KvRow } from '@/components/ui/kv-row';
import { RowGroup } from '@/components/ui/row-group';
import { RowSkeleton } from '@/components/ui/row-skeleton';
import { Text } from '@/components/ui/text';
import {
  type CodingPlanBillingEntry,
  type CodingPlanBillingHistoryState,
} from '@/lib/billing/coding-plans';
import { formatDate, formatPrefixedMoney } from '@/lib/format';
import { parseTimestamp } from '@/lib/utils';

export function InlineSectionError({
  message,
  onRetry,
  isRetrying = false,
}: Readonly<{ message: string; onRetry?: () => void; isRetrying?: boolean }>) {
  const { t } = useTranslation();
  return (
    <View className="gap-2">
      <Text variant="muted">{message}</Text>
      {onRetry ? (
        <Button
          variant="outline"
          size="sm"
          className="self-start"
          accessibilityLabel={t('common.retry')}
          loading={isRetrying}
          onPress={onRetry}
        >
          <Text>{t('common.retry')}</Text>
        </Button>
      ) : null}
    </View>
  );
}

function CodingPlanBillingEntryRow({ entry }: Readonly<{ entry: CodingPlanBillingEntry }>) {
  const { i18n } = useTranslation();
  const locale = i18n.language;
  return (
    <KvRow
      label={entry.description}
      labelShrink
      value={formatPrefixedMoney(entry.amountMicrodollars / 1_000_000, locale)}
      valueFace="numeric"
      trailing={
        <Text variant="caption">
          {formatDate(parseTimestamp(entry.date), locale, { dateStyle: 'medium' })}
        </Text>
      }
    />
  );
}

export function CodingPlanBillingHistorySection({
  billing,
  isRetrying,
  onRetry,
  onLoadMore,
}: Readonly<{
  billing: CodingPlanBillingHistoryState;
  isRetrying: boolean;
  onRetry: () => void;
  onLoadMore: () => void;
}>) {
  const { t } = useTranslation();
  if (billing.kind === 'loading') {
    return (
      <RowGroup>
        <RowSkeleton />
        <RowSkeleton />
      </RowGroup>
    );
  }
  if (billing.kind === 'error') {
    return (
      <InlineSectionError
        message={t('kiloPass.manage.billingHistoryError')}
        onRetry={billing.retryable ? onRetry : undefined}
        isRetrying={isRetrying}
      />
    );
  }
  if (billing.kind === 'empty') {
    return <Text variant="muted">{t('kiloPass.manage.billingHistoryEmpty')}</Text>;
  }
  return (
    <>
      <RowGroup>
        {billing.entries.map(entry => (
          <CodingPlanBillingEntryRow key={entry.id} entry={entry} />
        ))}
      </RowGroup>
      {billing.hasMore && !billing.loadMoreError ? (
        <Button
          variant="outline"
          size="sm"
          className="self-start"
          loading={billing.loadingMore}
          accessibilityLabel={t('common.loadMore')}
          onPress={onLoadMore}
        >
          <Text>{t('common.loadMore')}</Text>
        </Button>
      ) : null}
      {billing.loadMoreError ? (
        <InlineSectionError
          message={t('common.couldNotLoadMore')}
          onRetry={billing.retryable ? onLoadMore : undefined}
        />
      ) : null}
    </>
  );
}
