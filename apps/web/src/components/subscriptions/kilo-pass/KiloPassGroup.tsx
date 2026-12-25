'use client';

import { useMutation, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { toast } from 'sonner';
import { KiloPassIcon } from '@/components/icons/KiloPassIcon';
import { useTRPC } from '@/lib/trpc/utils';
import { KiloPassCadence } from '@kilocode/web-shared/lib/kilo-pass/enums';
import type { KiloPassTier } from '@kilocode/web-shared/lib/kilo-pass/enums';
import { recommendKiloPassTierFromAverageMonthlyUsageUsd } from '@/lib/kilo-pass/recommend-tier';
import { KiloPassReferralButton } from '@/components/referrals/KiloPassReferralButton';
import { KiloPassSubscribeCard } from '@/components/profile/kilo-pass/KiloPassSubscribeCard';
import { Button } from '@/components/ui/button';
import { SubscriptionCard } from '@/components/subscriptions/SubscriptionCard';
import { SubscriptionGroup } from '@/components/subscriptions/SubscriptionGroup';
import {
  formatDateLabel,
  formatKiloPassCadenceLabel,
  formatKiloPassPrice,
  formatKiloPassTierLabel,
  isInfoStatus,
  isKiloPassTerminal,
  isWarningStatus,
} from '@/components/subscriptions/helpers';
import {
  getKiloPassProviderManagementModel,
  getKiloPassSubscriptionDisplayModel,
} from './KiloPassDetail.logic';

export function KiloPassGroup({
  showTerminal,
  accordionValue,
  hideHeader = false,
}: {
  showTerminal: boolean;
  accordionValue?: string;
  hideHeader?: boolean;
}) {
  const trpc = useTRPC();
  const query = useQuery(trpc.kiloPass.getState.queryOptions());
  const [cadence, setCadence] = useState<KiloPassCadence>(KiloPassCadence.Monthly);
  const [recommendationRequested, setRecommendationRequested] = useState(false);

  const subscription = query.data?.subscription ?? null;
  const shouldShowSubscription =
    subscription && (!isKiloPassTerminal(subscription.status) || showTerminal);

  const averageMonthlyUsageQuery = useQuery({
    ...trpc.kiloPass.getAverageMonthlyUsageLast3Months.queryOptions(),
    enabled: recommendationRequested && query.isSuccess && !shouldShowSubscription,
  });

  const checkout = useMutation(
    trpc.kiloPass.createCheckoutSession.mutationOptions({
      onSuccess: result => {
        if (!result.url) {
          toast.error('Failed to create Stripe checkout session');
          return;
        }
        window.location.assign(result.url);
      },
      onError: error => {
        toast.error(error.message || 'Failed to start checkout');
      },
    })
  );

  async function startCheckout(tier: KiloPassTier) {
    await checkout.mutateAsync({ tier, cadence });
  }

  const showFirstMonthPromo = query.data?.isEligibleForFirstMonthPromo ?? false;
  const averageMonthlyUsageUsd = averageMonthlyUsageQuery.data?.averageMonthlyUsageUsd;
  const recommendedTier =
    typeof averageMonthlyUsageUsd === 'number'
      ? recommendKiloPassTierFromAverageMonthlyUsageUsd({ averageMonthlyUsageUsd })
      : null;
  const subscriptionDisplay = subscription
    ? getKiloPassSubscriptionDisplayModel({
        status: subscription.status,
        cancelAtPeriodEnd: subscription.cancelAtPeriodEnd,
        nextBillingLabel: formatDateLabel(
          subscription.nextBillingAt,
          isKiloPassTerminal(subscription.status) ? 'Subscription ended' : '—'
        ),
        resumesAtLabel: formatDateLabel(subscription.resumesAt),
        endedAtLabel: formatDateLabel(subscription.endedAt),
      })
    : null;
  const providerManagement = subscription
    ? getKiloPassProviderManagementModel(subscription.paymentProvider)
    : null;

  return (
    <SubscriptionGroup
      title="Kilo Pass"
      description="Manage your Kilo Pass subscription and credit entitlements."
      headerIcon={<KiloPassIcon className="size-5" />}
      isLoading={query.isLoading}
      isError={query.isError}
      error={query.error}
      onRetry={() => void query.refetch()}
      accordionValue={accordionValue}
      hideHeader={hideHeader}
      unframed={hideHeader}
    >
      {shouldShowSubscription && subscriptionDisplay && providerManagement ? (
        <SubscriptionCard
          icon={<KiloPassIcon className="size-5" />}
          title={`Kilo Pass ${formatKiloPassTierLabel(subscription.tier)}`}
          subtitle={`${formatKiloPassTierLabel(subscription.tier)} tier • ${formatKiloPassCadenceLabel(subscription.cadence)}`}
          status={subscriptionDisplay.status}
          price={formatKiloPassPrice(subscription.tier, subscription.cadence)}
          billingDate={subscriptionDisplay.cardDateValue}
          billingDateLabel={subscriptionDisplay.cardDateLabel}
          paymentMethod={providerManagement.paymentMethodLabel}
          href="/subscriptions/kilo-pass"
          isTerminal={isKiloPassTerminal(subscription.status)}
          warningTone={
            subscription.status === 'paused' ||
            subscription.cancelAtPeriodEnd ||
            isWarningStatus(subscription.status)
              ? 'warning'
              : isInfoStatus(subscription.status)
                ? 'info'
                : undefined
          }
          statusNote={subscriptionDisplay.cardNotice}
          action={
            <KiloPassReferralButton
              className="w-full sm:w-auto"
              source="kilo_pass_group_subscription_card"
            />
          }
          actionPlacement="top-right"
        />
      ) : (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center gap-2">
            {!recommendationRequested ? (
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={() => setRecommendationRequested(true)}
              >
                Recommend a tier
              </Button>
            ) : averageMonthlyUsageQuery.isError ? (
              <div className="flex flex-wrap items-center gap-2">
                <p role="alert" className="text-destructive text-sm">
                  {averageMonthlyUsageQuery.error?.message || 'Failed to load your usage history'}
                </p>
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  disabled={averageMonthlyUsageQuery.isFetching}
                  onClick={() => void averageMonthlyUsageQuery.refetch()}
                >
                  Retry
                </Button>
              </div>
            ) : null}
            <KiloPassReferralButton
              className="ml-auto w-full sm:w-auto"
              source="kilo_pass_group_subscribe_card"
            />
          </div>
          <KiloPassSubscribeCard
            cadence={cadence}
            setCadence={setCadence}
            pending={checkout.isPending}
            showFirstMonthPromo={showFirstMonthPromo}
            recommendedTier={recommendedTier}
            onSelectTier={tier => void startCheckout(tier)}
            showHeader={false}
            unframed
          />
        </div>
      )}
    </SubscriptionGroup>
  );
}
