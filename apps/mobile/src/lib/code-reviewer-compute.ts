/* eslint-disable max-lines -- one cohesive owner for review compute eligibility, labels, and saved-choice state */
import { type SandboxAllocation } from '@kilocode/app-shared/cloud-agent';
import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';

import { i18n } from '@/i18n';

type RouterOutputs = inferRouterOutputs<MobileRouter>;
export type ReviewComputeCapabilities =
  RouterOutputs['organizations']['cloudAgentNext']['getSandboxSelectionOptions'];
type ReviewComputeOption = ReviewComputeCapabilities['options'][number];

export const KILO_HOSTED_REVIEW_COMPUTE_REASON =
  'Kilo-hosted container sizes are not available for code reviews.';

export const UNSUPPORTED_REVIEW_COMPUTE_PROVIDER_REASON =
  'This compute provider is not available for code reviews.';

type SandboxProviderId = 'cloudflare' | 'vercel' | 'cloudflare-containers' | 'aws-ec2';

type AllocationRequest = {
  provider: { id: SandboxProviderId; account: 'kilo' | 'byoc' };
  instanceType: string;
};

export type ReviewComputeChoice = {
  allocation: SandboxAllocation;
  label: string;
  /** Present when the offer exists but the owner cannot use it right now. */
  unavailableReason?: string;
};

const ALLOCATION_REQUESTS = {
  'isolated-standard': {
    provider: { id: 'cloudflare', account: 'kilo' },
    instanceType: 'isolated-standard',
  },
  'cloudflare-single': {
    provider: { id: 'cloudflare', account: 'kilo' },
    instanceType: 'single',
  },
  'cloudflare-shared': {
    provider: { id: 'cloudflare', account: 'kilo' },
    instanceType: 'shared',
  },
  'cloudflare-containers-standard-3': {
    provider: { id: 'cloudflare-containers', account: 'kilo' },
    instanceType: 'standard-3',
  },
  'cloudflare-containers-standard-4': {
    provider: { id: 'cloudflare-containers', account: 'kilo' },
    instanceType: 'standard-4',
  },
  'vercel-small': {
    provider: { id: 'vercel', account: 'byoc' },
    instanceType: 'small',
  },
  'vercel-large': {
    provider: { id: 'vercel', account: 'byoc' },
    instanceType: 'large',
  },
  'aws-ec2-4g': {
    provider: { id: 'aws-ec2', account: 'byoc' },
    instanceType: 'c7i.large',
  },
  'aws-ec2-8g': {
    provider: { id: 'aws-ec2', account: 'byoc' },
    instanceType: 'm7i.large',
  },
  'aws-ec2-8g-4vcpu': {
    provider: { id: 'aws-ec2', account: 'byoc' },
    instanceType: 'c7i.xlarge',
  },
  'aws-ec2-16g': {
    provider: { id: 'aws-ec2', account: 'byoc' },
    instanceType: 'm7i.xlarge',
  },
} satisfies Record<SandboxAllocation, AllocationRequest>;

const SELECTABLE_ALLOCATIONS = new Set<SandboxAllocation>([
  'cloudflare-containers-standard-3',
  'cloudflare-containers-standard-4',
  'aws-ec2-4g',
  'aws-ec2-8g',
  'aws-ec2-8g-4vcpu',
  'aws-ec2-16g',
]);

const PROVIDER_SCM_CLI_TOOLS = {
  'aws-ec2': true,
  cloudflare: true,
  vercel: true,
  'cloudflare-containers': true,
} satisfies Record<SandboxProviderId, boolean>;

const PROVIDER_LABELS = {
  cloudflare: 'Cloudflare',
  'cloudflare-containers': 'Cloudflare Containers',
  vercel: 'Vercel',
  'aws-ec2': 'AWS EC2',
} satisfies Record<SandboxProviderId, string>;

const AWS_EC2_CAPACITY = {
  'c7i.large': { vcpus: 2, memoryGib: 4 },
  'm7i.large': { vcpus: 2, memoryGib: 8 },
  'c7i.xlarge': { vcpus: 4, memoryGib: 8 },
  'm7i.xlarge': { vcpus: 4, memoryGib: 16 },
};

const CONTAINER_CAPACITY = {
  'standard-3': '2 vCPU · 8 GiB',
  'standard-4': '4 vCPU · 12 GiB',
};

const LEGACY_CLOUDFLARE_CAPACITY = {
  single: '2 vCPU · 6 GiB',
  shared: '4 vCPU · 12 GiB',
  'isolated-standard': '4 vCPU · 12 GiB',
};

const VERCEL_CAPACITY = {
  small: 'Small',
  large: 'Medium',
  default: 'Provider default',
};

function lookup<T extends Record<string, unknown>>(values: T, key: string): T[keyof T] | undefined {
  return Object.hasOwn(values, key) ? values[key as keyof T] : undefined;
}

function allocationKey(allocation: AllocationRequest): string {
  return `${allocation.provider.id}:${allocation.provider.account}:${allocation.instanceType}`;
}

const ALLOCATION_BY_KEY = new Map<string, SandboxAllocation>(
  (Object.keys(ALLOCATION_REQUESTS) as SandboxAllocation[]).map(allocation => [
    allocationKey(ALLOCATION_REQUESTS[allocation]),
    allocation,
  ])
);

function isSelectableSandboxAllocation(
  allocation: SandboxAllocation | undefined
): allocation is SandboxAllocation {
  return allocation !== undefined && SELECTABLE_ALLOCATIONS.has(allocation);
}

export function getSandboxAllocationProvider(allocation: SandboxAllocation): SandboxProviderId {
  return ALLOCATION_REQUESTS[allocation].provider.id;
}

