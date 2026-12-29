/* oxlint-disable max-lines -- one detail screen composes its plan metadata, quota section, and four states together. */
import { useQuery } from '@tanstack/react-query';
import { type ReactNode, useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { EmptyState } from '@/components/empty-state';
import { QueryError, type QueryErrorVariant } from '@/components/query-error';
import { ScreenHeader } from '@/components/screen-header';
import { TabScreenScrollView } from '@/components/tab-screen';
import { AccessibleStatus } from '@/components/ui/accessible-status';
import { Button } from '@/components/ui/button';
import { Code } from '@/components/ui/icons';
import { RefreshControl } from '@/components/ui/refresh-control';
import { RefreshProgress } from '@/components/ui/refresh-progress';
import { RowFrame } from '@/components/ui/row-frame';
import { RowGroup } from '@/components/ui/row-group';
import { RowSkeleton } from '@/components/ui/row-skeleton';
import { type RowValueTone } from '@/components/ui/row-value';
import { Section } from '@/components/ui/section';
import { Text } from '@/components/ui/text';
import { STATE_ACTION_CLASS } from '@/lib/a11y/tap-target';
import {
  codingPlanAttentionNoteKey,
  codingPlanBillingDateLabelKey,
  type CodingPlanDetailState,
  type CodingPlanDisplayStatus,
  type CodingPlanQuotaWindow,
  codingPlanStatusLabelKey,
  type CodingPlanSubscription,
  type CodingPlanUsageState,
  deriveCodingPlanDetailState,
  deriveCodingPlanUsageState,
  getCodingPlanBillingDate,
  getCodingPlanDisplayStatus,
  getCodingPlanQuotaDepletion,
  isCodingPlanQuotaLow,
} from '@/lib/billing/coding-plans';
import { formatDate, formatPrefixedUsd } from '@/lib/format';
import { useManualRefresh } from '@/lib/hooks/use-manual-refresh';
import { useCommittedConnectivityStatus } from '@/lib/hooks/use-offline-banner-state';
import { useRouteForegroundRefresh } from '@/lib/hooks/use-route-foreground-refresh';
import { numberFormat } from '@/lib/intl-cache';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { selectInvoiceErrorVariant } from '@/lib/organization-invoice-error-variant';
import { CODING_PLANS_HREF } from '@/lib/profile-navigation';
import { useTRPC } from '@/lib/trpc';
import { parseTimestamp } from '@/lib/utils';

const SKELETON_PLAN_ROW_COUNT = 4;
const SKELETON_QUOTA_ROW_COUNT = 2;
const QUOTA_SEGMENT_COUNT = 10;

const STATUS_TONE = {
  active: 'good',
  pending_cancellation: 'warn',
  past_due: 'danger',
  canceled: 'muted',
} satisfies Record<CodingPlanDisplayStatus, RowValueTone>;

function formatPercent(value: number, locale: string): string {
  return `${numberFormat(locale, { maximumFractionDigits: 2 }).format(value)}%`;
}

function quotaSegmentClassName(filled: boolean, low: boolean): string {
  if (!filled) {
    return 'h-1.5 flex-1 rounded-full bg-muted-soft';
  }
  return low
    ? 'h-1.5 flex-1 rounded-full bg-destructive-solid'
    : 'h-1.5 flex-1 rounded-full bg-primary';
}

function QuotaWindowRow({ window }: Readonly<{ window: CodingPlanQuotaWindow }>) {
  const { t, i18n } = useTranslation();
  const locale = i18n.language;
  const remaining = formatPercent(window.remainingPercent, locale);
  const depletion = getCodingPlanQuotaDepletion(window.remainingPercent);
  const used = formatPercent(depletion, locale);
  const usedLabel = `${t('agentChat.contextUsage.used')} ${used}`;
  const low = isCodingPlanQuotaLow(window.remainingPercent);
  const period = numberFormat(locale, {
    style: 'unit',
    unit: window.period.unit,
    unitDisplay: 'long',
  }).format(window.period.value);
  const resetDate = formatDate(parseTimestamp(window.resetsAt), locale, {
    dateStyle: 'medium',
    timeStyle: 'short',
  });
  const filledSegments = Math.round(depletion / (100 / QUOTA_SEGMENT_COUNT));
  const periodLabel = t('codingPlans.quotaWindow', { period });

  return (
    <RowFrame>
      <View className="gap-2">
        <View className="flex-row items-center justify-between gap-3">
          <Text numberOfLines={2} className="min-w-0 flex-1 text-sm font-medium text-foreground">
            {periodLabel}
          </Text>
          {low ? (
            <Text variant="caption" className="shrink-0 text-warn">
              {t('codingPlans.quotaLow')}
            </Text>
          ) : null}
        </View>
        <View className="flex-row items-baseline justify-between gap-3">
          <View className="flex-row items-baseline gap-1">
            <Text variant="figure">{remaining}</Text>
            <Text variant="caption">{t('common.remaining')}</Text>
          </View>
          <Text variant="caption">{usedLabel}</Text>
        </View>
        <View
          accessible
          accessibilityRole="progressbar"
          accessibilityLabel={periodLabel}
          accessibilityValue={{
            min: 0,
            max: 100,
            now: depletion,
            text: usedLabel,
          }}
          className="flex-row gap-1"
        >
          {Array.from({ length: QUOTA_SEGMENT_COUNT }, (_, index) => (
            <View key={index} className={quotaSegmentClassName(index < filledSegments, low)} />
          ))}
        </View>
        <Text variant="caption">{t('codingPlans.quotaResetsAt', { date: resetDate })}</Text>
      </View>
    </RowFrame>
  );
}

function SubscriptionDetails({ subscription }: Readonly<{ subscription: CodingPlanSubscription }>) {
  const { t, i18n } = useTranslation();
  const locale = i18n.language;
  const status = getCodingPlanDisplayStatus(subscription);
  const billingDate = getCodingPlanBillingDate(subscription);
  const formattedDate = formatDate(parseTimestamp(billingDate.date), locale, {
    dateStyle: 'medium',
  });
  const amount = formatPrefixedUsd(subscription.costKiloCredits, locale, {
    minimumFractionDigits: Number.isInteger(subscription.costKiloCredits) ? 0 : 2,
    maximumFractionDigits: 2,
  });
  const price =
    subscription.billingPeriodDays === 30
      ? t('codingPlans.priceMonthly', { amount })
      : t('codingPlans.priceForDays', { amount, days: subscription.billingPeriodDays });
  const attentionKey = codingPlanAttentionNoteKey(status);
  const attentionNote = attentionKey === null ? null : t(attentionKey, { date: formattedDate });

  return (
    <>
      <Section label={t('codingPlans.detailSectionPlan')}>
        {attentionNote === null ? null : (
          <AccessibleStatus
            message={attentionNote}
            tone={status === 'past_due' ? 'error' : 'warn'}
            className="text-sm"
          />
        )}
        <RowGroup>
          <RowFrame
            title={t('codingPlans.detailProvider')}
            trailing={{ kind: 'value', text: subscription.providerName }}
          />
          <RowFrame
            title={t('codingPlans.detailPlan')}
            trailing={{ kind: 'value', text: subscription.planName }}
          />
          <RowFrame
            title={t('common.status')}
            trailing={{
              kind: 'value',
              text: t(codingPlanStatusLabelKey(status)),
              tone: STATUS_TONE[status],
            }}
          />
          <RowFrame
            title={t('codingPlans.detailPrice')}
            trailing={{ kind: 'value', text: price }}
          />
          <RowFrame
            title={t(codingPlanBillingDateLabelKey(billingDate.kind))}
            trailing={{ kind: 'value', text: formattedDate }}
          />
          <RowFrame
            title={t('codingPlans.detailRoute')}
            trailing={{ kind: 'value', text: subscription.routeLabel }}
          />
        </RowGroup>
      </Section>
      {subscription.features.length === 0 ? null : (
        <Section label={t('codingPlans.detailSectionFeatures')}>
          <RowGroup>
            {subscription.features.map((feature, index) => (
              <RowFrame key={index}>
                <Text className="text-sm text-foreground">{feature}</Text>
              </RowFrame>
            ))}
          </RowGroup>
        </Section>
      )}
    </>
  );
}

function QuotaSection({
  usageState,
  errorVariant,
  isPermanentError,
  isRetrying,
  onRetry,
}: Readonly<{
  usageState: CodingPlanUsageState;
  errorVariant: QueryErrorVariant;
  isPermanentError: boolean;
  isRetrying: boolean;
  onRetry: () => void;
}>) {
  const { t } = useTranslation();

  let content: ReactNode = null;
  if (usageState.kind === 'loading') {
    content = (
      <RowGroup>
        {Array.from({ length: SKELETON_QUOTA_ROW_COUNT }, (_, index) => (
          <RowSkeleton key={index} subtitle lines={3} rowFrame />
        ))}
      </RowGroup>
    );
  } else if (usageState.kind === 'error') {
    content = (
      <QueryError
        compact
        placement="static"
        variant={errorVariant}
        title={t('codingPlans.quotaErrorTitle')}
        message={t('codingPlans.quotaErrorDescription')}
        onRetry={isPermanentError ? undefined : onRetry}
        isRetrying={isRetrying}
      />
    );
  } else if (usageState.kind === 'unavailable') {
    content = (
      <AccessibleStatus
        message={t('codingPlans.quotaUnavailable')}
        tone="status"
        className="text-sm"
      />
    );
  } else {
    content = (
      <RowGroup>
        {usageState.windows.map(window => (
          <QuotaWindowRow key={window.id} window={window} />
        ))}
      </RowGroup>
    );
  }

  return <Section label={t('codingPlans.detailSectionQuota')}>{content}</Section>;
}

type CodingPlanDetailViewProps = Readonly<{
  state: CodingPlanDetailState;
  usageState: CodingPlanUsageState;
  errorVariant: QueryErrorVariant;
  isPermanentError: boolean;
  isRetrying: boolean;
  onRetry: () => void;
  usageErrorVariant: QueryErrorVariant;
  isUsagePermanentError: boolean;
  isUsageRetrying: boolean;
  onRetryUsage: () => void;
  refreshing: boolean;
  onRefresh: () => void;
}>;

/**
 * The presentational Coding Plan detail screen: loading skeletons, a not-found
 * empty state, a connectivity-aware error with Retry, and the happy state with
 * subscription metadata, features, and provider quota windows. A failed refresh
 * keeps the settled content and shows the stale notice. No purchase, checkout,
 * or external billing action is rendered here.
 */
export function CodingPlanDetailView({
  state,
  usageState,
  errorVariant,
  isPermanentError,
  isRetrying,
  onRetry,
  usageErrorVariant,
  isUsagePermanentError,
  isUsageRetrying,
  onRetryUsage,
  refreshing,
  onRefresh,
}: CodingPlanDetailViewProps) {
  const { t } = useTranslation();
  const refreshControl = <RefreshControl refreshing={refreshing} onRefresh={onRefresh} />;
  const stale =
    (state.kind === 'ready' && state.stale) || (usageState.kind === 'ready' && usageState.stale);
  const staleNotice = stale ? (
    <View className="flex-row items-center justify-between gap-3">
      <Text variant="caption" className="min-w-0 flex-1">
        {t('codingPlans.staleRefresh')}
      </Text>
      {isPermanentError || isUsagePermanentError ? null : (
        <Button
          size="sm"
          variant="outline"
          className={STATE_ACTION_CLASS}
          onPress={onRetry}
          loading={isRetrying || isUsageRetrying}
          accessibilityLabel={t('common.retry')}
        >
          <Text>{t('common.retry')}</Text>
        </Button>
      )}
    </View>
  ) : null;

  let body: ReactNode = null;
  if (state.kind === 'loading') {
    body = (
      <TabScreenScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        showsVerticalScrollIndicator={false}
      >
        <Section>
          <RowGroup>
            {Array.from({ length: SKELETON_PLAN_ROW_COUNT }, (_, index) => (
              <RowSkeleton key={index} subtitle lines={2} rowFrame />
            ))}
          </RowGroup>
        </Section>
        <Section>
          <RowGroup>
            {Array.from({ length: SKELETON_QUOTA_ROW_COUNT }, (_, index) => (
              <RowSkeleton key={index} subtitle lines={3} rowFrame />
            ))}
          </RowGroup>
        </Section>
      </TabScreenScrollView>
    );
  } else if (state.kind === 'error') {
    body = (
      <QueryError
        variant={errorVariant}
        onRetry={isPermanentError ? undefined : onRetry}
        isRetrying={isRetrying}
      />
    );
  } else if (state.kind === 'not-found') {
    body = (
      <EmptyState
        icon={Code}
        title={t('codingPlans.detailNotFoundTitle')}
        description={t('codingPlans.detailNotFoundDescription')}
      />
    );
  } else {
    body = (
      <>
        <RefreshProgress refreshControl={refreshControl} />
        <TabScreenScrollView
          className="flex-1"
          contentContainerClassName={SCREEN_BODY_CLASS}
          showsVerticalScrollIndicator={false}
          refreshControl={refreshControl}
        >
          {staleNotice}
          <SubscriptionDetails subscription={state.subscription} />
          <QuotaSection
            usageState={usageState}
            errorVariant={usageErrorVariant}
            isPermanentError={isUsagePermanentError}
            isRetrying={isUsageRetrying}
            onRetry={onRetryUsage}
          />
        </TabScreenScrollView>
      </>
    );
  }

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('codingPlans.detailTitle')} backFallback={CODING_PLANS_HREF} />
      {body}
    </View>
  );
}

