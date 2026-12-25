'use client';
import { CLOUDFLARE_CONTAINERS_INSTANCES } from '@kilocode/worker-utils/sandbox-allocation';

import { useQuery } from '@tanstack/react-query';
import { useTRPC } from '@/lib/trpc/utils';
import type {
  SandboxAllocationRequest,
  SandboxDestination,
} from '@kilocode/worker-utils/sandbox-allocation';
import { useComputePolicy } from './useComputePolicy';
import { kiloContainersInstance, resolveComputePrice } from '@/lib/cloud-agent/compute-price';

/** Prices Kilo-hosted containers. Other providers bill compute themselves, so they get no price. */
export function useComputePrice(
  organizationId?: string
): (destination: SandboxAllocationRequest | SandboxDestination | undefined) => string | undefined {
  const trpc = useTRPC();
  const rates = useQuery(trpc.computeBilling.rates.queryOptions());
  // Managed sizes share payer eligibility. Only the SKU price varies by size.
  const status = useComputePolicy(CLOUDFLARE_CONTAINERS_INSTANCES[0], organizationId);
  return destination => {
    const instance = kiloContainersInstance(destination);
    if (!instance || !rates.data) return undefined;
    if (!status) return undefined;
    const rate = rates.data.find(rate => rate.instance === instance);
    return resolveComputePrice(status, rate).price;
  };
}
