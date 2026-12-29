/* eslint-disable max-lines -- one pure module owns review compute eligibility, labels, notice kinds, rate planning, and formatting */
import { type SandboxAllocation } from '@kilocode/app-shared/cloud-agent';

import { formatPrefixedUsd } from '@/lib/format';

export const KILO_HOSTED_REVIEW_COMPUTE_REASON =
  'Kilo-hosted container sizes are not available for code reviews. Choose Kilo default or a BYOC allocation.';

export const UNSUPPORTED_REVIEW_COMPUTE_PROVIDER_REASON =
  'This compute provider is not available for code reviews. Choose Kilo default or a supported BYOC allocation.';

const SELECTION_DISABLED_REASON = 'Compute selection is not enabled for this organization';
const NO_LONGER_OFFERED_REASON = 'This compute allocation is no longer offered';

const REVIEW_COMPUTE_ALLOCATIONS = [
  'aws-ec2-4g',
  'aws-ec2-8g',
  'aws-ec2-8g-4vcpu',
  'aws-ec2-16g',
] as const;

type ReviewComputeAllocation = (typeof REVIEW_COMPUTE_ALLOCATIONS)[number];

const ALL_SANDBOX_ALLOCATIONS = [
  'isolated-standard',
  'cloudflare-single',
  'cloudflare-shared',
  'cloudflare-containers-standard-3',
  'cloudflare-containers-standard-4',
  'vercel-small',
  'vercel-large',
  'aws-ec2-4g',
  'aws-ec2-8g',
  'aws-ec2-8g-4vcpu',
  'aws-ec2-16g',
] as const satisfies readonly SandboxAllocation[];

type ReviewComputeAllocationRequest = {
  provider: { id: string; account: string };
  instanceType: string;
};

export type ReviewComputeOption = {
  allocation: ReviewComputeAllocationRequest;
  unavailableReason?: string;
  repositoryUnavailableReason?: string;
};

export type ReviewComputeCapabilities = {
  enabled: boolean;
  options: readonly ReviewComputeOption[];
};

export type ReviewComputeChoice = {
  allocation: SandboxAllocation;
  label: string;
  unavailableReason?: string;
};

export type ReviewComputeNoticeKind =
  | { kind: 'default' }
  | { kind: 'byoc'; label: string }
  | { kind: 'fallback'; reason?: string };

export type ReviewComputeRateData = {
  enabled: boolean;
  policy?: 'charged' | 'shadow' | 'exempt';
  admitted?: boolean;
  placement?: 'dedicated' | 'byoc';
  hourlyUsd?: number | null;
};

type ReviewComputeRatePlan = {
  defaultEnabled: boolean;
  allocationEnabled: boolean;
  active: 'default' | 'allocation' | undefined;
  allocation?: SandboxAllocation;
};

const ALLOCATION_KEY_BY_REQUEST = {
  'aws-ec2:byoc:c7i.large': 'aws-ec2-4g',
  'aws-ec2:byoc:m7i.large': 'aws-ec2-8g',
  'aws-ec2:byoc:c7i.xlarge': 'aws-ec2-8g-4vcpu',
  'aws-ec2:byoc:m7i.xlarge': 'aws-ec2-16g',
  'cloudflare-containers:kilo:standard-3': 'cloudflare-containers-standard-3',
  'cloudflare-containers:kilo:standard-4': 'cloudflare-containers-standard-4',
  'cloudflare:kilo:single': 'cloudflare-single',
  'cloudflare:kilo:shared': 'cloudflare-shared',
  'cloudflare:kilo:isolated-standard': 'isolated-standard',
  'vercel:byoc:small': 'vercel-small',
  'vercel:byoc:large': 'vercel-large',
} as const satisfies Record<string, SandboxAllocation>;

const ALLOCATION_BY_REQUEST = new Map<string, SandboxAllocation>(
  Object.entries(ALLOCATION_KEY_BY_REQUEST)
);

const PROVIDER_LABELS = {
  'aws-ec2': 'AWS EC2',
  'cloudflare-containers': 'Cloudflare Containers',
  cloudflare: 'Cloudflare',
  vercel: 'Vercel',
} as const satisfies Record<string, string>;

const PROVIDER_LABELS_BY_ID = new Map<string, string>(Object.entries(PROVIDER_LABELS));

