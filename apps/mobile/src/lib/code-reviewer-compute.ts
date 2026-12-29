import { type SandboxAllocation } from '@kilocode/app-shared/cloud-agent';
import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';

import { i18n } from '@/i18n';
import { isolateBidiText, isolateLtrBidiText } from '@/lib/bidi';

type RouterOutputs = inferRouterOutputs<MobileRouter>;

/** The review-ready compute offers `organizations.cloudAgentNext.getSandboxSelectionOptions` returns. */
export type ReviewComputeCapabilities =
  RouterOutputs['organizations']['cloudAgentNext']['getSandboxSelectionOptions'];

type ReviewComputeOption = ReviewComputeCapabilities['options'][number];
type ReviewComputeRequest = ReviewComputeOption['allocation'];
type ProviderId = ReviewComputeRequest['provider']['id'];

export type ReviewComputeChoice = {
  allocation: SandboxAllocation;
  label: string;
  /** Present when the offer exists but the owner cannot use it right now. */
  unavailableReason?: string;
};

type SelectableAllocation =
  | 'cloudflare-containers-standard-3'
  | 'cloudflare-containers-standard-4'
  | 'aws-ec2-4g'
  | 'aws-ec2-8g'
  | 'aws-ec2-8g-4vcpu'
  | 'aws-ec2-16g';

const SELECTABLE_ALLOCATIONS: ReadonlySet<SandboxAllocation> = new Set<SandboxAllocation>([
  'cloudflare-containers-standard-3',
  'cloudflare-containers-standard-4',
  'aws-ec2-4g',
  'aws-ec2-8g',
  'aws-ec2-8g-4vcpu',
  'aws-ec2-16g',
]);

const AWS_EC2_CAPACITY = new Map<string, { vcpus: number; memoryGib: number }>([
  ['m7i.large', { vcpus: 2, memoryGib: 8 }],
  ['c7i.large', { vcpus: 2, memoryGib: 4 }],
  ['c7i.xlarge', { vcpus: 4, memoryGib: 8 }],
  ['m7i.xlarge', { vcpus: 4, memoryGib: 16 }],
]);

const CONTAINERS_CAPACITY = new Map<string, { vcpus: number; memoryGib: number }>([
  ['standard-3', { vcpus: 2, memoryGib: 8 }],
  ['standard-4', { vcpus: 4, memoryGib: 12 }],
]);

type AllocationDescriptor = {
  providerId: ProviderId;
  account: 'kilo' | 'byoc';
  instanceType: string;
};

const ALLOCATION_DESCRIPTORS = {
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
  'aws-ec2-4g': { providerId: 'aws-ec2', account: 'byoc', instanceType: 'c7i.large' },
  'aws-ec2-8g': { providerId: 'aws-ec2', account: 'byoc', instanceType: 'm7i.large' },
  'aws-ec2-8g-4vcpu': { providerId: 'aws-ec2', account: 'byoc', instanceType: 'c7i.xlarge' },
  'aws-ec2-16g': { providerId: 'aws-ec2', account: 'byoc', instanceType: 'm7i.xlarge' },
} as const satisfies Record<SelectableAllocation, AllocationDescriptor>;

const REQUEST_KEY_BY_ALLOCATION = new Map<string, SelectableAllocation>(
  (Object.entries(ALLOCATION_DESCRIPTORS) as [SelectableAllocation, AllocationDescriptor][]).map(
    ([allocation, descriptor]) => [
      `${descriptor.providerId}:${descriptor.account}:${descriptor.instanceType}`,
      allocation,
    ]
  )
);

const SCM_CLI_TOOLS_PROVIDERS: ReadonlySet<ProviderId> = new Set<ProviderId>([
  'aws-ec2',
  'cloudflare-containers',
]);

function isSelectableAllocation(
  allocation: SandboxAllocation | undefined
): allocation is SelectableAllocation {
  return allocation !== undefined && SELECTABLE_ALLOCATIONS.has(allocation);
}

function allocationForRequest(request: ReviewComputeRequest): SelectableAllocation | undefined {
  return REQUEST_KEY_BY_ALLOCATION.get(
    `${request.provider.id}:${request.provider.account}:${request.instanceType}`
  );
}

/**
 * The one owner of review allocation eligibility: the allocation must be
 * selectable, must not be a Kilo-hosted containers size, and its provider must
 * ship the SCM command-line tools reviews publish with.
 */
function isReviewComputeAllocation(
  allocation: SandboxAllocation | undefined
): allocation is SelectableAllocation {
  if (!isSelectableAllocation(allocation)) {
    return false;
  }
  const providerId = ALLOCATION_DESCRIPTORS[allocation].providerId;
  return providerId !== 'cloudflare-containers' && SCM_CLI_TOOLS_PROVIDERS.has(providerId);
}

function providerLabel(providerId: ProviderId): string {
  if (providerId === 'aws-ec2') {
    return isolateBidiText(i18n.t('codeReviewer.compute.provider.awsEc2'));
  }
  return isolateBidiText(i18n.t('codeReviewer.compute.provider.cloudflareContainers'));
}

