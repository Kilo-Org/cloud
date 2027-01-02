import * as z from 'zod';
import { AWS_EC2_INSTANCE_TYPES, type AwsEc2InstanceType } from './aws-ec2-instance-types';

export {
  AWS_EC2_INSTANCE_TYPE,
  AWS_EC2_INSTANCE_TYPES,
  type AwsEc2InstanceType,
} from './aws-ec2-instance-types';

/**
 * Canonical sandbox presentation contract shared by web, mobile, and the
 * Cloud Agent Worker. This module owns the allocation catalog, capacity
 * tables, sandbox descriptors, provider labels, formatting, and selection
 * ordering so every surface reads the same truth.
 */

/** Every persisted and selectable Cloud Agent sandbox allocation. */
export const sandboxAllocationSchema = z.enum([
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
]);

export type SandboxAllocation = z.infer<typeof sandboxAllocationSchema>;

/** Sandbox provider ids in the allocation catalog. */
export type SandboxProviderId = 'cloudflare' | 'vercel' | 'cloudflare-containers' | 'aws-ec2';

/** x86 sizes the picker and sandbox info show. The instance itself reports its type. */
export const AWS_EC2_INSTANCE_CAPACITY: Readonly<
  Record<AwsEc2InstanceType, { vcpus: number; memoryGib: number }>
> = {
  'm7i.large': { vcpus: 2, memoryGib: 8 },
  'c7i.large': { vcpus: 2, memoryGib: 4 },
  'c7i.xlarge': { vcpus: 4, memoryGib: 8 },
  'm7i.xlarge': { vcpus: 4, memoryGib: 16 },
};

/**
 * Shared wire contracts for the container and code-review compute billing
 * status endpoints. Both apps/web and services/cloud-agent-next parse these
 * responses, so the schemas live together to prevent enum drift.
 */
export const containerBillingModeSchema = z.enum(['shadow', 'paid']);
export type ContainerBillingMode = z.infer<typeof containerBillingModeSchema>;

export const computeBillingPolicySchema = z.enum(['charged', 'exempt', 'shadow']);
export type ComputeBillingPolicy = z.infer<typeof computeBillingPolicySchema>;

export const codeReviewBillingPlacementSchema = z.enum(['dedicated', 'byoc']);
export type CodeReviewBillingPlacement = z.infer<typeof codeReviewBillingPlacementSchema>;

/** `GET /internal/containers/billing/:type/:id/:instance` response body. */
export const containersBillingStatusSchema = z.object({
  billingMode: containerBillingModeSchema,
  policy: computeBillingPolicySchema.optional(),
  admitted: z.boolean().optional(),
});
export type ContainersBillingStatus = z.infer<typeof containersBillingStatusSchema>;

/** `GET /internal/code-review/billing/:type/:id` response body. */
export const codeReviewBillingStatusSchema = z.object({
  enabled: z.boolean(),
  policy: computeBillingPolicySchema.optional(),
  admitted: z.boolean().optional(),
  placement: codeReviewBillingPlacementSchema.optional(),
});
export type CodeReviewBillingStatus = z.infer<typeof codeReviewBillingStatusSchema>;

export const SANDBOX_USAGE_SKUS = {
  SandboxContainment: 'cloud-agent-standard-2026-07',
  SandboxSmallContainment: 'cloud-agent-small-2026-07',
  SandboxContainersStandard3: 'cloud-agent-containers-standard-3-2026-09',
  SandboxContainersStandard4: 'cloud-agent-containers-standard-4-2026-09',
  SandboxContainersCodeReview: 'cloud-agent-code-review-2026-07',
} as const;

export type SandboxClassName = keyof typeof SANDBOX_USAGE_SKUS;

export type SandboxCapacity = { vcpu: number; memoryMiB: number; diskMB: number };

export type ContainersBillingClassName =
  | 'SandboxContainersStandard3'
  | 'SandboxContainersStandard4'
  | 'SandboxContainersCodeReview';

export type LegacySandboxClassName = Exclude<SandboxClassName, ContainersBillingClassName>;

