/* eslint-disable max-lines -- one screen owns its summary, quota, API-key routing, and billing-history states with their shared header and layout */
import { fromMicrodollars } from '@kilocode/app-shared/utils';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { type TFunction } from 'i18next';
import { type ReactNode, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { type DimensionValue, View } from 'react-native';

import { DetailScreenScrollView } from '@/components/detail-screen';
import { QueryError, type QueryErrorVariant } from '@/components/query-error';
import { ScreenHeader } from '@/components/screen-header';
import { AccessibleStatus } from '@/components/ui/accessible-status';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { KvRow } from '@/components/ui/kv-row';
import { ROW_FRAME_CLASS } from '@/components/ui/row-frame';
import { RowGroup } from '@/components/ui/row-group';
import { Section } from '@/components/ui/section';
import { SectionHeaderSkeleton } from '@/components/ui/section-header-skeleton';
import { Skeleton } from '@/components/ui/skeleton';
import { Text } from '@/components/ui/text';
import {
  codingPlanAttentionNoteKey,
  codingPlanBillingDateLabelKey,
  type CodingPlanBillingHistory,
  codingPlanBillingHistoryNextCursor,
  type CodingPlanBillingHistoryViewState,
  type CodingPlanDetailState,
  type CodingPlanDisplayStatus,
  codingPlanQuotaPeriodLabelKey,
  codingPlanStatusLabelKey,
  type CodingPlanSubscriptionDetail,
  type CodingPlanUsageState,
  deriveCodingPlanBillingHistoryViewState,
  deriveCodingPlanDetailState,
  deriveCodingPlanUsageState,
  getCodingPlanBillingDate,
  getCodingPlanDisplayStatus,
  getCodingPlanQuotaRemainingPercent,
  isCodingPlanQuotaLow,
} from '@/lib/billing/coding-plans';
import { formatDate, formatPercent, formatPrefixedMoney, formatPrefixedUsd } from '@/lib/format';
import { useCommittedConnectivityStatus } from '@/lib/hooks/use-offline-banner-state';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { selectInvoiceErrorVariant } from '@/lib/organization-invoice-error-variant';
import { CODING_PLANS_HREF } from '@/lib/profile-navigation';
import { SETTLE_WHILE_OFFLINE } from '@/lib/query/settle-while-offline';
import { useTRPC } from '@/lib/trpc';
import { cn, parseTimestamp } from '@/lib/utils';

const SKELETON_ROW_COUNT = 5;

const STATUS_BADGE_CLASS = {
  active: 'border-good-tile-border bg-good-tile-bg',
  pending_cancellation: 'border-warn-tile-border bg-warn-tile-bg',
  past_due: 'border-danger-tile-border bg-danger-tile-bg',
  canceled: 'border-border bg-hair-soft',
} satisfies Record<CodingPlanDisplayStatus, string>;

const STATUS_BADGE_TEXT_CLASS = {
  active: 'text-good',
  pending_cancellation: 'text-warn',
  past_due: 'text-destructive',
  canceled: 'text-muted-foreground',
} satisfies Record<CodingPlanDisplayStatus, string>;

type CodingPlanQuotaSectionProps = Readonly<{
  state: CodingPlanUsageState;
  errorVariant: QueryErrorVariant;
  isPermanentError: boolean;
  isRetrying: boolean;
  onRetry: () => void;
}>;

type CodingPlanBillingHistorySectionProps = Readonly<{
  state: CodingPlanBillingHistoryViewState;
  errorVariant: QueryErrorVariant;
  isPermanentError: boolean;
  isRetrying: boolean;
  onRetry: () => void;
  onLoadMore: () => void;
  onRetryLoadMore: () => void;
}>;

function formatCodingPlanPrice(
  subscription: CodingPlanSubscriptionDetail,
  locale: string,
  t: TFunction
): string {
  const amount = formatPrefixedUsd(subscription.costKiloCredits, locale, {
    minimumFractionDigits: Number.isInteger(subscription.costKiloCredits) ? 0 : 2,
    maximumFractionDigits: 2,
  });
  return subscription.billingPeriodDays === 30
    ? t('codingPlans.priceMonthly', { amount })
    : t('codingPlans.priceForDays', { amount, days: subscription.billingPeriodDays });
}

function formatCodingPlanBillingAmount(
  entry: CodingPlanBillingHistory['entries'][number],
  locale: string
): string {
  const amount =
    entry.kind === 'stripe'
      ? entry.amountCents / 100
      : Math.abs(fromMicrodollars(entry.amountMicrodollars));
  return formatPrefixedMoney(amount, locale);
}

function CodingPlanDetailRowSkeleton() {
  return (
    <View className={ROW_FRAME_CLASS}>
      <Skeleton className="h-5 w-28 max-w-full rounded bg-muted-soft" />
      <Skeleton className="h-4 w-16 shrink-0 rounded bg-muted-soft" />
    </View>
  );
}

function CodingPlanStatusBadge({ status }: Readonly<{ status: CodingPlanDisplayStatus }>) {
  const { t } = useTranslation();
  return (
    <View className="flex-row">
      <View className={cn('shrink-0 rounded-full border px-2 py-0.5', STATUS_BADGE_CLASS[status])}>
        <Text variant="caption" className={STATUS_BADGE_TEXT_CLASS[status]}>
          {t(codingPlanStatusLabelKey(status))}
        </Text>
      </View>
    </View>
  );
}

function CodingPlanQuotaSection({
  state,
  errorVariant,
  isPermanentError,
  isRetrying,
  onRetry,
}: CodingPlanQuotaSectionProps) {
  const { t, i18n } = useTranslation();
  const locale = i18n.language;

  if (state.kind === 'ready' && state.usage.subscription.windows.length === 0) {
    return null;
  }

  let body: ReactNode = null;
  if (state.kind === 'loading') {
    body = (
      <RowGroup>
        {Array.from({ length: 3 }, (_, index) => (
          <CodingPlanDetailRowSkeleton key={index} />
        ))}
      </RowGroup>
    );
  } else if (state.kind === 'error') {
    body = (
      <QueryError
        compact
        placement="top"
        inset="none"
        variant={errorVariant}
        message={t('codingPlans.quotaUnavailable')}
        onRetry={isPermanentError ? undefined : onRetry}
        isRetrying={isRetrying}
      />
    );
  } else {
    body = (
      <>
        <Text variant="muted">{t('codingPlans.quotaDescription')}</Text>
        <View className="gap-3">
          {state.usage.subscription.windows.map(window => {
            const low = isCodingPlanQuotaLow(window.remainingPercent);
            const remaining = getCodingPlanQuotaRemainingPercent(window.remainingPercent);
            const fillStyle = { width: `${remaining}%` as DimensionValue };
            const periodLabel = t(codingPlanQuotaPeriodLabelKey(window.period.unit), {
              value: window.period.value,
            });
            const resetLabel = formatDate(parseTimestamp(window.resetsAt), locale, {
              dateStyle: 'medium',
              timeStyle: 'short',
            });
            return (
              <Card key={window.id}>
                <View className="gap-1">
                  <Text variant="muted">{periodLabel}</Text>
                  <Text variant="caption">{t('common.remaining')}</Text>
                  <Text variant="figure" className={low ? 'text-destructive' : undefined}>
                    {formatPercent(window.remainingPercent, locale)}
                  </Text>
                  {low ? (
                    <Text variant="caption" className="text-destructive">
                      {t('codingPlans.quotaLow')}
                    </Text>
                  ) : null}
                </View>
                <View
                  className="h-2 overflow-hidden rounded-full bg-muted-soft"
                  accessibilityElementsHidden
                  importantForAccessibility="no-hide-descendants"
                >
                  <View
                    className={cn('h-full rounded-full', low ? 'bg-destructive' : 'bg-primary')}
                    style={fillStyle}
                  />
                </View>
                <Text variant="caption">
                  {t('codingPlans.quotaResetsAt', { date: resetLabel })}
                </Text>
              </Card>
            );
          })}
        </View>
      </>
    );
  }

  return <Section label={t('codingPlans.currentQuota')}>{body}</Section>;
}

function CodingPlanBillingHistorySection({
  state,
  errorVariant,
  isPermanentError,
  isRetrying,
  onRetry,
  onLoadMore,
  onRetryLoadMore,
}: CodingPlanBillingHistorySectionProps) {
  const { t, i18n } = useTranslation();
  const locale = i18n.language;

  let body: ReactNode = null;
  if (state.kind === 'loading') {
    body = (
      <RowGroup>
        {Array.from({ length: 3 }, (_, index) => (
          <CodingPlanDetailRowSkeleton key={index} />
        ))}
      </RowGroup>
    );
  } else if (state.kind === 'error') {
    body = (
      <QueryError
        compact
        placement="top"
        inset="none"
        variant={errorVariant}
        message={t('codingPlans.billingHistoryError')}
        onRetry={isPermanentError ? undefined : onRetry}
        isRetrying={isRetrying}
      />
    );
  } else if (state.kind === 'empty') {
    body = <Text variant="muted">{t('codingPlans.billingHistoryEmpty')}</Text>;
  } else {
    const canLoadMore = state.hasMore && state.cursor !== null;
    let loadMoreControl: ReactNode = null;
    if (state.loadMoreFailed) {
      loadMoreControl = (
        <QueryError
          compact
          placement="top"
          inset="none"
          variant={errorVariant}
          message={t('common.couldNotLoadMore')}
          onRetry={onRetryLoadMore}
        />
      );
    } else if (canLoadMore) {
      loadMoreControl = (
        <Button
          variant="outline"
          size="sm"
          loading={state.loadingMore}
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
            <KvRow
              key={entry.id}
              label={
                entry.kind === 'stripe'
                  ? (entry.description ?? t('codingPlans.billingHistoryFallbackDescription'))
                  : entry.description
              }
              value={formatCodingPlanBillingAmount(entry, locale)}
              valueFace="numeric"
              valueDirection="ltr"
              labelShrink
              trailing={
                <Text variant="caption">
                  {formatDate(parseTimestamp(entry.date), locale, { dateStyle: 'medium' })}
                </Text>
              }
            />
          ))}
        </RowGroup>
        {loadMoreControl}
      </>
    );
  }

  return <Section label={t('codingPlans.billingHistoryTitle')}>{body}</Section>;
}

