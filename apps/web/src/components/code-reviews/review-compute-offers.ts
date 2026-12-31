import {
  findReviewComputeOption as sharedFindReviewComputeOption,
  reviewComputeChoices as sharedReviewComputeChoices,
  reviewComputeOptionLabel as sharedReviewComputeOptionLabel,
  reviewComputeOptionReason as sharedReviewComputeOptionReason,
  reviewComputeReasonText,
  savedReviewComputeReason as sharedSavedReviewComputeReason,
  type ReviewComputeOptionReason,
  type SandboxSelectionCapabilities,
  type SelectableSandboxAllocation,
} from '@kilocode/app-shared/cloud-agent';

export {
  KILO_HOSTED_REVIEW_COMPUTE_REASON,
  UNSUPPORTED_REVIEW_COMPUTE_PROVIDER_REASON,
  isReviewComputeAllocation,
} from '@kilocode/app-shared/cloud-agent';

type SandboxSelectionOption = SandboxSelectionCapabilities['options'][number];

export type ReviewComputeChoice = {
  allocation: SelectableSandboxAllocation;
  label: string;
  /** Present when the offer exists but the owner cannot use it right now. */
  unavailableReason?: string;
};

/** The provider and capacity label shared by the picker and the notice. */
export function reviewComputeOptionLabel(option: SandboxSelectionOption): string {
  return sharedReviewComputeOptionLabel(option);
}

export function findReviewComputeOption(
  capabilities: SandboxSelectionCapabilities,
  allocation: string
): SandboxSelectionOption | undefined {
  return sharedFindReviewComputeOption(capabilities, allocation);
}

/**
 * Why an option cannot be used for reviews. Review-ineligible allocations report
 * the shared eligibility reason instead of appearing offered; review-eligible
 * offers otherwise report the offer's own reason before the repository reason.
 */
export function reviewComputeOptionReason(option: SandboxSelectionOption): string | undefined {
  const reason: ReviewComputeOptionReason | undefined = sharedReviewComputeOptionReason(option);
  return reason === undefined ? undefined : reviewComputeReasonText(reason);
}

/**
 * The allocations an organization can pick for code reviews: only selectable
 * BYOC offers that can run the code-review publishing tools. Unavailable offers
 * stay in the list so their reason shows.
 */
export function reviewComputeChoices(
  capabilities: SandboxSelectionCapabilities | undefined
): ReviewComputeChoice[] {
  return sharedReviewComputeChoices(capabilities, reviewComputeReasonText);
}

/** Why a saved value is not a usable offer, when it is not. */
export function savedReviewComputeReason(
  capabilities: SandboxSelectionCapabilities | undefined,
  savedAllocation: string
): string | undefined {
  const reason = sharedSavedReviewComputeReason(capabilities, savedAllocation);
  return reason === undefined ? undefined : reviewComputeReasonText(reason);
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
    capabilities === undefined
      ? undefined
      : sharedFindReviewComputeOption(capabilities, savedAllocation);
  return {
    allocation: savedAllocation as SelectableSandboxAllocation,
    label: option === undefined ? savedAllocation : sharedReviewComputeOptionLabel(option),
    ...(reason === undefined ? {} : { unavailableReason: reason }),
  };
}
