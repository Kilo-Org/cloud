/* eslint-disable max-lines -- cohesive compute notice state and rate plan helpers */
import { type SandboxAllocation, sandboxAllocationSchema } from '@kilocode/app-shared/cloud-agent';
import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';

type RouterOutputs = inferRouterOutputs<MobileRouter>;
type SandboxSelectionCapabilities =
  RouterOutputs['organizations']['cloudAgentNext']['getSandboxSelectionOptions'];
type SandboxSelectionOption = SandboxSelectionCapabilities['options'][number];
type ReviewComputeRate = RouterOutputs['computeBilling']['codeReviewRate'];

type SandboxProviderId = 'cloudflare' | 'vercel' | 'cloudflare-containers' | 'aws-ec2';

type SandboxRequest = {
  provider: { id: SandboxProviderId; account: string };
  instanceType: string;
};

const ALLOCATION_DESCRIPTORS = {
  'isolated-standard': {
    providerId: 'cloudflare',
    account: 'kilo',
    instanceType: 'isolated-standard',
  },
  'cloudflare-single': { providerId: 'cloudflare', account: 'kilo', instanceType: 'single' },
  'cloudflare-shared': { providerId: 'cloudflare', account: 'kilo', instanceType: 'shared' },
  'cloudflare-containers-standard-3': {
    providerId: 'cloudflare-containers',
    account: 'kilo',
    instanceType: 'standard-3',
  },
  'cloudflare-containers-standard-4': {
    providerId: 'cloudflare-containers',
    account: 'kilo',
    instanceType: 'standard-4',
  },
  'vercel-small': { providerId: 'vercel', account: 'byoc', instanceType: 'small' },
  'vercel-large': { providerId: 'vercel', account: 'byoc', instanceType: 'large' },
  'aws-ec2-4g': { providerId: 'aws-ec2', account: 'byoc', instanceType: 'c7i.large' },
  'aws-ec2-8g': { providerId: 'aws-ec2', account: 'byoc', instanceType: 'm7i.large' },
  'aws-ec2-8g-4vcpu': { providerId: 'aws-ec2', account: 'byoc', instanceType: 'c7i.xlarge' },
  'aws-ec2-16g': { providerId: 'aws-ec2', account: 'byoc', instanceType: 'm7i.xlarge' },
} as const satisfies Record<
  SandboxAllocation,
  { providerId: SandboxProviderId; account: 'kilo' | 'byoc'; instanceType: string }
>;

