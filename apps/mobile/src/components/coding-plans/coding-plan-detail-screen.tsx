import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { DetailScreenScrollView } from '@/components/detail-screen';
import { QueryError, type QueryErrorVariant } from '@/components/query-error';
import { ScreenHeader } from '@/components/screen-header';
import { Gauge } from '@/components/ui/icons';
import { KvRow } from '@/components/ui/kv-row';
import { RowGroup } from '@/components/ui/row-group';
import { RowSkeleton } from '@/components/ui/row-skeleton';
import { Section } from '@/components/ui/section';
import { Skeleton } from '@/components/ui/skeleton';
import {
  type CodingPlanBillingHistoryState,
  type CodingPlanDetailState,
  type CodingPlanUsageState,
  deriveCodingPlanBillingHistoryState,
  deriveCodingPlanDetailState,
  deriveCodingPlanUsageState,
  mergeCodingPlanBillingHistoryEntries,
  normalizeCodingPlanSubscriptionId,
} from '@/lib/billing/coding-plans';
import { useCommittedConnectivityStatus } from '@/lib/hooks/use-offline-banner-state';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { selectInvoiceErrorVariant } from '@/lib/organization-invoice-error-variant';
import { CODING_PLANS_HREF } from '@/lib/profile-navigation';
import { isRetryableTrpcError } from '@/lib/trpc-error';
import { useTRPC } from '@/lib/trpc';

import {
  CodingPlanBillingHistorySection,
  CodingPlanQuotaSection,
} from './coding-plan-detail-history';
import { CodingPlanDetailSummary } from './coding-plan-detail-summary';

type CodingPlanDetailViewProps = Readonly<{
  detailState: CodingPlanDetailState;
  errorVariant: QueryErrorVariant;
  isPermanentError: boolean;
  isRetryingDetail: boolean;
  onRetryDetail: () => void;
  usageState: CodingPlanUsageState;
  usageRetryable: boolean;
  isRetryingUsage: boolean;
  onRetryUsage: () => void;
  billingState: CodingPlanBillingHistoryState;
  billingRetryable: boolean;
  onRetryBilling: () => void;
  onLoadMoreBilling: () => void;
}>;

/**
 * The presentational Coding Plan detail screen. It is strictly read-only: the
 * summary, provider-reported quota windows, API-key routing status, and
 * cursor-paginated credit billing history offer no purchase, checkout,
 * cancellation, or external billing actions.
 */
export function CodingPlanDetailView({
  detailState,
  errorVariant,
  isPermanentError,
  isRetryingDetail,
  onRetryDetail,
  usageState,
  usageRetryable,
  isRetryingUsage,
  onRetryUsage,
  billingState,
  billingRetryable,
  onRetryBilling,
  onLoadMoreBilling,
}: CodingPlanDetailViewProps) {
  const { t } = useTranslation();
  const colors = useThemeColors();
  let body: ReactNode = null;

  if (detailState.kind === 'loading') {
    body = (
      <DetailScreenScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        showsVerticalScrollIndicator={false}
      >
        <View className="gap-1">
          <Skeleton className="h-5 w-48 rounded" />
          <Skeleton className="h-4 w-32 rounded" />
        </View>
        <RowGroup>
          <RowSkeleton subtitle />
          <RowSkeleton subtitle />
          <RowSkeleton subtitle />
        </RowGroup>
        <RowGroup>
          <RowSkeleton subtitle lines={2} />
          <RowSkeleton subtitle lines={2} />
        </RowGroup>
      </DetailScreenScrollView>
    );
  } else if (detailState.kind === 'error') {
    body = (
      <QueryError
        variant={errorVariant}
        onRetry={isPermanentError ? undefined : onRetryDetail}
        isRetrying={isRetryingDetail}
      />
    );
  } else {
    const subscription = detailState.subscription;
    body = (
      <DetailScreenScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        showsVerticalScrollIndicator={false}
      >
        <CodingPlanDetailSummary subscription={subscription} />
        {subscription.canQueryUsage ? (
          <Section
            label={t('codingPlans.quotaSectionTitle')}
            icon={<Gauge size={14} color={colors.mutedForeground} />}
          >
            <CodingPlanQuotaSection
              state={usageState}
              retryable={usageRetryable}
              isRetrying={isRetryingUsage}
              onRetry={onRetryUsage}
            />
          </Section>
        ) : null}
        <Section label={t('codingPlans.apiKeySectionTitle')}>
          <RowGroup>
            <KvRow
              label={t('codingPlans.apiKeySetupLabel')}
              value={
                subscription.hasInstalledByokKey
                  ? t('codingPlans.apiKeySetupConfigured', {
                      providerName: subscription.providerName,
                    })
                  : t('codingPlans.apiKeySetupMissing', {
                      providerName: subscription.providerName,
                    })
              }
              valueFace="text"
            />
            <KvRow
              label={t('codingPlans.apiKeyRoutingLabel')}
              value={
                subscription.hasInstalledByokKey
                  ? subscription.routeLabel
                  : t('codingPlans.apiKeyRoutingUnconfigured')
              }
              valueFace="text"
            />
          </RowGroup>
        </Section>
        <CodingPlanBillingHistorySection
          state={billingState}
          retryable={billingRetryable}
          onRetry={onRetryBilling}
          onLoadMore={onLoadMoreBilling}
        />
      </DetailScreenScrollView>
    );
  }

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('codingPlans.detailTitle')} backFallback={CODING_PLANS_HREF} />
      {body}
    </View>
  );
}

