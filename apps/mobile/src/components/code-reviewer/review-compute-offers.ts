import { i18n } from '@/i18n';
import { type ReviewSandboxAllocation } from '@/lib/code-reviewer-config';

type SandboxAllocationRequestLike = {
  provider: { id: string; account: string };
  instanceType: string;
};

type SandboxSelectionOptionLike = {
  allocation: SandboxAllocationRequestLike;
  unavailableReason?: string;
  repositoryUnavailableReason?: string;
};

type SandboxSelectionCapabilitiesLike = {
  enabled: boolean;
  options: readonly SandboxSelectionOptionLike[];
};

export type ReviewComputeChoice = {
  allocation: ReviewSandboxAllocation;
  label: string;
  /** Present when the offer exists but the owner cannot use it right now. */
  unavailableReason?: string;
};

const ALLOCATION_BY_REQUEST = {
  'aws-ec2:byoc:c7i.large': 'aws-ec2-4g',
  'aws-ec2:byoc:m7i.large': 'aws-ec2-8g',
  'aws-ec2:byoc:c7i.xlarge': 'aws-ec2-8g-4vcpu',
  'aws-ec2:byoc:m7i.xlarge': 'aws-ec2-16g',
  'cloudflare-containers:kilo:standard-3': 'cloudflare-containers-standard-3',
  'cloudflare-containers:kilo:standard-4': 'cloudflare-containers-standard-4',
  'vercel:byoc:small': 'vercel-small',
  'vercel:byoc:large': 'vercel-large',
} as const satisfies Record<string, ReviewSandboxAllocation>;

const PROVIDER_NAMES = {
  cloudflare: 'Cloudflare',
  'cloudflare-containers': 'Cloudflare Containers',
  vercel: 'Vercel',
  'aws-ec2': 'AWS EC2',
} as const satisfies Record<string, string>;

const AWS_CAPACITY = {
  'c7i.large': '2 vCPU / 4 GiB',
  'm7i.large': '2 vCPU / 8 GiB',
  'c7i.xlarge': '4 vCPU / 8 GiB',
  'm7i.xlarge': '4 vCPU / 16 GiB',
} as const satisfies Record<string, string>;

const CONTAINER_CAPACITY = {
  'standard-3': '2 vCPU / 8 GiB',
  'standard-4': '4 vCPU / 12 GiB',
} as const satisfies Record<string, string>;

const CLOUDFLARE_CAPACITY = {
  single: '2 vCPU / 6 GiB',
  shared: '4 vCPU / 12 GiB',
  'isolated-standard': '4 vCPU / 12 GiB',
} as const satisfies Record<string, string>;

const VERCEL_CAPACITY = {
  small: 'Small',
  large: 'Medium',
} as const satisfies Record<string, string>;

function lookup<T extends object>(table: T, key: string): T[keyof T] | undefined {
  return Object.hasOwn(table, key) ? table[key as keyof T] : undefined;
}

/** Allocations that can run code-review publishing tools (BYOC compute). */
const REVIEW_ELIGIBLE_ALLOCATIONS: ReadonlySet<string> = new Set([
  'aws-ec2-4g',
  'aws-ec2-8g',
  'aws-ec2-8g-4vcpu',
  'aws-ec2-16g',
]);

function requestKey(request: SandboxAllocationRequestLike): string {
  return `${request.provider.id}:${request.provider.account}:${request.instanceType}`;
}

function allocationForRequest(
  request: SandboxAllocationRequestLike
): ReviewSandboxAllocation | undefined {
  return lookup(ALLOCATION_BY_REQUEST, requestKey(request));
}

function capacityForRequest(request: SandboxAllocationRequestLike): string | undefined {
  if (request.provider.id === 'aws-ec2') {
    return lookup(AWS_CAPACITY, request.instanceType);
  }
  if (request.provider.id === 'cloudflare-containers') {
    return lookup(CONTAINER_CAPACITY, request.instanceType);
  }
  if (request.provider.id === 'cloudflare') {
    return lookup(CLOUDFLARE_CAPACITY, request.instanceType);
  }
  if (request.provider.id === 'vercel') {
    return lookup(VERCEL_CAPACITY, request.instanceType);
  }
  return undefined;
}

