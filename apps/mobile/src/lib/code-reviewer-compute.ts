import {
  formatSandboxCapacity,
  formatSandboxProviderName,
  getSandboxAllocation,
  getSandboxAllocationProvider,
  getSandboxAllocationRequest,
  isSelectableSandboxAllocation,
  type SandboxAllocation,
  sandboxDescriptorForDestination,
  type SelectableSandboxAllocation,
} from '@kilocode/app-shared/cloud-agent';
import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';

type ReviewComputeAllocation = Extract<SelectableSandboxAllocation, `aws-ec2-${string}`>;

type RouterOutputs = inferRouterOutputs<MobileRouter>;

export type ReviewComputeCapabilities =
  RouterOutputs['organizations']['cloudAgentNext']['getSandboxSelectionOptions'];

type ReviewComputeOption = ReviewComputeCapabilities['options'][number];

type ReviewComputeOptionReasonInput = Readonly<{
  allocation: {
    provider: { id: string; account: string };
    instanceType: string;
  };
  unavailableReason?: string;
  repositoryUnavailableReason?: string;
}>;

export type ReviewComputeUnavailableReason =
  | { readonly kind: 'offer'; readonly message: string }
  | { readonly kind: 'kilo-hosted' }
  | { readonly kind: 'unsupported-provider' }
  | { readonly kind: 'disabled' }
  | { readonly kind: 'not-offered' };

type ReviewComputeChoice = Readonly<{
  allocation: SandboxAllocation;
  label: string;
  /** Present when the offer exists but cannot be chosen for a review right now. */
  unavailableReason?: ReviewComputeUnavailableReason;
}>;

/**
 * The one owner of review compute eligibility on mobile: only selectable BYOC
 * AWS EC2 allocations can run code reviews. Kilo-hosted containers cannot
 * publish review comments with the required SCM tools, and retired providers
 * are excluded from selectable choices.
 */
export function isReviewComputeAllocation(
  allocation: SandboxAllocation | undefined
): allocation is ReviewComputeAllocation {
  return (
    allocation !== undefined &&
    isSelectableSandboxAllocation(allocation) &&
    getSandboxAllocationProvider(allocation) === 'aws-ec2' &&
    getSandboxAllocationRequest(allocation).provider.account === 'byoc'
  );
}

/** The provider and capacity label for a known allocation, without an offer. */
function reviewComputeAllocationLabel(allocation: SandboxAllocation): string {
  const request = getSandboxAllocationRequest(allocation);
  const provider = formatSandboxProviderName(request.provider);
  const descriptor = sandboxDescriptorForDestination(request);
  const capacity = isSelectableSandboxAllocation(allocation)
    ? formatSandboxCapacity(request)
    : (descriptor?.label ?? formatSandboxCapacity(request));
  return `${provider} · ${capacity}`;
}

/** The provider and capacity label shared by the picker and the saved choice. */
export function reviewComputeOptionLabel(option: ReviewComputeOption): string {
  const allocation = getSandboxAllocation(option.allocation);
  if (allocation !== undefined) {
    return reviewComputeAllocationLabel(allocation);
  }
  return `${formatSandboxProviderName(option.allocation.provider)} · ${option.allocation.instanceType}`;
}

export function findReviewComputeOption(
  capabilities: ReviewComputeCapabilities,
  allocation: string
): ReviewComputeOption | undefined {
  return capabilities.options.find(
    candidate => getSandboxAllocation(candidate.allocation) === allocation
  );
}

/**
 * Why an offer cannot be used for reviews. Review-ineligible allocations report
 * the shared eligibility reason instead of appearing offered, even when the
 * server reports a reason; review-eligible offers otherwise report the server's
 * reason.
 */
