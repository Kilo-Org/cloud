import { enrolledByocOwner } from './byoc/owner.js';
import { fetchAwsByocConnection } from './byoc/aws-credential-resolver.js';
import { TRPCError } from '@trpc/server';
import {
  billingPolicyAdmissionSchema,
  type BillingPolicyAdmission,
} from '@kilocode/container-usage';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import { withTimeout } from '@kilocode/worker-utils';
import {
  CLOUDFLARE_SANDBOX_SMALL_NATIVE_ALLOCATION,
  KILO_HOSTED_REVIEW_COMPUTE_REASON,
  SELECTABLE_SANDBOX_ALLOCATIONS,
  getSandboxAllocation,
  getSandboxAllocationInstance,
  getSandboxAllocationProvider,
  getSandboxAllocationRequest,
  isSandboxAllocationAvailable,
  reviewComputeAllocationReason,
  type CloudflareContainersInstance,
  type SandboxAllocation,
  type SandboxSelectionCapabilities,
} from '@kilocode/worker-utils/sandbox-allocation';
import { providerSupports } from '@kilocode/worker-utils/sandbox-provider-capabilities';
import { PROVIDER_DESCRIPTORS } from './shared/sandbox-provider.js';
import { getDefaultSandboxDestination, isOrgInList } from './sandbox-id.js';
import {
  CODE_REVIEW_CONTAINERS_BILLING_SERVICE,
  containersBillingIdentity,
} from './container-usage-context.js';
import type { Env } from './types.js';

export { CODE_REVIEW_CONTAINERS_BILLING_SERVICE };

export { isSandboxAllocationAvailable } from '@kilocode/worker-utils/sandbox-allocation';

type SelectionOwner = { userId: string; orgId?: string };
/** The account whose enrollment decides eligibility; `undefined` fields are not consulted. */
type EligibilityOwner = { userId?: string; orgId?: string };

/**
 * Selection capabilities bundled with the inputs they were computed for, so a
 * reused snapshot is only honored for the same owner, capability and context.
 */
export type SandboxSelectionSnapshot = {
  readonly capabilities: SandboxSelectionCapabilities;
  readonly owner: Readonly<{ userId: string; orgId?: string }>;
  readonly capability?: SandboxAllocationCapability;
  readonly ctx?: SecretsExecutionContext;
};

/**
 * The account whose enrollment decides eligibility for an offer. Review compute
 * is an organization entitlement: the signed-in administrator's own allowlist
 * entry (or personal BYOC account) never grants it, because the review runs as
 * the code-review workload. Other capabilities keep the personal rule.
 */
function eligibilityOwnerFor(
  owner: SelectionOwner,
  capability: SandboxAllocationCapability | undefined
): EligibilityOwner {
  if (capability !== 'review') return owner;
  return owner.orgId === undefined ? {} : { orgId: owner.orgId };
}

export const RETIRED_SANDBOX_ALLOCATION_MESSAGE =
  'This sandbox allocation has been retired. Choose one of the available allocations.';

/**
 * Retired allocations a new session cannot choose. `cloudflare-shared` is gone
 * because every sandbox serves one workspace, and Vercel compute is retired.
 * `cloudflare-single` is the compatibility alias for the native containers
 * default.
 */
export function isRetiredSandboxAllocation(allocation: SandboxAllocation): boolean {
  return (
    allocation === 'cloudflare-shared' ||
    allocation === 'isolated-standard' ||
    allocation === 'vercel-small' ||
    allocation === 'vercel-large'
  );
}

/**
 * Provider tool capability a session needs from its sandbox image. `review`
 * publishes code-review output (gh/glab/bb and the GitHub review publisher MCP);
 * `remediation` opens security-remediation pull requests (gh/glab/bb). The
 * provider table owns which providers ship these tools. Code review keeps its
 * trusted `crv-` sandbox through session routing.
 */
export type SandboxAllocationCapability = 'review' | 'remediation';

export { KILO_HOSTED_REVIEW_COMPUTE_REASON as KILO_HOSTED_REVIEW_ALLOCATION_MESSAGE };

/** Uncharged default runs do not grant access to selectable sizes or the managed API. */
export function billingAllowsManagedSelection(admission: BillingPolicyAdmission): boolean {
  return admission.admitted && admission.policy !== 'shadow';
}

