'use client';

import { skipToken, useQuery } from '@tanstack/react-query';
import type { CloudflareContainersInstance } from '@kilocode/worker-utils/sandbox-allocation';
import { useTRPC } from '@/lib/trpc/utils';

/** Undefined while loading, after a failed check, or with no instance; callers then show no billing state. */
export function useComputePolicy(
  instance: CloudflareContainersInstance | null,
  organizationId?: string
) {
  const trpc = useTRPC();
  const query = useQuery({
    ...trpc.computeBilling.containerPolicy.queryOptions(
      instance ? { instance, organizationId } : skipToken
    ),
    retry: false,
  });
  return query.isError ? undefined : query.data;
}
