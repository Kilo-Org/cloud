'use client';

import { useMutation, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { toast } from 'sonner';

import { KiloPassCadence } from '@kilocode/web-shared/lib/kilo-pass/enums';
import { useTRPC } from '@/lib/trpc/utils';
import { KiloPassActiveSubscriptionCard } from '@/components/profile/kilo-pass/KiloPassActiveSubscriptionCard';
import { KiloPassLoadingCard } from '@/components/profile/kilo-pass/KiloPassLoadingCard';
import { KiloPassSubscribeCard } from '@/components/profile/kilo-pass/KiloPassSubscribeCard';
import { KiloPassReferralButton } from '@/components/referrals/KiloPassReferralButton';
import { isKiloPassSubscriptionEndedStatus } from '@kilocode/worker-utils/kilo-pass-bonus-projection';
import { recommendKiloPassTierFromAverageMonthlyUsageUsd } from '@/lib/kilo-pass/recommend-tier';

export function ProfileKiloPassSection({
  usageUnavailable = false,
}: {
  usageUnavailable?: boolean;
}) {
  const trpc = useTRPC();
  const query = useQuery(trpc.kiloPass.getState.queryOptions());
  const subscription = query.data?.subscription ?? null;
  const activeSubscription =
    subscription != null && !isKiloPassSubscriptionEndedStatus(subscription.status)
      ? subscription
      : null;
  const usageQuery = useQuery({
    ...trpc.kiloPass.getAverageMonthlyUsageLast3Months.queryOptions(),
    enabled:
      !usageUnavailable &&
      !query.isPending &&
      !query.isError &&
      query.data != null &&
      activeSubscription == null,
    // The server prefetches this optional rollup; do not re-issue the expensive query
    // on mount when the server already loaded it or found it unavailable.
    retry: false,
    refetchOnMount: false,
  });

  const [cadence, setCadence] = useState<KiloPassCadence>(KiloPassCadence.Monthly);

  const checkoutMutation = useMutation(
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

  if (query.isPending) {
    return <KiloPassLoadingCard />;
  }

  if (query.isError) {
    return null;
  }

  if (!activeSubscription) {
    const pending = checkoutMutation.isPending;
    const showFirstMonthPromo = query.data.isEligibleForFirstMonthPromo;
    const averageMonthlyUsageUsd = usageQuery.isError
      ? null
      : (usageQuery.data?.averageMonthlyUsageUsd ?? null);
    const recommendedTier =
      typeof averageMonthlyUsageUsd === 'number'
        ? recommendKiloPassTierFromAverageMonthlyUsageUsd({ averageMonthlyUsageUsd })
        : null;

    return (
      <KiloPassSubscribeCard
        cadence={cadence}
        setCadence={setCadence}
        pending={pending}
        showFirstMonthPromo={showFirstMonthPromo}
        headerAction={
          <KiloPassReferralButton className="w-full sm:w-auto" source="profile_kilo_pass_section" />
        }
        recommendedTier={recommendedTier}
        onSelectTier={tier => checkoutMutation.mutate({ tier, cadence })}
      />
    );
  }

  return <KiloPassActiveSubscriptionCard subscription={activeSubscription} />;
}
