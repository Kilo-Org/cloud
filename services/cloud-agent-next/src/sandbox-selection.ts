import { enrolledByocVercelOwner } from './byoc/vercel-owner.js';
import { enrolledByocOwner } from './byoc/owner.js';
import { fetchAwsByocConnection } from './byoc/aws-credential-resolver.js';
import {
  ByocCredentialMissingError,
  fetchByocVercelEnrollment,
  fetchByocVercelEnrollmentForUser,
  type ByocVercelEnrollment,
} from './byoc/vercel-credential-resolver.js';
import { vercelRuntimeBaseDigest } from './byoc/vercel-runtime-base.js';
import { TRPCError } from '@trpc/server';
import { billingModeSchema, type BillingMode } from '@kilocode/container-usage';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import { withTimeout } from '@kilocode/worker-utils';
import {
  CLOUDFLARE_SANDBOX_SMALL_NATIVE_ALLOCATION,
  SELECTABLE_SANDBOX_ALLOCATIONS,
  getSandboxAllocation,
  getSandboxAllocationInstance,
  getSandboxAllocationProvider,
  getSandboxAllocationRequest,
  isSandboxAllocationAvailable,
  type SandboxAllocation,
  type SandboxSelectionCapabilities,
} from '@kilocode/worker-utils/sandbox-allocation';
import { providerSupports } from '@kilocode/worker-utils/sandbox-provider-capabilities';
import { PROVIDER_DESCRIPTORS } from './shared/sandbox-provider.js';
import { getDefaultSandboxDestination, isOrgInList } from './sandbox-id.js';
import { containersBillingIdentity } from './container-usage-context.js';
import { logger } from './logger.js';
import type { Env } from './types.js';

export { isSandboxAllocationAvailable } from '@kilocode/worker-utils/sandbox-allocation';

type SelectionOwner = { userId: string; orgId?: string };
/** The account whose enrollment decides eligibility; `undefined` fields are not consulted. */
type EligibilityOwner = { userId?: string; orgId?: string };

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

export type SessionRepositoryType = 'github' | 'gitlab' | 'bitbucket' | 'git';

export const RETIRED_SANDBOX_ALLOCATION_MESSAGE =
  'This sandbox allocation has been retired. Choose one of the available allocations.';

/**
 * Retired allocations a new session cannot choose. `cloudflare-shared` is gone
 * because every sandbox serves one workspace. `cloudflare-single` is the
 * compatibility alias for the native containers default.
 */
export function isRetiredSandboxAllocation(allocation: SandboxAllocation): boolean {
  return allocation === 'cloudflare-shared' || allocation === 'isolated-standard';
}

/**
 * Provider tool capability a session needs from its sandbox image. `review`
 * publishes code-review output (gh/glab/bb and the GitHub review publisher MCP);
 * `remediation` opens security-remediation pull requests (gh/glab/bb). The
 * provider table owns which providers ship these tools. A Vercel snapshot from
 * an older base lacks them, so `vercelRuntimeUpgradeReason` gates it. Code
 * review keeps its trusted `crv-` sandbox through session routing.
 */
export type SandboxAllocationCapability = 'review' | 'remediation';

const VERCEL_NOT_ENROLLED_REASON =
  'Configure Vercel BYOC in Cloud Agent settings to use Vercel compute';
const VERCEL_NOT_READY_REASON = 'Vercel compute setup is not ready';
export const VERCEL_RUNTIME_UPGRADE_REASON =
  'This session needs a newer Vercel runtime. In Cloud Agent settings, open Compute and choose "Upgrade runtime".';

/**
 * A snapshot from an older base can lack the tools a capability needs. The stored
 * digest names the base of the snapshot that sessions use; a missing one is old.
 */
