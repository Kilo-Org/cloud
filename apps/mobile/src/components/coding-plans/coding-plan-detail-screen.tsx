/* oxlint-disable max-lines -- one read-only detail surface keeps its summary, quota, key, and billing sections together */
import { fromMicrodollars } from '@kilocode/app-shared/utils';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { type TFunction } from 'i18next';
import { type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { EmptyState } from '@/components/empty-state';
import { QueryError, type QueryErrorVariant } from '@/components/query-error';
import { ScreenHeader } from '@/components/screen-header';
import { TabScreenScrollView } from '@/components/tab-screen';
import { AccessibleStatus } from '@/components/ui/accessible-status';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Code, Gauge, Receipt } from '@/components/ui/icons';
import { KvRow } from '@/components/ui/kv-row';
import { RowGroup } from '@/components/ui/row-group';
import { RowSkeleton } from '@/components/ui/row-skeleton';
import { Section } from '@/components/ui/section';
import { Text } from '@/components/ui/text';
import {
  codingPlanAttentionNoteKey,
  codingPlanBillingDateLabelKey,
  type CodingPlanBillingEntry,
  type CodingPlanBillingHistoryState,
  type CodingPlanDetail,
  type CodingPlanDetailState,
  type CodingPlanDisplayStatus,
  type CodingPlanQuotaWindow,
  codingPlanStatusLabelKey,
  type CodingPlanUsageState,
  deriveCodingPlanBillingHistoryState,
  deriveCodingPlanDetailState,
  deriveCodingPlanUsageState,
  formatCodingPlanQuotaPeriod,
  getCodingPlanBillingDate,
  getCodingPlanDisplayStatus,
  getCodingPlanQuotaFilledSegments,
  getCodingPlanQuotaRemaining,
  isCodingPlanQuotaLow,
} from '@/lib/billing/coding-plans';
import { isolateLtrBidiText } from '@/lib/bidi';
import { formatDate, formatPercent, formatPrefixedMoney, formatPrefixedUsd } from '@/lib/format';
import { useCommittedConnectivityStatus } from '@/lib/hooks/use-offline-banner-state';
import { useRouteForegroundRefresh } from '@/lib/hooks/use-route-foreground-refresh';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { selectInvoiceErrorVariant } from '@/lib/organization-invoice-error-variant';
import { CODING_PLANS_HREF } from '@/lib/profile-navigation';
import { useTRPC } from '@/lib/trpc';
import { cn, parseTimestamp } from '@/lib/utils';

const QUOTA_FILL_WIDTH_CLASS = [
  'w-0',
  'w-[10%]',
  'w-[20%]',
  'w-[30%]',
  'w-[40%]',
  'w-[50%]',
  'w-[60%]',
  'w-[70%]',
  'w-[80%]',
  'w-[90%]',
  'w-full',
] as const;
const SKELETON_SUMMARY_ROW_INDEXES = Array.from({ length: 6 }, (_, index) => index);
const SKELETON_API_KEY_ROW_INDEXES = Array.from({ length: 2 }, (_, index) => index);
const SKELETON_BILLING_ROW_INDEXES = Array.from({ length: 3 }, (_, index) => index);
const SKELETON_QUOTA_CARD_INDEXES = Array.from({ length: 2 }, (_, index) => index);

const QUOTA_PERIOD_KEYS = {
  hour: 'codingPlans.quotaPeriodHour',
  day: 'codingPlans.quotaPeriodDay',
  week: 'codingPlans.quotaPeriodWeek',
  month: 'codingPlans.quotaPeriodMonth',
} as const satisfies Record<CodingPlanQuotaWindow['period']['unit'], string>;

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

function StatusBadge({ status }: Readonly<{ status: CodingPlanDisplayStatus }>) {
  const { t } = useTranslation();
  return (
    <View className={cn('rounded-full border px-2 py-0.5', STATUS_BADGE_CLASS[status])}>
      <Text variant="caption" className={STATUS_BADGE_TEXT_CLASS[status]}>
        {t(codingPlanStatusLabelKey(status))}
      </Text>
    </View>
  );
}

