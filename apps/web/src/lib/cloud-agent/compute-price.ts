import { reviewComputePolicy } from '@kilocode/app-shared/code-review';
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

const hourlyRateFormatter = new Intl.NumberFormat('en-US', {
  style: 'currency',
  currency: 'USD',
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

export function formatHourlyRate(hourlyUsd: number): string {
  return `${hourlyRateFormatter.format(hourlyUsd)}/hr`;
}

const reviewComputePolicyLabels = {
  included: 'Included',
  rollout: 'No charge (rollout)',
  unavailable: 'Unavailable',
} as const;

export function computePolicyLabel(status: {
  policy?: 'charged' | 'shadow' | 'exempt';
  admitted?: boolean;
}) {
  const policy = reviewComputePolicy(status);
  return policy === undefined ? undefined : reviewComputePolicyLabels[policy];
}

export type ComputeBillingMode = 'shadow' | 'paid';

export type ComputeRate = { hourlyUsd: number | null; available: boolean };

export type ComputePolicyStatus = {
  policy?: 'charged' | 'shadow' | 'exempt';
  admitted?: boolean;
  billingMode?: ComputeBillingMode;
};

export type ComputeRatePresentation =
  | { kind: 'policy'; label: string }
  | { kind: 'price'; billingMode: ComputeBillingMode; label: string; price: string }
  | { kind: 'unavailable' }
  | { kind: 'pending' };

/** Shadow-mode usage is metered but not charged yet, so its price is an upcoming one. */
export function computePriceLabel(billingMode: ComputeBillingMode): string {
  return billingMode === 'shadow' ? 'Upcoming compute price' : 'Compute price';
}

/** One policy, availability and billing-mode decision for every compute rate surface. */
export function resolveComputeRatePresentation(
  status: ComputePolicyStatus | undefined,
  rate: ComputeRate | undefined
): ComputeRatePresentation {
  if (!status) return { kind: 'pending' };
  const label = computePolicyLabel(status);
  if (label) return { kind: 'policy', label };
  if (!status.billingMode) return { kind: 'pending' };
  if (!rate?.available || !isKnownHourlyRate(rate.hourlyUsd)) return { kind: 'unavailable' };
  return {
    kind: 'price',
    billingMode: status.billingMode,
    label: computePriceLabel(status.billingMode),
    price: formatComputePrice(rate.hourlyUsd),
  };
}

/** Rate text without the shadow-mode label, for sentences that state the label once. */
export function formatComputeRateValue(
  presentation: ComputeRatePresentation | undefined
): string | undefined {
  if (!presentation || presentation.kind === 'pending') return undefined;
  if (presentation.kind === 'policy') return presentation.label;
  if (presentation.kind === 'unavailable') return 'Price unavailable';
  return presentation.price;
}

/** Inline rate text; shadow-mode prices are explicitly labeled as upcoming. */
export function formatComputeRatePresentation(
  presentation: ComputeRatePresentation | undefined
): string | undefined {
  const value = formatComputeRateValue(presentation);
  if (!value) return undefined;
  return presentation?.kind === 'price' && presentation.billingMode === 'shadow'
    ? `${presentation.label}: ${value}`
    : value;
}

function isShadowPrice(
  presentation: ComputeRatePresentation | undefined
): presentation is Extract<ComputeRatePresentation, { kind: 'price' }> & { billingMode: 'shadow' } {
  return presentation?.kind === 'price' && presentation.billingMode === 'shadow';
}

/** Build notice rate text; setup and non-setup rates share one leading billing label. */
export function formatBuildComputePrice(
  standard: ComputeRatePresentation | undefined,
  setup: ComputeRatePresentation | undefined
): string | undefined {
  const standardValue = formatComputeRateValue(standard);
  const setupValue = formatComputeRateValue(setup);
  if (!standardValue || !setupValue) return undefined;
  if (isShadowPrice(standard) && isShadowPrice(setup)) {
    return standardValue === setupValue
      ? `${standard.label}: ${standardValue}`
      : `${standard.label}: ${standardValue} without setup commands, ${setupValue} with setup commands`;
  }
  const labeled = (presentation: ComputeRatePresentation | undefined, value: string) =>
    isShadowPrice(presentation) ? `${presentation.label}: ${value}` : value;
  const standardText = labeled(standard, standardValue);
  const setupText = labeled(setup, setupValue);
  return standardText === setupText
    ? standardText
    : `${standardText} without setup commands, ${setupText} with setup commands`;
}

/** The price to show before a session starts, or null when the billing mode or price is unknown. */
export function computePriceNote(
  billingMode: ComputeBillingMode | undefined,
  rate: ComputeRate | undefined
): { label: string; price: string } | null {
  if (!billingMode) return null;
  const presentation = resolveComputeRatePresentation({ billingMode }, rate);
  return presentation.kind === 'price'
    ? { label: presentation.label, price: presentation.price }
    : null;
}