export async function vercelRuntimeUpgradeReason(
  enrollment: Pick<ByocVercelEnrollment, 'runtimeDigest'>,
  capability: SandboxAllocationCapability | undefined
): Promise<string | undefined> {
  if (capability === undefined) return undefined;
  if (enrollment.runtimeDigest === (await vercelRuntimeBaseDigest())) return undefined;
  return VERCEL_RUNTIME_UPGRADE_REASON;
}

/** Allocation-time form of `vercelRuntimeUpgradeReason` for an explicit choice. */
export async function assertVercelRuntimeSupports(
  enrollment: Pick<ByocVercelEnrollment, 'runtimeDigest'>,
  capability: SandboxAllocationCapability | undefined
): Promise<void> {
  const reason = await vercelRuntimeUpgradeReason(enrollment, capability);
  if (reason) throw new TRPCError({ code: 'BAD_REQUEST', message: reason });
}

export const KILO_HOSTED_REVIEW_ALLOCATION_MESSAGE =
  'Kilo-hosted container sizes are not available for code reviews. Choose Kilo default or a BYOC allocation.';

export function sandboxAllocationProviderCapabilityReason(
  allocation: SandboxAllocation,
  capability: SandboxAllocationCapability | undefined
): string | undefined {
  if (capability === undefined) return undefined;
  const provider = getSandboxAllocationProvider(allocation);
  // A review runs on the dedicated Kilo review container or the customer's own
  // BYOC compute. Kilo-hosted container sizes are not a review choice.
  if (capability === 'review' && provider === 'cloudflare-containers') {
    return KILO_HOSTED_REVIEW_ALLOCATION_MESSAGE;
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
  capability?: SandboxAllocationCapability,
  vercelUnavailableReason?: string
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
      if (enrolledByocVercelOwner(env, owner) === undefined) {
        return VERCEL_NOT_ENROLLED_REASON;
      }
      return vercelUnavailableReason;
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
    repositoryType?: SessionRepositoryType;
    capability?: SandboxAllocationCapability;
    vercelUnavailableReason?: string;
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
  const awsReady = offered.some(
    allocation => getSandboxAllocationProvider(allocation) === 'aws-ec2'
  )
    ? await awsConnectionReady(env, eligibility, options?.ctx)
    : true;
  const candidates = await Promise.all(
    offered.map(async allocation => {
      let unavailableReason = sandboxAllocationUnavailableReason(
        env,
        eligibility,
        allocation,
        capability,
        options?.vercelUnavailableReason
      );
      if (
        getSandboxAllocationProvider(allocation) === 'aws-ec2' &&
        unavailableReason === undefined &&
        !awsReady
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
        (await billingModeForOwner(env, owner, containersBillingIdentity(instance).service)) !==
          'paid'
      ) {
        unavailableReason = 'Paid compute billing is not enabled for this sandbox size';
      }
      return {
        allocation: getSandboxAllocationRequest(allocation),
        ...(unavailableReason ? { unavailableReason } : {}),
      };
    })
  );
  const enabled =
    billingExemptFromContainers || candidates.some(candidate => !candidate.unavailableReason);
  return {
    enabled,
    defaultDestination: getDefaultSandboxDestination(env, owner),
    options: enabled ? candidates : [],
  };
}

/**
 * Whether the owner may use Kilo-hosted container sizes without the per-size
 * billing check: an explicit selection allowlist entry or a Vercel BYOC
 * enrollment. A review passes only the organization here (see
 * `eligibilityOwnerFor`); other offers keep the personal rule.
 *
 * AWS BYOC enrollment is deliberately absent. Enrollment means the owner may
 * connect its own EC2 account, never that Kilo stops billing its hosted
 * containers to that owner's account or to nobody. A ready AWS connection
 * enables its own EC2 options through `awsReady`, and an unready one enables
 * nothing.
 */
function selectionExemptFromContainerBilling(env: Env, eligibility: EligibilityOwner): boolean {
  return (
    isOrgInList(env.SANDBOX_SELECTION_IDS, eligibility.userId) ||
    isOrgInList(env.SANDBOX_SELECTION_IDS, eligibility.orgId) ||
    enrolledByocVercelOwner(env, eligibility) !== undefined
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

export async function billingModeForOwner(
  env: Env,
  owner: SelectionOwner,
  service: string
): Promise<BillingMode> {
  let cause: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      return billingModeSchema.parse(
        await withTimeout(
          env.CONTAINER_USAGE_METER.getBillingMode({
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

export type VercelSelectionReadiness = {
  vercelUnavailableReason?: string;
};

export async function resolveVercelSelectionReadiness(
  env: Env,
  owner: SelectionOwner,
  capability?: SandboxAllocationCapability,
  ctx?: SecretsExecutionContext
): Promise<VercelSelectionReadiness> {
  // A review reads the organization's enrollment; the administrator's own
  // Vercel account never decides whether an organization's review can use it.
  const byocOwner = enrolledByocVercelOwner(env, eligibilityOwnerFor(owner, capability));
  if (byocOwner === undefined) return {};
  let enrollment: ByocVercelEnrollment;
  try {
    enrollment =
      byocOwner.organizationId !== undefined
        ? await fetchByocVercelEnrollment(env, byocOwner.organizationId, ctx)
        : await fetchByocVercelEnrollmentForUser(env, byocOwner.userId, ctx);
  } catch (error) {
    // A review hides a Vercel allocation either way, but an unexpected lookup
    // failure must be distinguishable from an enrollment that is not ready. A
    // missing credential is the expected "not enrolled" answer, not a failure.
    if (capability === 'review' && !(error instanceof ByocCredentialMissingError)) {
      logger
        .withFields({
          logTag: 'vercel_selection_readiness_lookup_failed',
          orgId: owner.orgId ?? '(personal)',
          error: error instanceof Error ? error.message : String(error),
        })
        .warn('Vercel selection readiness lookup failed');
    }
    return { vercelUnavailableReason: VERCEL_NOT_READY_REASON };
  }
  if (enrollment.setupStatus !== 'ready')
    return { vercelUnavailableReason: VERCEL_NOT_READY_REASON };
  const upgradeReason = await vercelRuntimeUpgradeReason(enrollment, capability);
  return upgradeReason ? { vercelUnavailableReason: upgradeReason } : {};
}

export async function assertSandboxAllocationAvailable(
  env: Env,
  owner: SelectionOwner,
  allocation: SandboxAllocation,
  repositoryType?: SessionRepositoryType,
  capability?: SandboxAllocationCapability,
  ctx?: SecretsExecutionContext
): Promise<void> {
  // Retired explicit choices are rejected with a specific reason; a saved value
  // is skipped before this check and falls through to the default.
  if (isRetiredSandboxAllocation(allocation)) {
    throw new TRPCError({ code: 'BAD_REQUEST', message: RETIRED_SANDBOX_ALLOCATION_MESSAGE });
  }
  // A review needs the publishing tools in its snapshot, so a Vercel allocation
  // carries the same runtime readiness as the settings picker. A session without
  // a tool capability, or one that stays on another provider, keeps the static
  // check and reads no Vercel credential.
  const readiness =
    capability === 'review' && getSandboxAllocationProvider(allocation) === 'vercel'
      ? await resolveVercelSelectionReadiness(env, owner, capability, ctx)
      : {};
  const capabilities = await getSandboxSelectionCapabilities(env, owner, {
    ...(repositoryType ? { repositoryType } : {}),
    ...(capability ? { capability } : {}),
    ...readiness,
    ...(ctx === undefined ? {} : { ctx }),
  });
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
      option?.repositoryUnavailableReason ??
      sandboxAllocationUnavailableReason(
        env,
        owner,
        effectiveAllocation,
        capability,
        readiness.vercelUnavailableReason
      ) ??
      'Sandbox allocation is unavailable',
  });
}