function codingPlanPriceLabel(
  subscription: CodingPlanDetail,
  locale: string,
  t: TFunction
): string {
  const amount = isolateLtrBidiText(
    formatPrefixedUsd(subscription.costKiloCredits, locale, {
      minimumFractionDigits: Number.isInteger(subscription.costKiloCredits) ? 0 : 2,
      maximumFractionDigits: 2,
    })
  );
  return subscription.billingPeriodDays === 30
    ? t('codingPlans.priceMonthly', { amount })
    : t('codingPlans.priceForDays', { amount, days: subscription.billingPeriodDays });
}

function SummarySection({ subscription }: Readonly<{ subscription: CodingPlanDetail }>) {
  const { t, i18n } = useTranslation();
  const locale = i18n.language;
  const status = getCodingPlanDisplayStatus(subscription);
  const billingDate = getCodingPlanBillingDate(subscription);
  const formattedDate = formatDate(parseTimestamp(billingDate.date), locale, {
    dateStyle: 'medium',
  });
  const attentionKey = codingPlanAttentionNoteKey(status);
  const attentionNote = attentionKey === null ? null : t(attentionKey, { date: formattedDate });
  return (
    <Section label={t('codingPlans.summarySection')}>
      <RowGroup>
        <KvRow label={t('agentChat.contextUsage.provider')} value={subscription.providerName} />
        <KvRow label={t('organization.hub.plan')} value={subscription.planName} />
        <KvRow
          label={t('codingPlans.priceLabel')}
          value={codingPlanPriceLabel(subscription, locale, t)}
          valueFace="text"
        />
        <KvRow label={t('codingPlans.paymentSourceLabel')} value={t('profile.credits')} />
        <KvRow
          label={t(codingPlanBillingDateLabelKey(billingDate.kind))}
          value={formattedDate}
          valueFace="text"
        />
        <KvRow label={t('common.status')} value="" valueContent={<StatusBadge status={status} />} />
      </RowGroup>
      {attentionNote === null ? null : (
        <AccessibleStatus
          message={attentionNote}
          tone={status === 'past_due' ? 'error' : 'warn'}
          className="text-xs"
        />
      )}
    </Section>
  );
}

function QuotaWindowCard({ quotaWindow }: Readonly<{ quotaWindow: CodingPlanQuotaWindow }>) {
  const { t, i18n } = useTranslation();
  const lowQuota = isCodingPlanQuotaLow(quotaWindow.remainingPercent);
  const remaining = getCodingPlanQuotaRemaining(quotaWindow.remainingPercent);
  const filled = getCodingPlanQuotaFilledSegments(quotaWindow.remainingPercent);
  const filledClass = lowQuota ? 'bg-destructive' : 'bg-primary';
  const percent = formatPercent(quotaWindow.remainingPercent, i18n.language);
  const periodValue = formatCodingPlanQuotaPeriod(quotaWindow.period, i18n.language);
  const period = t(QUOTA_PERIOD_KEYS[quotaWindow.period.unit], { value: periodValue });
  const fillWidthClass = QUOTA_FILL_WIDTH_CLASS[filled] ?? 'w-0';
  const resetDate = formatDate(parseTimestamp(quotaWindow.resetsAt), i18n.language, {
    dateStyle: 'medium',
    timeStyle: 'short',
  });
  return (
    <Card className="gap-2">
      <View className="gap-1">
        <Text variant="caption">{period}</Text>
        <Text className="text-base font-semibold">
          {t('codingPlans.quotaRemaining', { percent })}
        </Text>
      </View>
      <View
        accessible
        accessibilityRole="progressbar"
        accessibilityValue={{ min: 0, max: 100, now: Math.round(remaining) }}
        className="h-2 w-full overflow-hidden rounded-full bg-muted-soft"
      >
        <View className={cn('h-2 rounded-full', filledClass, fillWidthClass)} />
      </View>
      {lowQuota ? (
        <AccessibleStatus message={t('codingPlans.quotaLow')} tone="error" className="text-xs" />
      ) : null}
      <Text variant="caption">{t('codingPlans.quotaResets', { date: resetDate })}</Text>
    </Card>
  );
}

