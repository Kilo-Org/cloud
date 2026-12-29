import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';

import { type ReviewComputeAllocation } from '@/lib/code-reviewer-config';

type RouterOutputs = inferRouterOutputs<MobileRouter>;

export type ReviewComputeCapabilities =
  RouterOutputs['organizations']['cloudAgentNext']['getSandboxSelectionOptions'];

type ReviewComputeOffer = ReviewComputeCapabilities['options'][number];
type OfferAllocation = ReviewComputeOffer['allocation'];
type AwsEc2Allocation = Extract<OfferAllocation, { provider: { id: 'aws-ec2' } }>;
type AwsEc2InstanceType = AwsEc2Allocation extends { instanceType: infer T } ? T : never;

/**
 * The selectable AWS EC2 BYOC allocations offered for code review, keyed by
 * the launch instance type the Worker reports. The table is exhaustive over
 * the Worker's instance types so a new size cannot be offered without its
 * allocation key and capacity label.
 */
export const AWS_EC2_ALLOCATION_META = {
  'c7i.large': { allocation: 'aws-ec2-4g', vcpus: 2, memoryGib: 4 },
  'm7i.large': { allocation: 'aws-ec2-8g', vcpus: 2, memoryGib: 8 },
  'c7i.xlarge': { allocation: 'aws-ec2-8g-4vcpu', vcpus: 4, memoryGib: 8 },
  'm7i.xlarge': { allocation: 'aws-ec2-16g', vcpus: 4, memoryGib: 16 },
} as const satisfies Record<
  AwsEc2InstanceType,
  { allocation: ReviewComputeAllocation; vcpus: number; memoryGib: number }
>;

export type ReviewComputeChoice = {
  allocation: ReviewComputeAllocation;
  label: string;
  /** Present when the offer exists but cannot be used for reviews right now. */
  unavailableReason?: string;
};

export type ReviewComputeState =
  | { status: 'hidden' }
  | { status: 'loading'; savedAllocation: ReviewComputeAllocation }
  | {
      status: 'error';
      savedAllocation: ReviewComputeAllocation;
      savedChoice: ReviewComputeChoice;
    }
  | {
      status: 'ready';
      choices: readonly ReviewComputeChoice[];
      savedAllocation: ReviewComputeAllocation | null;
      savedReason: string | null;
    };

const KILO_HOSTED_REVIEW_COMPUTE_REASON =
  'Kilo-hosted container sizes are not available for code reviews. Choose Kilo default or a BYOC allocation.';
const UNSUPPORTED_REVIEW_COMPUTE_PROVIDER_REASON =
  'This compute provider is not available for code reviews. Choose Kilo default or a supported BYOC allocation.';
const SELECTION_DISABLED_REASON = 'Compute selection is not enabled for this organization';
const ALLOCATION_NOT_OFFERED_REASON = 'This compute allocation is no longer offered';
const OFFERS_UNAVAILABLE_REASON = 'Compute offers could not load';

function isAwsEc2Destination(destination: OfferAllocation): destination is AwsEc2Allocation {
  return destination.provider.id === 'aws-ec2';
}

function allocationNameForOption(option: ReviewComputeOffer): ReviewComputeAllocation | undefined {
  const destination = option.allocation;
  if (isAwsEc2Destination(destination)) {
    return AWS_EC2_ALLOCATION_META[destination.instanceType].allocation;
  }
  return `cloudflare-containers-${destination.instanceType}` as ReviewComputeAllocation;
}

/**
 * The label for a review compute offer: the provider name and the machine's
 * capacity for AWS EC2, or a provider/type fallback for a retired saved offer.
 */
export function formatReviewComputeLabel(option: ReviewComputeOffer): string {
  const destination = option.allocation;
  if (isAwsEc2Destination(destination)) {
    const meta = AWS_EC2_ALLOCATION_META[destination.instanceType];
    return `AWS EC2 · ${meta.vcpus} vCPU · ${meta.memoryGib} GiB`;
  }
  return `Cloudflare Containers · ${destination.instanceType}`;
}

/** Find the offer matching a stored allocation, including one that is no longer offered. */
export function findReviewComputeOption(
  capabilities: ReviewComputeCapabilities,
  allocation: string
): ReviewComputeOffer | undefined {
  return capabilities.options.find(option => allocationNameForOption(option) === allocation);
}

