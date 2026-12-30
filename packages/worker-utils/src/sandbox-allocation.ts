import { z } from 'zod';
import { sandboxAllocationSchema, type SandboxAllocation } from '@kilocode/app-shared/cloud-agent';
import { AWS_EC2_INSTANCE_TYPES, type AwsEc2InstanceType } from './aws-ec2';
import { providerSupports, type SandboxProviderId } from './sandbox-provider-capabilities';

export { sandboxAllocationSchema, type SandboxAllocation };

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

const allocationRequests = {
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

type AllocationProvider<A extends SandboxAllocation> =
  (typeof allocationRequests)[A]['provider']['id'];

/**
 * Selectable allocations whose provider is not Kilo-hosted containers, so the
 * false branch of {@link isReviewComputeAllocation} is truthful.
 */
export type ReviewComputeAllocation = {
  [A in SelectableSandboxAllocation]: AllocationProvider<A> extends 'cloudflare-containers'
    ? never
    : A;
}[SelectableSandboxAllocation];

/** Physical instance of {@link CLOUDFLARE_CONTAINERS_DEFAULT_ALLOCATION}. */
export const CLOUDFLARE_CONTAINERS_DEFAULT_INSTANCE: CloudflareContainersInstance =
  allocationRequests[CLOUDFLARE_CONTAINERS_DEFAULT_ALLOCATION].instanceType;

export function getSandboxAllocationRequest<T extends SandboxAllocation>(allocation: T) {
  return allocationRequests[allocation];
}

export function getSandboxAllocationKey(
  allocation: SandboxAllocationRequest | SandboxDestination
): string {
  return `${allocation.provider.id}:${allocation.provider.account}:${allocation.instanceType}`;
}

export function getSandboxAllocation(
  request: SandboxAllocationRequest
): SandboxAllocation | undefined {
  const key = getSandboxAllocationKey(request);
  return sandboxAllocationSchema.options.find(
    allocation => getSandboxAllocationKey(allocationRequests[allocation]) === key
  );
}

/**
 * The Cloudflare container instance a DO-managed containers allocation runs.
 * `undefined` for every other provider, whose sandbox shape is not an instance type.
 */
export function getSandboxAllocationInstance(
  allocation: SandboxAllocation | undefined
): CloudflareContainersInstance | undefined {
  if (allocation === undefined) return undefined;
  const request = allocationRequests[allocation];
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
  const request = allocationRequests[allocation];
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
  return allocationRequests[allocation].provider.id;
}

export const KILO_HOSTED_REVIEW_COMPUTE_REASON =
  'Kilo-hosted container sizes are not available for code reviews. Choose Kilo default or a BYOC allocation.';

export const UNSUPPORTED_REVIEW_COMPUTE_PROVIDER_REASON =
  'This compute provider is not available for code reviews. Choose Kilo default or a supported BYOC allocation.';

/**
 * The one owner of review allocation eligibility: the allocation must be
 * selectable, must not be a Kilo-hosted containers size, and its provider must
 * ship the SCM command-line tools reviews publish with.
 */
export function isReviewComputeAllocation(
  allocation: SandboxAllocation | undefined
): allocation is ReviewComputeAllocation {
  if (allocation === undefined || !isSelectableSandboxAllocation(allocation)) return false;
  const provider = getSandboxAllocationProvider(allocation);
  return provider !== 'cloudflare-containers' && providerSupports(provider, 'scmCliTools');
}

/**
 * Why an allocation cannot run a code review: undefined only for review-eligible
 * allocations, the hosted-container reason for Kilo-hosted sizes, and the
 * unsupported-provider reason otherwise.
 */
export function reviewComputeAllocationReason(
  allocation: SandboxAllocation | undefined
): string | undefined {
  if (isReviewComputeAllocation(allocation)) return undefined;
  if (
    allocation !== undefined &&
    isSelectableSandboxAllocation(allocation) &&
    getSandboxAllocationProvider(allocation) === 'cloudflare-containers'
  ) {
    return KILO_HOSTED_REVIEW_COMPUTE_REASON;
  }
  return UNSUPPORTED_REVIEW_COMPUTE_PROVIDER_REASON;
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
