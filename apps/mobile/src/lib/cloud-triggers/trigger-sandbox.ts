/* eslint-disable max-lines -- the allocation tables and form-state helpers share one contract. */
/**
 * Sandbox allocation choices for the trigger form, derived from the
 * capabilities query so the mobile form mirrors the web form without copying
 * its schema.
 *
 * The Worker's capability options carry concrete destination requests; this
 * module maps them back to the shared allocation keys, formats the destination
 * the way the web form does, and answers the two form questions: whether the
 * Sandbox field is shown, and whether the current selection blocks a save.
 */

import { type SandboxAllocation, sandboxAllocationSchema } from '@kilocode/app-shared/cloud-agent';
import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';
import { z } from 'zod';

export type TriggerCapabilities =
  inferRouterOutputs<MobileRouter>['webhookTriggers']['capabilities'];
export type TriggerSandboxSelection = NonNullable<TriggerCapabilities['sandboxSelection']>;
type TriggerSandboxOption = TriggerSandboxSelection['options'][number];
export type TriggerSandboxDestination = TriggerSandboxOption['allocation'];

type DestinationLike = Readonly<{
  provider: Readonly<{ id: string; account: string }>;
  instanceType: string;
}>;

const destinationLikeSchema = z.object({
  provider: z.object({ id: z.string(), account: z.string() }),
  instanceType: z.string(),
});

export const SELECTABLE_SANDBOX_ALLOCATIONS = [
  'cloudflare-containers-standard-3',
  'cloudflare-containers-standard-4',
  'aws-ec2-4g',
  'aws-ec2-8g',
  'aws-ec2-8g-4vcpu',
  'aws-ec2-16g',
] as const satisfies readonly SandboxAllocation[];

type SelectableSandboxAllocation = (typeof SELECTABLE_SANDBOX_ALLOCATIONS)[number];

const ALLOCATION_REQUESTS = {
  'aws-ec2-4g': { provider: { id: 'aws-ec2', account: 'byoc' }, instanceType: 'c7i.large' },
  'aws-ec2-8g': { provider: { id: 'aws-ec2', account: 'byoc' }, instanceType: 'm7i.large' },
  'aws-ec2-8g-4vcpu': {
    provider: { id: 'aws-ec2', account: 'byoc' },
    instanceType: 'c7i.xlarge',
  },
  'aws-ec2-16g': { provider: { id: 'aws-ec2', account: 'byoc' }, instanceType: 'm7i.xlarge' },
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
} as const satisfies Record<SandboxAllocation, DestinationLike>;

const ALLOCATION_BY_KEY = new Map<string, SandboxAllocation>(
  (Object.keys(ALLOCATION_REQUESTS) as SandboxAllocation[]).map(
    (allocation): [string, SandboxAllocation] => [
      destinationKey(ALLOCATION_REQUESTS[allocation]),
      allocation,
    ]
  )
);

function destinationKey(destination: DestinationLike): string {
  return `${destination.provider.id}:${destination.provider.account}:${destination.instanceType}`;
}

const PROVIDER_LABELS = {
  cloudflare: 'Cloudflare',
  'cloudflare-containers': 'Cloudflare Containers',
  vercel: 'Vercel',
  'aws-ec2': 'AWS EC2',
} as const satisfies Record<string, string>;

const AWS_CAPACITIES = {
  'm7i.large': { vcpus: 2, memoryGib: 8 },
  'c7i.large': { vcpus: 2, memoryGib: 4 },
  'c7i.xlarge': { vcpus: 4, memoryGib: 8 },
  'm7i.xlarge': { vcpus: 4, memoryGib: 16 },
} as const satisfies Record<string, { vcpus: number; memoryGib: number }>;

const SANDBOX_DESCRIPTORS = {
  single: { label: 'Small', capacity: '2 vCPU / 6 GiB' },
  shared: { label: 'Large · Shared', capacity: '4 vCPU / 12 GiB' },
  'isolated-standard': { label: 'Large', capacity: '4 vCPU / 12 GiB' },
  devcontainer: { label: 'Retired devcontainer', capacity: '2 vCPU / 6 GiB' },
  'standard-3': { label: 'Medium', capacity: '2 vCPU / 8 GiB' },
  'standard-4': { label: 'Large', capacity: '4 vCPU / 12 GiB' },
} as const satisfies Record<string, { label: string; capacity: string }>;

const RETIRED_DESTINATION_LABELS = {
  small: 'Small',
  large: 'Medium',
  default: 'Provider default',
} as const satisfies Record<string, string>;