export function sandboxAllocationProviderCapabilityReason(
  allocation: SandboxAllocation,
  capability: SandboxAllocationCapability | undefined
): string | undefined {
  if (capability === undefined) return undefined;
  const provider = getSandboxAllocationProvider(allocation);
  // A review runs on the dedicated Kilo review container or the customer's own
  // BYOC compute. Kilo-hosted container sizes are not a review choice.
  if (capability === 'review') {
    const reviewReason = reviewComputeAllocationReason(allocation);
    if (reviewReason === undefined) return undefined;
    if (reviewReason === KILO_HOSTED_REVIEW_COMPUTE_REASON) return reviewReason;
  }
  if (providerSupports(provider, 'scmCliTools')) return undefined;
  const { label } = PROVIDER_DESCRIPTORS[provider];
  return capability === 'review'
    ? `${label} sandboxes do not include the code-review publishing tools`
    : `${label} sandboxes do not include the security-remediation command-line tools`;
}

export function sandboxAllocationUnavailableReason(
  env: Env,
  owner: EligibilityOwner,
  allocation: SandboxAllocation,
  capability?: SandboxAllocationCapability
): string | undefined {
  const capabilityReason = sandboxAllocationProviderCapabilityReason(allocation, capability);
  if (capabilityReason) return capabilityReason;
  const provider = getSandboxAllocationProvider(allocation);
  switch (provider) {
    case 'aws-ec2':
      return enrolledByocOwner(env.BYOC_AWS_IDS, owner) === undefined
        ? 'Configure AWS BYOC in Cloud Agent settings to use AWS compute'
        : undefined;
    case 'cloudflare':
      return undefined;
    case 'vercel':
      return RETIRED_SANDBOX_ALLOCATION_MESSAGE;
    case 'cloudflare-containers':
      return undefined;
    default: {
      const exhaustive: never = provider;
      return `Sandbox allocation provider ${String(exhaustive)} is not supported`;
    }
  }
}

export async function getSandboxSelectionCapabilities(
  env: Env,
  owner: SelectionOwner,
  options?: {
    capability?: SandboxAllocationCapability;
    /** The invocation's context, for a secret read's bundle revalidation. */
    ctx?: SecretsExecutionContext;
  }
): Promise<SandboxSelectionCapabilities> {
  const capability = options?.capability;
  // A review always belongs to an organization. Return no review offer before
  // any billing lookup, so a paid personal account cannot receive review
  // compute through the paid-container path.
  if (capability === 'review' && owner.orgId === undefined) {
    return {
      enabled: false,
      defaultDestination: getDefaultSandboxDestination(env, owner),
      options: [],
    };
  }
  const eligibility = eligibilityOwnerFor(owner, capability);
  // An owner in this set keeps Kilo-hosted container sizes without a per-size
  // billing check; the set never carries AWS BYOC enrollment (see the helper).
  const billingExemptFromContainers = selectionExemptFromContainerBilling(env, eligibility);

  // Report every selectable allocation with its unavailability reasons so the
  // picker can show disabled entries; a reason-bearing option is unavailable.
  const offered = SELECTABLE_SANDBOX_ALLOCATIONS.filter(
    allocation =>
      getSandboxAllocationProvider(allocation) !== 'aws-ec2' ||
      enrolledByocOwner(env.BYOC_AWS_IDS, eligibility) !== undefined
  );
  // Every AWS size shares one connection, so read it once for the whole offer.
  // Start the independent BYOC readiness fetch before the container billing
  // lookups so both I/O paths overlap. Only start it when at least one AWS EC2
  // option is otherwise selectable, so the shared promise is always awaited and
  // an ineligible capability does not trigger an unused BYOC RPC.
  const offeredAwsAllocations = offered.filter(
    allocation => getSandboxAllocationProvider(allocation) === 'aws-ec2'
  );
  const awsReadyPromise = offeredAwsAllocations.some(
    allocation =>
      sandboxAllocationUnavailableReason(env, eligibility, allocation, capability) === undefined
  )
    ? awsConnectionReady(env, eligibility, options?.ctx)
    : undefined;
  const candidates = await Promise.all(
    offered.map(async allocation => {
      let unavailableReason = sandboxAllocationUnavailableReason(
        env,
        eligibility,
        allocation,
        capability
      );
      if (
        getSandboxAllocationProvider(allocation) === 'aws-ec2' &&
        unavailableReason === undefined &&
        awsReadyPromise !== undefined &&
        !(await awsReadyPromise)
      ) {
        unavailableReason = 'AWS compute setup is not ready';
      }
      const instance = getSandboxAllocationInstance(allocation);
      // A review never runs on a Kilo-hosted container size, so its policy reason
      // is final. A billing lookup would replace that reason and a billing outage
      // would fail the whole offer, including the trusted ledger prepare that
      // drops the saved size to the default.
      // Billing enrollment is service-scoped; use the same identity as usage recording.
      if (
        capability !== 'review' &&
        !billingExemptFromContainers &&
        instance !== undefined &&
        !billingAllowsManagedSelection(
          await billingPolicyForOwner(env, owner, containersBillingIdentity(instance).service)
        )
      ) {
        unavailableReason = 'Paid compute billing is not enabled for this sandbox size';
      }
      return {
        allocation: getSandboxAllocationRequest(allocation),
        ...(unavailableReason ? { unavailableReason } : {}),
      };
    })
  );
  // A review defaults to the dedicated review container; its policy decides
  // whether the picker finds that default placement available. BYOC offers stay
  // independent of the container policy. A billing lookup failure leaves the
  // default offer to the trusted dispatcher instead of failing the picker.
  const hasAvailableCandidate = candidates.some(candidate => !candidate.unavailableReason);
  const reviewContainerAdmitted =
    capability === 'review' && !hasAvailableCandidate && !billingExemptFromContainers
      ? await reviewContainerAdmittedForOwner(env, eligibility)
      : false;
  const enabled = billingExemptFromContainers || reviewContainerAdmitted || hasAvailableCandidate;
  return {
    enabled,
    defaultDestination: getDefaultSandboxDestination(env, owner),
    options: enabled ? candidates : [],
  };
}

