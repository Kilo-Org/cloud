import { useQueryClient } from '@tanstack/react-query';
import { useCallback } from 'react';

import { KiloPassSubscriptionScreen } from '@/components/kilo-pass/kilo-pass-subscription-screen';
import { useRouteForegroundRefresh } from '@/lib/hooks/use-route-foreground-refresh';
import { reconcileFirstPage } from '@/lib/query/infinite-retention';
import { useTRPC } from '@/lib/trpc';

export default function KiloPassRoute() {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  // Refreshing the route reads page one of each ledger instead of invalidating
  // the whole `kiloPass` prefix, which would re-request every retained page.
  const refresh = useCallback(async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: trpc.kiloPass.getState.pathKey() }),
      queryClient.invalidateQueries({ queryKey: trpc.kiloPass.getScheduledChange.pathKey() }),
      reconcileFirstPage(queryClient, trpc.kiloPass.getBillingHistory.pathFilter().queryKey),
      reconcileFirstPage(queryClient, trpc.kiloPass.getCreditHistory.pathFilter().queryKey),
    ]);
  }, [queryClient, trpc]);
  useRouteForegroundRefresh([[['kiloPass']]], { onRefresh: refresh });
  return <KiloPassSubscriptionScreen />;
}