export function reviewComputeOptionReason(
  option: ReviewComputeOptionReasonInput
):
  | Exclude<ReviewComputeUnavailableReason, { readonly kind: 'disabled' | 'not-offered' }>
  | undefined {
  const allocation = getSandboxAllocation(option.allocation);
  if (!isReviewComputeAllocation(allocation)) {
    if (option.allocation.provider.id === 'cloudflare-containers') {
      return { kind: 'kilo-hosted' };
    }
    return { kind: 'unsupported-provider' };
  }
  const reportedReason = option.unavailableReason ?? option.repositoryUnavailableReason;
  if (reportedReason !== undefined) {
    return { kind: 'offer', message: reportedReason };
  }
  return undefined;
}

/**
 * The allocations an organization can pick for code reviews: only selectable
 * BYOC offers that can run review publishing. Unavailable offers stay in the
 * list so their reason remains visible.
 */
export function reviewComputeChoices(
  capabilities: ReviewComputeCapabilities | undefined
): ReviewComputeChoice[] {
  if (!capabilities?.enabled) {
    return [];
  }
  return capabilities.options.flatMap(option => {
    const allocation = getSandboxAllocation(option.allocation);
    if (!isReviewComputeAllocation(allocation)) {
      return [];
    }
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
  capabilities: ReviewComputeCapabilities | undefined,
  savedAllocation: SandboxAllocation
): ReviewComputeUnavailableReason | undefined {
  if (capabilities === undefined) {
    return undefined;
  }
  if (!capabilities.enabled) {
    return { kind: 'disabled' };
  }
  const option = findReviewComputeOption(capabilities, savedAllocation);
  if (option === undefined) {
    return { kind: 'not-offered' };
  }
  return reviewComputeOptionReason(option);
}

/**
 * Describes a saved allocation for the picker, including one that exists in
 * capabilities but is not review-eligible so its real label and reason stay
 * visible.
 */
export function savedReviewComputeChoice(
  capabilities: ReviewComputeCapabilities | undefined,
  savedAllocation: SandboxAllocation,
  reason: ReviewComputeUnavailableReason | undefined
): ReviewComputeChoice {
  const option =
    capabilities === undefined ? undefined : findReviewComputeOption(capabilities, savedAllocation);
  return {
    allocation: savedAllocation,
    label:
      option === undefined
        ? reviewComputeAllocationLabel(savedAllocation)
        : reviewComputeOptionLabel(option),
    ...(reason === undefined ? {} : { unavailableReason: reason }),
  };
}

type ReviewComputeModel = Readonly<{
  /** Review-eligible offers plus a saved allocation that is no longer offered. */
  choices: ReviewComputeChoice[];
  /** The saved allocation's choice, including its real unavailability reason. */
  savedChoice: ReviewComputeChoice | undefined;
  hasOfferedChoice: boolean;
  /** The section renders nothing when no offer exists and nothing is saved. */
  visible: boolean;
}>;

/**
 * Builds the picker model. A saved-but-unoffered or saved-but-ineligible
 * allocation stays in the list with its real label and reason so the owner can
 * see what changed and clear it to Kilo default.
 */
export function reviewComputeModel(
  capabilities: ReviewComputeCapabilities | undefined,
  savedAllocation: SandboxAllocation | null
): ReviewComputeModel {
  const offeredChoices = reviewComputeChoices(capabilities);
  const choices = [...offeredChoices];
  if (savedAllocation !== null && !choices.some(choice => choice.allocation === savedAllocation)) {
    choices.push(
      savedReviewComputeChoice(
        capabilities,
        savedAllocation,
        savedReviewComputeReason(capabilities, savedAllocation)
      )
    );
  }
  const savedChoice =
    savedAllocation === null
      ? undefined
      : choices.find(choice => choice.allocation === savedAllocation);
  const hasOfferedChoice = offeredChoices.some(choice => choice.unavailableReason === undefined);
  return {
    choices,
    savedChoice,
    hasOfferedChoice,
    visible: hasOfferedChoice || savedAllocation !== null,
  };
}
