import { useQuery } from '@tanstack/react-query';

import { useTRPC } from '@/lib/trpc';

/** Every cloud environment for the active personal or organization owner. */
export function useCloudEnvironments(organizationId: string | undefined, enabled: boolean) {
  const trpc = useTRPC();
  return useQuery(
    trpc.cloudEnvironments.listAll.queryOptions(
      organizationId === undefined ? {} : { organizationId },
      { enabled }
    )
  );
}
