import { useQuery } from '@tanstack/react-query';
import { useTRPC } from '@/lib/trpc/utils';

export function useExpiringCredits(
  organizationId: string,
  { enabled = true }: { enabled?: boolean } = {}
) {
  const trpc = useTRPC();
  const { data } = useQuery(
    trpc.organizations.getExpiringCredits.queryOptions({ organizationId }, { enabled })
  );

  if (!enabled) {
    return [];
  }

  return data?.expiringCreditGroups ?? [];
}
