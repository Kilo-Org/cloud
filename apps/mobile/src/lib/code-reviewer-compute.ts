import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';

type RouterOutputs = inferRouterOutputs<MobileRouter>;

export type ReviewComputeCapabilities =
  RouterOutputs['organizations']['cloudAgentNext']['getSandboxSelectionOptions'];
export type ReviewComputeAllocation = NonNullable<
  RouterOutputs['organizations']['reviewAgent']['getReviewConfig']['sandboxAllocation']
>;

type ReviewComputeOption = ReviewComputeCapabilities['options'][number];
type SandboxAllocationRequest = ReviewComputeOption['allocation'];

const REVIEW_COMPUTE_ALLOCATIONS = [
  'aws-ec2-4g',
  'aws-ec2-8g',
  'aws-ec2-8g-4vcpu',
  'aws-ec2-16g',
] as const satisfies readonly ReviewComputeAllocation[];

type ReviewEligibleAllocation = (typeof REVIEW_COMPUTE_ALLOCATIONS)[number];

const ALLOCATION_BY_REQUEST = {
  'aws-ec2:byoc:c7i.large': 'aws-ec2-4g',
  'aws-ec2:byoc:m7i.large': 'aws-ec2-8g',
  'aws-ec2:byoc:c7i.xlarge': 'aws-ec2-8g-4vcpu',
  'aws-ec2:byoc:m7i.xlarge': 'aws-ec2-16g',
  'cloudflare-containers:kilo:standard-3': 'cloudflare-containers-standard-3',
  'cloudflare-containers:kilo:standard-4': 'cloudflare-containers-standard-4',
} satisfies Record<string, ReviewComputeAllocation>;

const PROVIDER_LABELS = {
  'aws-ec2': 'AWS EC2',
  'cloudflare-containers': 'Cloudflare Containers',
  cloudflare: 'Cloudflare',
  vercel: 'Vercel',
} satisfies Record<string, string>;

const CAPACITY_LABELS = {
  'aws-ec2:c7i.large': '2 vCPU · 4 GiB',
  'aws-ec2:m7i.large': '2 vCPU · 8 GiB',
  'aws-ec2:c7i.xlarge': '4 vCPU · 8 GiB',
  'aws-ec2:m7i.xlarge': '4 vCPU · 16 GiB',
  'cloudflare-containers:standard-3': '2 vCPU / 8 GiB',
  'cloudflare-containers:standard-4': '4 vCPU / 12 GiB',
} satisfies Record<string, string>;

export type ReviewComputeUnavailableReason =
  | { kind: 'selection-disabled' }
  | { kind: 'not-offered' }
  | { kind: 'kilo-hosted' }
  | { kind: 'unsupported-provider' }
  | { kind: 'reported'; message: string };

export type ReviewComputeChoice = {
  allocation: ReviewComputeAllocation;
  label: string;
  /** Present when the allocation cannot be selected right now. */
  unavailableReason?: ReviewComputeUnavailableReason;
};

function requestKey(request: SandboxAllocationRequest): string {
  return `${request.provider.id}:${request.provider.account}:${request.instanceType}`;
}

function optionAllocation(option: ReviewComputeOption): ReviewComputeAllocation | undefined {
  const key = requestKey(option.allocation);
  return Object.hasOwn(ALLOCATION_BY_REQUEST, key)
    ? ALLOCATION_BY_REQUEST[key as keyof typeof ALLOCATION_BY_REQUEST]
    : undefined;
}

function isReviewEligibleAllocation(
  allocation: string | undefined
): allocation is ReviewEligibleAllocation {
  return (
    allocation !== undefined &&
    REVIEW_COMPUTE_ALLOCATIONS.some(candidate => candidate === allocation)
  );
}

function providerLabel(request: SandboxAllocationRequest): string {
  const key = request.provider.id;
  return Object.hasOwn(PROVIDER_LABELS, key)
    ? PROVIDER_LABELS[key as keyof typeof PROVIDER_LABELS]
    : key;
}

function capacityLabel(request: SandboxAllocationRequest): string {
  const key = `${request.provider.id}:${request.instanceType}`;
  return Object.hasOwn(CAPACITY_LABELS, key)
    ? CAPACITY_LABELS[key as keyof typeof CAPACITY_LABELS]
    : request.instanceType;
}

function reviewComputeOptionLabel(option: ReviewComputeOption): string {
  return `${providerLabel(option.allocation)} · ${capacityLabel(option.allocation)}`;
}