function CodingPlanDetailScreenContent({ subscriptionId }: Readonly<{ subscriptionId: string }>) {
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
  const usageState = deriveCodingPlanUsageState({
    isPending: usageQuery.isPending,
    isError: usageQuery.isError,
    data: usageQuery.data,
  });
  const billingQuery = useInfiniteQuery(
    trpc.codingPlans.getBillingHistory.infiniteQueryOptions(
      { subscriptionId },
      {
        getNextPageParam: lastPage =>
          lastPage.hasMore && lastPage.cursor !== null ? lastPage.cursor : undefined,
      }
    )
  );
  const billingEntries = mergeCodingPlanBillingHistoryEntries(
    (billingQuery.data?.pages ?? []).map(page => page.entries)
  );
  const billingState = deriveCodingPlanBillingHistoryState({
    entries: billingEntries,
    isPending: billingQuery.isPending,
    isError: billingQuery.isError,
    isFetchingNextPage: billingQuery.isFetchingNextPage,
    isFetchNextPageError: billingQuery.isFetchNextPageError,
    hasMore: billingQuery.hasNextPage,
  });
  const errorVariant = selectInvoiceErrorVariant(detailQuery.error, committedConnectivity);
  const isPermanentError = errorVariant === 'permission' || errorVariant === 'not-found';

  return (
    <CodingPlanDetailView
      detailState={detailState}
      errorVariant={errorVariant}
      isPermanentError={isPermanentError}
      isRetryingDetail={detailQuery.isFetching}
      onRetryDetail={() => {
        void detailQuery.refetch();
      }}
      usageState={usageState}
      usageRetryable={isRetryableTrpcError(usageQuery.error)}
      isRetryingUsage={usageQuery.isFetching}
      onRetryUsage={() => {
        void usageQuery.refetch();
      }}
      billingState={billingState}
      billingRetryable={isRetryableTrpcError(billingQuery.error)}
      onRetryBilling={() => {
        void billingQuery.refetch();
      }}
      onLoadMoreBilling={() => {
        void billingQuery.fetchNextPage();
      }}
    />
  );
}

/** One owned Coding Plan's read-only detail screen, read through the billing queries. */
export function CodingPlanDetailScreen({
  subscriptionId: rawSubscriptionId,
}: Readonly<{ subscriptionId?: string | readonly string[] }>) {
  const subscriptionId = normalizeCodingPlanSubscriptionId(rawSubscriptionId);
  if (subscriptionId === null) {
    return (
      <CodingPlanDetailView
        detailState={{ kind: 'error' }}
        errorVariant="not-found"
        isPermanentError
        isRetryingDetail={false}
        onRetryDetail={() => undefined}
        usageState={{ kind: 'empty' }}
        usageRetryable={false}
        isRetryingUsage={false}
        onRetryUsage={() => undefined}
        billingState={{ kind: 'empty', hasMore: false }}
        billingRetryable={false}
        onRetryBilling={() => undefined}
        onLoadMoreBilling={() => undefined}
      />
    );
  }
  return <CodingPlanDetailScreenContent subscriptionId={subscriptionId} />;
}