function UsageBody({
  state,
  errorVariant,
  isRetrying,
  onRetry,
}: Readonly<{
  state: CodingPlanUsageState;
  errorVariant: QueryErrorVariant;
  isRetrying: boolean;
  onRetry: () => void;
}>) {
  const { t } = useTranslation();
  if (state.kind === 'loading') {
    return (
      <RowGroup>
        <RowSkeleton subtitle lines={3} />
        <RowSkeleton subtitle lines={3} />
      </RowGroup>
    );
  }
  if (state.kind === 'error') {
    return (
      <QueryError
        compact
        placement="static"
        variant={errorVariant}
        title={t('codingPlans.quotaUnavailable')}
        message={t('codingPlans.quotaUnavailableDescription')}
        onRetry={onRetry}
        isRetrying={isRetrying}
      />
    );
  }
  if (state.kind === 'empty') {
    return (
      <EmptyState
        compact
        placement="static"
        align="start"
        icon={Gauge}
        title={t('codingPlans.quotaEmptyTitle')}
        description={t('codingPlans.quotaEmptyDescription')}
      />
    );
  }
  return (
    <View className="gap-3">
      {state.windows.map(quotaWindow => (
        <QuotaWindowCard key={quotaWindow.id} quotaWindow={quotaWindow} />
      ))}
    </View>
  );
}

function ApiKeySection({ subscription }: Readonly<{ subscription: CodingPlanDetail }>) {
  const { t } = useTranslation();
  const configured = subscription.hasInstalledByokKey;
  return (
    <Section label={t('profile.providerKeys.apiKeyLabel')}>
      <RowGroup>
        <KvRow
          label={t('codingPlans.apiKeySetup')}
          value={
            configured
              ? t('codingPlans.apiKeyConfigured')
              : t('codingPlans.apiKeyNotConfigured', { provider: subscription.providerName })
          }
          valueFace="text"
        />
        <KvRow
          label={t('codingPlans.apiKeyRouting')}
          value={configured ? subscription.routeLabel : t('codingPlans.apiKeyNoRouting')}
          valueFace="text"
        />
      </RowGroup>
    </Section>
  );
}

function BillingHistoryRow({ entry }: Readonly<{ entry: CodingPlanBillingEntry }>) {
  const { i18n } = useTranslation();
  const locale = i18n.language;
  const amount = formatPrefixedMoney(fromMicrodollars(entry.amountMicrodollars), locale);
  const date = formatDate(parseTimestamp(entry.date), locale, { dateStyle: 'medium' });
  return (
    <KvRow
      label={entry.description}
      labelShrink
      value={amount}
      valueFace="numeric"
      valueDirection="ltr"
      trailing={<Text variant="caption">{date}</Text>}
    />
  );
}

function BillingHistoryBody({
  state,
  errorVariant,
  isRetrying,
  onRetry,
  onLoadMore,
  isLoadingMore,
}: Readonly<{
  state: CodingPlanBillingHistoryState;
  errorVariant: QueryErrorVariant;
  isRetrying: boolean;
  onRetry: () => void;
  onLoadMore: () => void;
  isLoadingMore: boolean;
}>) {
  const { t } = useTranslation();
  if (state.kind === 'loading') {
    return (
      <RowGroup>
        <RowSkeleton subtitle />
        <RowSkeleton subtitle />
        <RowSkeleton subtitle />
      </RowGroup>
    );
  }
  if (state.kind === 'error') {
    return (
      <QueryError
        compact
        placement="static"
        variant={errorVariant}
        title={t('kiloPass.manage.billingHistoryError')}
        message={t('codingPlans.billingHistoryErrorDescription')}
        onRetry={onRetry}
        isRetrying={isRetrying}
      />
    );
  }
  if (state.kind === 'empty') {
    return (
      <EmptyState
        compact
        placement="static"
        align="start"
        icon={Receipt}
        title={t('kiloPass.manage.billingHistoryEmpty')}
      />
    );
  }
  return (
    <View className="gap-3">
      <RowGroup>
        {state.entries.map(entry => (
          <BillingHistoryRow key={entry.id} entry={entry} />
        ))}
      </RowGroup>
      {state.hasMore ? (
        <Button
          variant="outline"
          size="action"
          accessibilityLabel={t('common.loadMore')}
          loading={isLoadingMore}
          disabled={isLoadingMore}
          onPress={onLoadMore}
        >
          <Text>{t('common.loadMore')}</Text>
        </Button>
      ) : null}
    </View>
  );
}

