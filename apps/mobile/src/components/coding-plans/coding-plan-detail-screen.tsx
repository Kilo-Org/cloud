/* eslint-disable max-lines -- detail screen keeps its overview, quota, setup, and paged billing states together. */
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { CodingPlanUsage } from '@/components/coding-plans/coding-plan-usage';
import { DetailScreenScrollView } from '@/components/detail-screen';
import { QueryError, type QueryErrorVariant } from '@/components/query-error';
import { ScreenHeader } from '@/components/screen-header';
import { AccessibleStatus } from '@/components/ui/accessible-status';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { AlertCircle, Receipt } from '@/components/ui/icons';
import { KvRow } from '@/components/ui/kv-row';
import { RowGroup } from '@/components/ui/row-group';
import { RowSkeleton } from '@/components/ui/row-skeleton';
import { Section } from '@/components/ui/section';
import { SectionHeaderSkeleton } from '@/components/ui/section-header-skeleton';
import { Text } from '@/components/ui/text';
import { isolateLtrBidiText } from '@/lib/bidi';
import {
  codingPlanAttentionNoteKey,
  codingPlanBillingDateLabelKey,
  type CodingPlanBillingHistoryEntry,
  type CodingPlanBillingHistoryState,
  type CodingPlanDetail,
  type CodingPlanDisplayStatus,
  codingPlanStatusLabelKey,
  deriveCodingPlanBillingHistoryState,
  deriveCodingPlanDetailState,
  formatCodingPlanBillingAmount,
  getCodingPlanBillingDate,
  getCodingPlanDisplayStatus,
} from '@/lib/billing/coding-plans';
import { formatDate, formatPrefixedUsd } from '@/lib/format';
import { useCommittedConnectivityStatus } from '@/lib/hooks/use-offline-banner-state';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { selectInvoiceErrorVariant } from '@/lib/organization-invoice-error-variant';
import { CODING_PLANS_HREF } from '@/lib/profile-navigation';
import {
  hasRetentionBudget,
  stoppedAtRetentionBound,
  withInfiniteRetention,
} from '@/lib/query/infinite-retention';
import { SETTLE_WHILE_OFFLINE } from '@/lib/query/settle-while-offline';
import { useTRPC } from '@/lib/trpc';
import { cn, parseTimestamp } from '@/lib/utils';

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

function statusBadge(status: CodingPlanDisplayStatus, label: string) {
  return (
    <View className={cn('rounded-full border px-2 py-0.5', STATUS_BADGE_CLASS[status])}>
      <Text variant="caption" className={STATUS_BADGE_TEXT_CLASS[status]}>
        {label}
      </Text>
    </View>
  );
}

function isPermanentVariant(variant: QueryErrorVariant): boolean {
  return variant === 'permission' || variant === 'not-found';
}

function BillingHistoryError({
  message,
  onRetry,
}: Readonly<{ message: string; onRetry?: () => void }>) {
  const colors = useThemeColors();
  const { t } = useTranslation();
  return (
    <View className="gap-2">
      <View className="flex-row items-center gap-2">
        <AlertCircle size={16} color={colors.destructive} />
        <AccessibleStatus message={message} tone="error" className="min-w-0 flex-1" />
      </View>
      {onRetry ? (
        <Button
          variant="outline"
          size="sm"
          className="self-start"
          accessibilityLabel={t('common.retry')}
          onPress={onRetry}
        >
          <Text>{t('common.retry')}</Text>
        </Button>
      ) : null}
    </View>
  );
}

function CodingPlanBillingHistorySection({
  state,
  hasMore,
  isRetentionLimited,
  isLoadingMore,
  isFetchNextPageError,
  isPermanentError,
  onRetry,
  onLoadMore,
  onRetryNextPage,
}: Readonly<{
  state: CodingPlanBillingHistoryState;
  hasMore: boolean;
  isRetentionLimited: boolean;
  isLoadingMore: boolean;
  isFetchNextPageError: boolean;
  isPermanentError: boolean;
  onRetry: () => void;
  onLoadMore: () => void;
  onRetryNextPage: () => void;
}>) {
  const { t, i18n } = useTranslation();
  const colors = useThemeColors();
  const title = t('kiloPass.manage.billingHistory');
  if (state.kind === 'loading') {
    return (
      <Section label={title}>
        <RowGroup>
          <RowSkeleton />
          <RowSkeleton />
        </RowGroup>
      </Section>
    );
  }
  if (state.kind === 'error') {
    return (
      <Section label={title}>
        <BillingHistoryError
          message={t('kiloPass.manage.billingHistoryError')}
          onRetry={isPermanentError ? undefined : onRetry}
        />
      </Section>
    );
  }
  if (state.kind === 'empty') {
    return (
      <Section label={title}>
        <Card className="flex-row items-center">
          <View className="h-9 w-9 items-center justify-center rounded-full border border-border bg-card dark:bg-secondary-fill">
            <Receipt size={18} color={colors.mutedForeground} strokeWidth={1.5} />
          </View>
          <Text variant="muted" className="min-w-0 flex-1">
            {t('kiloPass.manage.billingHistoryEmpty')}
          </Text>
        </Card>
      </Section>
    );
  }
  let footer: ReactNode = null;
  if (isFetchNextPageError) {
    footer = (
      <BillingHistoryError
        message={t('common.couldNotLoadMore')}
        onRetry={isPermanentError ? undefined : onRetryNextPage}
      />
    );
  } else if (hasMore) {
    footer = (
      <Button
        variant="outline"
        size="sm"
        className="self-start"
        loading={isLoadingMore}
        accessibilityLabel={t('common.loadMore')}
        onPress={onLoadMore}
      >
        <Text>{t('common.loadMore')}</Text>
      </Button>
    );
  } else if (isRetentionLimited) {
    footer = (
      <Text variant="muted" className="text-center text-xs">
        {t('codingPlans.billingHistoryRetentionLimit')}
      </Text>
    );
  }
  return (
    <Section label={title}>
      <RowGroup>
        {state.entries.map(entry => (
          <KvRow
            key={entry.id}
            label={entry.description}
            labelShrink
            value={isolateLtrBidiText(
              formatCodingPlanBillingAmount(entry.amountMicrodollars, i18n.language)
            )}
            valueFace="numeric"
            trailing={
              <Text variant="caption">
                {formatDate(parseTimestamp(entry.date), i18n.language, { dateStyle: 'medium' })}
              </Text>
            }
          />
        ))}
      </RowGroup>
      {footer}
    </Section>
  );
}

