/* eslint-disable max-lines -- the detail screen owns its four loading, empty, error, and ready states beside the shared view and query wiring */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { type TFunction } from 'i18next';
import { type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';
import { EmptyState } from '@/components/empty-state';
import { QueryError, type QueryErrorVariant } from '@/components/query-error';
import { ScreenHeader } from '@/components/screen-header';
import { TabScreenScrollView } from '@/components/tab-screen';
import { AccessibleStatus } from '@/components/ui/accessible-status';
import { ActivityIndicator } from '@/components/ui/activity-indicator';
import { Button } from '@/components/ui/button';
import { type ConfirmDialogRequest, useConfirmDialog } from '@/components/ui/dialog';
import { Code, RotateCcw } from '@/components/ui/icons';
import { RefreshControl } from '@/components/ui/refresh-control';
import { RefreshProgress } from '@/components/ui/refresh-progress';
import { ROW_FRAME_CLASS, ROW_TILE_CLASS, RowFrame } from '@/components/ui/row-frame';
import { RowGroup } from '@/components/ui/row-group';
import { Section } from '@/components/ui/section';
import { Skeleton } from '@/components/ui/skeleton';
import { Text } from '@/components/ui/text';
import { announcingToast } from '@/lib/a11y/announcing-toast';
import { STATE_ACTION_CLASS } from '@/lib/a11y/tap-target';
import {
  canCancelCodingPlan,
  CODING_PLAN_STATUS_BADGE_CLASS,
  CODING_PLAN_STATUS_BADGE_TEXT_CLASS,
  codingPlanAttentionNoteKey,
  codingPlanBillingDateLabelKey,
  type CodingPlanDetailState,
  codingPlanStatusLabelKey,
  type CodingPlanSubscription,
  deriveCodingPlanDetailState,
  getCodingPlanBillingDate,
  getCodingPlanDisplayStatus,
} from '@/lib/billing/coding-plans';
import { formatDate, formatPrefixedUsd } from '@/lib/format';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { useManualRefresh } from '@/lib/hooks/use-manual-refresh';
import { useCommittedConnectivityStatus } from '@/lib/hooks/use-offline-banner-state';
import { useRouteForegroundRefresh } from '@/lib/hooks/use-route-foreground-refresh';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { selectInvoiceErrorVariant } from '@/lib/organization-invoice-error-variant';
import { CODING_PLANS_HREF } from '@/lib/profile-navigation';
import { knownServerErrorMessage } from '@/lib/server-error-copy';
import { useTRPC } from '@/lib/trpc';
import { cn, parseTimestamp } from '@/lib/utils';

const noop = () => undefined;

/** A placeholder bar in the detail skeleton: a subtle step off the card, not a dark stripe. */
const DETAIL_SKELETON_BAR_CLASS = 'bg-border';

/** The native confirmation sheet request for canceling a plan at period end. */
export function codingPlanCancelConfirmRequest({
  t,
  subscription,
  locale,
  onConfirm,
}: Readonly<{
  t: TFunction;
  subscription: CodingPlanSubscription;
  locale: string;
  onConfirm: () => void;
}>): ConfirmDialogRequest {
  const subscriptionTitle = `${subscription.providerName} ${subscription.planName}`;
  const periodEndDate = parseTimestamp(subscription.currentPeriodEnd);
  const periodEnd = Number.isFinite(periodEndDate.getTime())
    ? formatDate(periodEndDate, locale, { dateStyle: 'medium' })
    : '';
  // Keep the final two words together so a narrow sheet cannot orphan the
  // last word of the plan name ("Plus?") on its own line.
  const titlePlan = subscriptionTitle.replace(/ (\S+)$/, '\u00A0$1');
  return {
    title: t('codingPlans.cancelDialogTitle', { plan: titlePlan }),
    message: t('codingPlans.cancelDialogMessage', {
      plan: subscriptionTitle,
      provider: subscription.providerName,
      date: periodEnd,
    }),
    confirmLabel: t('codingPlans.cancelAtPeriodEnd'),
    cancelLabel: t('codingPlans.keepSubscription'),
    onConfirm,
  };
}

function CodingPlanRetryAction({
  isRetrying,
  onRetry,
}: Readonly<{ isRetrying: boolean; onRetry: () => void }>) {
  const { t } = useTranslation();
  const colors = useThemeColors();
  const label = t('common.retry');
  return (
    <Button
      size="sm"
      variant="default"
      className={cn(STATE_ACTION_CLASS, 'bg-accent-soft active:bg-accent-soft')}
      disabled={isRetrying}
      accessibilityLabel={label}
      accessibilityState={{ busy: isRetrying }}
      onPress={() => {
        if (isRetrying) {
          return;
        }
        onRetry();
      }}
    >
      {isRetrying ? (
        <ActivityIndicator size={16} color={colors.accentSoftForeground} accessible={false} />
      ) : (
        <RotateCcw size={16} color={colors.accentSoftForeground} />
      )}
      <Text className="text-accent-soft-foreground">{label}</Text>
    </Button>
  );
}

type CodingPlanDetailViewProps = Readonly<{
  state: CodingPlanDetailState;
  errorVariant?: QueryErrorVariant;
  isPermanentError?: boolean;
  isRetrying?: boolean;
  onRetry?: () => void;
  canceling?: boolean;
  onCancel?: () => void;
  refreshing?: boolean;
  onRefresh?: () => void;
}>;

/**
 * The presentational Coding Plan detail screen. It renders the loading
 * skeleton, the missing-subscription empty state, the connectivity- and
 * retry-aware error state, and the subscription with its native cancel-at-
 * period-end action. No purchase, checkout, or external billing path is
 * offered here.
 */
export function CodingPlanDetailView({
  state,
  errorVariant = 'neutral',
  isPermanentError = false,
  isRetrying = false,
  onRetry = noop,
  canceling = false,
  onCancel = noop,
  refreshing = false,
  onRefresh = noop,
}: CodingPlanDetailViewProps) {
  const { t, i18n } = useTranslation();
  const { confirm, dialog } = useConfirmDialog();
  const colors = useThemeColors();
  const refreshControl = <RefreshControl refreshing={refreshing} onRefresh={onRefresh} />;

  let title = t('codingPlans.title');
  let body: ReactNode = null;
  if (state.kind === 'loading') {
    body = (
      <TabScreenScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        showsVerticalScrollIndicator={false}
      >
        <Section label={t('common.details')}>
          <RowGroup leadingTile>
            <View className={ROW_FRAME_CLASS}>
              <Skeleton className={cn(ROW_TILE_CLASS, DETAIL_SKELETON_BAR_CLASS)} />
              <View className="min-w-0 flex-1 gap-1">
                <Skeleton
                  className={cn('h-5 w-40 max-w-full rounded', DETAIL_SKELETON_BAR_CLASS)}
                />
                <Skeleton
                  className={cn('h-4 w-56 max-w-full rounded', DETAIL_SKELETON_BAR_CLASS)}
                />
                <Skeleton
                  className={cn('h-4 w-40 max-w-full rounded', DETAIL_SKELETON_BAR_CLASS)}
                />
                <Skeleton
                  className={cn('h-4 w-32 max-w-full rounded', DETAIL_SKELETON_BAR_CLASS)}
                />
              </View>
            </View>
          </RowGroup>
          <Skeleton className={cn('h-11 w-full rounded-md', DETAIL_SKELETON_BAR_CLASS)} />
        </Section>
      </TabScreenScrollView>
    );
  } else if (state.kind === 'error') {
    const retryable = !isPermanentError;
    body = (
      <QueryError
        variant={errorVariant}
        title={
          errorVariant === 'neutral'
            ? t('common.somethingWentWrong').replace(/[.!?؟۔]+$/u, '')
            : undefined
        }
        onRetry={retryable ? onRetry : undefined}
        isRetrying={isRetrying}
        action={
          retryable ? (
            <CodingPlanRetryAction isRetrying={isRetrying} onRetry={onRetry} />
          ) : undefined
        }
      />
    );
  } else if (state.kind === 'empty') {
    body = (
      <EmptyState
        icon={Code}
        title={t('codingPlans.detailEmptyTitle')}
        description={t('codingPlans.detailEmptyDescription')}
      />
    );
  } else {
    const subscription = state.subscription;
    const locale = i18n.language;
    const status = getCodingPlanDisplayStatus(subscription);
    const billingDate = getCodingPlanBillingDate(subscription);
    const subscriptionTitle = `${subscription.providerName} ${subscription.planName}`;
    const amount = formatPrefixedUsd(subscription.costKiloCredits, locale, {
      minimumFractionDigits: Number.isInteger(subscription.costKiloCredits) ? 0 : 2,
      maximumFractionDigits: 2,
    });
    const price =
      subscription.billingPeriodDays === 30
        ? t('codingPlans.priceMonthly', { amount })
        : t('codingPlans.priceForDays', { amount, days: subscription.billingPeriodDays });
    const billingDateTime = parseTimestamp(billingDate.date);
    const formattedDate = Number.isFinite(billingDateTime.getTime())
      ? formatDate(billingDateTime, locale, { dateStyle: 'medium' })
      : '';
    const billingLabel = t(codingPlanBillingDateLabelKey(billingDate.kind));
    const attentionKey = codingPlanAttentionNoteKey(status);
    const attentionNote = attentionKey === null ? null : t(attentionKey, { date: formattedDate });
    const canCancel = canCancelCodingPlan(subscription);
    title = subscriptionTitle;

    body = (
      <>
        <RefreshProgress refreshControl={refreshControl} />
        <TabScreenScrollView
          className="flex-1"
          contentContainerClassName={SCREEN_BODY_CLASS}
          showsVerticalScrollIndicator={false}
          refreshControl={refreshControl}
        >
          <Section label={t('common.details')}>
            <RowGroup leadingTile>
              <RowFrame icon={Code}>
                <View className="gap-1">
                  <Text
                    numberOfLines={2}
                    ellipsizeMode="tail"
                    className="text-sm font-medium text-foreground"
                  >
                    {subscriptionTitle}
                  </Text>
                  <View className="flex-row flex-wrap items-center gap-x-2 gap-y-1">
                    <View
                      className={cn(
                        'shrink-0 rounded-full border px-2 py-0.5',
                        CODING_PLAN_STATUS_BADGE_CLASS[status]
                      )}
                    >
                      <Text
                        variant="caption"
                        className={CODING_PLAN_STATUS_BADGE_TEXT_CLASS[status]}
                      >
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
                </View>
              </RowFrame>
            </RowGroup>
            {canCancel ? (
              <Button
                variant="outline"
                className="w-full"
                disabled={canceling}
                accessibilityLabel={t('kiloPass.manage.cancel')}
                accessibilityState={{ busy: canceling }}
                onPress={() => {
                  if (canceling) {
                    return;
                  }
                  confirm(
                    codingPlanCancelConfirmRequest({
                      t,
                      subscription,
                      locale,
                      onConfirm: onCancel,
                    })
                  );
                }}
              >
                {canceling ? (
                  <ActivityIndicator size={16} color={colors.foreground} accessible={false} />
                ) : (
                  <Text className="text-destructive">{t('kiloPass.manage.cancel')}</Text>
                )}
              </Button>
            ) : null}
          </Section>
        </TabScreenScrollView>
      </>
    );
  }

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader
        title={state.kind === 'loading' ? t('common.loading') : title}
        backFallback={CODING_PLANS_HREF}
      />
      {body}
      {dialog}
    </View>
  );
}