// Production values mirror services/cloud-agent-next/wrangler.jsonc.
// Development intentionally uses different named instance types and does not query Analytics.
export const SANDBOX_CAPACITIES: Record<LegacySandboxClassName, SandboxCapacity> = {
  SandboxContainment: { vcpu: 4, memoryMiB: 12_288, diskMB: 20_000 },
  SandboxSmallContainment: { vcpu: 2, memoryMiB: 6_144, diskMB: 20_000 },
};

// One `SandboxContainers` Durable Object serves every instance size, so there is no per-size
// wrangler class; these billing classes carry the instance-keyed metering capacity.
export const CONTAINERS_BILLING_CAPACITIES: Record<ContainersBillingClassName, SandboxCapacity> = {
  SandboxContainersStandard3: { vcpu: 2, memoryMiB: 8_192, diskMB: 16_000 },
  SandboxContainersStandard4: { vcpu: 4, memoryMiB: 12_288, diskMB: 20_000 },
  SandboxContainersCodeReview: { vcpu: 1, memoryMiB: 4_096, diskMB: 8_000 },
};

export const CLOUD_AGENT_SERVICE = 'cloud-agent-next';
export const CLOUD_AGENT_SERVICE_PREFIX = `${CLOUD_AGENT_SERVICE}-`;
export const CLOUD_AGENT_CONTAINERS_SERVICE_PREFIX = `${CLOUD_AGENT_SERVICE}-sandbox-containers-`;

export const CLOUD_AGENT_SANDBOX_SERVICE = `${CLOUD_AGENT_SERVICE}-sandbox`;
export const CLOUD_AGENT_SANDBOX_SMALL_SERVICE = `${CLOUD_AGENT_SERVICE}-sandbox-small`;
export const CLOUD_AGENT_SANDBOX_DIND_SERVICE = `${CLOUD_AGENT_SERVICE}-sandbox-dind`;
export const CLOUD_AGENT_SANDBOX_CODE_REVIEW_SERVICE = `${CLOUD_AGENT_SERVICE}-sandbox-code-review`;
export const CLOUD_AGENT_SANDBOX_CODE_REVIEW_CONTAINMENT_SERVICE = `${CLOUD_AGENT_SANDBOX_CODE_REVIEW_SERVICE}-containment`;

export const CODE_REVIEW_ORIGIN = 'code-review';
export const CODE_REVIEW_SANDBOX_ID_PREFIX = 'crv-';

export function isCloudAgentService(service: string): boolean {
  return service === CLOUD_AGENT_SERVICE || service.startsWith(CLOUD_AGENT_SERVICE_PREFIX);
}

export function isCloudAgentContainersService(service: string): boolean {
  return service.startsWith(CLOUD_AGENT_CONTAINERS_SERVICE_PREFIX);
}

export const CLOUD_AGENT_CONTAINER_CLASSES = {
  'standard-3': 'SandboxContainersStandard3',
  'standard-4': 'SandboxContainersStandard4',
} as const;

type ContainerSkus = {
  [
    Instance in keyof typeof CLOUD_AGENT_CONTAINER_CLASSES
  ]: (typeof SANDBOX_USAGE_SKUS)[(typeof CLOUD_AGENT_CONTAINER_CLASSES)[Instance]];
};

export const CLOUD_AGENT_CONTAINER_SKUS = Object.fromEntries(
  Object.entries(CLOUD_AGENT_CONTAINER_CLASSES).map(([instance, className]) => [
    instance,
    SANDBOX_USAGE_SKUS[className],
  ])
) as ContainerSkus;

export function usageServiceForSandboxClass(sandboxClassName: SandboxClassName): string {
  const suffix = sandboxClassName.replace(/([a-z])([A-Z])/g, '$1-$2').toLowerCase();
  return `${CLOUD_AGENT_SERVICE}-${suffix}`;
}

export function isContainersBillingClassName(
  sandboxClassName: SandboxClassName
): sandboxClassName is ContainersBillingClassName {
  return Object.hasOwn(CONTAINERS_BILLING_CAPACITIES, sandboxClassName);
}

export function billingCapacityForSandboxClass(
  sandboxClassName: SandboxClassName
): SandboxCapacity {
  if (isContainersBillingClassName(sandboxClassName)) {
    return CONTAINERS_BILLING_CAPACITIES[sandboxClassName];
  }
  return SANDBOX_CAPACITIES[sandboxClassName];
}

