import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { type ReactNode, useCallback, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { QueryError, type QueryErrorVariant } from '@/components/query-error';
import { ScreenHeader } from '@/components/screen-header';
import { TabScreenScrollView } from '@/components/tab-screen';
import { Button } from '@/components/ui/button';
import { RefreshControl } from '@/components/ui/refresh-control';
import { RefreshProgress } from '@/components/ui/refresh-progress';
import { RowGroup } from '@/components/ui/row-group';
import { RowSkeleton } from '@/components/ui/row-skeleton';
import { Section } from '@/components/ui/section';
import { Text } from '@/components/ui/text';
import {
  type CodingPlanDetailState,
  deriveCodingPlanDetailState,
  deriveCodingPlanUsageState,
  mergeCodingPlanBillingHistoryPages,
} from '@/lib/billing/coding-plans';
import { useManualRefresh } from '@/lib/hooks/use-manual-refresh';
import { useCommittedConnectivityStatus } from '@/lib/hooks/use-offline-banner-state';
import { useRouteForegroundRefresh } from '@/lib/hooks/use-route-foreground-refresh';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { selectInvoiceErrorVariant } from '@/lib/organization-invoice-error-variant';
import { CODING_PLANS_HREF } from '@/lib/profile-navigation';
import { useTRPC } from '@/lib/trpc';

import { BillingSection } from './coding-plan-billing-section';
import { ApiKeySection, PlanSummary, QuotaSection } from './coding-plan-detail-sections';

function isPermanentVariant(variant: QueryErrorVariant): boolean {
  return variant === 'permission' || variant === 'not-found';
}

function DetailSkeleton() {
  return (
    <TabScreenScrollView
      className="flex-1"
      contentContainerClassName={SCREEN_BODY_CLASS}
      showsVerticalScrollIndicator={false}
    >
      <Section>
        <RowGroup>
          <RowSkeleton subtitle lines={2} />
          <RowSkeleton subtitle lines={2} />
          <RowSkeleton subtitle lines={2} />
        </RowGroup>
      </Section>
      <Section>
        <RowGroup>
          <RowSkeleton tile subtitle lines={2} rowFrame />
          <RowSkeleton tile subtitle lines={2} rowFrame />
        </RowGroup>
      </Section>
    </TabScreenScrollView>
  );
}

/** One owned Coding Plan's read-only detail: summary, quota, key routing, and billing history. */
export function CodingPlanDetailScreen({ subscriptionId }: Readonly<{ subscriptionId: string }>) {
  const { t } = useTranslation();
  const trpc = useTRPC();
  const committedConnectivity = useCommittedConnectivityStatus();
  const detailQuery = useQuery(
    trpc.codingPlans.getSubscriptionDetail.queryOptions({ subscriptionId })
  );
  const detailState: CodingPlanDetailState = deriveCodingPlanDetailState({
    isPending: detailQuery.isPending,
    isError: detailQuery.isError,
    data: detailQuery.data,
  });
  const canQueryUsage = detailState.kind === 'ready' && detailState.detail.canQueryUsage;
  const usageQuery = useQuery({
    ...trpc.codingPlans.getUsage.queryOptions({ subscriptionId }),
    enabled: canQueryUsage,
  });
  const usageState = deriveCodingPlanUsageState({
    isPending: usageQuery.isPending,
    data: usageQuery.data,
  });
  const billingQuery = useInfiniteQuery(
    trpc.codingPlans.getBillingHistory.infiniteQueryOptions(
      { subscriptionId },
      {
        getNextPageParam: lastPage =>
          lastPage.hasMore ? (lastPage.cursor ?? undefined) : undefined,
      }
    )
  );
  const billing = useMemo(
    () => mergeCodingPlanBillingHistoryPages(billingQuery.data?.pages ?? []),
    [billingQuery.data?.pages]
  );
  const refetchAll = useCallback(async () => {
    const results = await Promise.all([
      detailQuery.refetch(),
      billingQuery.refetch(),
      ...(canQueryUsage ? [usageQuery.refetch()] : []),
    ]);
    return { isError: results.some(result => result.isError) };
  }, [billingQuery, canQueryUsage, detailQuery, usageQuery]);
  const [refreshing, onRefresh] = useManualRefresh(refetchAll, t('common.couldNotRefresh'));

  useRouteForegroundRefresh([[['codingPlans']]]);

  const detailErrorVariant = selectInvoiceErrorVariant(detailQuery.error, committedConnectivity);
  const detailPermanent = isPermanentVariant(detailErrorVariant);
  const usageErrorVariant = selectInvoiceErrorVariant(usageQuery.error, committedConnectivity);
  const usagePermanent = isPermanentVariant(usageErrorVariant);
  const billingErrorVariant = selectInvoiceErrorVariant(billingQuery.error, committedConnectivity);
  const billingPermanent = isPermanentVariant(billingErrorVariant);
  const headerTitle =
    detailState.kind === 'ready'
      ? `${detailState.detail.providerName} ${detailState.detail.planName}`
      : t('codingPlans.detailTitle');
  const refreshControl = <RefreshControl refreshing={refreshing} onRefresh={onRefresh} />;

  let body: ReactNode = null;
  if (detailState.kind === 'loading') {
    body = <DetailSkeleton />;
  } else if (detailState.kind === 'error') {
    body = (
      <QueryError
        variant={detailErrorVariant}
        onRetry={detailPermanent ? undefined : () => void detailQuery.refetch()}
        isRetrying={detailQuery.isFetching}
      />
    );
  } else {
    const detail = detailState.detail;
    body = (
      <>
        <RefreshProgress refreshControl={refreshControl} />
        <TabScreenScrollView
          className="flex-1"
          contentContainerClassName={SCREEN_BODY_CLASS}
          showsVerticalScrollIndicator={false}
          refreshControl={refreshControl}
        >
          {detailState.stale ? (
            <View className="flex-row items-center justify-between gap-3">
              <Text variant="caption" className="min-w-0 flex-1">
                {t('codingPlans.staleDetailRefresh')}
              </Text>
              {detailPermanent ? null : (
                <Button
                  size="sm"
                  variant="outline"
                  onPress={() => void detailQuery.refetch()}
                  loading={detailQuery.isFetching}
                  accessibilityLabel={t('common.retry')}
                >
                  <Text>{t('common.retry')}</Text>
                </Button>
              )}
            </View>
          ) : null}
          <PlanSummary detail={detail} />
          {detail.canQueryUsage ? (
            <QuotaSection
              state={usageState}
              isPermanentError={usagePermanent}
              isRetrying={usageQuery.isFetching}
              onRetry={() => void usageQuery.refetch()}
            />
          ) : null}
          <BillingSection
            entries={billing.entries}
            hasMore={billing.hasMore}
            isPending={billingQuery.isPending}
            isError={billingQuery.isError}
            isFetchingNextPage={billingQuery.isFetchingNextPage}
            isFetchNextPageError={billingQuery.isFetchNextPageError}
            isPermanentError={billingPermanent}
            isRetrying={billingQuery.isFetching}
            onRetry={() => void billingQuery.refetch()}
            onLoadMore={() => void billingQuery.fetchNextPage()}
          />
          <ApiKeySection detail={detail} />
        </TabScreenScrollView>
      </>
    );
  }

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={headerTitle} showBackButton backFallback={CODING_PLANS_HREF} />
      {body}
    </View>
  );
}