function CodingPlanDetailBody({ subscription }: Readonly<{ subscription: CodingPlanDetail }>) {
  const { t, i18n } = useTranslation();
  const locale = i18n.language;
  const status = getCodingPlanDisplayStatus(subscription);
  const billingDate = getCodingPlanBillingDate(subscription);
  const formattedDate = formatDate(parseTimestamp(billingDate.date), locale, {
    dateStyle: 'medium',
  });
  const amount = isolateLtrBidiText(
    formatPrefixedUsd(subscription.costKiloCredits, locale, {
      minimumFractionDigits: Number.isInteger(subscription.costKiloCredits) ? 0 : 2,
      maximumFractionDigits: 2,
    })
  );
  const price =
    subscription.billingPeriodDays === 30
      ? t('codingPlans.priceMonthly', { amount })
      : t('codingPlans.priceForDays', { amount, days: subscription.billingPeriodDays });
  const attentionKey = codingPlanAttentionNoteKey(status);
  const attentionNote = attentionKey === null ? null : t(attentionKey, { date: formattedDate });

  return (
    <>
      <RowGroup>
        <KvRow
          label={t('common.status')}
          value={t(codingPlanStatusLabelKey(status))}
          valueFace="text"
          valueContent={statusBadge(status, t(codingPlanStatusLabelKey(status)))}
        />
        <KvRow
          label={t('codingPlans.priceLabel')}
          value={price}
          valueFace="text"
          valueDirection="ltr"
        />
        <KvRow
          label={t(codingPlanBillingDateLabelKey(billingDate.kind))}
          value={formattedDate}
          valueFace="text"
        />
      </RowGroup>
      {attentionNote === null ? null : (
        <AccessibleStatus message={attentionNote} tone={status === 'past_due' ? 'error' : 'warn'} />
      )}
      {subscription.canQueryUsage ? (
        <CodingPlanUsage subscriptionId={subscription.id} variant="full" />
      ) : null}
    </>
  );
}

function CodingPlanApiKeySetup({ subscription }: Readonly<{ subscription: CodingPlanDetail }>) {
  const { t } = useTranslation();
  const providerPlan = t('codingPlans.providerPlanName', { provider: subscription.providerName });
  const setupValue = subscription.hasInstalledByokKey
    ? t('codingPlans.setupConfigured')
    : t('codingPlans.setupNotConfigured', { plan: providerPlan });
  const routingValue = subscription.hasInstalledByokKey
    ? subscription.routeLabel
    : t('codingPlans.routingNotConfigured');
  return (
    <Section label={t('codingPlans.apiKeyConfiguration')}>
      <RowGroup>
        <KvRow label={t('codingPlans.setupLabel')} value={setupValue} valueFace="text" />
        <KvRow label={t('codingPlans.routingLabel')} value={routingValue} valueFace="text" />
      </RowGroup>
    </Section>
  );
}

function CodingPlanDetailLoading({ title }: Readonly<{ title: string }>) {
  const { t } = useTranslation();
  return (
    <>
      <ScreenHeader title={title} backFallback={CODING_PLANS_HREF} />
      <DetailScreenScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        showsVerticalScrollIndicator={false}
        accessibilityRole="progressbar"
        accessibilityLabel={t('common.loading')}
      >
        <RowGroup>
          <RowSkeleton />
          <RowSkeleton />
          <RowSkeleton />
        </RowGroup>
        <View className="gap-3">
          <SectionHeaderSkeleton />
          <RowGroup>
            <RowSkeleton subtitle />
            <RowSkeleton subtitle />
          </RowGroup>
        </View>
        <View className="gap-3">
          <SectionHeaderSkeleton />
          <RowGroup>
            <RowSkeleton />
            <RowSkeleton />
          </RowGroup>
        </View>
      </DetailScreenScrollView>
    </>
  );
}

