import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';

import { i18n } from '@/i18n';

export type ReviewComputeCapabilities =
  inferRouterOutputs<MobileRouter>['organizations']['cloudAgentNext']['getSandboxSelectionOptions'];

type ReviewComputeOption = ReviewComputeCapabilities['options'][number];
type ReviewComputeAllocation = ReviewComputeOption['allocation'];
type AwsAllocation = Extract<ReviewComputeAllocation, { provider: { id: 'aws-ec2' } }>;
type ContainersAllocation = Extract<
  ReviewComputeAllocation,
  { provider: { id: 'cloudflare-containers' } }
>;

type ReviewComputeSavedAllocation = NonNullable<
  inferRouterOutputs<MobileRouter>['organizations']['reviewAgent']['getReviewConfig']['sandboxAllocation']
>;

export type ReviewComputeChoice = {
  allocation: ReviewComputeSavedAllocation;
  label: string;
  /** Present when the offer exists but cannot be used for reviews right now. */
  unavailableReason?: string;
};

type AllocationDetails = { allocation: ReviewComputeSavedAllocation; label: string };

function awsAllocationDetails(
  instanceType: AwsAllocation['instanceType']
): AllocationDetails | undefined {
  switch (instanceType) {
    case 'c7i.large': {
      return { allocation: 'aws-ec2-4g', label: 'AWS EC2 · 2 vCPU · 4 GiB' };
    }
    case 'm7i.large': {
      return { allocation: 'aws-ec2-8g', label: 'AWS EC2 · 2 vCPU · 8 GiB' };
    }
    case 'c7i.xlarge': {
      return { allocation: 'aws-ec2-8g-4vcpu', label: 'AWS EC2 · 4 vCPU · 8 GiB' };
    }
    case 'm7i.xlarge': {
      return { allocation: 'aws-ec2-16g', label: 'AWS EC2 · 4 vCPU · 16 GiB' };
    }
    default: {
      return undefined;
    }
  }
}

function containerAllocationDetails(
  instanceType: ContainersAllocation['instanceType']
): AllocationDetails | undefined {
  switch (instanceType) {
    case 'standard-3': {
      return {
        allocation: 'cloudflare-containers-standard-3',
        label: 'Cloudflare Containers · 2 vCPU · 8 GiB',
      };
    }
    case 'standard-4': {
      return {
        allocation: 'cloudflare-containers-standard-4',
        label: 'Cloudflare Containers · 4 vCPU · 12 GiB',
      };
    }
    default: {
      return undefined;
    }
  }
}

function isAwsAllocation(allocation: ReviewComputeAllocation): allocation is AwsAllocation {
  return allocation.provider.id === 'aws-ec2';
}

function isContainersAllocation(
  allocation: ReviewComputeAllocation
): allocation is ContainersAllocation {
  return allocation.provider.id === 'cloudflare-containers';
}

function allocationDetails(allocation: ReviewComputeAllocation): AllocationDetails | undefined {
  if (isAwsAllocation(allocation)) {
    return awsAllocationDetails(allocation.instanceType);
  }
  if (isContainersAllocation(allocation)) {
    return containerAllocationDetails(allocation.instanceType);
  }
  return undefined;
}

/**
 * Review compute is the customer's own BYOC compute: Kilo-hosted container
 * sizes are not review choices, and every remaining selectable provider ships
 * the SCM command-line tools reviews publish with.
 */
function isReviewComputeAllocation(allocation: ReviewComputeAllocation): boolean {
  return isAwsAllocation(allocation);
}

function reviewComputeOptionReason(option: ReviewComputeOption): string | undefined {
  const reportedReason = option.unavailableReason ?? option.repositoryUnavailableReason;
  if (reportedReason !== undefined) {
    return reportedReason;
  }
  if (
    !isReviewComputeAllocation(option.allocation) ||
    allocationDetails(option.allocation) === undefined
  ) {
    if (option.allocation.provider.id === 'cloudflare-containers') {
      return i18n.t('codeReviewer.compute.reason.kiloHosted');
    }
    return i18n.t('codeReviewer.compute.reason.unsupportedProvider');
  }
  return undefined;
}

