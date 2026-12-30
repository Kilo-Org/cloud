import { type SandboxAllocation } from '@kilocode/app-shared/cloud-agent';
import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';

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

const REVIEW_COMPUTE_ALLOCATIONS = [
  'aws-ec2-4g',
  'aws-ec2-8g',
  'aws-ec2-8g-4vcpu',
  'aws-ec2-16g',
] as const satisfies readonly SandboxAllocation[];

type ReviewComputeAllocation = (typeof REVIEW_COMPUTE_ALLOCATIONS)[number];

const ALLOCATION_BY_REQUEST_KEY = {
  'aws-ec2:byoc:c7i.large': 'aws-ec2-4g',
  'aws-ec2:byoc:m7i.large': 'aws-ec2-8g',
  'aws-ec2:byoc:c7i.xlarge': 'aws-ec2-8g-4vcpu',
  'aws-ec2:byoc:m7i.xlarge': 'aws-ec2-16g',
  'cloudflare-containers:kilo:standard-3': 'cloudflare-containers-standard-3',
  'cloudflare-containers:kilo:standard-4': 'cloudflare-containers-standard-4',
  'cloudflare:kilo:shared': 'cloudflare-shared',
  'cloudflare:kilo:single': 'cloudflare-single',
  'cloudflare:kilo:isolated-standard': 'isolated-standard',
  'vercel:byoc:small': 'vercel-small',
  'vercel:byoc:large': 'vercel-large',
} as const satisfies Record<string, SandboxAllocation>;

const PROVIDER_LABELS = {
  'aws-ec2': 'AWS EC2',
  'cloudflare-containers': 'Cloudflare Containers',
  cloudflare: 'Cloudflare',
  vercel: 'Vercel',
} as const satisfies Record<string, string>;

const CAPACITY_LABELS = {
  'aws-ec2-4g': '2 vCPU · 4 GiB',
  'aws-ec2-8g': '2 vCPU · 8 GiB',
  'aws-ec2-8g-4vcpu': '4 vCPU · 8 GiB',
  'aws-ec2-16g': '4 vCPU · 16 GiB',
  'cloudflare-containers-standard-3': '2 vCPU / 8 GiB',
  'cloudflare-containers-standard-4': '4 vCPU / 12 GiB',
  'cloudflare-single': 'Small',
  'cloudflare-shared': 'Large · Shared',
  'isolated-standard': 'Large',
  'vercel-small': 'Small',
  'vercel-large': 'Medium',
} as const satisfies Record<SandboxAllocation, string>;

const ALLOCATION_PROVIDER_KEYS = {
  'aws-ec2-4g': 'aws-ec2',
  'aws-ec2-8g': 'aws-ec2',
  'aws-ec2-8g-4vcpu': 'aws-ec2',
  'aws-ec2-16g': 'aws-ec2',
  'cloudflare-containers-standard-3': 'cloudflare-containers',
  'cloudflare-containers-standard-4': 'cloudflare-containers',
  'cloudflare-single': 'cloudflare',
  'cloudflare-shared': 'cloudflare',
  'isolated-standard': 'cloudflare',
  'vercel-small': 'vercel',
  'vercel-large': 'vercel',
} as const satisfies Record<SandboxAllocation, keyof typeof PROVIDER_LABELS>;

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

function optionAllocationKey(option: ReviewComputeOptionReasonInput): string {
  const { provider, instanceType } = option.allocation;
  return `${provider.id}:${provider.account}:${instanceType}`;
}

function allocationForOption(
  option: ReviewComputeOptionReasonInput
): SandboxAllocation | undefined {
  const key = optionAllocationKey(option);
  return Object.hasOwn(ALLOCATION_BY_REQUEST_KEY, key)
    ? ALLOCATION_BY_REQUEST_KEY[key as keyof typeof ALLOCATION_BY_REQUEST_KEY]
    : undefined;
}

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
    (REVIEW_COMPUTE_ALLOCATIONS as readonly string[]).includes(allocation)
  );
}

/** The provider and capacity label for a known allocation, without an offer. */
function reviewComputeAllocationLabel(allocation: SandboxAllocation): string {
  return `${PROVIDER_LABELS[ALLOCATION_PROVIDER_KEYS[allocation]]} · ${CAPACITY_LABELS[allocation]}`;
}

/** The provider and capacity label shared by the picker and the saved choice. */
export function reviewComputeOptionLabel(option: ReviewComputeOption): string {
  const allocation = allocationForOption(option);
  if (allocation !== undefined) {
    return reviewComputeAllocationLabel(allocation);
  }
  const providerId = option.allocation.provider.id;
  const provider = Object.hasOwn(PROVIDER_LABELS, providerId)
    ? PROVIDER_LABELS[providerId as keyof typeof PROVIDER_LABELS]
    : providerId;
  return `${provider} · ${option.allocation.instanceType}`;
}

function findReviewComputeOption(
  capabilities: ReviewComputeCapabilities,
  allocation: SandboxAllocation
): ReviewComputeOption | undefined {
  return capabilities.options.find(candidate => allocationForOption(candidate) === allocation);
}

/**
 * Why an offer cannot be used for reviews. Review-ineligible allocations report
 * the shared eligibility reason instead of appearing offered, even when the
 * server reports a reason; review-eligible offers otherwise report the server's
 * reason.
 */
export function reviewComputeOptionReason(
  option: ReviewComputeOptionReasonInput
): ReviewComputeUnavailableReason | undefined {
  const allocation = allocationForOption(option);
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
    const allocation = allocationForOption(option);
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