function reviewComputeOptionReason(
  option: ReviewComputeOption
): ReviewComputeUnavailableReason | undefined {
  const reported = option.unavailableReason ?? option.repositoryUnavailableReason;
  if (reported !== undefined) {
    return { kind: 'reported', message: reported };
  }
  const allocation = optionAllocation(option);
  if (isReviewEligibleAllocation(allocation)) {
    return undefined;
  }
  return option.allocation.provider.id === 'cloudflare-containers'
    ? { kind: 'kilo-hosted' }
    : { kind: 'unsupported-provider' };
}

function findReviewComputeOption(
  capabilities: ReviewComputeCapabilities,
  allocation: string
): ReviewComputeOption | undefined {
  return capabilities.options.find(option => optionAllocation(option) === allocation);
}

function savedReviewComputeReason(
  capabilities: ReviewComputeCapabilities,
  savedAllocation: ReviewComputeAllocation
): ReviewComputeUnavailableReason | undefined {
  if (!capabilities.enabled) {
    return { kind: 'selection-disabled' };
  }
  const option = findReviewComputeOption(capabilities, savedAllocation);
  if (option === undefined) {
    return { kind: 'not-offered' };
  }
  return reviewComputeOptionReason(option);
}

function savedReviewComputeChoice(
  capabilities: ReviewComputeCapabilities,
  savedAllocation: ReviewComputeAllocation,
  reason: ReviewComputeUnavailableReason | undefined
): ReviewComputeChoice {
  const option = findReviewComputeOption(capabilities, savedAllocation);
  return {
    allocation: savedAllocation,
    label: option === undefined ? savedAllocation : reviewComputeOptionLabel(option),
    ...(reason === undefined ? {} : { unavailableReason: reason }),
  };
}

/**
 * The allocations an organization can pick for code reviews: the customer's
 * own compute (BYOC) offered by Cloud Agent sandbox selection and runnable by a
 * provider that ships the code-review publishing tools. Kilo-hosted container
 * sizes are not review choices; "Kilo default" covers the dedicated review
 * container. Unavailable offers stay in the list so their reason shows.
 */
function reviewComputeChoices(
  capabilities: ReviewComputeCapabilities | undefined
): ReviewComputeChoice[] {
  if (!capabilities?.enabled) {
    return [];
  }
  const choices: ReviewComputeChoice[] = [];
  for (const option of capabilities.options) {
    const allocation = optionAllocation(option);
    if (isReviewEligibleAllocation(allocation)) {
      const unavailableReason = reviewComputeOptionReason(option);
      choices.push({
        allocation,
        label: reviewComputeOptionLabel(option),
        ...(unavailableReason === undefined ? {} : { unavailableReason }),
      });
    }
  }
  return choices;
}

/**
 * Builds the selectable Compute choices, keeping a saved allocation that is no
 * longer offered so an admin can still see it and clear it back to Kilo
 * default.
 */
export function buildReviewComputeChoices(
  capabilities: ReviewComputeCapabilities | undefined,
  savedAllocation: ReviewComputeAllocation | null
): ReviewComputeChoice[] {
  const choices = reviewComputeChoices(capabilities);
  if (capabilities === undefined || savedAllocation === null) {
    return choices;
  }
  if (!choices.some(choice => choice.allocation === savedAllocation)) {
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

function hasOfferedReviewCompute(capabilities: ReviewComputeCapabilities | undefined): boolean {
  return reviewComputeChoices(capabilities).some(choice => choice.unavailableReason === undefined);
}

function hasReviewComputeSetting(
  capabilities: ReviewComputeCapabilities | undefined,
  savedAllocation: ReviewComputeAllocation | null
): boolean {
  return savedAllocation !== null || hasOfferedReviewCompute(capabilities);
}

function selectedReviewComputeLabel(
  capabilities: ReviewComputeCapabilities | undefined,
  savedAllocation: ReviewComputeAllocation | null
): string | undefined {
  if (savedAllocation === null) {
    return undefined;
  }
  const choice = buildReviewComputeChoices(capabilities, savedAllocation).find(
    candidate => candidate.allocation === savedAllocation
  );
  return choice?.label ?? savedAllocation;
}

/** The overview row subtitle, or undefined when the Compute row should stay hidden. */
export function reviewComputeOverviewSubtitle(
  capabilities: ReviewComputeCapabilities | undefined,
  savedAllocation: ReviewComputeAllocation | null,
  defaultLabel: string
): string | undefined {
  if (!hasReviewComputeSetting(capabilities, savedAllocation)) {
    return undefined;
  }
  return selectedReviewComputeLabel(capabilities, savedAllocation) ?? defaultLabel;
}
