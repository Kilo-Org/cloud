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
  kiloContainersInstance,
  resolveComputeRatePresentation,
  type ComputeRatePresentation,
} from '@/lib/cloud-agent/compute-price';

type ComputeRatePresentationResolver = (
  destination: SandboxAllocationRequest | SandboxDestination | undefined
) => ComputeRatePresentation | undefined;

/** Resolves the compute rate presentation for a Kilo-hosted container destination. */
export function useComputeRatePresentation(
  organizationId?: string,
  enabled = true
): ComputeRatePresentationResolver {
  const trpc = useTRPC();
  const rates = useQuery(
    trpc.computeBilling.rates.queryOptions(undefined, { enabled, staleTime: 300_000 })
  );
  // Managed sizes share payer eligibility. Only the SKU price varies by size.
  const status = useComputePolicy(
    enabled ? CLOUDFLARE_CONTAINERS_INSTANCES[0] : null,
    organizationId
  );
  return destination => {
    if (!enabled) return undefined;
    const instance = kiloContainersInstance(destination);
    if (!instance) return undefined;
    // Policy labels do not depend on rates; keep the placeholder only while a price would load.
    if (!status || (rates.data === undefined && !computePolicyLabel(status))) return undefined;
    return resolveComputeRatePresentation(
      status,
      rates.data?.find(rate => rate.instance === instance)
    );
  };
}
