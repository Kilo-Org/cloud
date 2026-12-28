import { type SandboxAllocation } from '@kilocode/app-shared/cloud-agent';
import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';

type RouterOutputs = inferRouterOutputs<MobileRouter>;

export type ReviewComputeCapabilities =
  RouterOutputs['organizations']['cloudAgentNext']['getSandboxSelectionOptions'];

type ReviewComputeOption = ReviewComputeCapabilities['options'][number];

type SandboxAllocationRequestLike = {
  readonly provider: { readonly id: string; readonly account: string };
  readonly instanceType: string;
};

export type ReviewComputeReason =
  | { kind: 'server'; message: string }
  | {
      kind: 'local';
      key:
        | 'codeReviewer.compute.reasons.hosted'
        | 'codeReviewer.compute.reasons.unsupportedProvider'
        | 'codeReviewer.compute.reasons.disabled'
        | 'codeReviewer.compute.reasons.notOffered';
    };

export type ReviewComputeChoice = {
  allocation: SandboxAllocation;
  label: string;
  /** Present when the offer exists but the owner cannot use it right now. */
  unavailableReason?: ReviewComputeReason;
};

export type ReviewComputePickerState = 'loading' | 'error' | 'empty' | 'happy' | 'unavailable';

const HOSTED_REASON: ReviewComputeReason = {
  kind: 'local',
  key: 'codeReviewer.compute.reasons.hosted',
};
const UNSUPPORTED_PROVIDER_REASON: ReviewComputeReason = {
  kind: 'local',
  key: 'codeReviewer.compute.reasons.unsupportedProvider',
};
const DISABLED_REASON: ReviewComputeReason = {
  kind: 'local',
  key: 'codeReviewer.compute.reasons.disabled',
};
const NOT_OFFERED_REASON: ReviewComputeReason = {
  kind: 'local',
  key: 'codeReviewer.compute.reasons.notOffered',
};

const ALLOCATION_BY_REQUEST_KEY = new Map<string, SandboxAllocation>([
  ['aws-ec2:byoc:c7i.large', 'aws-ec2-4g'],
  ['aws-ec2:byoc:m7i.large', 'aws-ec2-8g'],
  ['aws-ec2:byoc:c7i.xlarge', 'aws-ec2-8g-4vcpu'],
  ['aws-ec2:byoc:m7i.xlarge', 'aws-ec2-16g'],
  ['cloudflare-containers:kilo:standard-3', 'cloudflare-containers-standard-3'],
  ['cloudflare-containers:kilo:standard-4', 'cloudflare-containers-standard-4'],
  ['cloudflare:kilo:single', 'cloudflare-single'],
  ['cloudflare:kilo:shared', 'cloudflare-shared'],
  ['cloudflare:kilo:isolated-standard', 'isolated-standard'],
  ['vercel:byoc:small', 'vercel-small'],
  ['vercel:byoc:large', 'vercel-large'],
]);

const REVIEW_COMPUTE_ALLOCATIONS: ReadonlySet<SandboxAllocation> = new Set<SandboxAllocation>([
  'aws-ec2-4g',
  'aws-ec2-8g',
  'aws-ec2-8g-4vcpu',
  'aws-ec2-16g',
]);

const PROVIDER_LABELS = new Map<string, string>([
  ['aws-ec2', 'AWS EC2'],
  ['cloudflare-containers', 'Cloudflare Containers'],
  ['cloudflare', 'Cloudflare'],
  ['vercel', 'Vercel'],
]);

const CAPACITY_LABELS = new Map<string, string>([
  ['aws-ec2:c7i.large', '2 vCPU · 4 GiB'],
  ['aws-ec2:m7i.large', '2 vCPU · 8 GiB'],
  ['aws-ec2:c7i.xlarge', '4 vCPU · 8 GiB'],
  ['aws-ec2:m7i.xlarge', '4 vCPU · 16 GiB'],
  ['cloudflare-containers:standard-3', '2 vCPU / 8 GiB'],
  ['cloudflare-containers:standard-4', '4 vCPU / 12 GiB'],
  ['cloudflare:single', '2 vCPU / 6 GiB'],
  ['cloudflare:shared', '4 vCPU / 12 GiB'],
  ['cloudflare:isolated-standard', '4 vCPU / 12 GiB'],
  ['vercel:small', 'Small'],
  ['vercel:large', 'Medium'],
  ['vercel:default', 'Provider default'],
]);

function allocationRequestKey(allocation: SandboxAllocationRequestLike): string {
  return `${allocation.provider.id}:${allocation.provider.account}:${allocation.instanceType}`;
}

function allocationKeyOf(option: ReviewComputeOption): SandboxAllocation | undefined {
  return ALLOCATION_BY_REQUEST_KEY.get(allocationRequestKey(option.allocation));
}

function isReviewComputeAllocation(
  allocation: SandboxAllocation | undefined
): allocation is SandboxAllocation {
  return allocation !== undefined && REVIEW_COMPUTE_ALLOCATIONS.has(allocation);
}

