import { fromMicrodollars } from '@kilocode/app-shared/utils';
import { type ReactNode, useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';
import Animated, { useAnimatedStyle, useSharedValue } from 'react-native-reanimated';

import { AccessibleStatus } from '@/components/ui/accessible-status';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { KvRow } from '@/components/ui/kv-row';
import { RowGroup } from '@/components/ui/row-group';
import { RowSkeleton } from '@/components/ui/row-skeleton';
import { Section } from '@/components/ui/section';
import { Text } from '@/components/ui/text';
import {
  type CodingPlanBillingHistoryEntry,
  type CodingPlanBillingHistoryState,
  type CodingPlanQuotaWindow,
  type CodingPlanUsageState,
  formatCodingPlanQuotaDuration,
  formatCodingPlanRemainingPercent,
  getCodingPlanQuotaDepletion,
  isCodingPlanQuotaLow,
  isCodingPlanRtlLocale,
} from '@/lib/billing/coding-plans';
import { formatDate, formatPrefixedUsd } from '@/lib/format';
import { cn, parseTimestamp } from '@/lib/utils';

function QuotaDepletionBar({
  depletion,
  low,
  accessibilityLabel,
}: Readonly<{ depletion: number; low: boolean; accessibilityLabel: string }>) {
  const filled = useSharedValue(depletion);
  const fill = useAnimatedStyle(() => ({ width: `${filled.value}%` }));

  useEffect(() => {
    filled.value = depletion;
  }, [filled, depletion]);

  return (
    <View
      accessible
      accessibilityRole="progressbar"
      accessibilityLabel={accessibilityLabel}
      accessibilityValue={{ min: 0, max: 100, now: depletion }}
      className="h-2 overflow-hidden rounded-full bg-hair-soft"
    >
      <Animated.View
        className={cn('h-full rounded-full', low ? 'bg-destructive' : 'bg-primary')}
        style={fill}
      />
    </View>
  );
}

const QUOTA_PERIOD_KEYS = {
  hour: 'codingPlans.quotaPeriodHour',
  day: 'codingPlans.quotaPeriodDay',
  week: 'codingPlans.quotaPeriodWeek',
  month: 'codingPlans.quotaPeriodMonth',
} as const satisfies Record<CodingPlanQuotaWindow['period']['unit'], string>;

function QuotaWindowCard({ window }: Readonly<{ window: CodingPlanQuotaWindow }>) {
  const { t, i18n } = useTranslation();
  const locale = i18n.language;
  const low = isCodingPlanQuotaLow(window.remainingPercent);
  const depletion = getCodingPlanQuotaDepletion(window.remainingPercent);
  const periodLabel = isCodingPlanRtlLocale(locale)
    ? formatCodingPlanQuotaDuration(window.period, locale)
    : t(QUOTA_PERIOD_KEYS[window.period.unit], { value: window.period.value });
  const resetDate = formatDate(parseTimestamp(window.resetsAt), locale, { dateStyle: 'medium' });

  return (
    <Card>
      <Text variant="caption">{periodLabel}</Text>
      <View className="flex-row flex-wrap items-baseline gap-x-2 gap-y-1">
        <Text
          variant="large"
          className={cn('tabular-nums', low ? 'text-destructive' : 'text-foreground')}
        >
          {formatCodingPlanRemainingPercent(window.remainingPercent, locale)}
        </Text>
        <Text variant="caption">{t('common.remaining')}</Text>
      </View>
      {low ? (
        <AccessibleStatus message={t('codingPlans.quotaLow')} tone="error" className="text-xs" />
      ) : null}
      <QuotaDepletionBar
        depletion={depletion}
        low={low}
        accessibilityLabel={t('codingPlans.quotaProgressLabel', {
          period: periodLabel,
          percent: depletion,
        })}
      />
      <Text variant="caption">
        {`${t('agentChat.contextUsage.used')} ${formatCodingPlanRemainingPercent(depletion, locale)}`}
      </Text>
      <Text variant="caption">{t('codingPlans.quotaResetsAt', { date: resetDate })}</Text>
    </Card>
  );
}

export function CodingPlanQuotaSection({
  state,
  retryable,
  isRetrying,
  onRetry,
}: Readonly<{
  state: CodingPlanUsageState;
  retryable: boolean;
  isRetrying: boolean;
  onRetry: () => void;
}>) {
  const { t } = useTranslation();
  if (state.kind === 'loading') {
    return (
      <RowGroup>
        <RowSkeleton subtitle lines={2} />
        <RowSkeleton subtitle lines={2} />
      </RowGroup>
    );
  }
  if (state.kind === 'error') {
    return (
      <Card>
        <Text variant="muted">{t('codingPlans.quotaUnavailable')}</Text>
        {retryable ? (
          <Button
            variant="outline"
            size="sm"
            loading={isRetrying}
            onPress={onRetry}
            accessibilityLabel={t('common.retry')}
          >
            <Text>{t('common.retry')}</Text>
          </Button>
        ) : null}
      </Card>
    );
  }
  if (state.kind === 'empty') {
    return (
      <Card>
        <Text variant="muted">{t('codingPlans.quotaEmpty')}</Text>
      </Card>
    );
  }
  return (
    <View className="gap-3">
      {state.windows.map(window => (
        <QuotaWindowCard key={window.id} window={window} />
      ))}
    </View>
  );
}

function BillingHistoryRow({ entry }: Readonly<{ entry: CodingPlanBillingHistoryEntry }>) {
  const { i18n } = useTranslation();
  const locale = i18n.language;
  const amount =
    entry.kind === 'credits'
      ? Math.abs(fromMicrodollars(entry.amountMicrodollars))
      : Math.abs(entry.amountCents / 100);
  const formattedAmount = formatPrefixedUsd(amount, locale, {
    minimumFractionDigits: Number.isInteger(amount) ? 0 : 2,
    maximumFractionDigits: 2,
  });
  const formattedDate = formatDate(parseTimestamp(entry.date), locale, { dateStyle: 'medium' });
  const label = entry.description ?? entry.id;

  return (
    <KvRow
      label={label}
      labelShrink
      value={formattedAmount}
      valueFace="numeric"
      trailing={<Text variant="caption">{formattedDate}</Text>}
    />
  );
}

export function CodingPlanBillingHistorySection({
  state,
  retryable,
  onRetry,
  onLoadMore,
}: Readonly<{
  state: CodingPlanBillingHistoryState;
  retryable: boolean;
  onRetry: () => void;
  onLoadMore: () => void;
}>) {
  const { t } = useTranslation();
  let body: ReactNode = null;
  if (state.kind === 'loading') {
    body = (
      <RowGroup>
        <RowSkeleton subtitle />
        <RowSkeleton subtitle />
      </RowGroup>
    );
  } else if (state.kind === 'error') {
    body = (
      <View className="gap-2">
        <Text variant="muted">{t('kiloPass.manage.billingHistoryError')}</Text>
        {retryable ? (
          <Button
            variant="outline"
            size="sm"
            onPress={onRetry}
            accessibilityLabel={t('common.retry')}
          >
            <Text>{t('common.retry')}</Text>
          </Button>
        ) : null}
      </View>
    );
  } else if (state.kind === 'empty') {
    body = <Text variant="muted">{t('kiloPass.manage.billingHistoryEmpty')}</Text>;
  } else {
    let action: ReactNode = null;
    if (state.isLoadMoreError) {
      action = (
        <View className="gap-2">
          <Text variant="muted">{t('common.couldNotLoadMore')}</Text>
          {retryable ? (
            <Button
              variant="outline"
              size="sm"
              onPress={onLoadMore}
              accessibilityLabel={t('common.retry')}
            >
              <Text>{t('common.retry')}</Text>
            </Button>
          ) : null}
        </View>
      );
    } else if (state.hasMore) {
      action = (
        <Button
          variant="outline"
          size="sm"
          loading={state.isLoadingMore}
          onPress={onLoadMore}
          accessibilityLabel={t('common.loadMore')}
        >
          <Text>{t('common.loadMore')}</Text>
        </Button>
      );
    }
    body = (
      <>
        <RowGroup>
          {state.entries.map(entry => (
            <BillingHistoryRow key={entry.id} entry={entry} />
          ))}
        </RowGroup>
        {action}
      </>
    );
  }

  return <Section label={t('kiloPass.manage.billingHistory')}>{body}</Section>;
}