/** The personal Coding Plan detail screen, read through `codingPlans.getSubscriptionDetail`. */
export function CodingPlanDetailScreen({ subscriptionId }: Readonly<{ subscriptionId: string }>) {
  const { t } = useTranslation();
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const committedConnectivity = useCommittedConnectivityStatus();
  const query = useQuery(trpc.codingPlans.getSubscriptionDetail.queryOptions({ subscriptionId }));
  const [refreshing, onRefresh] = useManualRefresh(query.refetch, t('common.couldNotRefresh'));

  // A plan can enter its grace period or finish canceling while the screen is
  // in the background, so the detail refreshes when the route regains foreground.
  useRouteForegroundRefresh([[['codingPlans']]]);

  const cancel = useMutation(
    trpc.codingPlans.cancel.mutationOptions({
      onSuccess: () => {
        void queryClient.invalidateQueries({
          queryKey: trpc.codingPlans.getSubscriptionDetail.queryKey({ subscriptionId }),
        });
        void queryClient.invalidateQueries({
          queryKey: trpc.codingPlans.listSubscriptions.queryKey(),
        });
        announcingToast.success(t('codingPlans.cancelled'));
      },
      onError: error => {
        announcingToast.error(knownServerErrorMessage(error) ?? t('common.somethingWentWrong'));
      },
    })
  );

  const state = deriveCodingPlanDetailState({
    isPending: query.isPending,
    isError: query.isError,
    data: query.data,
  });
  const errorVariant = selectInvoiceErrorVariant(query.error, committedConnectivity);
  const isPermanentError = errorVariant === 'permission' || errorVariant === 'not-found';

  return (
    <CodingPlanDetailView
      state={state}
      errorVariant={errorVariant}
      isPermanentError={isPermanentError}
      isRetrying={query.isFetching}
      onRetry={() => {
        void query.refetch();
      }}
      canceling={cancel.isPending}
      onCancel={() => {
        if (cancel.isPending) {
          return;
        }
        cancel.mutate({ subscriptionId });
      }}
      refreshing={refreshing}
      onRefresh={onRefresh}
    />
  );
}