function providerLabel(providerId: string): string {
  return Object.hasOwn(PROVIDER_LABELS, providerId)
    ? PROVIDER_LABELS[providerId as keyof typeof PROVIDER_LABELS]
    : providerId;
}

function awsCapacity(instanceType: string) {
  return Object.hasOwn(AWS_CAPACITIES, instanceType)
    ? AWS_CAPACITIES[instanceType as keyof typeof AWS_CAPACITIES]
    : undefined;
}

function sandboxDescriptor(instanceType: string) {
  return Object.hasOwn(SANDBOX_DESCRIPTORS, instanceType)
    ? SANDBOX_DESCRIPTORS[instanceType as keyof typeof SANDBOX_DESCRIPTORS]
    : undefined;
}

function retiredDestinationLabel(instanceType: string): string | undefined {
  return Object.hasOwn(RETIRED_DESTINATION_LABELS, instanceType)
    ? RETIRED_DESTINATION_LABELS[instanceType as keyof typeof RETIRED_DESTINATION_LABELS]
    : undefined;
}

/** The allocation key for a destination request or an allocation string. */
export function getSandboxAllocation(value: unknown): SandboxAllocation | undefined {
  const allocation = sandboxAllocationSchema.safeParse(value);
  if (allocation.success) {
    return allocation.data;
  }
  const destination = destinationLikeSchema.safeParse(value);
  if (!destination.success) {
    return undefined;
  }
  return ALLOCATION_BY_KEY.get(destinationKey(destination.data));
}

export function getSandboxAllocationRequest(allocation: SandboxAllocation): DestinationLike {
  return ALLOCATION_REQUESTS[allocation];
}

export function isSelectableSandboxAllocation(
  allocation: SandboxAllocation
): allocation is SelectableSandboxAllocation {
  return (SELECTABLE_SANDBOX_ALLOCATIONS as readonly string[]).includes(allocation);
}

export function formatSandboxProviderName(provider: DestinationLike['provider']): string {
  return providerLabel(provider.id);
}

export function formatSandboxProvider(provider: DestinationLike['provider']): string {
  const account = provider.account === 'byoc' ? 'BYOC' : 'Kilo';
  return `${account} · ${formatSandboxProviderName(provider)}`;
}

/** The capacity portion of a destination, matching the web picker. */
export function formatSandboxCapacity(destination: DestinationLike): string {
  const aws = awsCapacity(destination.instanceType);
  if (aws) {
    return `${aws.vcpus} vCPU · ${aws.memoryGib} GiB`;
  }
  const descriptor = sandboxDescriptor(destination.instanceType);
  if (descriptor) {
    return descriptor.capacity;
  }
  return retiredDestinationLabel(destination.instanceType) ?? destination.instanceType;
}

/** The instance line shown inside a provider group. */
export function formatSandboxInstance(destination: DestinationLike): string {
  const aws = awsCapacity(destination.instanceType);
  if (aws) {
    return `${aws.vcpus} vCPU · ${aws.memoryGib} GiB`;
  }
  const descriptor = sandboxDescriptor(destination.instanceType);
  if (descriptor) {
    return `${descriptor.capacity} · ${descriptor.label}`;
  }
  return retiredDestinationLabel(destination.instanceType) ?? destination.instanceType;
}

export function formatSandboxDestination(destination: DestinationLike | undefined): string {
  if (!destination) {
    return 'Default';
  }
  return `${formatSandboxProvider(destination.provider)} · ${formatSandboxInstance(destination)}`;
}

export function formatSandboxDestinationForAllocation(allocation: SandboxAllocation): string {
  return formatSandboxDestination(ALLOCATION_REQUESTS[allocation]);
}

export type DefaultSandboxDescription = Readonly<{ summary: string; full: string }>;

/** Names the destination a session uses when Automatic is selected. */
export function describeDefaultSandbox(
  destination: DestinationLike | undefined
): DefaultSandboxDescription | undefined {
  if (!destination) {
    return undefined;
  }
  const provider = formatSandboxProviderName(destination.provider);
  return {
    summary: `${provider} · ${formatSandboxCapacity(destination)}`,
    full: `${provider} · ${formatSandboxInstance(destination)}`,
  };
}

function optionDestination(option: TriggerSandboxOption): DestinationLike | undefined {
  const parsed = destinationLikeSchema.safeParse(option.allocation);
  if (parsed.success) {
    return parsed.data;
  }
  const allocation = getSandboxAllocation(option.allocation);
  return allocation ? ALLOCATION_REQUESTS[allocation] : undefined;
}

/**
 * The capability options the picker may offer, in display order: BYOC accounts
 * first, then provider id, keeping each provider's Worker order.
 */