export const CODE_REVIEW_CONTAINERS_BILLING_SERVICE = usageServiceForSandboxClass(
  'SandboxContainersCodeReview'
);

const SANDBOX_CLASS_BY_USAGE_SERVICE = new Map<string, SandboxClassName>(
  (Object.keys(SANDBOX_USAGE_SKUS) as SandboxClassName[]).map(className => [
    usageServiceForSandboxClass(className),
    className,
  ])
);

const LEGACY_SMALL_SANDBOX_CAPACITY: SandboxCapacity = {
  vcpu: 2,
  memoryMiB: 6_144,
  diskMB: 10_000,
};

const LEGACY_CODE_REVIEW_CONTAINMENT_CAPACITY: SandboxCapacity = {
  vcpu: 1,
  memoryMiB: 4_096,
  diskMB: 20_000,
};

/**
 * Resolves the metering capacity for any production container usage service name,
 * including legacy sandbox services and the current containers billing classes.
 */
export function sandboxCapacityForService(service: string): SandboxCapacity | null {
  const className = SANDBOX_CLASS_BY_USAGE_SERVICE.get(service);
  if (className !== undefined) return billingCapacityForSandboxClass(className);
  switch (service) {
    case 'gastown':
    case CLOUD_AGENT_SANDBOX_SERVICE:
      return SANDBOX_CAPACITIES.SandboxContainment;
    case CLOUD_AGENT_SANDBOX_SMALL_SERVICE:
    case CLOUD_AGENT_SANDBOX_DIND_SERVICE:
      return LEGACY_SMALL_SANDBOX_CAPACITY;
    case CLOUD_AGENT_SANDBOX_CODE_REVIEW_SERVICE:
      return CONTAINERS_BILLING_CAPACITIES.SandboxContainersCodeReview;
    case CLOUD_AGENT_SANDBOX_CODE_REVIEW_CONTAINMENT_SERVICE:
      return LEGACY_CODE_REVIEW_CONTAINMENT_CAPACITY;
    default:
      return null;
  }
}

export const MEBIBYTE_BYTES = 1024 ** 2;
export const MEGABYTE_BYTES = 1_000_000;

export type ContainerCapacity = {
  vcpu: number;
  memoryBytes: number;
  diskBytes: number;
};

export const containerUsageMetadataSchema = z
  .record(z.string().min(1).max(64), z.string().max(512))
  .refine(
    metadata => Object.keys(metadata).length <= 16,
    'Metadata may contain at most 16 entries'
  );

export const cloudAgentDurableObjectIdSchema = z.string().trim().min(1).max(256);

/**
 * Provider identity envelope for billing reconciliation. Only validates the
 * durable object id so legacy rows with non-string capacity fields still parse.
 */
export const cloudAgentProviderIdentityMetadataSchema = z
  .object({ durable_object_id: cloudAgentDurableObjectIdSchema })
  .passthrough();

/** Container usage metadata written by the Cloud Agent billing producer. */
export const cloudAgentContainerMetadataSchema = z
  .object({
    durable_object_id: cloudAgentDurableObjectIdSchema,
    container_class: z.string().optional(),
    vcpu: z.string().optional(),
    memory_mib: z.string().optional(),
    disk_mb: z.string().optional(),
  })
  .passthrough();

export function containerCapacityFromUnits(units: {
  vcpu: number;
  memoryMiB: number;
  diskMB: number;
}): ContainerCapacity | null {
  const { vcpu, memoryMiB, diskMB } = units;
  if (
    !Number.isInteger(vcpu) ||
    vcpu <= 0 ||
    !Number.isInteger(memoryMiB) ||
    memoryMiB <= 0 ||
    !Number.isInteger(diskMB) ||
    diskMB <= 0
  ) {
    return null;
  }
  return {
    vcpu,
    memoryBytes: memoryMiB * MEBIBYTE_BYTES,
    diskBytes: diskMB * MEGABYTE_BYTES,
  };
}

