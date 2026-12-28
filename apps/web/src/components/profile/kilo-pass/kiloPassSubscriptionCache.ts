import type { QueryClient } from '@tanstack/react-query';

import type { useTRPC } from '@/lib/trpc/utils';

type KiloPassTrpc = ReturnType<typeof useTRPC>;

export type KiloPassHistoryInvalidation = 'none' | 'billing' | 'all';

export async function invalidateKiloPassSubscriptionCache(params: {
  queryClient: QueryClient;
  trpc: KiloPassTrpc;
  history?: KiloPassHistoryInvalidation;
}): Promise<void> {
  const { queryClient, trpc, history = 'none' } = params;

  const invalidations = [
    queryClient.invalidateQueries({ queryKey: trpc.kiloPass.getState.queryKey() }),
    queryClient.invalidateQueries({ queryKey: trpc.kiloPass.getScheduledChange.queryKey() }),
    queryClient.invalidateQueries({ queryKey: trpc.kiloPass.getReferralRewardSummary.queryKey() }),
  ];

  if (history === 'billing' || history === 'all') {
    invalidations.push(
      queryClient.invalidateQueries({ queryKey: trpc.kiloPass.getBillingHistory.queryKey({}) })
    );
  }

  if (history === 'all') {
    invalidations.push(
      queryClient.invalidateQueries({ queryKey: trpc.kiloPass.getCreditHistory.queryKey({}) })
    );
  }

  await Promise.all(invalidations);
}