function formatOptionLabel(option: SandboxSelectionOptionLike): string {
  const providerName =
    lookup(PROVIDER_NAMES, option.allocation.provider.id) ?? option.allocation.provider.id;
  const capacity = capacityForRequest(option.allocation) ?? option.allocation.instanceType;
  return `${providerName} · ${capacity}`;
}

/**
 * Whether an allocation can run code reviews. Kilo-hosted container sizes are
 * excluded because "Kilo default" covers the dedicated review container; the
 * remaining selectable allocations are BYOC providers that ship the SCM tools
 * reviews publish with.
 */
function isReviewEligible(request: SandboxAllocationRequestLike): boolean {
  const allocation = allocationForRequest(request);
  return allocation !== undefined && REVIEW_ELIGIBLE_ALLOCATIONS.has(allocation);
}

/** Why an option cannot be used for reviews, if it cannot. */
function optionReason(option: SandboxSelectionOptionLike): string | undefined {
  const reportedReason = option.unavailableReason ?? option.repositoryUnavailableReason;
  if (reportedReason !== undefined) {
    return reportedReason;
  }
  if (isReviewEligible(option.allocation)) {
    return undefined;
  }
  if (option.allocation.provider.id === 'cloudflare-containers') {
    return i18n.t('codeReviewer.compute.kiloHostedReason');
  }
  return i18n.t('codeReviewer.compute.unsupportedProviderReason');
}

/**
 * The allocations an organization can pick for code reviews. Unavailable offers
 * stay in the list with their reason; Kilo-hosted container sizes are omitted,
 * and a disabled capability exposes no choices.
 */
export function reviewComputeChoices(
  capabilities: SandboxSelectionCapabilitiesLike | undefined
): ReviewComputeChoice[] {
  if (!capabilities?.enabled) {
    return [];
  }
  return capabilities.options.flatMap(option => {
    const allocation = allocationForRequest(option.allocation);
    if (allocation === undefined || !isReviewEligible(option.allocation)) {
      return [];
    }
    const unavailableReason = optionReason(option);
    return [
      {
        allocation,
        label: formatOptionLabel(option),
        ...(unavailableReason === undefined ? {} : { unavailableReason }),
      },
    ];
  });
}

function findOption(
  capabilities: SandboxSelectionCapabilitiesLike,
  allocation: ReviewSandboxAllocation
): SandboxSelectionOptionLike | undefined {
  return capabilities.options.find(
    option => allocationForRequest(option.allocation) === allocation
  );
}

/** Why a saved value is not a usable offer, when it is not. */
export function savedReviewComputeReason(
  capabilities: SandboxSelectionCapabilitiesLike | undefined,
  savedAllocation: ReviewSandboxAllocation
): string | undefined {
  if (capabilities === undefined) {
    return undefined;
  }
  if (!capabilities.enabled) {
    return i18n.t('codeReviewer.compute.disabledReason');
  }
  const option = findOption(capabilities, savedAllocation);
  if (option === undefined) {
    return i18n.t('codeReviewer.compute.noLongerOffered');
  }
  return optionReason(option);
}

/**
 * Describes a saved allocation for the picker, including one that is no longer
 * offered or no longer review-eligible, so its real reason stays visible and
 * the reader can clear it.
 */
export function savedReviewComputeChoice(
  capabilities: SandboxSelectionCapabilitiesLike | undefined,
  savedAllocation: ReviewSandboxAllocation,
  reason: string | undefined
): ReviewComputeChoice {
  const option = capabilities === undefined ? undefined : findOption(capabilities, savedAllocation);
  const allocation =
    option === undefined
      ? savedAllocation
      : (allocationForRequest(option.allocation) ?? savedAllocation);
  return {
    allocation,
    label: option === undefined ? savedAllocation : formatOptionLabel(option),
    ...(reason === undefined ? {} : { unavailableReason: reason }),
  };
}