type CodingPlanDetailViewProps = Readonly<{
  state: CodingPlanDetailState;
  errorVariant: QueryErrorVariant;
  isPermanentError: boolean;
  isRetrying: boolean;
  onRetry: () => void;
  usage: CodingPlanQuotaSectionProps | null;
  billingHistory: CodingPlanBillingHistorySectionProps;
}>;

/**
 * The presentational Coding Plan detail screen. It renders the loading
 * skeletons, the error state with Retry, and the plan summary, quota windows,
 * API key routing status, and read-only billing history. No purchase, cancel,
 * checkout, or external billing action is offered here.
 */
export function CodingPlanDetailView({
  state,
  errorVariant,
  isPermanentError,
  isRetrying,
  onRetry,
  usage,
  billingHistory,
}: CodingPlanDetailViewProps) {
  const { t, i18n } = useTranslation();
  const locale = i18n.language;

  const title =
    state.kind === 'ready'
      ? `${state.subscription.providerName} ${state.subscription.planName}`
      : t('codingPlans.planDetails');

  let body: ReactNode = null;
  if (state.kind === 'loading') {
    body = (
      <DetailScreenScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        showsVerticalScrollIndicator={false}
      >
        <RowGroup>
          {Array.from({ length: SKELETON_ROW_COUNT }, (_, index) => (
            <CodingPlanDetailRowSkeleton key={index} />
          ))}
        </RowGroup>
        {[0, 1].map(section => (
          <View key={section} className="gap-3">
            <SectionHeaderSkeleton />
            <RowGroup>
              <CodingPlanDetailRowSkeleton />
              <CodingPlanDetailRowSkeleton />
            </RowGroup>
          </View>
        ))}
      </DetailScreenScrollView>
    );
  } else if (state.kind === 'error') {
    body = (
      <QueryError
        variant={errorVariant}
        onRetry={isPermanentError ? undefined : onRetry}
        isRetrying={isRetrying}
      />
    );
  } else {
    const { subscription } = state;
    const status = getCodingPlanDisplayStatus(subscription);
    const billingDate = getCodingPlanBillingDate(subscription);
    const formattedBillingDate = formatDate(parseTimestamp(billingDate.date), locale, {
      dateStyle: 'medium',
    });
    const attentionKey = codingPlanAttentionNoteKey(status);
    const attentionNote =
      attentionKey === null ? null : t(attentionKey, { date: formattedBillingDate });
    body = (
      <DetailScreenScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        showsVerticalScrollIndicator={false}
      >
        {attentionNote === null ? null : (
          <AccessibleStatus
            message={attentionNote}
            tone={status === 'past_due' ? 'error' : 'warn'}
            className="text-xs"
          />
        )}
        <Section label={t('codingPlans.planDetails')}>
          <RowGroup>
            <View className={ROW_FRAME_CLASS}>
              <CodingPlanStatusBadge status={status} />
            </View>
            <KvRow
              label={t('codingPlans.fieldProvider')}
              value={subscription.providerName}
              valueFace="text"
            />
            <KvRow
              label={t('codingPlans.fieldPlan')}
              value={subscription.planName}
              valueFace="text"
            />
            <KvRow
              label={t('codingPlans.fieldPrice')}
              value={formatCodingPlanPrice(subscription, locale, t)}
              valueFace="text"
            />
            <KvRow
              label={t('codingPlans.fieldPaymentSource')}
              value={t('codingPlans.paymentSourceCredits')}
              valueFace="text"
            />
            <KvRow
              label={t(codingPlanBillingDateLabelKey(billingDate.kind))}
              value={formattedBillingDate}
              valueFace="text"
            />
          </RowGroup>
        </Section>
        {usage === null ? null : <CodingPlanQuotaSection {...usage} />}
        <Section label={t('codingPlans.apiKeyRouting')}>
          <RowGroup>
            <KvRow
              label={t('codingPlans.keySetup')}
              value={
                subscription.hasInstalledByokKey
                  ? t('codingPlans.keyConfigured')
                  : t('codingPlans.keyNotConfigured', { provider: subscription.providerName })
              }
              valueFace="text"
              labelShrink
            />
            <KvRow
              label={t('codingPlans.routing')}
              value={
                subscription.hasInstalledByokKey
                  ? subscription.routeLabel
                  : t('codingPlans.routingNotConfigured')
              }
              valueFace="text"
              labelShrink
            />
          </RowGroup>
        </Section>
        <CodingPlanBillingHistorySection {...billingHistory} />
      </DetailScreenScrollView>
    );
  }

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader
        title={title}
        subtitle={t('codingPlans.detailSubtitle')}
        backFallback={CODING_PLANS_HREF}
      />
      {body}
    </View>
  );
}