export function getSandboxSelectionOptions(
  selection: TriggerSandboxSelection | undefined
): TriggerSandboxOption[] {
  if (!selection?.enabled) {
    return [];
  }
  return selection.options
    .filter(
      option =>
        option.unavailableReason === undefined && option.repositoryUnavailableReason === undefined
    )
    .map((option, index) => ({ option, index, destination: optionDestination(option) }))
    .sort((left, right) => {
      const leftDestination = left.destination;
      const rightDestination = right.destination;
      if (!leftDestination || !rightDestination) {
        return left.index - right.index;
      }
      return (
        Number(leftDestination.provider.account !== 'byoc') -
          Number(rightDestination.provider.account !== 'byoc') ||
        leftDestination.provider.id.localeCompare(rightDestination.provider.id) ||
        left.index - right.index
      );
    })
    .map(entry => entry.option);
}

export type SandboxAllocationChoice = Readonly<{
  allocation: SelectableSandboxAllocation;
  provider: string;
  instance: string;
  summary: string;
}>;

export type SandboxAllocationGroup = Readonly<{
  provider: string;
  choices: readonly SandboxAllocationChoice[];
}>;

function toChoice(
  allocation: SelectableSandboxAllocation,
  destination: DestinationLike
): SandboxAllocationChoice {
  const provider = formatSandboxProviderName(destination.provider);
  return {
    allocation,
    provider,
    instance: formatSandboxInstance(destination),
    summary: `${provider} · ${formatSandboxCapacity(destination)}`,
  };
}

export function getEligibleAllocationChoices(
  selection: TriggerSandboxSelection | undefined
): SandboxAllocationChoice[] {
  return getSandboxSelectionOptions(selection).flatMap(option => {
    const destination = optionDestination(option);
    if (!destination) {
      return [];
    }
    const allocation = getSandboxAllocation(destination);
    if (!allocation || !isSelectableSandboxAllocation(allocation)) {
      return [];
    }
    return [toChoice(allocation, destination)];
  });
}

export function groupChoicesByProvider(
  choices: readonly SandboxAllocationChoice[]
): SandboxAllocationGroup[] {
  const groups: { provider: string; choices: SandboxAllocationChoice[] }[] = [];
  for (const choice of choices) {
    const group = groups.find(candidate => candidate.provider === choice.provider);
    if (group) {
      group.choices.push(choice);
    } else {
      groups.push({ provider: choice.provider, choices: [choice] });
    }
  }
  return groups;
}

export function isSandboxAllocationAvailable(
  selection: TriggerSandboxSelection | undefined,
  allocation: SandboxAllocation
): boolean {
  return getEligibleAllocationChoices(selection).some(choice => choice.allocation === allocation);
}

export type SandboxAllocationState = Readonly<{
  mode: 'create' | 'edit';
  sandboxAllocation: SandboxAllocation | null;
  initialSandboxAllocation: SandboxAllocation | null;
  canSetSandboxAllocation: boolean;
  sandboxSelection: TriggerSandboxSelection | undefined;
  isLoadingCapabilities: boolean;
  hasCapabilitiesError: boolean;
}>;

export function isSandboxAllocationUnchanged(state: SandboxAllocationState): boolean {
  return state.mode === 'edit' && state.sandboxAllocation === state.initialSandboxAllocation;
}

export function showUnavailableSandbox(state: SandboxAllocationState): boolean {
  if (
    state.sandboxSelection === undefined ||
    state.isLoadingCapabilities ||
    state.hasCapabilitiesError ||
    state.sandboxAllocation === null
  ) {
    return false;
  }
  return !isSandboxAllocationAvailable(state.sandboxSelection, state.sandboxAllocation);
}

export function shouldShowSandboxField(state: SandboxAllocationState): boolean {
  return (
    state.canSetSandboxAllocation ||
    state.initialSandboxAllocation !== null ||
    state.sandboxAllocation !== null ||
    state.hasCapabilitiesError
  );
}

/**
 * A pending non-null selection that differs from the saved value is blocked
 * while the caller cannot choose sandboxes, the capabilities are loading or
 * failed, or the selection is not offered. A saved value left unchanged is
 * always submittable and omitted from the update payload.
 */
export function sandboxAllocationBlocksSubmit(state: SandboxAllocationState): boolean {
  if (state.sandboxAllocation === null || isSandboxAllocationUnchanged(state)) {
    return false;
  }
  return (
    !state.canSetSandboxAllocation ||
    state.isLoadingCapabilities ||
    state.hasCapabilitiesError ||
    !isSandboxAllocationAvailable(state.sandboxSelection, state.sandboxAllocation)
  );
}
