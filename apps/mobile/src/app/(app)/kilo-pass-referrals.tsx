import { useQueryClient } from '@tanstack/react-query';
import { useCallback } from 'react';

import { KiloPassReferralScreen } from '@/components/kilo-pass/kilo-pass-referral-screen';
import { useRouteForegroundRefresh } from '@/lib/hooks/use-route-foreground-refresh';
import { useTRPC } from '@/lib/trpc';

export default function KiloPassReferralsRoute() {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const refresh = useCallback(async () => {
    await queryClient.invalidateQueries({
      queryKey: trpc.kiloPass.getReferralRewardSummary.pathKey(),
    });
  }, [queryClient, trpc]);
  useRouteForegroundRefresh([[['kiloPass']]], { onRefresh: refresh });
  return <KiloPassReferralScreen />;
}