/**
 * Fetches selection capabilities together with the identity they were computed
 * for, so later checks can verify a reused snapshot before trusting it.
 */
export async function getSandboxSelectionSnapshot(
  env: Env,
  owner: SelectionOwner,
  options?: {
    capability?: SandboxAllocationCapability;
    ctx?: SecretsExecutionContext;
  }
): Promise<SandboxSelectionSnapshot> {
  const capabilities = await getSandboxSelectionCapabilities(env, owner, options);
  return {
    capabilities,
    owner: {
      userId: owner.userId,
      ...(owner.orgId === undefined ? {} : { orgId: owner.orgId }),
    },
    ...(options?.capability === undefined ? {} : { capability: options.capability }),
    ...(options?.ctx === undefined ? {} : { ctx: options.ctx }),
  };
}

export function matchesSandboxSelectionSnapshot(
  snapshot: SandboxSelectionSnapshot,
  owner: SelectionOwner,
  options?: {
    capability?: SandboxAllocationCapability;
    ctx?: SecretsExecutionContext;
  }
): boolean {
  return (
    snapshot.owner.userId === owner.userId &&
    snapshot.owner.orgId === owner.orgId &&
    snapshot.capability === options?.capability &&
    snapshot.ctx === options?.ctx
  );
}

/**
 * Reuses a snapshot only when it was computed for exactly this query; a
 * mismatched snapshot is ignored and the capabilities are fetched fresh.
 */
export async function resolveSandboxSelectionSnapshot(
  env: Env,
  owner: SelectionOwner,
  options?: {
    capability?: SandboxAllocationCapability;
    ctx?: SecretsExecutionContext;
  },
  snapshot?: SandboxSelectionSnapshot
): Promise<SandboxSelectionSnapshot> {
  if (snapshot !== undefined && matchesSandboxSelectionSnapshot(snapshot, owner, options)) {
    return snapshot;
  }
  return getSandboxSelectionSnapshot(env, owner, options);
}

/**
 * Whether one AWS BYOC allocation is available for a code review: the
 * organization is enrolled, the provider supports review tools, and its AWS
 * connection is ready. It never consults the dedicated container policy,
 * because callers use it only to resolve a saved BYOC placement.
 */
export async function isReviewByocAllocationAvailable(
  env: Env,
  owner: SelectionOwner,
  allocation: SandboxAllocation,
  ctx?: SecretsExecutionContext
): Promise<boolean> {
  if (getSandboxAllocationProvider(allocation) !== 'aws-ec2') return false;
  const eligibility = eligibilityOwnerFor(owner, 'review');
  if (eligibility.orgId === undefined) return false;
  if (sandboxAllocationUnavailableReason(env, eligibility, allocation, 'review') !== undefined) {
    return false;
  }
  return awsConnectionReady(env, eligibility, ctx);
}

async function reviewContainerAdmittedForOwner(
  env: Env,
  eligibility: EligibilityOwner
): Promise<boolean> {
  if (eligibility.orgId === undefined) return false;
  try {
    return billingAllowsManagedSelection(
      await billingPolicyForOwner(
        env,
        { userId: eligibility.userId ?? '', orgId: eligibility.orgId },
        CODE_REVIEW_CONTAINERS_BILLING_SERVICE
      )
    );
  } catch {
    return false;
  }
}