type CodingPlanDetailViewProps = Readonly<{
  state: CodingPlanDetailState;
  errorVariant: QueryErrorVariant;
  isPermanentError: boolean;
  isRetrying: boolean;
  onRetry: () => void;
  usageState: CodingPlanUsageState;
  usageErrorVariant: QueryErrorVariant;
  isRetryingUsage: boolean;
  onRetryUsage: () => void;
  billingState: CodingPlanBillingHistoryState;
  billingErrorVariant: QueryErrorVariant;
  isRetryingBilling: boolean;
  onRetryBilling: () => void;
  onLoadMoreBilling: () => void;
  isLoadingMoreBilling: boolean;
}>;

/**
 * The read-only Coding Plan detail view. It renders the summary, provider
 * quota windows (only when the plan can query usage), API-key routing status,
 * and cursor-paginated credit billing history. It offers no purchase, upgrade,
 * or cancellation controls.
 */
export function CodingPlanDetailView({
  state,
  errorVariant,
  isPermanentError,
  isRetrying,
  onRetry,
  usageState,
  usageErrorVariant,
  isRetryingUsage,
  onRetryUsage,
  billingState,
  billingErrorVariant,
  isRetryingBilling,
  onRetryBilling,
  onLoadMoreBilling,
  isLoadingMoreBilling,
}: CodingPlanDetailViewProps) {
  const { t } = useTranslation();
  const title =
    state.kind === 'ready'
      ? `${state.subscription.providerName} ${state.subscription.planName}`
      : t('codingPlans.title');

  let body: ReactNode = null;
  if (state.kind === 'loading') {
    body = (
      <TabScreenScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        showsVerticalScrollIndicator={false}
      >
        <Section label={t('codingPlans.summarySection')}>
          <RowGroup>
            {SKELETON_SUMMARY_ROW_INDEXES.map(index => (
              <RowSkeleton key={index} subtitle />
            ))}
          </RowGroup>
        </Section>
        <Section label={t('codingPlans.quotaSection')}>
          {SKELETON_QUOTA_CARD_INDEXES.map(index => (
            <Card key={index}>
              <RowSkeleton className="min-h-0 px-0 py-0" lines={3} />
            </Card>
          ))}
        </Section>
        <Section label={t('kiloPass.manage.billingHistory')}>
          <RowGroup>
            {SKELETON_BILLING_ROW_INDEXES.map(index => (
              <RowSkeleton key={index} subtitle />
            ))}
          </RowGroup>
        </Section>
        <Section label={t('profile.providerKeys.apiKeyLabel')}>
          <RowGroup>
            {SKELETON_API_KEY_ROW_INDEXES.map(index => (
              <RowSkeleton key={index} subtitle />
            ))}
          </RowGroup>
        </Section>
      </TabScreenScrollView>
    );
  } else if (state.kind === 'empty') {
    body = (
      <EmptyState
        icon={Code}
        title={t('codingPlans.detailEmptyTitle')}
        description={t('codingPlans.detailEmptyDescription')}
      />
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
    const subscription = state.subscription;
    body = (
      <TabScreenScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        showsVerticalScrollIndicator={false}
      >
        <SummarySection subscription={subscription} />
        {subscription.canQueryUsage ? (
          <Section label={t('codingPlans.quotaSection')}>
            <UsageBody
              state={usageState}
              errorVariant={usageErrorVariant}
              isRetrying={isRetryingUsage}
              onRetry={onRetryUsage}
            />
          </Section>
        ) : null}
        <Section label={t('kiloPass.manage.billingHistory')}>
          <BillingHistoryBody
            state={billingState}
            errorVariant={billingErrorVariant}
            isRetrying={isRetryingBilling}
            onRetry={onRetryBilling}
            onLoadMore={onLoadMoreBilling}
            isLoadingMore={isLoadingMoreBilling}
          />
        </Section>
        <ApiKeySection subscription={subscription} />
      </TabScreenScrollView>
    );
  }

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={title} backFallback={CODING_PLANS_HREF} />
      {body}
    </View>
  );
}