const AWS_CAPACITY = {
  'c7i.large': '2 vCPU · 4 GiB',
  'm7i.large': '2 vCPU · 8 GiB',
  'c7i.xlarge': '4 vCPU · 8 GiB',
  'm7i.xlarge': '4 vCPU · 16 GiB',
} as const satisfies Record<string, string>;

const AWS_CAPACITY_BY_INSTANCE = new Map<string, string>(Object.entries(AWS_CAPACITY));

function allocationKeyOf(request: ReviewComputeAllocationRequest): SandboxAllocation | undefined {
  return ALLOCATION_BY_REQUEST.get(
    `${request.provider.id}:${request.provider.account}:${request.instanceType}`
  );
}

function isSandboxAllocation(value: string): value is SandboxAllocation {
  return (ALL_SANDBOX_ALLOCATIONS as readonly string[]).includes(value);
}

/**
 * The one owner of review allocation eligibility: BYOC AWS EC2 is the only
 * compute that can run code reviews. Kilo-hosted containers and retired
 * Cloudflare/Vercel allocations are never offered as review choices.
 */
export function isReviewComputeAllocation(
  allocation: string | undefined
): allocation is ReviewComputeAllocation {
  return (
    allocation !== undefined &&
    (REVIEW_COMPUTE_ALLOCATIONS as readonly string[]).includes(allocation)
  );
}

function capacityLabel(instanceType: string, providerId: string): string {
  if (providerId === 'aws-ec2') {
    return AWS_CAPACITY_BY_INSTANCE.get(instanceType) ?? instanceType;
  }
  if (providerId === 'cloudflare-containers') {
    if (instanceType === 'standard-3') {
      return '2 vCPU / 8 GiB';
    }
    if (instanceType === 'standard-4') {
      return '4 vCPU / 12 GiB';
    }
  }
  if (providerId === 'cloudflare') {
    if (instanceType === 'single') {
      return '2 vCPU / 6 GiB';
    }
    if (instanceType === 'shared' || instanceType === 'isolated-standard') {
      return '4 vCPU / 12 GiB';
    }
  }
  if (providerId === 'vercel') {
    if (instanceType === 'small') {
      return 'Small';
    }
    if (instanceType === 'large') {
      return 'Medium';
    }
    if (instanceType === 'default') {
      return 'Provider default';
    }
  }
  return instanceType;
}

/** The provider and capacity label shared by the picker and the notice. */
export function reviewComputeOptionLabel(option: ReviewComputeOption): string {
  const providerId = option.allocation.provider.id;
  const provider = PROVIDER_LABELS_BY_ID.get(providerId) ?? providerId;
  const capacity = capacityLabel(option.allocation.instanceType, providerId);
  return `${provider} · ${capacity}`;
}

export function findReviewComputeOption(
  capabilities: ReviewComputeCapabilities,
  allocation: string
): ReviewComputeOption | undefined {
  return capabilities.options.find(
    candidate => allocationKeyOf(candidate.allocation) === allocation
  );
}

/**
 * Why an option cannot be used for reviews. The offer's own reason wins; a
 * review-ineligible allocation otherwise reports the shared eligibility reason
 * instead of appearing offered.
 */
export function reviewComputeOptionReason(option: ReviewComputeOption): string | undefined {
  const allocation = allocationKeyOf(option.allocation);
  const reportedReason = option.unavailableReason ?? option.repositoryUnavailableReason;
  if (reportedReason !== undefined) {
    return reportedReason;
  }
  if (allocation === undefined || !isReviewComputeAllocation(allocation)) {
    if (allocation === undefined || option.allocation.provider.id !== 'cloudflare-containers') {
      return UNSUPPORTED_REVIEW_COMPUTE_PROVIDER_REASON;
    }
    return KILO_HOSTED_REVIEW_COMPUTE_REASON;
  }
  return undefined;
}

/**
 * The allocations an organization can pick for code reviews: the customer's
 * own compute (BYOC) offered by Cloud Agent sandbox selection and runnable for
 * review publishing. Kilo-hosted container sizes are not review choices; "Kilo
 * default" covers the dedicated review container. Unavailable offers stay in
 * the list so their reason shows.
 */