/**
 * Whether the owner may use Kilo-hosted container sizes without the per-size
 * billing check: an explicit selection allowlist entry. A review passes only the organization here (see
 * `eligibilityOwnerFor`); other offers keep the personal rule.
 *
 * AWS BYOC enrollment is deliberately absent. Enrollment means the owner may
 * connect its own EC2 account, never that Kilo stops billing its hosted
 * containers to that owner's account or to nobody. A ready AWS connection
 * enables its own EC2 options through `awsReady`, and an unready one enables
 * nothing.
 */
export function selectionExemptFromContainerBilling(
  env: Env,
  eligibility: EligibilityOwner
): boolean {
  return (
    isOrgInList(env.SANDBOX_SELECTION_IDS, eligibility.userId) ||
    isOrgInList(env.SANDBOX_SELECTION_IDS, eligibility.orgId)
  );
}

/**
 * The container-billing exemption for exactly the eligibility account a
 * capability consults, matching the predicate that produced a selection
 * snapshot.
 */
export function selectionExemptFromContainerBillingFor(
  env: Env,
  owner: SelectionOwner,
  capability: SandboxAllocationCapability | undefined
): boolean {
  return selectionExemptFromContainerBilling(env, eligibilityOwnerFor(owner, capability));
}

/** Whether one Kilo-hosted container instance may be selected by this owner. */
export async function containerInstanceBillingAdmitted(
  env: Env,
  owner: SelectionOwner,
  instance: CloudflareContainersInstance
): Promise<boolean> {
  if (selectionExemptFromContainerBilling(env, owner)) return true;
  return billingAllowsManagedSelection(
    await billingPolicyForOwner(env, owner, containersBillingIdentity(instance).service)
  );
}

async function awsConnectionReady(
  env: Env,
  owner: EligibilityOwner,
  ctx?: SecretsExecutionContext
): Promise<boolean> {
  const subject =
    owner.orgId !== undefined
      ? { organizationId: owner.orgId }
      : owner.userId !== undefined
        ? { userId: owner.userId }
        : undefined;
  if (subject === undefined) return false;
  try {
    const connection = await fetchAwsByocConnection(env, subject, undefined, ctx);
    return connection.setupStatus === 'ready';
  } catch {
    return false;
  }
}

export async function billingPolicyForOwner(
  env: Env,
  owner: SelectionOwner,
  service: string
): Promise<BillingPolicyAdmission> {
  let cause: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      return billingPolicyAdmissionSchema.parse(
        await withTimeout(
          env.CONTAINER_USAGE_METER.getBillingPolicy({
            service,
            subject: owner.orgId
              ? { type: 'org', id: owner.orgId }
              : { type: 'user', id: owner.userId },
          }),
          1_000,
          'Compute billing policy lookup timed out'
        )
      );
    } catch (error) {
      cause = error;
    }
  }
  throw new TRPCError({
    code: 'SERVICE_UNAVAILABLE',
    message: 'Could not check compute billing eligibility. Try again shortly.',
    cause,
  });
}

export async function assertSandboxAllocationAvailable(
  env: Env,
  owner: SelectionOwner,
  allocation: SandboxAllocation,
  capability?: SandboxAllocationCapability,
  ctx?: SecretsExecutionContext,
  precomputedSnapshot?: SandboxSelectionSnapshot
): Promise<void> {
  // Retired explicit choices are rejected with a specific reason; a saved value
  // is skipped before this check and falls through to the default.
  if (isRetiredSandboxAllocation(allocation)) {
    throw new TRPCError({ code: 'BAD_REQUEST', message: RETIRED_SANDBOX_ALLOCATION_MESSAGE });
  }
  const capabilities = (
    await resolveSandboxSelectionSnapshot(
      env,
      owner,
      {
        ...(capability ? { capability } : {}),
        ...(ctx === undefined ? {} : { ctx }),
      },
      precomputedSnapshot
    )
  ).capabilities;
  if (!capabilities.enabled) {
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'Sandbox selection is not enabled for this owner',
    });
  }
  if (isSandboxAllocationAvailable(capabilities, allocation)) return;
  const effectiveAllocation =
    allocation === 'cloudflare-single' ? CLOUDFLARE_SANDBOX_SMALL_NATIVE_ALLOCATION : allocation;
  const option = capabilities.options.find(
    candidate => getSandboxAllocation(candidate.allocation) === effectiveAllocation
  );
  throw new TRPCError({
    code: 'BAD_REQUEST',
    message:
      option?.unavailableReason ??
      sandboxAllocationUnavailableReason(env, owner, effectiveAllocation, capability) ??
      'Sandbox allocation is unavailable',
  });
}