const SELECTABLE_SANDBOX_ALLOCATIONS: ReadonlySet<SandboxAllocation> = new Set([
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
  'cloudflare-containers': true,
  vercel: true,
} as const satisfies Readonly<Record<SandboxProviderId, boolean>>;

const PROVIDER_LABELS = {
  'aws-ec2': 'AWS EC2',
  cloudflare: 'Cloudflare',
  'cloudflare-containers': 'Cloudflare Containers',
  vercel: 'Vercel',
} as const satisfies Readonly<Record<SandboxProviderId, string>>;

const AWS_CAPACITIES = {
  'c7i.large': { vcpus: 2, memoryGib: 4 },
  'c7i.xlarge': { vcpus: 4, memoryGib: 8 },
  'm7i.large': { vcpus: 2, memoryGib: 8 },
  'm7i.xlarge': { vcpus: 4, memoryGib: 16 },
} as const satisfies Readonly<Record<string, { vcpus: number; memoryGib: number }>>;

const CONTAINERS_CAPACITIES = {
  'standard-3': { vcpus: 2, memoryGib: 8 },
  'standard-4': { vcpus: 4, memoryGib: 12 },
} as const satisfies Readonly<Record<string, { vcpus: number; memoryGib: number }>>;

const CLOUDFLARE_CAPACITIES = {
  single: { vcpus: 2, memoryGib: 6 },
  shared: { vcpus: 4, memoryGib: 12 },
  'isolated-standard': { vcpus: 4, memoryGib: 12 },
} as const satisfies Readonly<Record<string, { vcpus: number; memoryGib: number }>>;

const VERCEL_CAPACITIES = {
  small: 'Small',
  large: 'Medium',
  default: 'Provider default',
} as const satisfies Readonly<Record<string, string>>;

function lookupRecord<T>(record: Readonly<Record<string, T>>, key: string): T | undefined {
  return record[key];
}

function descriptorKey(descriptor: {
  providerId: string;
  account: string;
  instanceType: string;
}): string {
  return `${descriptor.providerId}:${descriptor.account}:${descriptor.instanceType}`;
}

function getSandboxAllocation(request: SandboxRequest): SandboxAllocation | undefined {
  const key = `${request.provider.id}:${request.provider.account}:${request.instanceType}`;
  return sandboxAllocationSchema.options.find(
    allocation => descriptorKey(ALLOCATION_DESCRIPTORS[allocation]) === key
  );
}

function getSandboxAllocationProvider(allocation: SandboxAllocation): SandboxProviderId {
  return ALLOCATION_DESCRIPTORS[allocation].providerId;
}

function isReviewComputeAllocation(allocation: SandboxAllocation): boolean {
  if (!SELECTABLE_SANDBOX_ALLOCATIONS.has(allocation)) {
    return false;
  }
  const provider = getSandboxAllocationProvider(allocation);
  return provider !== 'cloudflare-containers' && PROVIDER_SCM_CLI_TOOLS[provider];
}

function formatSandboxCapacity(allocation: SandboxRequest): string {
  if (allocation.provider.id === 'aws-ec2') {
    const capacity = lookupRecord(AWS_CAPACITIES, allocation.instanceType);
    return capacity
      ? `${capacity.vcpus} vCPU · ${capacity.memoryGib} GiB`
      : allocation.instanceType;
  }
  if (allocation.provider.id === 'cloudflare-containers') {
    const capacity = lookupRecord(CONTAINERS_CAPACITIES, allocation.instanceType);
    return capacity
      ? `${capacity.vcpus} vCPU / ${capacity.memoryGib} GiB`
      : allocation.instanceType;
  }
  if (allocation.provider.id === 'cloudflare') {
    const capacity = lookupRecord(CLOUDFLARE_CAPACITIES, allocation.instanceType);
    return capacity
      ? `${capacity.vcpus} vCPU / ${capacity.memoryGib} GiB`
      : allocation.instanceType;
  }
  return lookupRecord(VERCEL_CAPACITIES, allocation.instanceType) ?? 'Provider default';
}

function reviewComputeOptionLabel(option: SandboxSelectionOption): string {
  const provider = PROVIDER_LABELS[option.allocation.provider.id];
  return `${provider} · ${formatSandboxCapacity(option.allocation)}`;
}

function findReviewComputeOption(
  capabilities: SandboxSelectionCapabilities,
  allocation: string
): SandboxSelectionOption | undefined {
  return capabilities.options.find(
    candidate => getSandboxAllocation(candidate.allocation) === allocation
  );
}

type ReviewComputeFallbackReason =
  | { kind: 'offer'; message: string }
  | { kind: 'selection-disabled' }
  | { kind: 'kilo-hosted' }
  | { kind: 'unsupported-provider' };

function reviewComputeOptionReason(
  option: SandboxSelectionOption
): ReviewComputeFallbackReason | undefined {
  const allocation = getSandboxAllocation(option.allocation);
  const reportedReason = option.unavailableReason ?? option.repositoryUnavailableReason;
  if (reportedReason !== undefined) {
    return { kind: 'offer', message: reportedReason };
  }
  if (allocation === undefined || !isReviewComputeAllocation(allocation)) {
    if (
      allocation === undefined ||
      getSandboxAllocationProvider(allocation) !== 'cloudflare-containers'
    ) {
      return { kind: 'unsupported-provider' };
    }
    return { kind: 'kilo-hosted' };
  }
  return undefined;
}

type ReviewComputeNoticeKind =
  | { kind: 'default' }
  | { kind: 'byoc'; label: string }
  | { kind: 'fallback'; reason?: ReviewComputeFallbackReason };

/**
 * What the notice can truthfully say about the review's compute. A selection is
 * only described when the review offers currently include it; a saved choice
 * that stopped being offered falls back to the Kilo default at dispatch, so the
 * notice names that fallback and promises nothing about the old choice.
 */
export function reviewComputeNoticeKind(
  allocation: string | null,
  capabilities: SandboxSelectionCapabilities | undefined
): ReviewComputeNoticeKind | undefined {
  if (allocation === null) {
    return { kind: 'default' };
  }
  if (capabilities === undefined) {
    return undefined;
  }
  if (!capabilities.enabled) {
    return { kind: 'fallback', reason: { kind: 'selection-disabled' } };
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

type ReviewComputeRatePlan = {
  defaultEnabled: boolean;
  allocationEnabled: boolean;
  active: 'default' | 'allocation' | undefined;
  allocation?: SandboxAllocation;
};

/**
 * Chooses which candidate `computeBilling.codeReviewRate` queries to schedule.
 * While a chosen allocation's offers are loading, both the default and
 * allocation-scoped candidates run in parallel so pricing does not wait for a
 * second client-server round trip. Once the offers resolve, only the active
 * candidate stays enabled: the allocation query for an offered BYOC
 * allocation, or the default query for fallbacks and the Kilo default.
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
  const parsed = allocation === null ? undefined : sandboxAllocationSchema.safeParse(allocation);
  const parsedAllocation = parsed?.success ? parsed.data : undefined;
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

type ReviewComputePolicy = 'included' | 'rollout' | 'unavailable';

function reviewComputePolicy(rate: ReviewComputeRate): ReviewComputePolicy | undefined {
  if (rate.policy === 'exempt') {
    return 'included';
  }
  if (rate.policy === 'shadow') {
    return rate.admitted ? 'rollout' : 'unavailable';
  }
  return undefined;
}

export type CodeReviewComputeNoticeState =
  | {
      kind: 'fallback';
      reason?: ReviewComputeFallbackReason;
      rate?: { policy?: ReviewComputePolicy; hourlyUsd: number | null };
    }
  | { kind: 'byoc'; label: string }
  | { kind: 'error' }
  | { kind: 'policy'; policy: ReviewComputePolicy }
  | { kind: 'paid'; hourlyUsd: number | null };

/**
 * Resolves what the notice should render from the offers, notice kind and
 * active rate. A saved allocation is described only after its offer is known;
 * showing the fallback copy while the offers load or after a failed refresh
 * would disagree with the picker. A disabled billing response hides the notice
 * rather than advertising pricing for compute that is not charged.
 */
export function resolveCodeReviewComputeNoticeState({
  organizationId,
  allocation,
  kind,
  offers,
  rate,
  rateError,
}: {
  organizationId?: string;
  allocation: string | null;
  kind: ReviewComputeNoticeKind | undefined;
  offers: { isPending: boolean; isError: boolean };
  rate: ReviewComputeRate | undefined;
  rateError: boolean;
}): CodeReviewComputeNoticeState | null {
  if (
    (allocation !== null && organizationId === undefined) ||
    kind === undefined ||
    (allocation !== null && (offers.isPending || offers.isError))
  ) {
    return null;
  }

  const policy = rate === undefined ? undefined : reviewComputePolicy(rate);
  const fallback =
    kind.kind === 'fallback' || (kind.kind === 'byoc' && rate?.placement === 'dedicated');
  if (fallback && !rateError) {
    return {
      kind: 'fallback',
      ...(kind.kind === 'fallback' && kind.reason !== undefined ? { reason: kind.reason } : {}),
      ...(rate === undefined || (policy === undefined && !rate.enabled)
        ? {}
        : {
            rate: {
              ...(policy === undefined ? {} : { policy }),
              hourlyUsd: rate.hourlyUsd,
            },
          }),
    };
  }
  if (kind.kind === 'byoc' && !rateError && rate !== undefined) {
    return { kind: 'byoc', label: kind.label };
  }
  if (rateError) {
    return { kind: 'error' };
  }
  if (policy !== undefined) {
    return { kind: 'policy', policy };
  }
  if (rate === undefined || !rate.enabled) {
    return null;
  }
  return { kind: 'paid', hourlyUsd: rate.hourlyUsd };
}