export function parseRecordedContainerCapacity(
  metadata: { vcpu?: string; memory_mib?: string; disk_mb?: string } | null | undefined
): ContainerCapacity | null {
  if (!metadata) return null;
  return containerCapacityFromUnits({
    vcpu: Number(metadata.vcpu),
    memoryMiB: Number(metadata.memory_mib),
    diskMB: Number(metadata.disk_mb),
  });
}

export function buildCloudAgentContainerMetadata(input: {
  containerClass: string;
  durableObjectId: string;
  capacity: SandboxCapacity;
  origin?: string;
  billingUserId?: string;
}): Record<string, string> {
  const { capacity } = input;
  return {
    container_class: input.containerClass,
    durable_object_id: input.durableObjectId,
    vcpu: String(capacity.vcpu),
    memory_mib: String(capacity.memoryMiB),
    ...('diskMB' in capacity ? { disk_mb: String(capacity.diskMB) } : {}),
    ...(input.origin ? { origin: input.origin } : {}),
    ...(input.billingUserId ? { billingUserId: input.billingUserId } : {}),
  };
}

export function containerCapacityForService(service: string): ContainerCapacity | null {
  const capacity = sandboxCapacityForService(service);
  if (!capacity) return null;
  return containerCapacityFromUnits(capacity);
}

export function formatContainerCapacity(capacity: { vcpu: number; memoryBytes: number }): string {
  return `${capacity.vcpu} vCPU / ${capacity.memoryBytes / 1024 ** 3} GiB`;
}

export function sharedContainerCapacity(services: Set<string>): ContainerCapacity | null {
  let shared: ContainerCapacity | null = null;
  for (const service of services) {
    const capacity = containerCapacityForService(service);
    if (!capacity) return null;
    if (
      shared &&
      (shared.vcpu !== capacity.vcpu ||
        shared.memoryBytes !== capacity.memoryBytes ||
        shared.diskBytes !== capacity.diskBytes)
    ) {
      return null;
    }
    shared = capacity;
  }
  return shared;
}

/**
 * Cloudflare instance types offered for DO-managed containers. The allocation
 * `instanceType` is the physical instance the container starts with, so the
 * picker and the provider launch size cannot drift.
 */
export const CLOUDFLARE_CONTAINERS_INSTANCES = ['standard-3', 'standard-4'] as const;

export type CloudflareContainersInstance = (typeof CLOUDFLARE_CONTAINERS_INSTANCES)[number];

/**
 * Allocations a new session may choose. The legacy Cloudflare Sandbox SDK
 * allocations (`cloudflare-single`, `cloudflare-shared`, `isolated-standard`)
 * and the Vercel BYOC allocations (`vercel-small`, `vercel-large`) stay in
 * {@link sandboxAllocationSchema} so persisted sessions, settings and triggers
 * still decode, but they are retired for new compute.
 */
export const SELECTABLE_SANDBOX_ALLOCATIONS = [
  'cloudflare-containers-standard-3',
  'cloudflare-containers-standard-4',
  'aws-ec2-4g',
  'aws-ec2-8g',
  'aws-ec2-8g-4vcpu',
  'aws-ec2-16g',
] as const satisfies readonly SandboxAllocation[];

/** Allocation auto-routed containers sessions run when the owner picks nothing. */
export const CLOUDFLARE_CONTAINERS_DEFAULT_ALLOCATION = 'cloudflare-containers-standard-3' as const;

/**
 * Allocation provisioned for environment setup sessions. Build pricing and
 * session provisioning both read this key so the quoted setup size cannot
 * drift from the provisioned one.
 */
export const CLOUDFLARE_CONTAINERS_SETUP_ALLOCATION =
  'cloudflare-containers-standard-4' as const satisfies SandboxAllocation;

/**
 * Native containers size for new sessions that would have used Cloudflare
 * sandbox small: 2 vCPU / 8 GiB. Existing sessions keep their stored runtime.
 */
export const CLOUDFLARE_SANDBOX_SMALL_NATIVE_ALLOCATION =
  'cloudflare-containers-standard-3' as const satisfies SandboxAllocation;

export type SelectableSandboxAllocation = (typeof SELECTABLE_SANDBOX_ALLOCATIONS)[number];

