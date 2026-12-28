import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { type ReactNode, useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { DetailScreenScrollView } from '@/components/detail-screen';
import { EmptyState } from '@/components/empty-state';
import { QueryError, type QueryErrorVariant } from '@/components/query-error';
import { ScreenHeader } from '@/components/screen-header';
import { Code } from '@/components/ui/icons';
import { RefreshControl } from '@/components/ui/refresh-control';
import { RefreshProgress } from '@/components/ui/refresh-progress';
import {
  type CodingPlanBillingHistoryState,
  type CodingPlanDetailState,
  type CodingPlanQuotaState,
  deriveCodingPlanBillingHistoryState,
  deriveCodingPlanDetailState,
  deriveCodingPlanQuotaState,
  getCodingPlanApiKeyRouting,
} from '@/lib/billing/coding-plans';
import { useManualRefresh } from '@/lib/hooks/use-manual-refresh';
import { useCommittedConnectivityStatus } from '@/lib/hooks/use-offline-banner-state';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { selectInvoiceErrorVariant } from '@/lib/organization-invoice-error-variant';
import { CODING_PLANS_HREF } from '@/lib/profile-navigation';
import { useTRPC } from '@/lib/trpc';
import { isRetryableTrpcError } from '@/lib/trpc-error';

import {
  CodingPlanApiKeyRoutingSection,
  type CodingPlanBillingControl,
  CodingPlanDetailSkeleton,
  type CodingPlanQueryControl,
  CodingPlanSummarySection,
  StaleNotice,
} from './coding-plan-detail-sections';
import {
  CodingPlanBillingHistorySection,
  CodingPlanQuotaSection,
} from './coding-plan-detail-usage';

type CodingPlanDetailViewProps = Readonly<{
  detail: CodingPlanDetailState;
  quota: CodingPlanQuotaState;
  billing: CodingPlanBillingHistoryState;
  detailControl: CodingPlanQueryControl;
  quotaControl: CodingPlanQueryControl;
  billingControl: CodingPlanBillingControl;
  refreshing: boolean;
  onRefresh: () => void;
}>;

export function CodingPlanDetailView({
  detail,
  quota,
  billing,
  detailControl,
  quotaControl,
  billingControl,
  refreshing,
  onRefresh,
}: Readonly<CodingPlanDetailViewProps>) {
  const { t } = useTranslation();
  const insets = useSafeAreaInsets();
  const refreshControl = <RefreshControl refreshing={refreshing} onRefresh={onRefresh} />;
  const title =
    detail.kind === 'happy'
      ? `${detail.subscription.providerName} ${detail.subscription.planName}`
      : t('codingPlans.detailTitle');
  let body: ReactNode = null;
  if (detail.kind === 'loading') {
    body = <CodingPlanDetailSkeleton />;
  } else if (detail.kind === 'empty') {
    body = (
      <EmptyState
        icon={Code}
        title={t('codingPlans.detailEmptyTitle')}
        description={t('codingPlans.detailEmptyDescription')}
        refreshControl={refreshControl}
      />
    );
  } else if (detail.kind === 'error') {
    body = (
      <QueryError
        variant={detailControl.errorVariant}
        onRetry={detailControl.isPermanentError ? undefined : detailControl.onRetry}
        isRetrying={detailControl.isRetrying}
      />
    );
  } else {
    body = (
      <>
        <RefreshProgress refreshControl={refreshControl} />
        <DetailScreenScrollView
          className="flex-1"
          contentContainerClassName={SCREEN_BODY_CLASS}
          showsVerticalScrollIndicator={false}
          refreshControl={refreshControl}
        >
          {detail.stale ? (
            <StaleNotice message={t('codingPlans.staleRefresh')} control={detailControl} />
          ) : null}
          <CodingPlanSummarySection subscription={detail.subscription} />
          <CodingPlanQuotaSection quota={quota} control={quotaControl} />
          <CodingPlanApiKeyRoutingSection
            routing={getCodingPlanApiKeyRouting(detail.subscription)}
          />
          <CodingPlanBillingHistorySection state={billing} control={billingControl} />
        </DetailScreenScrollView>
      </>
    );
  }
  return (
    <View className="flex-1 bg-background" style={{ paddingBottom: insets.bottom }}>
      <ScreenHeader title={title} backFallback={CODING_PLANS_HREF} />
      {body}
    </View>
  );
}

/** The read-only Coding Plan detail screen, read through three billing-read procedures. */
export function CodingPlanDetailScreen({
  subscriptionId,
}: Readonly<{ subscriptionId: string | null }>) {
  const { t } = useTranslation();
  const trpc = useTRPC();
  const committedConnectivity = useCommittedConnectivityStatus();
  const input = { subscriptionId: subscriptionId ?? '' };
  const detailQuery = useQuery({
    ...trpc.codingPlans.getSubscriptionDetail.queryOptions(input),
    enabled: subscriptionId !== null,
  });
  const detail = deriveCodingPlanDetailState({
    subscriptionId,
    isPending: detailQuery.isPending,
    isError: detailQuery.isError,
    data: detailQuery.data,
  });
  const subscription = detail.kind === 'happy' ? detail.subscription : undefined;
  const canQueryUsage = subscription?.canQueryUsage === true;
  const usageQuery = useQuery({
    ...trpc.codingPlans.getUsage.queryOptions(input),
    enabled: canQueryUsage,
  });
  const quota = deriveCodingPlanQuotaState({
    canQueryUsage,
    isPending: usageQuery.isPending,
    isError: usageQuery.isError,
    data: usageQuery.data,
  });
  const billingQuery = useInfiniteQuery({
    ...trpc.codingPlans.getBillingHistory.infiniteQueryOptions(input, {
      getNextPageParam: lastPage =>
        lastPage.hasMore && lastPage.cursor !== null ? lastPage.cursor : undefined,
    }),
    enabled: subscriptionId !== null,
  });
  const billing = deriveCodingPlanBillingHistoryState({
    isPending: billingQuery.isPending,
    isError: billingQuery.isError && !billingQuery.isFetchNextPageError,
    pages: billingQuery.data?.pages,
    hasMore: billingQuery.hasNextPage,
  });
  const detailVariant = selectInvoiceErrorVariant(detailQuery.error, committedConnectivity);
  const quotaVariant = selectInvoiceErrorVariant(usageQuery.error, committedConnectivity);
  const billingVariant = selectInvoiceErrorVariant(billingQuery.error, committedConnectivity);
  const isPermanent = (variant: QueryErrorVariant): boolean =>
    variant === 'permission' || variant === 'not-found';
  const refetchDetail = detailQuery.refetch;
  const refetchUsage = usageQuery.refetch;
  const refetchBilling = billingQuery.refetch;
  const refresh = useCallback(async () => {
    const results = await Promise.all([
      refetchDetail(),
      canQueryUsage ? refetchUsage() : Promise.resolve({ isError: false }),
      refetchBilling(),
    ]);
    return { isError: results.some(result => result.isError) };
  }, [canQueryUsage, refetchBilling, refetchDetail, refetchUsage]);
  const [refreshing, onRefresh] = useManualRefresh(refresh, t('common.couldNotRefresh'));
  const fetchNextPage = billingQuery.fetchNextPage;
  return (
    <CodingPlanDetailView
      detail={detail}
      quota={quota}
      billing={billing}
      detailControl={{
        errorVariant: detailVariant,
        isPermanentError: isPermanent(detailVariant),
        isRetrying: detailQuery.isFetching,
        onRetry: () => {
          void refetchDetail();
        },
      }}
      quotaControl={{
        errorVariant: quotaVariant,
        isPermanentError: isPermanent(quotaVariant),
        isRetrying: usageQuery.isFetching,
        onRetry: () => {
          void refetchUsage();
        },
      }}
      billingControl={{
        errorVariant: billingVariant,
        isPermanentError: isPermanent(billingVariant),
        isRetrying: billingQuery.isFetching,
        onRetry: () => {
          void refetchBilling();
        },
        isLoadingMore: billingQuery.isFetchingNextPage,
        isNextPageError: billingQuery.isFetchNextPageError,
        isNextPageRetryable: isRetryableTrpcError(billingQuery.error),
        onLoadMore: () => {
          void fetchNextPage();
        },
        onRetryNextPage: () => {
          void fetchNextPage();
        },
      }}
      refreshing={refreshing}
      onRefresh={onRefresh}
    />
  );
}