function reviewComputeOptionLabel(option: ReviewComputeOption): string {
  const { provider, instanceType } = option.allocation;
  const providerLabel = PROVIDER_LABELS.get(provider.id) ?? provider.id;
  const capacity = CAPACITY_LABELS.get(`${provider.id}:${instanceType}`) ?? instanceType;
  return `${providerLabel} · ${capacity}`;
}

function reviewComputeOptionReason(option: ReviewComputeOption): ReviewComputeReason | undefined {
  const reported = option.unavailableReason ?? option.repositoryUnavailableReason;
  if (reported !== undefined) {
    return { kind: 'server', message: reported };
  }
  if (isReviewComputeAllocation(allocationKeyOf(option))) {
    return undefined;
  }
  const providerId = option.allocation.provider.id;
  if (providerId === 'cloudflare-containers') {
    return HOSTED_REASON;
  }
  return UNSUPPORTED_PROVIDER_REASON;
}

function findReviewComputeOption(
  capabilities: ReviewComputeCapabilities,
  allocation: SandboxAllocation
): ReviewComputeOption | undefined {
  return capabilities.options.find(candidate => allocationKeyOf(candidate) === allocation);
}

/**
 * The allocations an organization can pick for code reviews: the customer's
 * own compute (BYOC) offered by Cloud Agent sandbox selection and runnable by a
 * provider that ships the code-review publishing tools. Kilo-hosted container
 * sizes are not review choices; Kilo default covers the dedicated review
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
    const allocation = allocationKeyOf(option);
    if (isReviewComputeAllocation(allocation)) {
      const unavailableReason = reviewComputeOptionReason(option);
      const choice: ReviewComputeChoice = {
        allocation,
        label: reviewComputeOptionLabel(option),
      };
      if (unavailableReason !== undefined) {
        choice.unavailableReason = unavailableReason;
      }
      choices.push(choice);
    }
  }
  return choices;
}

/** Why a saved value is not a usable offer, when it is not. */
export function savedReviewComputeReason(
  capabilities: ReviewComputeCapabilities | undefined,
  savedAllocation: SandboxAllocation
): ReviewComputeReason | undefined {
  if (capabilities === undefined) {
    return undefined;
  }
  if (!capabilities.enabled) {
    return DISABLED_REASON;
  }
  const option = findReviewComputeOption(capabilities, savedAllocation);
  if (option === undefined) {
    return NOT_OFFERED_REASON;
  }
  return reviewComputeOptionReason(option);
}

/** The display label for a saved allocation, falling back to its raw key. */
export function savedReviewComputeLabel(
  capabilities: ReviewComputeCapabilities | undefined,
  savedAllocation: SandboxAllocation | null
): string | null {
  if (savedAllocation === null) {
    return null;
  }
  const option =
    capabilities === undefined ? undefined : findReviewComputeOption(capabilities, savedAllocation);
  return option === undefined ? savedAllocation : reviewComputeOptionLabel(option);
}

/**
 * The picker's choices: the review-capable offers plus a saved allocation that
 * is no longer among them, so an admin can still see and clear it.
 */
export function reviewComputePickerChoices(
  capabilities: ReviewComputeCapabilities | undefined,
  savedAllocation: SandboxAllocation | null
): ReviewComputeChoice[] {
  const choices = reviewComputeChoices(capabilities);
  if (savedAllocation === null || choices.some(choice => choice.allocation === savedAllocation)) {
    return choices;
  }
  const choice: ReviewComputeChoice = {
    allocation: savedAllocation,
    label: savedReviewComputeLabel(capabilities, savedAllocation) ?? savedAllocation,
  };
  const reason = savedReviewComputeReason(capabilities, savedAllocation);
  if (reason !== undefined) {
    choice.unavailableReason = reason;
  }
  choices.push(choice);
  return choices;
}

/**
 * Whether the organization overview shows the Compute row: an offered BYOC
 * allocation is selectable, or a saved allocation exists to clear.
 */
export function shouldShowReviewComputeRow(
  capabilities: ReviewComputeCapabilities | undefined,
  savedAllocation: SandboxAllocation | null
): boolean {
  if (savedAllocation !== null) {
    return true;
  }
  return reviewComputeChoices(capabilities).some(choice => choice.unavailableReason === undefined);
}

export function reviewComputePickerState({
  capabilities,
  isLoading,
  isError,
  savedAllocation,
}: {
  capabilities: ReviewComputeCapabilities | undefined;
  isLoading: boolean;
  isError: boolean;
  savedAllocation: SandboxAllocation | null;
}): ReviewComputePickerState {
  if (isLoading) {
    return 'loading';
  }
  if (isError) {
    return 'error';
  }
  if (
    savedAllocation !== null &&
    savedReviewComputeReason(capabilities, savedAllocation) !== undefined
  ) {
    return 'unavailable';
  }
  if (reviewComputeChoices(capabilities).length === 0) {
    return 'empty';
  }
  return 'happy';
}
