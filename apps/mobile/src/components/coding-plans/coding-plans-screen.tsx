/* eslint-disable max-lines -- list rows own navigation, quota summaries, and stale-refresh handling together. */
import { useQuery } from '@tanstack/react-query';
import { useRouter } from 'expo-router';
import { type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { CodingPlanUsage } from '@/components/coding-plans/coding-plan-usage';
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
import { Section } from '@/components/ui/section';
import { Text } from '@/components/ui/text';
import { STATE_ACTION_CLASS } from '@/lib/a11y/tap-target';
import { isolateLtrBidiText } from '@/lib/bidi';
import {
  codingPlanAttentionNoteKey,
  codingPlanBillingDateLabelKey,
  codingPlanDetailHref,
  type CodingPlanDisplayStatus,
  type CodingPlansListState,
  codingPlanStatusLabelKey,
  type CodingPlanSubscription,
  deriveCodingPlansListState,
  getCodingPlanBillingDate,
  getCodingPlanDisplayStatus,
} from '@/lib/billing/coding-plans';
import { formatDate, formatPrefixedUsd } from '@/lib/format';
import { useManualRefresh } from '@/lib/hooks/use-manual-refresh';
import { useCommittedConnectivityStatus } from '@/lib/hooks/use-offline-banner-state';
import { useRouteForegroundRefresh } from '@/lib/hooks/use-route-foreground-refresh';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { selectInvoiceErrorVariant } from '@/lib/organization-invoice-error-variant';
import { PROFILE_TAB_HREF } from '@/lib/profile-navigation';
import { useTRPC } from '@/lib/trpc';
import { cn, parseTimestamp } from '@/lib/utils';

const SKELETON_ROW_COUNT = 3;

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

function CodingPlanRow({
  subscription,
  onPress,
  renderUsage,
}: Readonly<{
  subscription: CodingPlanSubscription;
  onPress?: () => void;
  renderUsage?: (subscription: CodingPlanSubscription) => ReactNode;
}>) {
  const { t, i18n } = useTranslation();
  const locale = i18n.language;
  const status = getCodingPlanDisplayStatus(subscription);
  const billingDate = getCodingPlanBillingDate(subscription);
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
  const formattedDate = formatDate(parseTimestamp(billingDate.date), locale, {
    dateStyle: 'medium',
  });
  const billingLabel = t(codingPlanBillingDateLabelKey(billingDate.kind));
  const attentionKey = codingPlanAttentionNoteKey(status);
  const attentionNote = attentionKey === null ? null : t(attentionKey, { date: formattedDate });
  const title = `${subscription.providerName} ${subscription.planName}`;

  return (
    <RowFrame
      icon={Code}
      onPress={onPress}
      trailing={onPress === undefined ? undefined : { kind: 'chevron' }}
    >
      <View className="gap-1">
        <Text
          numberOfLines={2}
          ellipsizeMode="tail"
          className="text-sm font-medium text-foreground"
        >
          {title}
        </Text>
        <View className="flex-row flex-wrap items-center gap-x-2 gap-y-1">
          <View
            className={cn('shrink-0 rounded-full border px-2 py-0.5', STATUS_BADGE_CLASS[status])}
          >
            <Text variant="caption" className={STATUS_BADGE_TEXT_CLASS[status]}>
              {t(codingPlanStatusLabelKey(status))}
            </Text>
          </View>
          <Text variant="caption">{price}</Text>
        </View>
        <Text variant="caption">{`${billingLabel} ${formattedDate}`}</Text>
        <Text variant="caption">{subscription.routeLabel}</Text>
        {attentionNote === null ? null : (
          <AccessibleStatus
            message={attentionNote}
            tone={status === 'past_due' ? 'error' : 'warn'}
            className="text-xs"
          />
        )}
        {subscription.canQueryUsage
          ? (renderUsage?.(subscription) ?? (
              <CodingPlanUsage subscriptionId={subscription.id} variant="compact" />
            ))
          : null}
      </View>
    </RowFrame>
  );
}

type CodingPlansListViewProps = Readonly<{
  state: CodingPlansListState;
  errorVariant: QueryErrorVariant;
  isPermanentError: boolean;
  isRetrying: boolean;
  onRetry: () => void;
  refreshing: boolean;
  onRefresh: () => void;
  onOpenSubscription?: (subscriptionId: string) => void;
  renderUsage?: (subscription: CodingPlanSubscription) => ReactNode;
}>;

/**
 * The presentational Coding Plans subscription list. It renders the loading
 * skeletons, the empty state without any purchase path, the connectivity- and
 * retry-aware error state, and the grouped live/ended subscription rows. A
 * failed refresh over either the empty state or the rows keeps that content
 * and shows the stale notice with Retry above it. No purchase, checkout, or
 * external billing action is offered here.
 */
export function CodingPlansListView({
  state,
  errorVariant,
  isPermanentError,
  isRetrying,
  onRetry,
  refreshing,
  onRefresh,
  onOpenSubscription,
  renderUsage,
}: CodingPlansListViewProps) {
  const { t } = useTranslation();
  const refreshControl = <RefreshControl refreshing={refreshing} onRefresh={onRefresh} />;
  const staleNotice =
    (state.kind === 'empty' || state.kind === 'rows') && state.stale ? (
      <View className="flex-row items-center justify-between gap-3">
        <Text variant="caption" className="min-w-0 flex-1">
          {t('codingPlans.staleRefresh')}
        </Text>
        {isPermanentError ? null : (
          <Button
            size="sm"
            variant="outline"
            className={STATE_ACTION_CLASS}
            onPress={onRetry}
            loading={isRetrying}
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
          <RowGroup leadingTile>
            {Array.from({ length: SKELETON_ROW_COUNT }, (_, index) => (
              <RowSkeleton key={index} tile subtitle lines={3} rowFrame />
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
  } else if (state.kind === 'empty') {
    body = state.stale ? (
      <>
        <RefreshProgress refreshControl={refreshControl} />
        <TabScreenScrollView
          className="flex-1"
          contentContainerClassName={SCREEN_BODY_CLASS}
          showsVerticalScrollIndicator={false}
          refreshControl={refreshControl}
        >
          {staleNotice}
          <EmptyState
            placement="top"
            icon={Code}
            title={t('codingPlans.emptyTitle')}
            description={t('codingPlans.emptyDescription')}
          />
        </TabScreenScrollView>
      </>
    ) : (
      <EmptyState
        icon={Code}
        title={t('codingPlans.emptyTitle')}
        description={t('codingPlans.emptyDescription')}
        refreshControl={refreshControl}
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
          {state.live.length > 0 ? (
            <Section label={t('codingPlans.sectionLive')}>
              <RowGroup leadingTile>
                {state.live.map(subscription => (
                  <CodingPlanRow
                    key={subscription.id}
                    subscription={subscription}
                    onPress={
                      onOpenSubscription
                        ? () => {
                            onOpenSubscription(subscription.id);
                          }
                        : undefined
                    }
                    renderUsage={renderUsage}
                  />
                ))}
              </RowGroup>
            </Section>
          ) : null}
          {state.ended.length > 0 ? (
            <Section label={t('codingPlans.sectionEnded')}>
              <RowGroup leadingTile>
                {state.ended.map(subscription => (
                  <CodingPlanRow
                    key={subscription.id}
                    subscription={subscription}
                    onPress={
                      onOpenSubscription
                        ? () => {
                            onOpenSubscription(subscription.id);
                          }
                        : undefined
                    }
                    renderUsage={renderUsage}
                  />
                ))}
              </RowGroup>
            </Section>
          ) : null}
        </TabScreenScrollView>
      </>
    );
  }

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader
        title={t('codingPlans.title')}
        subtitle={t('codingPlans.intro')}
        backFallback={PROFILE_TAB_HREF}
      />
      {body}
    </View>
  );
}

/** The personal Coding Plans subscription list, read through `codingPlans.listSubscriptions`. */
export function CodingPlansScreen() {
  const { t } = useTranslation();
  const router = useRouter();
  const trpc = useTRPC();
  const query = useQuery(trpc.codingPlans.listSubscriptions.queryOptions());
  const committedConnectivity = useCommittedConnectivityStatus();
  const [refreshing, onRefresh] = useManualRefresh(query.refetch, t('common.couldNotRefresh'));

  // A plan can renew, lapse, or enter its grace period while the screen is in
  // the background, so the list refreshes when the route regains foreground.
  useRouteForegroundRefresh([[['codingPlans']]]);

  const state = deriveCodingPlansListState({
    isPending: query.isPending,
    isError: query.isError,
    data: query.data,
  });
  const errorVariant = selectInvoiceErrorVariant(query.error, committedConnectivity);
  const isPermanentError = errorVariant === 'permission' || errorVariant === 'not-found';

  return (
    <CodingPlansListView
      state={state}
      errorVariant={errorVariant}
      isPermanentError={isPermanentError}
      isRetrying={query.isFetching}
      onRetry={() => {
        void query.refetch();
      }}
      refreshing={refreshing}
      onRefresh={onRefresh}
      onOpenSubscription={subscriptionId => {
        router.push(codingPlanDetailHref(subscriptionId));
      }}
    />
  );
}
