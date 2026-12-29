import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';

import { i18n } from '@/i18n';

type RouterOutputs = inferRouterOutputs<MobileRouter>;
type ReviewComputeCapabilities =
  RouterOutputs['organizations']['cloudAgentNext']['getSandboxSelectionOptions'];
type ReviewComputeOption = ReviewComputeCapabilities['options'][number];

export type ReviewComputeAllocation = NonNullable<
  RouterOutputs['organizations']['reviewAgent']['getReviewConfig']['sandboxAllocation']
>;

const ALLOCATION_BY_REQUEST = {
  'aws-ec2:byoc:c7i.large': 'aws-ec2-4g',
  'aws-ec2:byoc:m7i.large': 'aws-ec2-8g',
  'aws-ec2:byoc:c7i.xlarge': 'aws-ec2-8g-4vcpu',
  'aws-ec2:byoc:m7i.xlarge': 'aws-ec2-16g',
  'cloudflare-containers:kilo:standard-3': 'cloudflare-containers-standard-3',
  'cloudflare-containers:kilo:standard-4': 'cloudflare-containers-standard-4',
} as const satisfies Record<string, ReviewComputeAllocation>;

type SelectableReviewComputeAllocation =
  (typeof ALLOCATION_BY_REQUEST)[keyof typeof ALLOCATION_BY_REQUEST];
type ReviewComputeProvider = 'aws-ec2' | 'cloudflare-containers';

const REVIEW_COMPUTE_PROVIDER_BY_ALLOCATION = {
  'aws-ec2-4g': 'aws-ec2',
  'aws-ec2-8g': 'aws-ec2',
  'aws-ec2-8g-4vcpu': 'aws-ec2',
  'aws-ec2-16g': 'aws-ec2',
  'cloudflare-containers-standard-3': 'cloudflare-containers',
  'cloudflare-containers-standard-4': 'cloudflare-containers',
} satisfies Record<SelectableReviewComputeAllocation, ReviewComputeProvider>;

const PROVIDER_SUPPORTS_SCM_CLI_TOOLS = {
  'aws-ec2': true,
  'cloudflare-containers': true,
} satisfies Record<ReviewComputeProvider, boolean>;

const PROVIDER_LABELS = {
  cloudflare: 'Cloudflare',
  'cloudflare-containers': 'Cloudflare Containers',
  vercel: 'Vercel',
  'aws-ec2': 'AWS EC2',
} satisfies Record<string, string>;

const AWS_ALLOCATION_CAPACITY = {
  'c7i.large': '2 vCPU · 4 GiB',
  'm7i.large': '2 vCPU · 8 GiB',
  'c7i.xlarge': '4 vCPU · 8 GiB',
  'm7i.xlarge': '4 vCPU · 16 GiB',
} satisfies Record<string, string>;

const CONTAINERS_ALLOCATION_CAPACITY = {
  'standard-3': '2 vCPU / 8 GiB',
  'standard-4': '4 vCPU / 12 GiB',
} satisfies Record<string, string>;

export type ReviewComputeChoice = {
  allocation: ReviewComputeAllocation;
  label: string;
  /** Present when the offer exists but the owner cannot use it right now. */
  unavailableReason?: string;
};

function getAllocationKey(option: ReviewComputeOption): ReviewComputeAllocation | undefined {
  const { allocation } = option;
  const key = `${allocation.provider.id}:${allocation.provider.account}:${allocation.instanceType}`;
  return Object.hasOwn(ALLOCATION_BY_REQUEST, key)
    ? ALLOCATION_BY_REQUEST[key as keyof typeof ALLOCATION_BY_REQUEST]
    : undefined;
}

function lookupOwn(table: Record<string, string>, key: string): string | undefined {
  return Object.hasOwn(table, key) ? table[key] : undefined;
}

function getAllocationProvider(allocation: string): ReviewComputeProvider | undefined {
  return Object.hasOwn(REVIEW_COMPUTE_PROVIDER_BY_ALLOCATION, allocation)
    ? REVIEW_COMPUTE_PROVIDER_BY_ALLOCATION[allocation as SelectableReviewComputeAllocation]
    : undefined;
}

function formatProviderName(providerId: string): string {
  return lookupOwn(PROVIDER_LABELS, providerId) ?? providerId;
}

function formatAllocationCapacity(allocation: ReviewComputeOption['allocation']): string {
  const capacity =
    allocation.provider.id === 'aws-ec2'
      ? lookupOwn(AWS_ALLOCATION_CAPACITY, allocation.instanceType)
      : lookupOwn(CONTAINERS_ALLOCATION_CAPACITY, allocation.instanceType);
  return capacity ?? allocation.instanceType;
}