/** One Coding Plan subscription's read-only detail, its quota, and billing history. */
export function CodingPlanDetailScreen({ subscriptionId }: Readonly<{ subscriptionId: string }>) {
  const trpc = useTRPC();
  const committedConnectivity = useCommittedConnectivityStatus();
  const detailQuery = useQuery(
    trpc.codingPlans.getSubscriptionDetail.queryOptions({ subscriptionId })
  );
  const detailState = deriveCodingPlanDetailState({
    isPending: detailQuery.isPending,
    data: detailQuery.data,
  });
  const canQueryUsage = detailState.kind === 'ready' && detailState.subscription.canQueryUsage;
  const usageQuery = useQuery({
    ...trpc.codingPlans.getUsage.queryOptions({ subscriptionId }),
    enabled: canQueryUsage,
  });
  const billingQuery = useInfiniteQuery(
    trpc.codingPlans.getBillingHistory.infiniteQueryOptions(
      { subscriptionId },
      {
        getNextPageParam: lastPage => codingPlanBillingHistoryNextCursor(lastPage),
        ...SETTLE_WHILE_OFFLINE,
      }
    )
  );

  const billingPages = billingQuery.data?.pages;
  const billingEntries = useMemo(
    () => (billingPages ?? []).flatMap(page => page.entries),
    [billingPages]
  );
  const billingLastPage = billingPages?.at(-1);
  const billingState = deriveCodingPlanBillingHistoryViewState({
    isPending: billingQuery.isPending,
    isError: billingQuery.isError,
    entries: billingEntries,
    hasMore: billingLastPage?.hasMore === true,
    cursor: billingLastPage?.cursor ?? null,
    loadingMore: billingQuery.isFetchingNextPage,
    loadMoreFailed: billingQuery.isFetchNextPageError,
  });

  const detailErrorVariant = selectInvoiceErrorVariant(detailQuery.error, committedConnectivity);
  const detailIsPermanent =
    detailErrorVariant === 'permission' || detailErrorVariant === 'not-found';
  const usageErrorVariant = selectInvoiceErrorVariant(usageQuery.error, committedConnectivity);
  const usageIsPermanent = usageErrorVariant === 'permission' || usageErrorVariant === 'not-found';
  const billingErrorVariant = selectInvoiceErrorVariant(billingQuery.error, committedConnectivity);
  const billingIsPermanent =
    billingErrorVariant === 'permission' || billingErrorVariant === 'not-found';

  const usageState = deriveCodingPlanUsageState({
    isPending: usageQuery.isPending,
    data: usageQuery.data,
  });

  return (
    <CodingPlanDetailView
      state={detailState}
      errorVariant={detailErrorVariant}
      isPermanentError={detailIsPermanent}
      isRetrying={detailQuery.isFetching}
      onRetry={() => {
        void detailQuery.refetch();
      }}
      usage={
        canQueryUsage
          ? {
              state: usageState,
              errorVariant: usageErrorVariant,
              isPermanentError: usageIsPermanent,
              isRetrying: usageQuery.isFetching,
              onRetry: () => {
                void usageQuery.refetch();
              },
            }
          : null
      }
      billingHistory={{
        state: billingState,
        errorVariant: billingErrorVariant,
        isPermanentError: billingIsPermanent,
        isRetrying: billingQuery.isFetching,
        onRetry: () => {
          void billingQuery.refetch();
        },
        onLoadMore: () => {
          void billingQuery.fetchNextPage();
        },
        onRetryLoadMore: () => {
          void billingQuery.fetchNextPage();
        },
      }}
    />
  );
}
