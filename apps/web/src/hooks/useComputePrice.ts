'use client';
import type {
  SandboxAllocationRequest,
  SandboxDestination,
} from '@kilocode/worker-utils/sandbox-allocation';
import { formatComputeRatePresentation } from '@/lib/cloud-agent/compute-price';
import { useComputeRatePresentation } from './useComputeRatePresentation';

/** Prices Kilo-hosted containers. Other providers bill compute themselves, so they get no price. */
export function useComputePrice(
  organizationId?: string
): (destination: SandboxAllocationRequest | SandboxDestination | undefined) => string | undefined {
  const presentationOf = useComputeRatePresentation(organizationId);
  return destination => formatComputeRatePresentation(presentationOf(destination));
}