/**
 * The one owner of review allocation eligibility: the allocation must be
 * selectable, must not be a Kilo-hosted containers size, and its provider must
 * ship the SCM command-line tools reviews publish with.
 */
export function isReviewComputeAllocation(
  allocation: string | undefined
): allocation is SelectableReviewComputeAllocation {
  if (allocation === undefined) {
    return false;
  }
  const provider = getAllocationProvider(allocation);
  if (provider === undefined) {
    return false;
  }
  return provider !== 'cloudflare-containers' && PROVIDER_SUPPORTS_SCM_CLI_TOOLS[provider];
}

/** The provider and capacity label shared by the picker and the notice. */
export function reviewComputeOptionLabel(option: ReviewComputeOption): string {
  return `${formatProviderName(option.allocation.provider.id)} · ${formatAllocationCapacity(option.allocation)}`;
}

export function findReviewComputeOption(
  capabilities: ReviewComputeCapabilities,
  allocation: string
): ReviewComputeOption | undefined {
  return capabilities.options.find(candidate => getAllocationKey(candidate) === allocation);
}

/**
 * Why an option cannot be used for reviews. The offer's own reason wins; a
 * review-ineligible allocation otherwise reports the shared eligibility reason
 * instead of appearing offered.
 */
export function reviewComputeOptionReason(option: ReviewComputeOption): string | undefined {
  const allocation = getAllocationKey(option);
  const reportedReason = option.unavailableReason ?? option.repositoryUnavailableReason;
  if (reportedReason !== undefined) {
    return reportedReason;
  }
  if (allocation === undefined || !isReviewComputeAllocation(allocation)) {
    if (allocation === undefined || getAllocationProvider(allocation) !== 'cloudflare-containers') {
      return i18n.t('codeReviewer.compute.reasons.unsupportedProvider');
    }
    return i18n.t('codeReviewer.compute.reasons.kiloHosted');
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
  capabilities: ReviewComputeCapabilities | undefined
): ReviewComputeChoice[] {
  if (!capabilities?.enabled) {
    return [];
  }
  return capabilities.options.flatMap(option => {
    const allocation = getAllocationKey(option);
    if (allocation === undefined || !isReviewComputeAllocation(allocation)) {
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
  savedAllocation: ReviewComputeAllocation
): string | undefined {
  if (capabilities === undefined) {
    return undefined;
  }
  if (!capabilities.enabled) {
    return i18n.t('codeReviewer.compute.reasons.notEnabled');
  }
  const option = findReviewComputeOption(capabilities, savedAllocation);
  if (option === undefined) {
    return i18n.t('codeReviewer.compute.reasons.noLongerOffered');
  }
  return reviewComputeOptionReason(option);
}

/**
 * Describes a saved allocation for the picker, including one that exists in
 * capabilities but is not review-eligible so its real reason stays visible.
 */
export function savedReviewComputeChoice(
  capabilities: ReviewComputeCapabilities | undefined,
  savedAllocation: ReviewComputeAllocation,
  reason: string | undefined
): ReviewComputeChoice {
  const option =
    capabilities === undefined ? undefined : findReviewComputeOption(capabilities, savedAllocation);
  return {
    allocation: savedAllocation,
    label: option === undefined ? savedAllocation : reviewComputeOptionLabel(option),
    ...(reason === undefined ? {} : { unavailableReason: reason }),
  };
}

/**
 * The picker's full list, including a saved allocation that is no longer
 * offered or is not review-eligible so it can be seen and cleared.
 */
export function reviewComputeChoicesWithSaved(
  capabilities: ReviewComputeCapabilities | undefined,
  savedAllocation: ReviewComputeAllocation | null
): ReviewComputeChoice[] {
  const choices = reviewComputeChoices(capabilities);
  if (savedAllocation === null || choices.some(choice => choice.allocation === savedAllocation)) {
    return choices;
  }
  return [
    ...choices,
    savedReviewComputeChoice(
      capabilities,
      savedAllocation,
      savedReviewComputeReason(capabilities, savedAllocation)
    ),
  ];
}

/** Whether the compute entry has anything to offer or clear for this organization. */
export function shouldShowReviewComputeRow(
  choices: readonly ReviewComputeChoice[],
  savedAllocation: ReviewComputeAllocation | null
): boolean {
  return choices.length > 0 || savedAllocation !== null;
}

/** The compute overview row's current allocation line. */
export function reviewComputeOverviewSubtitle(
  choices: readonly ReviewComputeChoice[],
  savedAllocation: ReviewComputeAllocation | null
): string {
  if (savedAllocation === null) {
    return i18n.t('codeReviewer.compute.defaultLabel');
  }
  return choices.find(choice => choice.allocation === savedAllocation)?.label ?? savedAllocation;
}