const cloudflareAllocationRequestSchema = z
  .object({
    provider: z.object({ id: z.literal('cloudflare'), account: z.literal('kilo') }).strict(),
    instanceType: z.enum(['single', 'shared', 'isolated-standard']),
  })
  .strict();

/** Legacy decode only: Vercel BYOC compute is retired. */
const vercelAllocationRequestSchema = z
  .object({
    provider: z.object({ id: z.literal('vercel'), account: z.literal('byoc') }).strict(),
    instanceType: z.enum(['small', 'large']),
  })
  .strict();

const containersAllocationRequestSchema = z
  .object({
    provider: z
      .object({ id: z.literal('cloudflare-containers'), account: z.literal('kilo') })
      .strict(),
    instanceType: z.enum(CLOUDFLARE_CONTAINERS_INSTANCES),
  })
  .strict();

const awsEc2AllocationRequestSchema = z
  .object({
    provider: z.object({ id: z.literal('aws-ec2'), account: z.literal('byoc') }).strict(),
    instanceType: z.enum(AWS_EC2_INSTANCE_TYPES),
  })
  .strict();

export const sandboxAllocationRequestSchema = z.union([
  awsEc2AllocationRequestSchema,
  cloudflareAllocationRequestSchema,
  vercelAllocationRequestSchema,
  containersAllocationRequestSchema,
]);

export type SandboxAllocationRequest = z.infer<typeof sandboxAllocationRequestSchema>;

type CloudflareContainersAllocationRequest = z.infer<typeof containersAllocationRequestSchema>;

type AwsEc2AllocationRequest = z.infer<typeof awsEc2AllocationRequestSchema>;

function isContainersAllocationRequest(
  request: SandboxAllocationRequest
): request is CloudflareContainersAllocationRequest {
  return request.provider.id === 'cloudflare-containers';
}

function isAwsEc2AllocationRequest(
  request: SandboxAllocationRequest
): request is AwsEc2AllocationRequest {
  return request.provider.id === 'aws-ec2';
}

const selectableSandboxAllocationRequestSchema = z.union([
  awsEc2AllocationRequestSchema,
  containersAllocationRequestSchema,
]);

export type SelectableSandboxAllocationRequest = z.infer<
  typeof selectableSandboxAllocationRequestSchema
>;

export const ALLOCATION_REQUESTS = {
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
  // Legacy decode only: one sandbox serves one workspace, so nothing creates a
  // shared sandbox.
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
} as const satisfies Record<SandboxAllocation, SandboxAllocationRequest>;

/** Physical instance of {@link CLOUDFLARE_CONTAINERS_DEFAULT_ALLOCATION}. */
export const CLOUDFLARE_CONTAINERS_DEFAULT_INSTANCE: CloudflareContainersInstance =
  ALLOCATION_REQUESTS[CLOUDFLARE_CONTAINERS_DEFAULT_ALLOCATION].instanceType;

export function getSandboxAllocationRequest<T extends SandboxAllocation>(allocation: T) {
  return ALLOCATION_REQUESTS[allocation];
}

type SandboxDestinationLike = Readonly<{
  provider: Readonly<{ id: string; account: string }>;
  instanceType: string;
}>;

const destinationLikeSchema = z.object({
  provider: z.object({ id: z.string(), account: z.string() }),
  instanceType: z.string(),
});

export function getSandboxAllocationKey(
  allocation: SandboxAllocationRequest | SandboxDestinationLike
): string {
  return `${allocation.provider.id}:${allocation.provider.account}:${allocation.instanceType}`;
}

const ALLOCATION_BY_KEY = new Map<string, SandboxAllocation>(
  (Object.keys(ALLOCATION_REQUESTS) as SandboxAllocation[]).map(
    (allocation): [string, SandboxAllocation] => [
      getSandboxAllocationKey(ALLOCATION_REQUESTS[allocation]),
      allocation,
    ]
  )
);

export function getSandboxAllocation(value: unknown): SandboxAllocation | undefined {
  const allocation = sandboxAllocationSchema.safeParse(value);
  if (allocation.success) return allocation.data;
  const destination = destinationLikeSchema.safeParse(value);
  if (!destination.success) return undefined;
  return ALLOCATION_BY_KEY.get(getSandboxAllocationKey(destination.data));
}

