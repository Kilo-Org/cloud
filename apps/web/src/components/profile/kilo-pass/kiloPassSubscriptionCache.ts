import type { QueryClient } from '@tanstack/react-query';

import type { useTRPC } from '@/lib/trpc/utils';

type KiloPassTrpc = ReturnType<typeof useTRPC>;

export async function invalidateKiloPassSubscriptionCache(params: {
  queryClient: QueryClient;
  trpc: KiloPassTrpc;
}): Promise<void> {
  const { queryClient, trpc } = params;

  await Promise.all([
    queryClient.invalidateQueries({ queryKey: trpc.kiloPass.getState.queryKey() }),
    queryClient.invalidateQueries({ queryKey: trpc.kiloPass.getScheduledChange.queryKey() }),
    queryClient.invalidateQueries({ queryKey: trpc.kiloPass.getReferralRewardSummary.queryKey() }),
    queryClient.invalidateQueries({ queryKey: trpc.kiloPass.getBillingHistory.queryKey({}) }),
    queryClient.invalidateQueries({ queryKey: trpc.kiloPass.getCreditHistory.queryKey({}) }),
  ]);
}