export function reviewComputeChoices(
  capabilities: ReviewComputeCapabilities | undefined
): ReviewComputeChoice[] {
  if (!capabilities?.enabled) {
    return [];
  }
  const choices: ReviewComputeChoice[] = [];
  for (const option of capabilities.options) {
    const allocation = allocationKeyOf(option.allocation);
    if (isReviewComputeAllocation(allocation)) {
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
    return NO_LONGER_OFFERED_REASON;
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
  return {
    allocation: savedAllocation as SandboxAllocation,
    label: option === undefined ? savedAllocation : reviewComputeOptionLabel(option),
    ...(reason === undefined ? {} : { unavailableReason: reason }),
  };
}

/** Maps the app-owned reason strings onto their catalog keys; server reasons pass through. */
export function reviewComputeReasonKey(reason: string): string | undefined {
  if (reason === KILO_HOSTED_REVIEW_COMPUTE_REASON) {
    return 'codeReviewer.compute.reasonKiloHosted';
  }
  if (reason === UNSUPPORTED_REVIEW_COMPUTE_PROVIDER_REASON) {
    return 'codeReviewer.compute.reasonUnsupportedProvider';
  }
  if (reason === NO_LONGER_OFFERED_REASON) {
    return 'codeReviewer.compute.reasonNoLongerOffered';
  }
  if (reason === SELECTION_DISABLED_REASON) {
    return 'codeReviewer.compute.reasonSelectionDisabled';
  }
  return undefined;
}

/**
 * What the notice can truthfully say about the review's compute. A selection is
 * only described when the review offers currently include it; a saved choice
 * that stopped being offered falls back to the Kilo default at dispatch, so the
 * notice names that fallback and promises nothing about the old choice.
 */
export function reviewComputeNoticeKind(
  allocation: string | null,
  capabilities: ReviewComputeCapabilities | undefined
): ReviewComputeNoticeKind | undefined {
  if (allocation === null) {
    return { kind: 'default' };
  }
  if (capabilities === undefined) {
    return undefined;
  }
  if (!capabilities.enabled) {
    return {
      kind: 'fallback',
      reason: SELECTION_DISABLED_REASON,
    };
  }
  const option = findReviewComputeOption(capabilities, allocation);
  if (option === undefined) {
    return { kind: 'fallback' };
  }
  const reason = reviewComputeOptionReason(option);
  if (reason !== undefined) {
    return { kind: 'fallback', reason };
  }
  return { kind: 'byoc', label: reviewComputeOptionLabel(option) };
}

/**
 * Chooses which candidate `computeBilling.codeReviewRate` queries to schedule.
 * While a chosen allocation's offers are loading, both candidates run in
 * parallel so pricing does not wait for a second round trip. Once the offers
 * resolve, only the active candidate stays enabled.
 */
export function reviewComputeRatePlan({
  organizationId,
  allocation,
  kind,
}: {
  organizationId?: string;
  allocation: string | null;
  kind: ReviewComputeNoticeKind | undefined;
}): ReviewComputeRatePlan {
  const parsedAllocation =
    allocation !== null && isSandboxAllocation(allocation) ? allocation : undefined;
  const allocationInput = parsedAllocation === undefined ? {} : { allocation: parsedAllocation };

  if (allocation === null) {
    return {
      ...allocationInput,
      defaultEnabled: true,
      allocationEnabled: false,
      active: 'default',
    };
  }
  if (organizationId === undefined) {
    return {
      ...allocationInput,
      defaultEnabled: false,
      allocationEnabled: false,
      active: undefined,
    };
  }
  if (kind === undefined) {
    return {
      ...allocationInput,
      defaultEnabled: true,
      allocationEnabled: parsedAllocation !== undefined,
      active: undefined,
    };
  }
  if (kind.kind === 'byoc' && parsedAllocation !== undefined) {
    return {
      ...allocationInput,
      defaultEnabled: false,
      allocationEnabled: true,
      active: 'allocation',
    };
  }
  return { ...allocationInput, defaultEnabled: true, allocationEnabled: false, active: 'default' };
}

export function computePolicyLabel(status: {
  policy?: 'charged' | 'shadow' | 'exempt';
  admitted?: boolean;
}): string | undefined {
  if (status.policy === 'exempt') {
    return 'Included';
  }
  if (status.policy === 'shadow') {
    return status.admitted ? 'No charge (rollout)' : 'Unavailable';
  }
  return undefined;
}

export function formatHourlyRate(hourlyUsd: number, locale: string): string {
  return `${formatPrefixedUsd(hourlyUsd, locale, {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}/hr`;
}

export function formatReviewComputeHourlyRate(hourlyUsd: number, locale: string): string {
  return formatHourlyRate(hourlyUsd, locale);
}
