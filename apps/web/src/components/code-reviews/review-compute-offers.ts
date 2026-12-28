import {
  getSandboxAllocation,
  getSandboxAllocationProvider,
  isSelectableSandboxAllocation,
  type SandboxAllocation,
  type SandboxSelectionCapabilities,
  type SelectableSandboxAllocation,
} from '@kilocode/worker-utils/sandbox-allocation';
import { providerSupports } from '@kilocode/worker-utils/sandbox-provider-capabilities';
import {
  formatSandboxCapacity,
  formatSandboxProviderName,
} from '@/components/cloud-agent-next/sandbox-selection';

export const KILO_HOSTED_REVIEW_COMPUTE_REASON =
  'Kilo-hosted container sizes are not available for code reviews. Choose Kilo default or a BYOC allocation.';

export const UNSUPPORTED_REVIEW_COMPUTE_PROVIDER_REASON =
  'This compute provider is not available for code reviews. Choose Kilo default or a supported BYOC allocation.';

type SandboxSelectionOption = SandboxSelectionCapabilities['options'][number];

export type ReviewComputeChoice = {
  allocation: SelectableSandboxAllocation;
  label: string;
  /** Present when the offer exists but the owner cannot use it right now. */
  unavailableReason?: string;
};

/**
 * The one owner of review allocation eligibility: the allocation must be
 * selectable, must not be a Kilo-hosted containers size, and its provider must
 * ship the SCM command-line tools reviews publish with.
 */
export function isReviewComputeAllocation(
  allocation: SandboxAllocation | undefined
): allocation is SelectableSandboxAllocation {
  if (allocation === undefined || !isSelectableSandboxAllocation(allocation)) return false;
  const provider = getSandboxAllocationProvider(allocation);
  return provider !== 'cloudflare-containers' && providerSupports(provider, 'scmCliTools');
}

/** The provider and capacity label shared by the picker and the notice. */
export function reviewComputeOptionLabel(option: SandboxSelectionOption): string {
  return `${formatSandboxProviderName(option.allocation.provider)} · ${formatSandboxCapacity(option.allocation)}`;
}

export function findReviewComputeOption(
  capabilities: SandboxSelectionCapabilities,
  allocation: string
): SandboxSelectionOption | undefined {
  return capabilities.options.find(
    candidate => getSandboxAllocation(candidate.allocation) === allocation
  );
}

/**
 * Why an option cannot be used for reviews. The offer's own reason wins; a
 * review-ineligible allocation otherwise reports the shared eligibility reason
 * instead of appearing offered.
 */
export function reviewComputeOptionReason(option: SandboxSelectionOption): string | undefined {
  const allocation = getSandboxAllocation(option.allocation);
  const reportedReason = option.unavailableReason ?? option.repositoryUnavailableReason;
  if (reportedReason !== undefined) return reportedReason;
  if (allocation === undefined || !isReviewComputeAllocation(allocation)) {
    if (
      allocation === undefined ||
      getSandboxAllocationProvider(allocation) !== 'cloudflare-containers'
    ) {
      return UNSUPPORTED_REVIEW_COMPUTE_PROVIDER_REASON;
    }
    return KILO_HOSTED_REVIEW_COMPUTE_REASON;
  }
  return undefined;
}

/**
 * The allocations an organization can pick for code reviews: the customer's
 * own compute (BYOC) offered by Cloud Agent sandbox selection and runnable by a
 * provider that ships the code-review publishing tools. Kilo-hosted container
 * sizes are not review choices; "Kilo default" covers the dedicated review
 * container. Unavailable offers stay in the list so their reason shows.
 */
export function reviewComputeChoices(
  capabilities: SandboxSelectionCapabilities | undefined
): ReviewComputeChoice[] {
  if (!capabilities?.enabled) return [];
  return capabilities.options.flatMap(option => {
    const allocation = getSandboxAllocation(option.allocation);
    if (!isReviewComputeAllocation(allocation)) return [];
    const unavailableReason = reviewComputeOptionReason(option);
    return [
      {
        allocation,
        label: reviewComputeOptionLabel(option),
        ...(unavailableReason === undefined ? {} : { unavailableReason }),
      },
    ];
  });
}

/** Why a saved value is not a usable offer, when it is not. */
export function savedReviewComputeReason(
  capabilities: SandboxSelectionCapabilities | undefined,
  savedAllocation: string
): string | undefined {
  if (capabilities === undefined) return undefined;
  if (!capabilities.enabled) return 'Compute selection is not enabled for this organization';
  const option = findReviewComputeOption(capabilities, savedAllocation);
  if (option === undefined) return 'This compute allocation is no longer offered';
  return reviewComputeOptionReason(option);
}

/**
 * Describes a saved allocation for the picker, including one that exists in
 * capabilities but is not review-eligible so its real reason stays visible.
 */
export function savedReviewComputeChoice(
  capabilities: SandboxSelectionCapabilities | undefined,
  savedAllocation: string,
  reason: string | undefined
): ReviewComputeChoice {
  const option =
    capabilities === undefined ? undefined : findReviewComputeOption(capabilities, savedAllocation);
  return {
    allocation: savedAllocation as SelectableSandboxAllocation,
    label: option === undefined ? savedAllocation : reviewComputeOptionLabel(option),
    ...(reason === undefined ? {} : { unavailableReason: reason }),
  };
}
