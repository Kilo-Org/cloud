import { type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { EmptyState } from '@/components/empty-state';
import { QueryError } from '@/components/query-error';
import { AccessibleStatus } from '@/components/ui/accessible-status';
import { Button } from '@/components/ui/button';
import { Gauge, Receipt } from '@/components/ui/icons';
import { KvRow } from '@/components/ui/kv-row';
import { RowFrame } from '@/components/ui/row-frame';
import { RowGroup } from '@/components/ui/row-group';
import { RowSkeleton } from '@/components/ui/row-skeleton';
import { Section } from '@/components/ui/section';
import { Text } from '@/components/ui/text';
import { STATE_ACTION_CLASS } from '@/lib/a11y/tap-target';
import { isolateLtrBidiText } from '@/lib/bidi';
import {
  type CodingPlanBillingHistoryState,
  codingPlanQuotaPeriodLabelKey,
  type CodingPlanQuotaState,
  type CodingPlanQuotaWindow,
  formatCodingPlanRemainingPercent,
  getCodingPlanQuotaDepletion,
  isCodingPlanQuotaLow,
  parseCodingPlanBillingEntryDescription,
} from '@/lib/billing/coding-plans';
import { formatDate, formatPrefixedUsd } from '@/lib/format';
import { cn, parseTimestamp } from '@/lib/utils';

import {
  type CodingPlanBillingControl,
  type CodingPlanQueryControl,
  type CodingPlanRetryControl,
  StaleNotice,
} from './coding-plan-detail-sections';

const SKELETON_ROW_COUNT = 2;
const QUOTA_SEGMENT_COUNT = 10;

function QuotaSegments({
  remainingPercent,
  label,
}: Readonly<{ remainingPercent: number; label: string }>) {
  const depletion = getCodingPlanQuotaDepletion(remainingPercent);
  const remaining = 100 - depletion;
  const low = isCodingPlanQuotaLow(remainingPercent);
  const filled = Math.round((remaining / 100) * QUOTA_SEGMENT_COUNT);
  const activeClass = low ? 'bg-destructive' : 'bg-primary';
  return (
    <View
      className="flex-row gap-1"
      accessibilityRole="progressbar"
      accessibilityLabel={label}
      accessibilityValue={{ min: 0, max: 100, now: Math.round(remaining) }}
    >
      {Array.from({ length: QUOTA_SEGMENT_COUNT }, (_, index) => (
        <View
          key={index}
          className={cn(
            'h-1.5 flex-1 rounded-full',
            index < filled ? activeClass : 'bg-muted-soft'
          )}
        />
      ))}
    </View>
  );
}

function QuotaWindowRow({ window: quotaWindow }: Readonly<{ window: CodingPlanQuotaWindow }>) {
  const { t, i18n } = useTranslation();
  const locale = i18n.language;
  const period = t(codingPlanQuotaPeriodLabelKey(quotaWindow.period.unit), {
    value: quotaWindow.period.value,
  });
  const percent = formatCodingPlanRemainingPercent(quotaWindow.remainingPercent, locale);
  const low = isCodingPlanQuotaLow(quotaWindow.remainingPercent);
  const resets = formatDate(parseTimestamp(quotaWindow.resetsAt), locale, {
    dateStyle: 'medium',
    timeStyle: 'short',
  });
  return (
    <RowFrame icon={Gauge}>
      <View className="gap-2">
        <View className="flex-row items-center justify-between gap-2">
          <Text numberOfLines={2} className="min-w-0 flex-1 text-sm font-medium text-foreground">
            {period}
          </Text>
          <Text variant="caption" className={cn(low && 'text-destructive')}>
            {t('codingPlans.quotaRemaining', { percent })}
          </Text>
        </View>
        <QuotaSegments remainingPercent={quotaWindow.remainingPercent} label={period} />
        <Text variant="caption">{t('codingPlans.quotaResets', { date: resets })}</Text>
        {low ? (
          <AccessibleStatus
            message={t('codingPlans.quotaLowWarning', { percent })}
            tone="warn"
            className="text-xs"
          />
        ) : null}
      </View>
    </RowFrame>
  );
}

export function CodingPlanQuotaSection({
  quota,
  control,
}: Readonly<{ quota: CodingPlanQuotaState; control: CodingPlanQueryControl }>) {
  const { t } = useTranslation();
  let body: ReactNode = null;
  if (quota.kind === 'loading') {
    body = (
      <RowGroup leadingTile>
        {Array.from({ length: SKELETON_ROW_COUNT }, (_, index) => (
          <RowSkeleton key={index} tile subtitle rowFrame />
        ))}
      </RowGroup>
    );
  } else if (quota.kind === 'empty') {
    body = (
      <EmptyState
        placement="top"
        align="start"
        icon={Gauge}
        title={t('codingPlans.quotaEmptyTitle')}
        description={t('codingPlans.quotaEmptyDescription')}
      />
    );
  } else if (quota.kind === 'error') {
    body = (
      <QueryError
        compact
        placement="top"
        variant={control.errorVariant}
        title={t('codingPlans.quotaErrorTitle')}
        onRetry={control.isPermanentError ? undefined : control.onRetry}
        isRetrying={control.isRetrying}
      />
    );
  } else {
    body = (
      <>
        {quota.stale ? (
          <StaleNotice message={t('codingPlans.staleRefresh')} control={control} />
        ) : null}
        <RowGroup leadingTile>
          {quota.windows.map(window => (
            <QuotaWindowRow key={window.id} window={window} />
          ))}
        </RowGroup>
      </>
    );
  }
  return <Section label={t('codingPlans.sectionQuota')}>{body}</Section>;
}

export function CodingPlanBillingHistorySection({
  state,
  control,
}: Readonly<{ state: CodingPlanBillingHistoryState; control: CodingPlanBillingControl }>) {
  const { t, i18n } = useTranslation();
  const locale = i18n.language;
  const nextPageControl: CodingPlanRetryControl = {
    isPermanentError: !control.isNextPageRetryable,
    isRetrying: control.isLoadingMore,
    onRetry: control.onRetryNextPage,
  };
  let body: ReactNode = null;
  if (state.kind === 'loading') {
    body = (
      <RowGroup>
        {Array.from({ length: SKELETON_ROW_COUNT }, (_, index) => (
          <RowSkeleton key={index} subtitle rowFrame />
        ))}
      </RowGroup>
    );
  } else if (state.kind === 'empty') {
    body = (
      <EmptyState
        placement="top"
        align="start"
        icon={Receipt}
        title={t('kiloPass.manage.billingHistoryEmpty')}
      />
    );
  } else if (state.kind === 'error') {
    body = (
      <QueryError
        compact
        placement="top"
        variant={control.errorVariant}
        title={t('kiloPass.manage.billingHistoryError')}
        onRetry={control.isPermanentError ? undefined : control.onRetry}
        isRetrying={control.isRetrying}
      />
    );
  } else {
    body = (
      <>
        {state.stale ? (
          <StaleNotice message={t('kiloPass.manage.billingHistoryError')} control={control} />
        ) : null}
        <RowGroup>
          {state.entries.map(entry => {
            const credits = entry.amountMicrodollars / 1_000_000;
            const amount = formatPrefixedUsd(credits, locale, {
              minimumFractionDigits: Number.isInteger(credits) ? 0 : 2,
              maximumFractionDigits: 2,
            });
            const date = formatDate(parseTimestamp(entry.date), locale, { dateStyle: 'medium' });
            const parsedDescription = parseCodingPlanBillingEntryDescription(entry.description);
            const label =
              parsedDescription.kind === 'coding-plan'
                ? t('credits.history.deduction.codingPlan', {
                    plan: isolateLtrBidiText(parsedDescription.plan),
                  })
                : parsedDescription.text;
            return (
              <KvRow
                key={entry.id}
                label={label}
                labelShrink
                value={amount}
                valueFace="numeric"
                trailing={<Text variant="caption">{date}</Text>}
              />
            );
          })}
        </RowGroup>
        {state.hasMore && !control.isNextPageError ? (
          <Button
            size="sm"
            variant="outline"
            className={STATE_ACTION_CLASS}
            loading={control.isLoadingMore}
            onPress={() => {
              control.onLoadMore();
            }}
            accessibilityLabel={t('common.loadMore')}
          >
            <Text>{t('common.loadMore')}</Text>
          </Button>
        ) : null}
        {control.isNextPageError ? (
          <StaleNotice message={t('common.couldNotLoadMore')} control={nextPageControl} />
        ) : null}
      </>
    );
  }
  return <Section label={t('codingPlans.sectionBillingHistory')}>{body}</Section>;
}
