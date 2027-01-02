'use client';
import { CLOUDFLARE_CONTAINERS_INSTANCES } from '@kilocode/worker-utils/sandbox-allocation';

import { useQuery } from '@tanstack/react-query';
import { useTRPC } from '@/lib/trpc/utils';
import type {
  CloudflareContainersInstance,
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

type ComputeRatePresentationOptions = {
  /** Pre-resolved or observed Kilo container instance; null disables the queries. */
  instance: CloudflareContainersInstance | null;
  enabled?: boolean;
};

/**
 * Resolves the compute rate presentation for a Kilo-hosted container.
 * Without options, resolves the instance from each destination; with an explicit instance,
 * gates the rates query on the instance and optional enabled flag.
 */
export function useComputeRatePresentation(
  organizationId?: string,
  optionsOrEnabled?: ComputeRatePresentationOptions | boolean
): ComputeRatePresentationResolver {
  const trpc = useTRPC();
  const options = typeof optionsOrEnabled === 'object' ? optionsOrEnabled : undefined;
  const enabled = typeof optionsOrEnabled === 'boolean' ? optionsOrEnabled : true;
  const hasExplicitInstance = options !== undefined;
  const explicitInstance = options?.instance ?? null;
  const ratesEnabled = hasExplicitInstance
    ? (options.enabled ?? explicitInstance !== null)
    : enabled;
  const rates = useQuery(
    trpc.computeBilling.rates.queryOptions(undefined, {
      enabled: ratesEnabled,
      staleTime: 300_000,
    })
  );
  // Managed sizes share payer eligibility. Only the SKU price varies by size.
  const status = useComputePolicy(
    hasExplicitInstance ? explicitInstance : enabled ? CLOUDFLARE_CONTAINERS_INSTANCES[0] : null,
    organizationId
  );
  return destination => {
    if (!enabled) return undefined;
    const instance = hasExplicitInstance ? explicitInstance : kiloContainersInstance(destination);
    if (!instance) return undefined;
    // Policy labels do not depend on rates; keep the placeholder only while a price would load.
    if (!status || (rates.data === undefined && !computePolicyLabel(status))) return undefined;
    return resolveComputeRatePresentation(
      status,
      rates.data?.find(rate => rate.instance === instance)
    );
  };
}