function capacityLabel(request: ReviewComputeRequest): string {
  if (request.provider.id === 'aws-ec2') {
    const capacity = AWS_EC2_CAPACITY.get(request.instanceType);
    if (capacity !== undefined) {
      return isolateBidiText(
        i18n.t('codeReviewer.compute.capacity', {
          vcpus: capacity.vcpus,
          memory: capacity.memoryGib,
        })
      );
    }
    return isolateLtrBidiText(request.instanceType);
  }
  const capacity = CONTAINERS_CAPACITY.get(request.instanceType);
  if (capacity !== undefined) {
    return isolateBidiText(
      i18n.t('codeReviewer.compute.containerCapacity', {
        vcpus: capacity.vcpus,
        memory: capacity.memoryGib,
      })
    );
  }
  return isolateLtrBidiText(request.instanceType);
}

/**
 * Each segment is isolated so the separator and a neighbouring segment's
 * digits cannot join one left-to-right run and reorder the label in RTL.
 */
function reviewComputeOptionLabel(option: ReviewComputeOption): string {
  return `${providerLabel(option.allocation.provider.id)} · ${capacityLabel(option.allocation)}`;
}

function findReviewComputeOption(
  capabilities: ReviewComputeCapabilities,
  allocation: SandboxAllocation
): ReviewComputeOption | undefined {
  return capabilities.options.find(
    option => allocationForRequest(option.allocation) === allocation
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
  const allocation = allocationForRequest(option.allocation);
  if (allocation === undefined || !isReviewComputeAllocation(allocation)) {
    if (option.allocation.provider.id !== 'cloudflare-containers') {
      return i18n.t('codeReviewer.compute.unsupportedProvider');
    }
    return i18n.t('codeReviewer.compute.kiloHostedUnavailable');
  }
  return undefined;
}

/** Why a saved value is not a usable offer, when it is not. */
function savedReviewComputeReason(
  capabilities: ReviewComputeCapabilities,
  savedAllocation: SandboxAllocation
): string | undefined {
  if (!capabilities.enabled) {
    return i18n.t('codeReviewer.compute.selectionDisabled');
  }
  const option = findReviewComputeOption(capabilities, savedAllocation);
  if (option === undefined) {
    return i18n.t('codeReviewer.compute.noLongerOffered');
  }
  return reviewComputeOptionReason(option);
}

/**
 * The allocations an organization can pick for code reviews: the customer's
 * own compute (BYOC) offered by Cloud Agent sandbox selection and runnable by
 * a provider that ships the code-review publishing tools. Kilo-hosted container
 * sizes are not review choices; "Kilo default" covers the dedicated review
 * container. Unavailable offers stay in the list so their reason shows, and a
 * saved allocation absent from the offers stays visible so it can be cleared.
 */
export function buildReviewComputeChoices(
  capabilities: ReviewComputeCapabilities | undefined,
  savedAllocation: SandboxAllocation | null
): ReviewComputeChoice[] {
  if (capabilities === undefined) {
    return [];
  }
  const choices: ReviewComputeChoice[] = [];
  if (capabilities.enabled) {
    for (const option of capabilities.options) {
      const allocation = allocationForRequest(option.allocation);
      if (isReviewComputeAllocation(allocation)) {
        const unavailableReason = reviewComputeOptionReason(option);
        choices.push({
          allocation,
          label: reviewComputeOptionLabel(option),
          ...(unavailableReason === undefined ? {} : { unavailableReason }),
        });
      }
    }
  }
  if (savedAllocation !== null && !choices.some(choice => choice.allocation === savedAllocation)) {
    const option = findReviewComputeOption(capabilities, savedAllocation);
    const reason = savedReviewComputeReason(capabilities, savedAllocation);
    choices.push({
      allocation: savedAllocation,
      label:
        option === undefined
          ? isolateLtrBidiText(savedAllocation)
          : reviewComputeOptionLabel(option),
      ...(reason === undefined ? {} : { unavailableReason: reason }),
    });
  }
  return choices;
}

/** The overview subtitle: the saved allocation's label, or Kilo default. */
export function reviewComputeCurrentLabel(
  choices: readonly ReviewComputeChoice[],
  savedAllocation: SandboxAllocation | null
): string {
  if (savedAllocation === null) {
    return i18n.t('codeReviewer.compute.defaultOption');
  }
  return (
    choices.find(choice => choice.allocation === savedAllocation)?.label ??
    isolateLtrBidiText(savedAllocation)
  );
}

/**
 * The notice a saved allocation needs when it is no longer usable, so the
 * reader knows to switch back to Kilo default or another offer.
 */
export function reviewComputeSavedNotice(
  choices: readonly ReviewComputeChoice[],
  savedAllocation: SandboxAllocation | null
): string | null {
  if (savedAllocation === null) {
    return null;
  }
  const saved = choices.find(choice => choice.allocation === savedAllocation);
  if (saved?.unavailableReason === undefined) {
    return null;
  }
  const reason = saved.unavailableReason.trimEnd();
  const sentence = /[.!?۔।։።။！？…]+$/u.test(reason) ? reason : `${reason}.`;
  return i18n.t('codeReviewer.compute.savedUnavailableNotice', {
    reason: isolateBidiText(sentence),
  });
}

/** Error headings are titles, not sentences: drop a catalog's terminal stop. */
export function headingWithoutTrailingStop(text: string): string {
  return text.replace(/[.۔。।։።။]+$/u, '');
}
