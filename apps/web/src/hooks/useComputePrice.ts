'use client';
import { CLOUDFLARE_CONTAINERS_INSTANCES } from '@kilocode/worker-utils/sandbox-allocation';

import { useQuery } from '@tanstack/react-query';
import { useTRPC } from '@/lib/trpc/utils';
import type {
  SandboxAllocationRequest,
  SandboxDestination,
} from '@kilocode/worker-utils/sandbox-allocation';
import { useComputePolicy } from './useComputePolicy';
import {
  computePolicyLabel,
  formatComputePrice,
  kiloContainersInstance,
} from '@/lib/cloud-agent/compute-price';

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
    const label = computePolicyLabel(status);
    if (label) return label;
    const rate = rates.data.find(rate => rate.instance === instance);
    if (rate?.available === false) return 'Price unavailable';
    return formatComputePrice(rate?.hourlyUsd);
  };
}
