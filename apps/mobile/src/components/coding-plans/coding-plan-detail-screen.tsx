import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { EmptyState } from '@/components/empty-state';
import { QueryError, type QueryErrorVariant } from '@/components/query-error';
import { ScreenHeader } from '@/components/screen-header';
import { TabScreenScrollView } from '@/components/tab-screen';
import { Code } from '@/components/ui/icons';
import { RowGroup } from '@/components/ui/row-group';
import { RowSkeleton } from '@/components/ui/row-skeleton';
import { SectionHeaderSkeleton } from '@/components/ui/section-header-skeleton';
import { Skeleton } from '@/components/ui/skeleton';
import {
  type CodingPlanBillingEntry,
  type CodingPlanBillingHistoryState,
  type CodingPlanDetailState,
  type CodingPlanUsageState,
  deriveCodingPlanBillingHistoryState,
  deriveCodingPlanDetailState,
  deriveCodingPlanUsageState,
} from '@/lib/billing/coding-plans';
import { useCommittedConnectivityStatus } from '@/lib/hooks/use-offline-banner-state';
import { useRouteForegroundRefresh } from '@/lib/hooks/use-route-foreground-refresh';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { selectInvoiceErrorVariant } from '@/lib/organization-invoice-error-variant';
import { CODING_PLANS_HREF } from '@/lib/profile-navigation';
import { hasRetentionBudget, withInfiniteRetention } from '@/lib/query/infinite-retention';
import { SETTLE_WHILE_OFFLINE } from '@/lib/query/settle-while-offline';
import { isRetryableTrpcError } from '@/lib/trpc-error';
import { useTRPC } from '@/lib/trpc';

import { CodingPlanDetailContent } from './coding-plan-detail-sections';

type CodingPlanDetailViewProps = Readonly<{
  state: CodingPlanDetailState;
  detailErrorVariant: QueryErrorVariant;
  isPermanentDetailError: boolean;
  isRetryingDetail: boolean;
  onRetryDetail: () => void;
  usage: CodingPlanUsageState;
  isRetryingUsage: boolean;
  onRetryUsage: () => void;
  billing: CodingPlanBillingHistoryState;
  isRetryingBilling: boolean;
  onRetryBilling: () => void;
  onLoadMoreBilling: () => void;
}>;

/** The presentational Coding Plan detail screen for loading, error, empty and detail states. */
export function CodingPlanDetailView({
  state,
  detailErrorVariant,
  isPermanentDetailError,
  isRetryingDetail,
  onRetryDetail,
  usage,
  isRetryingUsage,
  onRetryUsage,
  billing,
  isRetryingBilling,
  onRetryBilling,
  onLoadMoreBilling,
}: CodingPlanDetailViewProps) {
  const { t } = useTranslation();
  let body: ReactNode = null;
  if (state.kind === 'loading') {
    body = (
      <TabScreenScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        showsVerticalScrollIndicator={false}
      >
        <View className="gap-1">
          <Skeleton className="h-5 w-40 rounded" />
          <Skeleton className="h-4 w-24 rounded" />
        </View>
        <RowGroup>
          <RowSkeleton />
          <RowSkeleton />
          <RowSkeleton />
        </RowGroup>
        {[0, 1].map(section => (
          <View key={section} className="gap-3">
            <SectionHeaderSkeleton />
            <RowGroup>
              <RowSkeleton />
              <RowSkeleton />
            </RowGroup>
          </View>
        ))}
      </TabScreenScrollView>
    );
  } else if (state.kind === 'error') {
    body = (
      <QueryError
        variant={detailErrorVariant}
        onRetry={isPermanentDetailError ? undefined : onRetryDetail}
        isRetrying={isRetryingDetail}
      />
    );
  } else if (state.kind === 'empty') {
    body = (
      <EmptyState
        icon={Code}
        title={t('codingPlans.detail.emptyTitle')}
        description={t('codingPlans.detail.emptyDescription')}
      />
    );
  } else {
    body = (
      <CodingPlanDetailContent
        subscription={state.subscription}
        usage={usage}
        isRetryingUsage={isRetryingUsage}
        onRetryUsage={onRetryUsage}
        billing={billing}
        isRetryingBilling={isRetryingBilling}
        onRetryBilling={onRetryBilling}
        onLoadMoreBilling={onLoadMoreBilling}
      />
    );
  }
  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('codingPlans.detail.title')} backFallback={CODING_PLANS_HREF} />
      {body}
    </View>
  );
}