/** The Coding Plan subscription detail screen, read through the owned list and `codingPlans.getUsage`. */
export function CodingPlanDetailScreen({ subscriptionId }: Readonly<{ subscriptionId: string }>) {
  const { t } = useTranslation();
  const trpc = useTRPC();
  const listQuery = useQuery(trpc.codingPlans.listSubscriptions.queryOptions());
  const state = deriveCodingPlanDetailState({
    isPending: listQuery.isPending,
    isError: listQuery.isError,
    data: listQuery.data,
    subscriptionId,
  });
  const subscription = state.kind === 'ready' ? state.subscription : undefined;
  const canQueryUsage = subscription?.canQueryUsage === true;
  const usageQuery = useQuery(
    trpc.codingPlans.getUsage.queryOptions(
      { subscriptionId: subscription?.id ?? subscriptionId },
      { enabled: canQueryUsage }
    )
  );
  const usageState = deriveCodingPlanUsageState({
    canQueryUsage,
    isPending: usageQuery.isPending,
    isError: usageQuery.isError,
    data: usageQuery.data,
  });
  const committedConnectivity = useCommittedConnectivityStatus();
  const { refetch: refetchList } = listQuery;
  const { refetch: refetchUsage } = usageQuery;
  const refetchAll = useCallback(async () => {
    const results = await Promise.all([refetchList(), ...(canQueryUsage ? [refetchUsage()] : [])]);
    return { isError: results.some(result => result.isError) };
  }, [canQueryUsage, refetchList, refetchUsage]);
  const [refreshing, onRefresh] = useManualRefresh(refetchAll, t('common.couldNotRefresh'));

  useRouteForegroundRefresh([[['codingPlans']]]);

  const errorVariant = selectInvoiceErrorVariant(listQuery.error, committedConnectivity);
  const isPermanentError = errorVariant === 'permission' || errorVariant === 'not-found';
  const usageErrorVariant = selectInvoiceErrorVariant(usageQuery.error, committedConnectivity);
  const isUsagePermanentError =
    usageErrorVariant === 'permission' || usageErrorVariant === 'not-found';

  return (
    <CodingPlanDetailView
      state={state}
      usageState={usageState}
      errorVariant={errorVariant}
      isPermanentError={isPermanentError}
      isRetrying={listQuery.isFetching}
      onRetry={() => {
        void listQuery.refetch();
        if (canQueryUsage) {
          void usageQuery.refetch();
        }
      }}
      usageErrorVariant={usageErrorVariant}
      isUsagePermanentError={isUsagePermanentError}
      isUsageRetrying={usageQuery.isFetching}
      onRetryUsage={() => {
        void usageQuery.refetch();
      }}
      refreshing={refreshing}
      onRefresh={onRefresh}
    />
  );
}