export function getReviewComputeAllocation(
  request: ReviewComputeOption['allocation']
): SandboxAllocation | undefined {
  return ALLOCATION_BY_KEY.get(allocationKey(request));
}

/**
 * The one owner of review allocation eligibility: the allocation must be
 * selectable, must not be a Kilo-hosted containers size, and its provider must
 * ship the SCM command-line tools reviews publish with.
 */
export function isReviewComputeAllocation(allocation: SandboxAllocation | undefined): boolean {
  if (!isSelectableSandboxAllocation(allocation)) {
    return false;
  }
  const provider = getSandboxAllocationProvider(allocation);
  return provider !== 'cloudflare-containers' && PROVIDER_SCM_CLI_TOOLS[provider];
}

export function formatReviewComputeCapacity(allocation: AllocationRequest): string {
  const { provider, instanceType } = allocation;
  if (provider.id === 'aws-ec2') {
    const capacity = lookup(AWS_EC2_CAPACITY, instanceType);
    return capacity === undefined
      ? instanceType
      : `${capacity.vcpus} vCPU · ${capacity.memoryGib} GiB`;
  }
  if (provider.id === 'cloudflare-containers') {
    return lookup(CONTAINER_CAPACITY, instanceType) ?? instanceType;
  }
  if (provider.id === 'cloudflare') {
    return lookup(LEGACY_CLOUDFLARE_CAPACITY, instanceType) ?? instanceType;
  }
  return lookup(VERCEL_CAPACITY, instanceType) ?? instanceType;
}

/** The provider and capacity label shared by the picker and the notice. */
export function reviewComputeOptionLabel(option: ReviewComputeOption): string {
  return `${PROVIDER_LABELS[option.allocation.provider.id]} · ${formatReviewComputeCapacity(option.allocation)}`;
}

export function findReviewComputeOption(
  capabilities: ReviewComputeCapabilities,
  allocation: string
): ReviewComputeOption | undefined {
  return capabilities.options.find(
    candidate => getReviewComputeAllocation(candidate.allocation) === allocation
  );
}

/**
 * Why an option cannot be used for reviews. The offer's own reason wins; a
 * review-ineligible allocation otherwise reports the shared eligibility reason
 * instead of appearing offered.
 */
function reviewComputeOptionReason(option: ReviewComputeOption): string | undefined {
  const reportedReason = option.unavailableReason ?? option.repositoryUnavailableReason;
  if (reportedReason !== undefined) {
    return reportedReason;
  }
  const allocation = getReviewComputeAllocation(option.allocation);
  if (allocation === undefined || !isReviewComputeAllocation(allocation)) {
    if (
      allocation === undefined ||
      getSandboxAllocationProvider(allocation) !== 'cloudflare-containers'
    ) {
      return i18n.t('codeReviewer.compute.reasonUnsupportedProvider');
    }
    return i18n.t('codeReviewer.compute.reasonKiloHosted');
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
    const allocation = getReviewComputeAllocation(option.allocation);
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
  savedAllocation: string
): string | undefined {
  if (capabilities === undefined) {
    return undefined;
  }
  if (!capabilities.enabled) {
    return i18n.t('codeReviewer.compute.reasonNotEnabled');
  }
  const option = findReviewComputeOption(capabilities, savedAllocation);
  if (option === undefined) {
    return i18n.t('codeReviewer.compute.reasonNotOffered');
  }
  return reviewComputeOptionReason(option);
}

/**
 * Describes a saved allocation for the picker, including one that exists in
 * capabilities but is not review-eligible so its real reason stays visible.
 */
export function savedReviewComputeChoice(
  capabilities: ReviewComputeCapabilities | undefined,
  savedAllocation: SandboxAllocation,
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
 * The choices a compute picker paints for the current capabilities and saved
 * value. A saved allocation that is unavailable, ineligible, or no longer
 * offered stays visible as a disabled row with its reason.
 */
export function reviewComputeChoicesForSaved(
  capabilities: ReviewComputeCapabilities | undefined,
  savedAllocation: SandboxAllocation | null
): ReviewComputeChoice[] {
  const choices = reviewComputeChoices(capabilities);
  if (savedAllocation === null || choices.some(choice => choice.allocation === savedAllocation)) {
    return choices;
  }
  choices.push(
    savedReviewComputeChoice(
      capabilities,
      savedAllocation,
      savedReviewComputeReason(capabilities, savedAllocation)
    )
  );
  return choices;
}

/** The overview row's summary for the current saved compute choice. */
export function reviewComputeSummaryLabel(
  capabilities: ReviewComputeCapabilities | undefined,
  savedAllocation: SandboxAllocation | null
): string {
  if (savedAllocation === null) {
    return i18n.t('organization.auditLog.detail.dataCollection.followSetting');
  }
  const option =
    capabilities === undefined ? undefined : findReviewComputeOption(capabilities, savedAllocation);
  return option === undefined ? savedAllocation : reviewComputeOptionLabel(option);
}

/**
 * Whether the overview settings list offers the organization-only Compute row.
 * Personal scopes never show it; an organization keeps it visible whenever a
 * saved allocation exists to inspect/clear, otherwise only when at least one
 * review-ready offer is available and the offers read did not fail.
 */
export function shouldShowReviewCompute({
  isPersonalScope,
  capabilities,
  savedAllocation,
  offersUnavailable = false,
}: {
  isPersonalScope: boolean;
  capabilities: ReviewComputeCapabilities | undefined;
  savedAllocation: SandboxAllocation | null;
  offersUnavailable?: boolean;
}): boolean {
  if (isPersonalScope) {
    return false;
  }
  if (savedAllocation !== null) {
    return true;
  }
  if (offersUnavailable) {
    return false;
  }
  return reviewComputeChoices(capabilities).some(choice => choice.unavailableReason === undefined);
}
