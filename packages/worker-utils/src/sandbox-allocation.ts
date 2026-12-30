import {
  type ALLOCATION_REQUESTS,
  getSandboxAllocationProvider,
  isSelectableSandboxAllocation,
  type SandboxAllocation,
  type SelectableSandboxAllocation,
} from '@kilocode/app-shared/cloud-agent';
import { providerSupports } from './sandbox-provider-capabilities';

export {
  ALLOCATION_REQUESTS,
  CLOUDFLARE_CONTAINERS_DEFAULT_ALLOCATION,
  CLOUDFLARE_CONTAINERS_DEFAULT_INSTANCE,
  CLOUDFLARE_CONTAINERS_INSTANCES,
  CLOUDFLARE_CONTAINERS_SETUP_ALLOCATION,
  CLOUDFLARE_SANDBOX_SMALL_NATIVE_ALLOCATION,
  SELECTABLE_SANDBOX_ALLOCATIONS,
  allocationSupportsMultiRepository,
  getAwsEc2AllocationInstanceType,
  getSandboxAllocation,
  getSandboxAllocationInstance,
  getSandboxAllocationKey,
  getSandboxAllocationProvider,
  getSandboxAllocationRequest,
  isSandboxAllocationAvailable,
  isSelectableSandboxAllocation,
  normalizeSandboxAllocation,
  sandboxAllocationInputSchema,
  sandboxAllocationRequestSchema,
  sandboxAllocationRequiresControlPlane,
  sandboxAllocationSchema,
  sandboxDestinationSchema,
  sandboxSelectionCapabilitiesSchema,
  selectableSandboxAllocationInputSchema,
  type CloudflareContainersInstance,
  type SandboxAllocation,
  type SandboxAllocationInput,
  type SandboxAllocationRequest,
  type SandboxDestination,
  type SandboxSelectionCapabilities,
  type SelectableSandboxAllocation,
  type SelectableSandboxAllocationRequest,
} from '@kilocode/app-shared/cloud-agent';

type AllocationProvider<A extends SandboxAllocation> =
  (typeof ALLOCATION_REQUESTS)[A]['provider']['id'];

/**
 * Selectable allocations whose provider is not Kilo-hosted containers, so the
 * false branch of {@link isReviewComputeAllocation} is truthful.
 */
export type ReviewComputeAllocation = {
  [A in SelectableSandboxAllocation]: AllocationProvider<A> extends 'cloudflare-containers'
    ? never
    : A;
}[SelectableSandboxAllocation];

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