function findReviewComputeOption(
  capabilities: ReviewComputeCapabilities,
  allocation: string
): ReviewComputeOption | undefined {
  return capabilities.options.find(
    option => allocationDetails(option.allocation)?.allocation === allocation
  );
}

/**
 * The allocations an organization can pick for code reviews: review-eligible
 * offers stay in the list even when unavailable, with their reason, so they are
 * shown and disabled instead of silently disappearing or becoming selectable.
 */
export function reviewComputeChoices(
  capabilities: ReviewComputeCapabilities | undefined
): ReviewComputeChoice[] {
  if (!capabilities?.enabled) {
    return [];
  }
  return capabilities.options.flatMap(option => {
    const details = isReviewComputeAllocation(option.allocation)
      ? allocationDetails(option.allocation)
      : undefined;
    if (details === undefined) {
      return [];
    }
    const unavailableReason = reviewComputeOptionReason(option);
    return [
      {
        allocation: details.allocation,
        label: details.label,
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
    return i18n.t('codeReviewer.compute.reason.notEnabled');
  }
  const option = findReviewComputeOption(capabilities, savedAllocation);
  if (option === undefined) {
    return i18n.t('codeReviewer.compute.reason.notOffered');
  }
  return reviewComputeOptionReason(option);
}

/**
 * Describes a saved allocation for the picker, including one that exists in
 * capabilities but is not review-eligible so its real reason stays visible.
 */
export function savedReviewComputeChoice(
  capabilities: ReviewComputeCapabilities | undefined,
  savedAllocation: string,
  reason: string | undefined
): ReviewComputeChoice {
  const option =
    capabilities === undefined ? undefined : findReviewComputeOption(capabilities, savedAllocation);
  const label = option === undefined ? undefined : allocationDetails(option.allocation)?.label;
  return {
    allocation: savedAllocation as ReviewComputeSavedAllocation,
    label: label ?? savedAllocation,
    ...(reason === undefined ? {} : { unavailableReason: reason }),
  };
}

/** The offered choices plus a saved allocation that is no longer offered or eligible. */
export function reviewComputeChoicesForSaved(
  capabilities: ReviewComputeCapabilities | undefined,
  savedAllocation: string | null
): ReviewComputeChoice[] {
  const choices = reviewComputeChoices(capabilities);
  if (savedAllocation !== null && !choices.some(choice => choice.allocation === savedAllocation)) {
    choices.push(
      savedReviewComputeChoice(
        capabilities,
        savedAllocation,
        savedReviewComputeReason(capabilities, savedAllocation)
      )
    );
  }
  return choices;
}

/**
 * The Compute row/picker appears only when the organization has at least one
 * usable review offer, or a saved allocation must remain visible and
 * clearable. Organizations that sandbox selection does not serve keep their
 * existing settings surface.
 */
export function shouldShowReviewCompute(
  capabilities: ReviewComputeCapabilities | undefined,
  savedAllocation: string | null
): boolean {
  if (savedAllocation !== null) {
    return true;
  }
  return reviewComputeChoices(capabilities).some(choice => choice.unavailableReason === undefined);
}

/** The saved compute label, or Kilo default when no allocation is stored. */
export function reviewComputeSummary(
  capabilities: ReviewComputeCapabilities | undefined,
  savedAllocation: string | null
): string {
  if (savedAllocation === null) {
    return i18n.t('codeReviewer.compute.kiloDefault');
  }
  const option =
    capabilities === undefined ? undefined : findReviewComputeOption(capabilities, savedAllocation);
  if (option === undefined) {
    return savedAllocation;
  }
  return allocationDetails(option.allocation)?.label ?? savedAllocation;
}