/**
 * The Cloudflare container instance a DO-managed containers allocation runs.
 * `undefined` for every other provider, whose sandbox shape is not an instance type.
 */
export function getSandboxAllocationInstance(
  allocation: SandboxAllocation | undefined
): CloudflareContainersInstance | undefined {
  if (allocation === undefined) return undefined;
  const request = ALLOCATION_REQUESTS[allocation];
  return isContainersAllocationRequest(request) ? request.instanceType : undefined;
}

/**
 * The EC2 instance type an allocation launches. Every other provider returns
 * `undefined`. A stored provider configuration without a type keeps the launch
 * template default, which is the legacy `aws-ec2-8g` size.
 */
export function getAwsEc2AllocationInstanceType(
  allocation: SandboxAllocation | undefined
): AwsEc2InstanceType | undefined {
  if (allocation === undefined) return undefined;
  const request = ALLOCATION_REQUESTS[allocation];
  return isAwsEc2AllocationRequest(request) ? request.instanceType : undefined;
}

export const sandboxAllocationInputSchema = z.union([
  sandboxAllocationRequestSchema,
  sandboxAllocationSchema.transform(allocation => getSandboxAllocationRequest(allocation)),
]);

export type SandboxAllocationInput = z.input<typeof sandboxAllocationInputSchema>;

export const selectableSandboxAllocationInputSchema = z.union([
  selectableSandboxAllocationRequestSchema,
  z
    .enum(SELECTABLE_SANDBOX_ALLOCATIONS)
    .transform(allocation => getSandboxAllocationRequest(allocation)),
]);

export const sandboxDestinationSchema = z.union([
  awsEc2AllocationRequestSchema,
  cloudflareAllocationRequestSchema.extend({
    instanceType: z.enum(['single', 'shared', 'isolated-standard', 'devcontainer']),
  }),
  vercelAllocationRequestSchema.extend({ instanceType: z.enum(['small', 'large', 'default']) }),
  containersAllocationRequestSchema,
]);

export type SandboxDestination = z.infer<typeof sandboxDestinationSchema>;

export function isSelectableSandboxAllocation(
  allocation: string | undefined
): allocation is SelectableSandboxAllocation {
  return (
    allocation !== undefined &&
    (SELECTABLE_SANDBOX_ALLOCATIONS as readonly string[]).includes(allocation)
  );
}

export function getSandboxAllocationProvider(allocation: SandboxAllocation): SandboxProviderId {
  return ALLOCATION_REQUESTS[allocation].provider.id;
}

/**
 * A multi-repository environment keeps every repository in one workspace, so it
 * needs a sandbox that one session owns. The retired shared Cloudflare sandbox
 * cannot give it one. Every provider can: the shared SCM proxy selects each
 * repository's capability from the request URL.
 */
export function allocationSupportsMultiRepository(allocation: SandboxAllocation): boolean {
  return allocation !== 'cloudflare-shared';
}

/**
 * Every provider except the legacy Cloudflare Sandbox exists only on the control
 * plane, so its allocations force a control-plane session. Cloudflare allocations pick the
 * sandbox shape only and leave the plane decision to the session origin.
 */
export function sandboxAllocationRequiresControlPlane(
  allocation: SandboxAllocation | undefined
): boolean {
  return allocation !== undefined && getSandboxAllocationProvider(allocation) !== 'cloudflare';
}

export const sandboxSelectionCapabilitiesSchema = z
  .object({
    enabled: z.boolean(),
    /** Where a session runs when nothing is saved or chosen. Reported even when selection is disabled. */
    defaultDestination: sandboxDestinationSchema.optional(),
    /**
     * Where a new session in the requested repository runs: the saved repository
     * override, else the saved owner default, else `defaultDestination`. Present
     * only when the request named a repository type.
     */
    effectiveDestination: sandboxDestinationSchema.optional(),
    // A Worker deployed before a retirement can still offer the retired allocation.
    // Drop that option instead of failing the whole response.
    options: z
      .array(
        z.object({
          allocation: sandboxAllocationInputSchema,
          unavailableReason: z.string().optional(),
          repositoryUnavailableReason: z.string().optional(),
        })
      )
      .transform(options =>
        options.flatMap(option => {
          const allocation = selectableSandboxAllocationRequestSchema.safeParse(option.allocation);
          return allocation.success ? [{ ...option, allocation: allocation.data }] : [];
        })
      ),
  })
  .refine(value => value.enabled || value.options.length === 0, {
    message: 'Disabled sandbox selection must not expose options',
    path: ['options'],
  });

