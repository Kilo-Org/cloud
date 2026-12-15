import { providerSupports } from '@kilocode/worker-utils/sandbox-provider-capabilities';
import {
  CLOUDFLARE_CONTAINERS_INSTANCES,
  type CloudflareContainersInstance,
  type SandboxAllocationRequest,
  type SandboxDestination,
} from '@kilocode/worker-utils/sandbox-allocation';

/** The instance of a Kilo-hosted container. Other providers bill compute themselves, so they get no price. */
export function kiloContainersInstance(
  destination: SandboxAllocationRequest | SandboxDestination | undefined
): CloudflareContainersInstance | null {
  if (
    destination === undefined ||
    !providerSupports(destination.provider.id, 'meteredBilling') ||
    destination.provider.account !== 'kilo'
  )
    return null;
  return (
    CLOUDFLARE_CONTAINERS_INSTANCES.find(instance => instance === destination.instanceType) ?? null
  );
}

function isKnownHourlyRate(hourlyUsd: number | null | undefined): hourlyUsd is number {
  return hourlyUsd != null && Number.isFinite(hourlyUsd) && hourlyUsd > 0;
}

export function formatComputePrice(hourlyUsd: number | null | undefined): string {
  if (!isKnownHourlyRate(hourlyUsd)) return 'Price unavailable';
  if (hourlyUsd < 0.01) return '<$0.01/hr';
  return `~${formatHourlyRate(hourlyUsd)}`;
}

export function formatHourlyRate(hourlyUsd: number): string {
  return `${new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(hourlyUsd)}/hr`;
}

export type ComputeBillingMode = 'shadow' | 'paid';

export const COMPUTE_PRICING_URL = 'https://kilo.ai/pricing#cloud-compute-pricing';

/**
 * What a personal account is told before it starts a Kilo-hosted session. Billing is switched on
 * per account, so the wording follows the account's billing mode and never a calendar date.
 */
export function computeBillingNotice(billingMode: ComputeBillingMode): string {
  return billingMode === 'shadow'
    ? 'Compute billing for personal accounts is rolling out in January 2027. Compute is billed separately from model inference.'
    : 'Kilo bills this account for Cloud Agent compute, separately from model inference.';
}

/** Shadow-mode usage is metered but not charged yet, so its price is an upcoming one. */
export function computePriceLabel(billingMode: ComputeBillingMode): string {
  return billingMode === 'shadow' ? 'Upcoming compute price' : 'Compute price';
}

/** The price to show before a session starts, or null when the billing mode or price is unknown. */
export function computePriceNote(
  billingMode: ComputeBillingMode | undefined,
  rate: { hourlyUsd: number | null; available: boolean } | undefined
): { label: string; price: string } | null {
  if (!billingMode || !rate?.available || !isKnownHourlyRate(rate.hourlyUsd)) return null;
  return { label: computePriceLabel(billingMode), price: formatComputePrice(rate.hourlyUsd) };
}
