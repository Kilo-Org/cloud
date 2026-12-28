import type { SandboxStatusSnapshot } from '@cloud-agent-shared/sandbox-status';
import type { SandboxDestination } from '@kilocode/worker-utils/sandbox-allocation';
import {
  CLOUD_AGENT_CONTAINER_CLASSES,
  CLOUD_AGENT_SANDBOX_CODE_REVIEW_SERVICE,
  CLOUD_AGENT_SANDBOX_DIND_SERVICE,
  CLOUD_AGENT_SANDBOX_SERVICE,
  CLOUD_AGENT_SANDBOX_SMALL_SERVICE,
  usageServiceForSandboxClass,
} from '@kilocode/worker-utils/cloud-agent-compute';

export type SandboxComputeInstance = 'standard-3' | 'standard-4';

/**
 * Derived from the shared status schema so a new sandbox type cannot be added
 * without the descriptor table failing its `satisfies` coverage check.
 */
export type ObservedSandboxType = NonNullable<
  NonNullable<SandboxStatusSnapshot['runtime']>['sandboxType']
>;

export type SandboxDescriptor = {
  label: string;
  service: string | null;
  computeInstance: SandboxComputeInstance | null;
};

/**
 * The canonical mapping from a sandbox class to its display label, metering
 * service, and (for Kilo containers) compute instance. Observed sandbox types
 * and requested destination instance types both resolve through this table,
 * so status, selection, settings, and compute-run surfaces stay in agreement.
 */
export const SANDBOX_DESCRIPTORS = {
  shared: {
    label: 'Large · Shared',
    service: CLOUD_AGENT_SANDBOX_SERVICE,
    computeInstance: null,
  },
  'isolated-small': {
    label: 'Small',
    service: CLOUD_AGENT_SANDBOX_SMALL_SERVICE,
    computeInstance: null,
  },
  'isolated-standard': {
    label: 'Large',
    service: CLOUD_AGENT_SANDBOX_SERVICE,
    computeInstance: null,
  },
  'code-review': {
    label: 'Code review',
    service: CLOUD_AGENT_SANDBOX_CODE_REVIEW_SERVICE,
    computeInstance: null,
  },
  devcontainer: {
    label: 'Retired devcontainer',
    service: CLOUD_AGENT_SANDBOX_DIND_SERVICE,
    computeInstance: null,
  },
  'containers-standard-3': {
    label: 'Medium',
    service: usageServiceForSandboxClass(CLOUD_AGENT_CONTAINER_CLASSES['standard-3']),
    computeInstance: 'standard-3',
  },
  'containers-standard-4': {
    label: 'Large',
    service: usageServiceForSandboxClass(CLOUD_AGENT_CONTAINER_CLASSES['standard-4']),
    computeInstance: 'standard-4',
  },
  unknown: {
    label: 'Unknown',
    service: null,
    computeInstance: null,
  },
} as const satisfies Record<ObservedSandboxType, SandboxDescriptor>;

export type SandboxDescriptorKey = keyof typeof SANDBOX_DESCRIPTORS;

/** Resolves an observed runtime sandbox type, falling back to the unknown descriptor. */
export function sandboxDescriptorForObservedType(
  sandboxType: string | null | undefined
): SandboxDescriptor {
  if (sandboxType && Object.hasOwn(SANDBOX_DESCRIPTORS, sandboxType)) {
    return SANDBOX_DESCRIPTORS[sandboxType as SandboxDescriptorKey];
  }
  return SANDBOX_DESCRIPTORS.unknown;
}

/**
 * Maps requested destination instance types onto the sandbox class they run.
 * `small`/`large`/`default` belong to retired Vercel destinations and AWS
 * instances carry their own capacity, so neither maps to a Kilo descriptor.
 */
const DESTINATION_DESCRIPTOR_KEYS: Partial<
  Record<SandboxDestination['instanceType'], SandboxDescriptorKey>
> = {
  single: 'isolated-small',
  shared: 'shared',
  'isolated-standard': 'isolated-standard',
  devcontainer: 'devcontainer',
  'standard-3': 'containers-standard-3',
  'standard-4': 'containers-standard-4',
};

export function sandboxDescriptorForDestination(
  destination: SandboxDestination
): SandboxDescriptor | null {
  const key = DESTINATION_DESCRIPTOR_KEYS[destination.instanceType];
  return key ? SANDBOX_DESCRIPTORS[key] : null;
}

/** Labels for retired Vercel destinations that are still displayed from saved state. */
export const RETIRED_DESTINATION_LABELS = {
  small: 'Small',
  large: 'Medium',
  default: 'Provider default',
} as const;

export type RetiredDestinationInstance = keyof typeof RETIRED_DESTINATION_LABELS;

export const SANDBOX_DESCRIPTOR_BY_COMPUTE_INSTANCE: Record<
  SandboxComputeInstance,
  SandboxDescriptor
> = {
  'standard-3': SANDBOX_DESCRIPTORS['containers-standard-3'],
  'standard-4': SANDBOX_DESCRIPTORS['containers-standard-4'],
};