function buildBillingHistoryQueryOptions(trpc: ReturnType<typeof useTRPC>, subscriptionId: string) {
  return withInfiniteRetention(
    trpc.codingPlans.getBillingHistory.infiniteQueryOptions(
      { subscriptionId },
      {
        getNextPageParam: (lastPage, pages) =>
          lastPage.hasMore && hasRetentionBudget(pages.length)
            ? (lastPage.cursor ?? undefined)
            : undefined,
        ...SETTLE_WHILE_OFFLINE,
      }
    )
  );
}

/** The read-only personal Coding Plan detail, with quota windows and billing history. */
export function CodingPlanDetailScreen({ subscriptionId }: Readonly<{ subscriptionId: string }>) {
  const trpc = useTRPC();
  const committedConnectivity = useCommittedConnectivityStatus();
  const detailQuery = useQuery({
    ...trpc.codingPlans.getSubscriptionDetail.queryOptions({ subscriptionId }),
    ...SETTLE_WHILE_OFFLINE,
  });
  useRouteForegroundRefresh([[['codingPlans']]]);
  const state = deriveCodingPlanDetailState({
    isPending: detailQuery.isPending,
    isError: detailQuery.isError,
    data: detailQuery.data,
  });
  const subscription = state.kind === 'detail' ? state.subscription : undefined;
  const usageQuery = useQuery({
    ...trpc.codingPlans.getUsage.queryOptions({ subscriptionId }),
    enabled: subscription?.canQueryUsage === true,
    ...SETTLE_WHILE_OFFLINE,
  });
  const billingQuery = useInfiniteQuery({
    ...buildBillingHistoryQueryOptions(trpc, subscriptionId),
    enabled: subscriptionId.length > 0,
  });
  const billingEntries =
    billingQuery.data?.pages
      .flatMap(page => page.entries)
      .filter((entry): entry is CodingPlanBillingEntry => entry.kind === 'credits') ?? [];
  const billingState = deriveCodingPlanBillingHistoryState({
    isPending: billingQuery.isPending,
    isError: billingQuery.isError,
    isFetchNextPageError: billingQuery.isFetchNextPageError,
    isFetchingNextPage: billingQuery.isFetchingNextPage,
    hasNextPage: billingQuery.hasNextPage,
    entries: billingEntries,
    retryable: isRetryableTrpcError(billingQuery.error),
  });
  const usageState = deriveCodingPlanUsageState({
    isPending: usageQuery.isPending,
    isError: usageQuery.isError,
    retryable: isRetryableTrpcError(usageQuery.error),
    windows: usageQuery.data?.subscription.windows,
  });
  const errorVariant = selectInvoiceErrorVariant(detailQuery.error, committedConnectivity);
  const isPermanentError = errorVariant === 'permission' || errorVariant === 'not-found';
  return (
    <CodingPlanDetailView
      state={state}
      detailErrorVariant={errorVariant}
      isPermanentDetailError={isPermanentError}
      isRetryingDetail={detailQuery.isFetching}
      onRetryDetail={() => {
        void detailQuery.refetch();
      }}
      usage={usageState}
      isRetryingUsage={usageQuery.isFetching}
      onRetryUsage={() => {
        void usageQuery.refetch();
      }}
      billing={billingState}
      isRetryingBilling={billingQuery.isFetching && !billingQuery.isFetchingNextPage}
      onRetryBilling={() => {
        void billingQuery.refetch();
      }}
      onLoadMoreBilling={() => {
        void billingQuery.fetchNextPage();
      }}
    />
  );
}