/** The read-only Coding Plan detail screen, read through the codingPlans procedures. */
export function CodingPlanDetailScreen({ subscriptionId }: Readonly<{ subscriptionId?: string }>) {
  const trpc = useTRPC();
  const committedConnectivity = useCommittedConnectivityStatus();
  const queryId = subscriptionId ?? '';
  const hasSubscriptionId = subscriptionId !== undefined && subscriptionId.length > 0;
  const detailQuery = useQuery({
    ...trpc.codingPlans.getSubscriptionDetail.queryOptions({ subscriptionId: queryId }),
    enabled: hasSubscriptionId,
  });
  const detailState = deriveCodingPlanDetailState({
    isPending: detailQuery.isPending,
    isError: detailQuery.isError,
    subscriptionId,
    data: detailQuery.data,
  });
  const canQueryUsage = detailState.kind === 'ready' && detailState.subscription.canQueryUsage;
  const usageQuery = useQuery({
    ...trpc.codingPlans.getUsage.queryOptions({ subscriptionId: queryId }),
    enabled: canQueryUsage,
  });
  const billingQuery = useInfiniteQuery({
    ...trpc.codingPlans.getBillingHistory.infiniteQueryOptions(
      { subscriptionId: queryId },
      {
        getNextPageParam: lastPage =>
          lastPage.hasMore ? (lastPage.cursor ?? undefined) : undefined,
      }
    ),
    enabled: detailState.kind === 'ready',
  });

  useRouteForegroundRefresh([[['codingPlans']]]);

  const errorVariant = selectInvoiceErrorVariant(detailQuery.error, committedConnectivity);
  const usageErrorVariant = selectInvoiceErrorVariant(usageQuery.error, committedConnectivity);
  const billingErrorVariant = selectInvoiceErrorVariant(billingQuery.error, committedConnectivity);

  return (
    <CodingPlanDetailView
      state={detailState}
      errorVariant={errorVariant}
      isPermanentError={errorVariant === 'permission' || errorVariant === 'not-found'}
      isRetrying={detailQuery.isFetching}
      onRetry={() => {
        void detailQuery.refetch();
      }}
      usageState={deriveCodingPlanUsageState({
        isPending: usageQuery.isPending,
        isError: usageQuery.isError,
        data: usageQuery.data,
      })}
      usageErrorVariant={usageErrorVariant}
      isRetryingUsage={usageQuery.isFetching}
      onRetryUsage={() => {
        void usageQuery.refetch();
      }}
      billingState={deriveCodingPlanBillingHistoryState({
        isPending: billingQuery.isPending,
        isError: billingQuery.isError,
        pages: billingQuery.data?.pages,
      })}
      billingErrorVariant={billingErrorVariant}
      isRetryingBilling={billingQuery.isFetching}
      onRetryBilling={() => {
        void billingQuery.refetch();
      }}
      onLoadMoreBilling={() => {
        void billingQuery.fetchNextPage();
      }}
      isLoadingMoreBilling={billingQuery.isFetchingNextPage}
    />
  );
}
