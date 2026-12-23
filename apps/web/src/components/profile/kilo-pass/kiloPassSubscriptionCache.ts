import type { QueryClient } from '@tanstack/react-query';

import type { useTRPC } from '@/lib/trpc/utils';

type KiloPassTrpc = ReturnType<typeof useTRPC>;

export async function invalidateKiloPassSubscriptionCache(params: {
  queryClient: QueryClient;
  trpc: KiloPassTrpc;
  includeHistory?: boolean;
}): Promise<void> {
  const { queryClient, trpc, includeHistory = false } = params;

  const invalidations = [
    queryClient.invalidateQueries({ queryKey: trpc.kiloPass.getState.queryKey() }),
    queryClient.invalidateQueries({ queryKey: trpc.kiloPass.getScheduledChange.queryKey() }),
    queryClient.invalidateQueries({ queryKey: trpc.kiloPass.getReferralRewardSummary.queryKey() }),
  ];

  if (includeHistory) {
    invalidations.push(
      queryClient.invalidateQueries({ queryKey: trpc.kiloPass.getBillingHistory.queryKey({}) }),
      queryClient.invalidateQueries({ queryKey: trpc.kiloPass.getCreditHistory.queryKey({}) })
    );
  }

  await Promise.all(invalidations);
}
