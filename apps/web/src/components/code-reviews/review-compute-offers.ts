import {
  findReviewComputeOption,
  reviewComputeOptionLabel,
} from '@kilocode/app-shared/code-review';
import {
  getSandboxAllocation,
  isReviewComputeAllocation,
  reviewComputeAllocationReason,
  type SandboxSelectionCapabilities,
  type SelectableSandboxAllocation,
} from '@kilocode/worker-utils/sandbox-allocation';

export { findReviewComputeOption, reviewComputeOptionLabel };

export {
  KILO_HOSTED_REVIEW_COMPUTE_REASON,
  UNSUPPORTED_REVIEW_COMPUTE_PROVIDER_REASON,
  isReviewComputeAllocation,
} from '@kilocode/worker-utils/sandbox-allocation';

type SandboxSelectionOption = SandboxSelectionCapabilities['options'][number];

export type ReviewComputeChoice = {
  allocation: SelectableSandboxAllocation;
  label: string;
  /** Present when the offer exists but the owner cannot use it right now. */
  unavailableReason?: string;
};

/**
 * Why an option cannot be used for reviews. Review-ineligible allocations
 * report the shared eligibility reason instead of appearing offered, even when
 * the server reports a reason; review-eligible offers otherwise prefer the
 * offer reason over the repository reason.
 */
export function reviewComputeOptionReason(option: SandboxSelectionOption): string | undefined {
  const allocation = getSandboxAllocation(option.allocation);
  if (!isReviewComputeAllocation(allocation)) return reviewComputeAllocationReason(allocation);
  return option.unavailableReason ?? option.repositoryUnavailableReason;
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