/** Presentational detail content for one owned Coding Plan subscription. */
export function CodingPlanDetailView({
  subscription,
  billingState,
  billingHasMore,
  billingIsRetentionLimited,
  billingIsLoadingMore,
  billingIsFetchNextPageError,
  billingIsPermanentError,
  onRetryBilling,
  onLoadMoreBilling,
  onRetryNextBillingPage,
}: Readonly<{
  subscription: CodingPlanDetail;
  billingState: CodingPlanBillingHistoryState;
  billingHasMore: boolean;
  billingIsRetentionLimited: boolean;
  billingIsLoadingMore: boolean;
  billingIsFetchNextPageError: boolean;
  billingIsPermanentError: boolean;
  onRetryBilling: () => void;
  onLoadMoreBilling: () => void;
  onRetryNextBillingPage: () => void;
}>) {
  const title = `${subscription.providerName} ${subscription.planName}`;
  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={title} backFallback={CODING_PLANS_HREF} />
      <DetailScreenScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        showsVerticalScrollIndicator={false}
      >
        <CodingPlanDetailBody subscription={subscription} />
        <CodingPlanBillingHistorySection
          state={billingState}
          hasMore={billingHasMore}
          isRetentionLimited={billingIsRetentionLimited}
          isLoadingMore={billingIsLoadingMore}
          isFetchNextPageError={billingIsFetchNextPageError}
          isPermanentError={billingIsPermanentError}
          onRetry={onRetryBilling}
          onLoadMore={onLoadMoreBilling}
          onRetryNextPage={onRetryNextBillingPage}
        />
        <CodingPlanApiKeySetup subscription={subscription} />
      </DetailScreenScrollView>
    </View>
  );
}

/** Read-only native detail view for one owned Coding Plan subscription. */
export function CodingPlanDetailScreen({ subscriptionId }: Readonly<{ subscriptionId: string }>) {
  const { t } = useTranslation();
  const trpc = useTRPC();
  const committedConnectivity = useCommittedConnectivityStatus();
  const detailQuery = useQuery(
    trpc.codingPlans.getSubscriptionDetail.queryOptions({ subscriptionId })
  );
  const billingQuery = useInfiniteQuery(
    withInfiniteRetention(
      trpc.codingPlans.getBillingHistory.infiniteQueryOptions(
        { subscriptionId },
        {
          getNextPageParam: (lastPage, pages) =>
            lastPage.hasMore && lastPage.cursor !== null && hasRetentionBudget(pages.length)
              ? lastPage.cursor
              : undefined,
          ...SETTLE_WHILE_OFFLINE,
        }
      )
    )
  );
  const detailState = deriveCodingPlanDetailState({
    isPending: detailQuery.isPending,
    isError: detailQuery.isError,
    data: detailQuery.data,
  });
  const billingPages = billingQuery.data?.pages ?? [];
  const billingEntries = billingPages
    .flatMap(page => page.entries)
    .filter((entry): entry is CodingPlanBillingHistoryEntry => entry.kind === 'credits');
  const billingIsRetentionLimited = stoppedAtRetentionBound(
    billingPages.length,
    billingPages.at(-1)?.hasMore === true
  );
  const billingState = deriveCodingPlanBillingHistoryState({
    isPending: billingQuery.isPending,
    isError: billingQuery.isError,
    entries: billingEntries,
  });
  const billingErrorVariant = selectInvoiceErrorVariant(billingQuery.error, committedConnectivity);

  if (detailState.kind === 'loading') {
    return (
      <View className="flex-1 bg-background">
        <CodingPlanDetailLoading title={t('codingPlans.detailTitle')} />
      </View>
    );
  }

  if (detailState.kind === 'error') {
    const errorVariant = selectInvoiceErrorVariant(detailQuery.error, committedConnectivity);
    return (
      <View className="flex-1 bg-background">
        <ScreenHeader title={t('codingPlans.detailTitle')} backFallback={CODING_PLANS_HREF} />
        <QueryError
          variant={errorVariant}
          onRetry={
            isPermanentVariant(errorVariant)
              ? undefined
              : () => {
                  void detailQuery.refetch();
                  if (billingQuery.isError) {
                    void billingQuery.refetch();
                  }
                }
          }
          isRetrying={detailQuery.isFetching}
        />
      </View>
    );
  }

  const subscription = detailState.subscription;
  return (
    <CodingPlanDetailView
      subscription={subscription}
      billingState={billingState}
      billingHasMore={billingQuery.hasNextPage}
      billingIsRetentionLimited={billingIsRetentionLimited}
      billingIsLoadingMore={billingQuery.isFetchingNextPage}
      billingIsFetchNextPageError={billingQuery.isFetchNextPageError}
      billingIsPermanentError={isPermanentVariant(billingErrorVariant)}
      onRetryBilling={() => {
        void billingQuery.refetch();
      }}
      onLoadMoreBilling={() => {
        void billingQuery.fetchNextPage();
      }}
      onRetryNextBillingPage={() => {
        void billingQuery.fetchNextPage();
      }}
    />
  );
}