/**
 * Why an option cannot be used for a review. An offer-reported reason wins
 * over the client's eligibility reason so the server's explanation stays
 * visible, especially for a saved choice that is no longer usable.
 */
export function reviewComputeOptionReason(option: ReviewComputeOffer): string | undefined {
  const reportedReason = option.unavailableReason ?? option.repositoryUnavailableReason;
  if (reportedReason !== undefined) {
    return reportedReason;
  }
  const allocation = allocationNameForOption(option);
  if (allocation === undefined) {
    return UNSUPPORTED_REVIEW_COMPUTE_PROVIDER_REASON;
  }
  if (allocation.startsWith('cloudflare-containers-')) {
    return KILO_HOSTED_REVIEW_COMPUTE_REASON;
  }
  return undefined;
}

/**
 * The allocations an organization can choose for code review: only the
 * customer's own selectable AWS EC2 compute, never Kilo-hosted container
 * sizes, which "Kilo default" covers through the dedicated review container.
 * Offers the Worker marks unavailable stay in the list with their reason.
 */
export function buildReviewComputeChoices(
  capabilities: ReviewComputeCapabilities | undefined
): ReviewComputeChoice[] {
  if (!capabilities?.enabled) {
    return [];
  }
  return capabilities.options.flatMap(option => {
    if (!isAwsEc2Destination(option.allocation)) {
      return [];
    }
    const allocation = allocationNameForOption(option);
    if (allocation === undefined) {
      return [];
    }
    const unavailableReason = reviewComputeOptionReason(option);
    return [
      {
        allocation,
        label: formatReviewComputeLabel(option),
        ...(unavailableReason === undefined ? {} : { unavailableReason }),
      },
    ];
  });
}

/** Why a saved value is not a usable offer, when it is not. */
export function savedReviewComputeReason(
  capabilities: ReviewComputeCapabilities | undefined,
  savedAllocation: string
): string | undefined {
  if (capabilities === undefined) {
    return undefined;
  }
  if (!capabilities.enabled) {
    return SELECTION_DISABLED_REASON;
  }
  const option = findReviewComputeOption(capabilities, savedAllocation);
  if (option === undefined) {
    return ALLOCATION_NOT_OFFERED_REASON;
  }
  return reviewComputeOptionReason(option);
}

function savedReviewComputeChoice(
  capabilities: ReviewComputeCapabilities | undefined,
  savedAllocation: string,
  reason: string | undefined
): ReviewComputeChoice {
  const option =
    capabilities === undefined ? undefined : findReviewComputeOption(capabilities, savedAllocation);
  return {
    allocation: savedAllocation as ReviewComputeAllocation,
    label: option === undefined ? savedAllocation : formatReviewComputeLabel(option),
    ...(reason === undefined ? {} : { unavailableReason: reason }),
  };
}

/**
 * Decides what the compute section paints. A personal scope or an
 * organization with no review-capable BYOC offer and no saved allocation sees
 * nothing, and an initial load with no saved allocation paints no skeleton
 * that would disappear once the offers land. A saved allocation always stays
 * visible, including through a failed offers read, so it can still be cleared
 * back to Kilo default.
 */
export function resolveReviewComputeState({
  savedAllocation,
  capabilities,
  isLoading,
  isError,
}: {
  savedAllocation: ReviewComputeAllocation | null;
  capabilities: ReviewComputeCapabilities | undefined;
  isLoading: boolean;
  isError: boolean;
}): ReviewComputeState {
  if (capabilities !== undefined) {
    const choices = buildReviewComputeChoices(capabilities);
    if (
      savedAllocation !== null &&
      !choices.some(choice => choice.allocation === savedAllocation)
    ) {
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
    const hasOfferedChoice = choices.some(choice => choice.unavailableReason === undefined);
    if (!hasOfferedChoice && savedAllocation === null) {
      return { status: 'hidden' };
    }
    return {
      status: 'ready',
      choices,
      savedAllocation,
      savedReason: savedChoice?.unavailableReason ?? null,
    };
  }

  if (savedAllocation === null) {
    return { status: 'hidden' };
  }

  if (isError) {
    return {
      status: 'error',
      savedAllocation,
      savedChoice: {
        allocation: savedAllocation,
        label: savedAllocation,
        unavailableReason: OFFERS_UNAVAILABLE_REASON,
      },
    };
  }

  if (isLoading) {
    return { status: 'loading', savedAllocation };
  }

  return { status: 'hidden' };
}
