import { useQuery } from '@tanstack/react-query';
import { useTRPC } from '@/lib/trpc/utils';
import { getExpiringCreditGroups } from '@/lib/getExpiringCreditGroups';

export function useExpiringCredits(
  organizationId: string,
  { enabled = true }: { enabled?: boolean } = {}
) {
  const trpc = useTRPC();
  const { data: creditBlocksData } = useQuery(
    trpc.organizations.getCreditBlocks.queryOptions({ organizationId }, { enabled })
  );

  if (!enabled) {
    return [];
  }

  return getExpiringCreditGroups(creditBlocksData?.creditBlocks ?? []);
}