export type SandboxSelectionCapabilities = z.infer<typeof sandboxSelectionCapabilitiesSchema>;

/**
 * The compatibility alias for the retired Cloudflare sandbox small allocation.
 * New compute runs on the native containers size; persisted values still decode.
 */
export function normalizeSandboxAllocation(allocation: SandboxAllocation): SandboxAllocation {
  return allocation === 'cloudflare-single'
    ? CLOUDFLARE_SANDBOX_SMALL_NATIVE_ALLOCATION
    : allocation;
}

export function isSandboxAllocationAvailable(
  capabilities: SandboxSelectionCapabilities,
  allocation: SandboxAllocation
): boolean {
  const requested = normalizeSandboxAllocation(allocation);
  return (
    capabilities.enabled &&
    capabilities.options.some(
      option =>
        getSandboxAllocation(option.allocation) === requested &&
        option.unavailableReason === undefined &&
        option.repositoryUnavailableReason === undefined
    )
  );
}

export type SandboxComputeInstance = 'standard-3' | 'standard-4';

/**
 * Observed runtime sandbox types accepted by the shared status schema.
 */
export type ObservedSandboxType =
  | 'shared'
  | 'isolated-small'
  | 'isolated-standard'
  | 'code-review'
  | 'devcontainer'
  | 'containers-standard-3'
  | 'containers-standard-4'
  | 'unknown';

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
    return SANDBOX_DESCRIPTORS[sandboxType as SandboxDescriptorKey] ?? SANDBOX_DESCRIPTORS.unknown;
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
  destination: SandboxDestinationLike
): SandboxDescriptor | null {
  if (!Object.hasOwn(DESTINATION_DESCRIPTOR_KEYS, destination.instanceType)) return null;
  const key =
    DESTINATION_DESCRIPTOR_KEYS[destination.instanceType as SandboxDestination['instanceType']];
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

const SANDBOX_PROVIDER_LABELS = {
  cloudflare: 'Cloudflare',
  'cloudflare-containers': 'Cloudflare Containers',
  vercel: 'Vercel',
  'aws-ec2': 'AWS EC2',
} as const satisfies Record<SandboxProviderId, string>;

export function formatSandboxProviderName(provider: Readonly<{ id: string }>): string {
  return Object.hasOwn(SANDBOX_PROVIDER_LABELS, provider.id)
    ? (SANDBOX_PROVIDER_LABELS[provider.id as SandboxProviderId] ?? provider.id)
    : provider.id;
}

export function formatSandboxProvider(provider: Readonly<{ id: string; account: string }>): string {
  const account = provider.account === 'byoc' ? 'BYOC' : 'Kilo';
  return `${account} · ${formatSandboxProviderName(provider)}`;
}

/**
 * Splits an instance into the capacity every provider can be compared by and the
 * tenancy tier only the provider names on top of it.
 */
function getSandboxInstanceLabels(destination: SandboxDestinationLike): {
  capacity: string;
  tier?: string;
} {
  const awsCapacity = Object.hasOwn(AWS_EC2_INSTANCE_CAPACITY, destination.instanceType)
    ? AWS_EC2_INSTANCE_CAPACITY[destination.instanceType as AwsEc2InstanceType]
    : undefined;
  const descriptor = sandboxDescriptorForDestination(destination);
  const destinationLabel = descriptor
    ? descriptor.label
    : Object.hasOwn(RETIRED_DESTINATION_LABELS, destination.instanceType)
      ? RETIRED_DESTINATION_LABELS[destination.instanceType as RetiredDestinationInstance]
      : undefined;
  const name = awsCapacity
    ? `${awsCapacity.vcpus} vCPU · ${awsCapacity.memoryGib} GiB`
    : (destinationLabel ?? destination.instanceType);
  const service = descriptor?.service;
  const containerCapacity = service ? containerCapacityForService(service) : null;
  const capacity = containerCapacity ? formatContainerCapacity(containerCapacity) : null;
  return capacity ? { capacity, tier: name } : { capacity: name };
}

export function formatSandboxCapacity(destination: SandboxDestinationLike): string {
  return getSandboxInstanceLabels(destination).capacity;
}

export function formatSandboxInstance(destination: SandboxDestinationLike): string {
  const { capacity, tier } = getSandboxInstanceLabels(destination);
  return tier ? `${capacity} · ${tier}` : capacity;
}

export function formatSandboxDestination(destination: SandboxDestinationLike | undefined): string {
  if (!destination) return 'Default';
  return `${formatSandboxProvider(destination.provider)} · ${formatSandboxInstance(destination)}`;
}

export function formatSandboxDestinationForAllocation(allocation: SandboxAllocation): string {
  return formatSandboxDestination(ALLOCATION_REQUESTS[allocation]);
}

export type DefaultSandboxDescription = Readonly<{ summary: string; full: string }>;

/** Names the destination a session uses when Automatic is selected. */
export function describeDefaultSandbox(
  destination: SandboxDestinationLike | undefined
): DefaultSandboxDescription | undefined {
  if (!destination) return undefined;
  const provider = formatSandboxProviderName(destination.provider);
  return {
    summary: `${provider} · ${formatSandboxCapacity(destination)}`,
    full: `${provider} · ${formatSandboxInstance(destination)}`,
  };
}

type SandboxSelectionOptionLike = {
  allocation: unknown;
  unavailableReason?: string;
  repositoryUnavailableReason?: string;
};

/**
 * The capability options the picker may offer, in display order: BYOC accounts
 * first, then provider id, keeping each provider's Worker order.
 */
export function getSandboxSelectionOptions<T extends SandboxSelectionOptionLike>(
  capabilities: { enabled: boolean; options: readonly T[] } | undefined
): T[] {
  if (!capabilities?.enabled) return [];
  return capabilities.options
    .filter(
      option =>
        option.unavailableReason === undefined && option.repositoryUnavailableReason === undefined
    )
    .map((option, index) => {
      const allocation = getSandboxAllocation(option.allocation);
      if (allocation !== undefined) {
        return { option, index, provider: ALLOCATION_REQUESTS[allocation].provider };
      }
      const destination = destinationLikeSchema.safeParse(option.allocation);
      return {
        option,
        index,
        provider: destination.success ? destination.data.provider : null,
      };
    })
    .sort((left, right) => {
      const leftRank = left.provider === null ? 2 : left.provider.account === 'byoc' ? 0 : 1;
      const rightRank = right.provider === null ? 2 : right.provider.account === 'byoc' ? 0 : 1;
      if (leftRank !== rightRank) return leftRank - rightRank;
      if (left.provider !== null && right.provider !== null) {
        const providerOrder = left.provider.id.localeCompare(right.provider.id);
        if (providerOrder !== 0) return providerOrder;
      }
      return left.index - right.index;
    })
    .map(entry => entry.option);
}

export type SandboxAllocationChoice = Readonly<{
  allocation: SelectableSandboxAllocation;
  provider: string;
  instance: string;
  summary: string;
  unavailableReason?: string;
}>;

export type SandboxAllocationGroup = Readonly<{
  provider: string;
  choices: readonly SandboxAllocationChoice[];
}>;

function toChoice(
  allocation: SelectableSandboxAllocation,
  destination: SandboxDestinationLike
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
  capabilities: { enabled: boolean; options: readonly SandboxSelectionOptionLike[] } | undefined
): SandboxAllocationChoice[] {
  return getSandboxSelectionOptions(capabilities).flatMap(option => {
    const allocation = getSandboxAllocation(option.allocation);
    if (!allocation || !isSelectableSandboxAllocation(allocation)) return [];
    return [toChoice(allocation, ALLOCATION_REQUESTS[allocation])];
  });
}

export function groupChoicesByProvider<T extends { provider: string }>(
  choices: readonly T[]
): Array<{ provider: string; choices: T[] }> {
  const groups: { provider: string; choices: T[] }[] = [];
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
