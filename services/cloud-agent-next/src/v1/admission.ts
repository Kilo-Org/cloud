import { and, eq, isNull, sql } from 'drizzle-orm';
import type { BillingPolicyAdmission, ComputeBillingPolicy } from '@kilocode/container-usage';
import {
  CLOUDFLARE_CONTAINERS_DEFAULT_ALLOCATION,
  CLOUDFLARE_CONTAINERS_INSTANCES,
  getSandboxAllocation,
  getSandboxAllocationInstance,
  type SandboxAllocation,
} from '@kilocode/worker-utils/sandbox-allocation';
import { findKiloUserPepper } from '@kilocode/worker-utils/kilo-token-auth';
import { hasEffectiveOrganizationAccess } from '@kilocode/worker-utils/organization-membership';
import { readSandboxV1Allowlist, sandboxV1AllowlistAdmits } from '@kilocode/uts-contracts';
import { cloud_agent_worktrees } from '@kilocode/db/schema';
import { readEnvironmentReference, verifyProfileOwnership } from '@kilocode/cloud-agent-profile';
import { CLOUD_AGENT_INSUFFICIENT_CREDITS_MESSAGE } from '@kilocode/app-shared/cloud-agent';
import { TRPCError } from '@trpc/server';
import type { WorkspaceSpecRecord } from '../control-plane/sandbox/workspace-spec.js';
import { matchesFactorySandbox, verifyFactoryGrant } from './factory-workflow.js';
import type { EnvironmentBuildTarget } from '../environment-build/target.js';
import { getPgDb } from '../db/pg.js';
import { validateBalanceOnly } from '../balance-validation.js';
import { billingPolicyForOwner, billingAllowsManagedSelection } from '../sandbox-selection.js';
import { containersBillingIdentity } from '../container-usage-context.js';
import { logControlDiagnostic } from '../sandbox-control/diagnostics.js';
import { errorDetails } from '../telemetry/error-diagnostics.js';
import type { SandboxProviderBinding } from '../sandbox-provider-binding.js';
import { SandboxProviderBindingSchema } from '../sandbox-provider-binding.js';
import { byocOwnerFields, enrolledByocOwner, type ByocOwner } from '../byoc/owner.js';
import { ByocAwsProviderError, fetchAwsByocConnection } from '../byoc/aws-credential-resolver.js';
import type { Env } from '../types.js';
import {
  PUBLIC_SANDBOX_PROVIDERS,
  allocationForProviderSize,
  internalProviderOf,
  sizesForProvider,
  type V1Provider,
  type V1Size,
} from '../sandbox-v1-catalog.js';
import { V1Failure, forbidden, invalid } from './errors.js';
import type { RecordedBillingAdmission } from '../shared/recorded-billing-admission.js';
import type { AccountAdmissionContext } from '../container-account-admission.js';

export { PROVIDER_SIZES, sizeOf } from '../sandbox-v1-catalog.js';
export type { V1Provider, V1Size } from '../sandbox-v1-catalog.js';

/** The policy admission a fresh managed compute lookup returned, before it is recorded. */
export type FreshBillingAdmission = { policy: ComputeBillingPolicy; admitted: true };

/** The admitted billing generation a workspace lease recorded for its current allocation. */
export type RecordedWorkspaceBillingAdmission = RecordedBillingAdmission;

/** The caller of one `/v1` request, after both auth ports agree on it. */
export type V1Principal = { userId: string; orgId: string | null };

/** A resolved, admitted placement: the concrete allocation and the binding it runs on. */
export type V1ResolvedPlacement = {
  provider: V1Provider;
  allocation: SandboxAllocation;
  binding: SandboxProviderBinding;
};

/** How long one payer's entitlement reads stay cached in the isolate. */
const ENTITLEMENT_TTL_MS = 60_000;
const ENTITLEMENT_CACHE_LIMIT = 1024;
const entitlementCache = new Map<string, { credentialId: string | null; at: number }>();

type BillingPolicyCacheEntry = { admission: BillingPolicyAdmission; at: number };

/** How long one payer's resolved managed-compute billing policy stays cached in the isolate. */
const BILLING_POLICY_TTL_MS = 60_000;
const BILLING_POLICY_CACHE_LIMIT = 1024;
const billingPolicyCache = new Map<string, BillingPolicyCacheEntry>();

function billingPolicyKey(env: Env, principal: V1Principal, service: string): string {
  const subject = principal.orgId === null ? `user:${principal.userId}` : `org:${principal.orgId}`;
  return `${env.ENVIRONMENT}:${service}:${subject}`;
}

/** Clears all cached billing-policy lookups in this isolate. */
export function clearBillingPolicyCache(): void {
  billingPolicyCache.clear();
}

/**
 * Resolves one payer's managed-compute billing policy, caching resolved admissions briefly.
 * A stale entry is dropped before a lookup so an outage stays retryable without a failed lookup
 * evicting a fresher concurrent success.
 * Returns a cached admission synchronously so hot checks avoid an extra async hop; a miss
 * falls through to the async lookup.
 */
function cachedBillingPolicyForOwner(
  env: Env,
  principal: V1Principal,
  service: string
): BillingPolicyAdmission | Promise<BillingPolicyAdmission> {
  const key = billingPolicyKey(env, principal, service);
  const cached = billingPolicyCache.get(key);
  if (cached !== undefined && Date.now() - cached.at < BILLING_POLICY_TTL_MS) {
    return cached.admission;
  }
  return loadBillingPolicyForOwner(env, principal, service, key);
}

async function loadBillingPolicyForOwner(
  env: Env,
  principal: V1Principal,
  service: string,
  key: string
): Promise<BillingPolicyAdmission> {
  // Drop any expired entry before awaiting so a failed load cannot evict a fresher
  // concurrent success that stores the same key while this lookup is in flight.
  billingPolicyCache.delete(key);
  const admission = await billingPolicyForOwner(
    env,
    {
      userId: principal.userId,
      ...(principal.orgId === null ? {} : { orgId: principal.orgId }),
    },
    service
  );
  billingPolicyCache.delete(key);
  if (billingPolicyCache.size >= BILLING_POLICY_CACHE_LIMIT) {
    const oldest = billingPolicyCache.keys().next();
    if (!oldest.done) billingPolicyCache.delete(oldest.value);
  }
  billingPolicyCache.set(key, { admission, at: Date.now() });
  return admission;
}

function logRefusal(
  event: string,
  fields: Record<string, string | number | boolean | null | undefined>
): void {
  logControlDiagnostic(event, fields, 'warn');
}

export function sandboxV1Enabled(env: Env, principal: V1Principal): boolean {
  return sandboxV1AllowlistAdmits(
    readSandboxV1Allowlist(env.SANDBOX_V1_ENABLED_IDS),
    principal.userId,
    principal.orgId
  );
}

/** The rollout gate: refuse before any PG or DO write, and log one structured refusal. */
export function assertSandboxV1Enabled(env: Env, principal: V1Principal): void {
  if (sandboxV1Enabled(env, principal)) return;
  logRefusal('cloud_agent_sandbox_v1_admission_refused', {
    reason: 'rollout_not_enabled',
    hasOrganization: principal.orgId !== null,
  });
  throw forbidden('sandbox_v1_not_enabled', 'The sandbox API is not enabled for this account');
}

/**
 * The live account gate. It reads the app account directly, never through the container
 * concurrency switch, so a blocked account cannot keep running compute.
 */
export async function assertAccountHealthy(
  env: Env,
  userId: string,
  accountAdmission?: AccountAdmissionContext
): Promise<void> {
  let account: { exists: boolean; blocked: boolean } | undefined;
  try {
    if (accountAdmission !== undefined) {
      account = await accountAdmission.read(userId);
    } else {
      const found = await findKiloUserPepper(env.HYPERDRIVE.connectionString, userId);
      account =
        found === null || found === undefined
          ? undefined
          : { exists: true, blocked: found.blocked };
    }
  } catch (error) {
    logControlDiagnostic(
      'cloud_agent_account_check_unavailable',
      { reason: 'account_check_unavailable', ...errorDetails(error) },
      'warn'
    );
    throw new V1Failure(503, 'account_check_unavailable', 'Account status is unavailable', {
      retryable: true,
      retryAfterSeconds: 2,
    });
  }
  if (!account || !account.exists || account.blocked) {
    logRefusal('cloud_agent_sandbox_v1_admission_refused', { reason: 'account_blocked' });
    throw forbidden('account_blocked', 'The account cannot use sandbox compute');
  }
}

type LiveIdentityAdmission = { ok: true } | { ok: false; reason: string; retryable: boolean };

/**
 * The shared live identity gate: a blocked account or a revoked organization member
 * cannot keep launching or renewing compute. A lookup outage is retryable, not a denial.
 */
async function assertOrganizationAccess(
  env: Env,
  principal: V1Principal,
  accountAdmission?: AccountAdmissionContext
): Promise<LiveIdentityAdmission> {
  const organizationId = principal.orgId;
  let membership: Promise<{ ok: true; member: boolean } | { ok: false }> | undefined;
  if (organizationId !== null) {
    try {
      membership = Promise.resolve(
        hasEffectiveOrganizationAccess(getPgDb(env), {
          kiloUserId: principal.userId,
          organizationId,
        })
      ).then(
        member => ({ ok: true as const, member: member === true }),
        () => ({ ok: false as const })
      );
    } catch {
      membership = Promise.resolve({ ok: false as const });
    }
  }
  try {
    await assertAccountHealthy(env, principal.userId, accountAdmission);
  } catch (error) {
    if (error instanceof V1Failure) {
      return { ok: false, reason: error.code, retryable: error.status === 503 };
    }
    throw error;
  }
  if (membership === undefined) return { ok: true };
  const result = await membership;
  if (!result.ok) {
    return { ok: false, reason: 'organization_membership_unavailable', retryable: true };
  }
  if (!result.member) return { ok: false, reason: 'organization_access_revoked', retryable: false };
  return { ok: true };
}

/** The billing service a managed containers allocation is metered under. */
export function managedComputeService(allocation: SandboxAllocation | undefined): string | null {
  const instance = getSandboxAllocationInstance(
    allocation ?? CLOUDFLARE_CONTAINERS_DEFAULT_ALLOCATION
  );
  return instance === undefined ? null : containersBillingIdentity(instance).service;
}

type ManagedComputeAdmission = {
  admitted: boolean;
  /** The raw meter policy when a lookup ran; absent for the legacy managed-compute allowlist. */
  policy?: ComputeBillingPolicy;
};

async function managedComputeAdmission(
  env: Env,
  principal: V1Principal,
  allocation?: SandboxAllocation
): Promise<ManagedComputeAdmission> {
  const managed = readSandboxV1Allowlist(env.SANDBOX_V1_MANAGED_COMPUTE_IDS);
  if (sandboxV1AllowlistAdmits(managed, principal.userId, principal.orgId)) {
    return { admitted: true };
  }
  const service = managedComputeService(allocation);
  if (service === null) return { admitted: false };
  try {
    const pending = cachedBillingPolicyForOwner(env, principal, service);
    const admission = pending instanceof Promise ? await pending : pending;
    return {
      admitted: billingAllowsManagedSelection(admission),
      policy: admission.policy,
    };
  } catch {
    throw new V1Failure(
      503,
      'billing_policy_unavailable',
      'Compute billing eligibility is unavailable',
      { retryable: true, retryAfterSeconds: 2 }
    );
  }
}

/** The compute balance requirement is skipped only for exempt or admitted shadow compute. */
export function managedComputeSkipsBalance(admission: BillingPolicyAdmission): boolean {
  return admission.policy === 'exempt' || (admission.policy === 'shadow' && admission.admitted);
}

function byocOwner(principal: V1Principal): ByocOwner {
  return principal.orgId === null
    ? { userId: principal.userId }
    : { organizationId: principal.orgId };
}

/**
 * The BYOC entitlement of a provider, cached briefly. A ready connection names the exact
 * credential the binding carries; an unenrolled or unfinished connection is not entitled.
 * A backend failure that a retry can fix leaves the connection unknown: it throws instead of
 * reading an unknown answer as "not entitled", so a lease recheck retries it within its window
 * rather than stopping a healthy sandbox.
 */
async function byocEntitlement(
  env: Env,
  principal: V1Principal
): Promise<{ credentialId: string; owner: ByocOwner } | null> {
  const key = `${env.ENVIRONMENT}:aws-ec2:${principal.orgId ?? `user:${principal.userId}`}`;
  const enrolled = enrolledByocOwner(env.BYOC_AWS_IDS, {
    userId: principal.userId,
    ...(principal.orgId === null ? {} : { orgId: principal.orgId }),
  });
  if (enrolled === undefined) {
    entitlementCache.delete(key);
    return null;
  }
  const cached = entitlementCache.get(key);
  if (cached !== undefined && Date.now() - cached.at < ENTITLEMENT_TTL_MS) {
    return cached.credentialId === null
      ? null
      : { credentialId: cached.credentialId, owner: byocOwner(principal) };
  }
  try {
    const owner = byocOwner(principal);
    const connection = await fetchAwsByocConnection(env, owner);
    const credentialId = connection.setupStatus === 'ready' ? connection.credentialId : null;
    entitlementCache.delete(key);
    if (entitlementCache.size >= ENTITLEMENT_CACHE_LIMIT) {
      const oldest = entitlementCache.keys().next();
      if (!oldest.done) entitlementCache.delete(oldest.value);
    }
    entitlementCache.set(key, { credentialId, at: Date.now() });
    return credentialId === null ? null : { credentialId, owner };
  } catch (error) {
    entitlementCache.delete(key);
    const retryable = byocLookupUnknown(error);
    // An owner with no connection is the ordinary absent state, not a lookup failure.
    const missing =
      error instanceof ByocAwsProviderError && error.reason === 'byoc_credential_missing';
    if (!missing) {
      logControlDiagnostic(
        'cloud_agent_byoc_entitlement_lookup_failed',
        {
          provider: 'aws-ec2',
          retryable,
          ...(error instanceof ByocAwsProviderError ? { reason: error.reason } : {}),
          ...errorDetails(error),
        },
        'warn'
      );
    }
    if (retryable) throw byocUnknownFailure();
    return null;
  }
}

/** The retryable refusal one BYOC lookup that cannot confirm its state answers. */
function byocUnknownFailure(): V1Failure {
  return new V1Failure(
    503,
    'byoc_entitlement_unavailable',
    'The compute connection state is unavailable',
    { retryable: true, retryAfterSeconds: 2 }
  );
}

/** A lookup failure a retry can fix: the connection state is unknown, not absent. */
function byocLookupUnknown(error: unknown): boolean {
  return error instanceof ByocAwsProviderError && error.retryable;
}

/** A provider listing omits a provider whose connection state is unknown right now. */
async function byocReady(
  env: Env,
  principal: V1Principal
): Promise<{ credentialId: string; owner: ByocOwner } | null> {
  try {
    return await byocEntitlement(env, principal);
  } catch {
    return null;
  }
}

function resolveAllocation(
  provider: V1Provider,
  size: V1Size | undefined
): SandboxAllocation | null {
  return allocationForProviderSize(provider, size);
}

/**
 * Resolves the exact final placement and proves it entitled. There is no free fallback: a
 * caller without BYOC or a managed-compute grant is refused before any write.
 */
export async function resolvePlacement(
  env: Env,
  principal: V1Principal,
  requested: { provider?: V1Provider; size?: V1Size }
): Promise<V1ResolvedPlacement> {
  const selection =
    requested.provider === undefined
      ? await defaultPlacement(env, principal, requested.size)
      : { provider: requested.provider };
  if ('refusal' in selection) {
    logRefusal('cloud_agent_sandbox_v1_admission_refused', {
      reason: selection.refusal,
      hasOrganization: principal.orgId !== null,
    });
    if (selection.refusal === 'unsupported_size') {
      throw invalid('unsupported_size', 'No entitled provider supports the requested size');
    }
    throw forbidden(
      'byoc_or_paid_compute_required',
      'Sandbox compute requires a ready BYOC connection or paid managed compute'
    );
  }
  const provider = selection.provider;
  const allocation = resolveAllocation(provider, requested.size);
  if (allocation === null) {
    logRefusal('cloud_agent_sandbox_v1_admission_refused', {
      reason: 'unsupported_size',
      provider,
      hasOrganization: principal.orgId !== null,
    });
    throw invalid(
      'unsupported_size',
      `The ${provider} provider supports sizes ${sizesForProvider(provider).join(', ')}`
    );
  }
  if (provider === 'kilo-managed') {
    const admission =
      'managedAdmission' in selection && selection.managedAdmission !== undefined
        ? selection.managedAdmission
        : await managedComputeAdmission(env, principal, allocation);
    if (!admission.admitted) {
      logRefusal('cloud_agent_sandbox_v1_admission_refused', {
        reason: 'managed_compute_not_paid',
        hasOrganization: principal.orgId !== null,
      });
      throw forbidden(
        'byoc_or_paid_compute_required',
        'Sandbox compute requires a ready BYOC connection or paid managed compute'
      );
    }
    return { provider, allocation, binding: { kind: internalProviderOf(provider) } };
  }
  const byoc = await byocEntitlement(env, principal);
  if (byoc === null) {
    logRefusal('cloud_agent_sandbox_v1_admission_refused', {
      reason: 'byoc_not_ready',
      provider,
      hasOrganization: principal.orgId !== null,
    });
    throw forbidden(
      'byoc_or_paid_compute_required',
      'Sandbox compute requires a ready BYOC connection or paid managed compute'
    );
  }
  return {
    provider,
    allocation,
    binding: {
      kind: provider,
      source: { kind: 'byoc', ...byocOwnerFields(byoc.owner), credentialId: byoc.credentialId },
    } as SandboxProviderBinding,
  };
}

type DefaultPlacement =
  | { provider: V1Provider; managedAdmission?: ManagedComputeAdmission }
  | { refusal: 'unsupported_size' | 'no_entitled_provider' };

/**
 * The provider a new create picks when the caller names none. Only providers that can serve the
 * requested size are candidates, so a compatible lookup that is unknown answers a retryable
 * refusal instead of falling through to a provider that would refuse the size. When some provider
 * is entitled but none supports the size, the request is refused as unsupported; when nothing is
 * entitled, compute is refused. Explicit providers and adopted bindings never come here.
 */
async function defaultPlacement(
  env: Env,
  principal: V1Principal,
  size: V1Size | undefined
): Promise<DefaultPlacement> {
  let unknown = false;
  let entitled = false;
  for (const provider of PUBLIC_SANDBOX_PROVIDERS) {
    const allocation = resolveAllocation(provider, size);
    let isEntitled: boolean;
    let managedAdmission: ManagedComputeAdmission | undefined;
    if (provider === 'kilo-managed') {
      managedAdmission = await managedComputeAdmission(env, principal, allocation ?? undefined);
      isEntitled = managedAdmission.admitted;
    } else {
      try {
        isEntitled = (await byocEntitlement(env, principal)) !== null;
      } catch (error) {
        if (!(error instanceof V1Failure)) throw error;
        // Only a provider that could serve the size makes the answer retryable; an unknown
        // lookup of an incompatible provider cannot change the outcome, so it stays definitive.
        if (allocation !== null) unknown = true;
        continue;
      }
    }
    if (!isEntitled) continue;
    entitled = true;
    if (allocation !== null) {
      return provider === 'kilo-managed' ? { provider, managedAdmission } : { provider };
    }
  }
  if (unknown) throw byocUnknownFailure();
  return { refusal: entitled ? 'unsupported_size' : 'no_entitled_provider' };
}

/** Which public providers are entitled right now, for `GET /v1/sandboxes/options`. */
export async function entitledProviders(
  env: Env,
  principal: V1Principal
): Promise<Array<{ provider: V1Provider; persistence: 'durable' | 'ephemeral' }>> {
  const providers: Array<{ provider: V1Provider; persistence: 'durable' | 'ephemeral' }> = [];
  for (const provider of PUBLIC_SANDBOX_PROVIDERS) {
    const entitled =
      provider === 'kilo-managed'
        ? (await managedComputeAdmission(env, principal)).admitted
        : (await byocReady(env, principal)) !== null;
    if (entitled) providers.push({ provider, persistence: 'durable' });
  }
  return providers;
}

export const sandboxWorkspaceFields = {
  worktreeId: cloud_agent_worktrees.worktree_id,
  userId: cloud_agent_worktrees.kilo_user_id,
  orgId: cloud_agent_worktrees.organization_id,
  runtimeLocations: cloud_agent_worktrees.runtime_locations,
  gitUrl: cloud_agent_worktrees.git_url,
  gitBranch: cloud_agent_worktrees.git_branch,
  deletionStartedAt: cloud_agent_worktrees.deletion_started_at,
  deletionCompletedAt: cloud_agent_worktrees.deletion_completed_at,
  createdAt: cloud_agent_worktrees.created_at,
  updatedAt: cloud_agent_worktrees.updated_at,
};

export type V1WorkspaceRow = Omit<
  NonNullable<Awaited<ReturnType<typeof loadWorkspaceForOwner>>>,
  keyof typeof uncachedRead
>;

export function sandboxOwnerScope(principal: V1Principal) {
  return and(
    eq(cloud_agent_worktrees.version, 2),
    eq(cloud_agent_worktrees.kilo_user_id, principal.userId),
    principal.orgId === null
      ? isNull(cloud_agent_worktrees.organization_id)
      : eq(cloud_agent_worktrees.organization_id, principal.orgId)
  );
}

/**
 * Spread into the select of an ownership read. Hyperdrive caches a read for about a minute but never
 * one that selects NOW(), and these reads follow their own writes: a create reads back the row it
 * registered a moment earlier with the same query that found none, so a cached miss answers 404 for
 * a sandbox that exists, and a list or chat lookup misses what was just made.
 */
export const uncachedRead = { readAt: sql<string>`NOW()` };

/** Loads a workspace-first row for the exact owner and tenant. */
export async function loadWorkspaceForOwner(env: Env, principal: V1Principal, worktreeId: string) {
  const [row] = await getPgDb(env)
    .select({ ...sandboxWorkspaceFields, ...uncachedRead })
    .from(cloud_agent_worktrees)
    .where(and(sandboxOwnerScope(principal), eq(cloud_agent_worktrees.worktree_id, worktreeId)))
    .limit(1);
  return row ?? null;
}

/**
 * Reads only the durable deletion intent for the exact owner and tenant. Worktree deletions
 * started outside `/v1` record `deletion_started_at` in Postgres and clean up through the Sandbox
 * Control DO without tombstoning the workspace spec, so readiness refreshes must read this row.
 * `NOW()` bypasses a cached Hyperdrive read, as with the ownership read.
 */
export async function loadWorkspaceDeletionForOwner(
  env: Env,
  principal: V1Principal,
  worktreeId: string
): Promise<{ deletionStartedAt: string | null; deletionCompletedAt: string | null } | null> {
  const [row] = await getPgDb(env)
    .select({
      deletionStartedAt: cloud_agent_worktrees.deletion_started_at,
      deletionCompletedAt: cloud_agent_worktrees.deletion_completed_at,
      ...uncachedRead,
    })
    .from(cloud_agent_worktrees)
    .where(and(sandboxOwnerScope(principal), eq(cloud_agent_worktrees.worktree_id, worktreeId)))
    .limit(1);
  if (row === undefined) return null;
  return {
    deletionStartedAt: row.deletionStartedAt,
    deletionCompletedAt: row.deletionCompletedAt,
  };
}

/**
 * Validates environment and profile references in the caller's own tenant before the request is
 * deferred or claimed. A reference outside the caller's tenant is a definitive refusal, so a
 * foreign ID never reaches the ledger or a later PR's environment-backed execution.
 */
export async function assertWorkspaceInputOwnership(
  env: Env,
  principal: V1Principal,
  input: { environmentId?: string; profileId?: string }
): Promise<void> {
  if (input.environmentId === undefined && input.profileId === undefined) return;
  const db = getPgDb(env);
  const owner =
    principal.orgId === null
      ? { type: 'user' as const, id: principal.userId }
      : { type: 'organization' as const, id: principal.orgId };
  if (input.environmentId !== undefined) {
    const environment = await readEnvironmentReference(db, input.environmentId);
    if (
      environment === null ||
      environment.owner.type !== owner.type ||
      environment.owner.id !== owner.id
    ) {
      logRefusal('cloud_agent_sandbox_v1_admission_refused', {
        reason: 'environment_access_denied',
        reference: 'environment',
        hasOrganization: principal.orgId !== null,
      });
      throw forbidden(
        'environment_access_denied',
        'The environment is unavailable to this account'
      );
    }
  }
  if (input.profileId !== undefined) {
    try {
      await verifyProfileOwnership(db, input.profileId, owner);
    } catch (error) {
      if (error instanceof TRPCError && error.code === 'NOT_FOUND') {
        logRefusal('cloud_agent_sandbox_v1_admission_refused', {
          reason: 'profile_access_denied',
          reference: 'profile',
          hasOrganization: principal.orgId !== null,
        });
        throw forbidden('profile_access_denied', 'The profile is unavailable to this account');
      }
      throw error;
    }
  }
}

/** Rechecks the adopted placement before a request uses compute. */
export async function assertWorkspaceEntitled(
  env: Env,
  principal: V1Principal,
  workspace: WorkspaceSpecRecord | null
): Promise<void> {
  if (workspace === null) {
    throw new V1Failure(409, 'workspace_not_ready', 'The workspace has no adopted placement', {
      retryable: true,
    });
  }
  const result = await checkWorkspacePlacement(
    { ...workspace.spec, factoryWorkspace: workspace.spec },
    env,
    principal
  );
  if (result.ok) return;
  logRefusal('cloud_agent_sandbox_v1_admission_refused', {
    reason: result.reason,
    phase: 'workspace',
  });
  if (result.reason === 'factory_managed_compute_required') {
    throw forbidden('compute_not_entitled', 'Factory workflows require kilo-managed compute');
  }
  if (
    result.reason === 'workspace_binding_invalid' ||
    result.reason === 'workspace_binding_retired'
  ) {
    throw forbidden('workspace_not_programmable', 'This workspace has no admitted placement');
  }
  throw forbidden(
    'byoc_or_paid_compute_required',
    'Sandbox compute requires a ready BYOC connection or paid managed compute'
  );
}

/**
 * The authoritative physical-allocation recheck. It runs inside the Sandbox DO, from the
 * persisted workspace spec, so an alarm flush, a wakeup or a stored route cannot create compute
 * the API would refuse.
 */
export async function admitWorkspaceCompute(input: {
  env: Env;
  owner: { userId: string; orgId: string | null };
  providerBinding: unknown;
  allocation: string | null;
  factoryWorkspace?: WorkspaceSpecRecord['spec'];
  /** Factory grant verification must finish before consulting the meter's billing generation. */
  loadRecordedAdmission?: () => Promise<
    RecordedWorkspaceBillingAdmission | 'unavailable' | undefined
  >;
  /** Admission already recorded for this allocation's lease, when reused on a renewal. */
  recordedAdmission?: RecordedWorkspaceBillingAdmission;
  /** One attempt's fresh authoritative account reads shared with container admission. */
  accountAdmission?: AccountAdmissionContext;
}): Promise<
  | { ok: true; freshAdmission?: FreshBillingAdmission }
  | { ok: false; reason: string; retryable?: true; factoryVerifierUnavailable?: never }
  | {
      ok: false;
      reason: 'authentication_unavailable';
      retryable: true;
      factoryVerifierUnavailable: true;
    }
> {
  const principal = { userId: input.owner.userId, orgId: input.owner.orgId };
  if (!sandboxV1Enabled(input.env, principal)) return { ok: false, reason: 'rollout_not_enabled' };
  try {
    // Give the bounded Factory check its budget before account or placement IO can consume it.
    if (input.factoryWorkspace) {
      const grantId = input.factoryWorkspace.factoryGrantId;
      const { userId, orgId } = principal;
      if (!grantId || !orgId) return { ok: false, reason: 'workflow_not_authorized' };
      let binding: Awaited<ReturnType<typeof verifyFactoryGrant>>;
      try {
        binding = await verifyFactoryGrant(input.env, { userId, orgId, grantId });
      } catch (error) {
        if (!(error instanceof V1Failure) || error.code !== 'authentication_unavailable') {
          throw error;
        }
        return {
          ok: false,
          reason: error.code,
          retryable: true,
          factoryVerifierUnavailable: true,
        };
      }
      if (!binding || !matchesFactorySandbox({ ...binding, grantId }, input.factoryWorkspace)) {
        return { ok: false, reason: 'workflow_not_authorized' };
      }
    }
    const identity = await assertOrganizationAccess(input.env, principal, input.accountAdmission);
    if (!identity.ok) {
      return identity.retryable
        ? { ok: false, reason: identity.reason, retryable: true }
        : { ok: false, reason: identity.reason };
    }
    const recordedAdmission = input.loadRecordedAdmission
      ? await input.loadRecordedAdmission()
      : input.recordedAdmission;
    if (recordedAdmission === 'unavailable') {
      return { ok: false, reason: 'billing_generation_unavailable', retryable: true };
    }
    return await checkWorkspacePlacement({ ...input, recordedAdmission }, input.env, principal);
  } catch (error) {
    if (error instanceof V1Failure) {
      return {
        ok: false,
        reason: error.code,
        ...(error.status === 503 ? { retryable: true } : {}),
      };
    }
    throw error;
  }
}

async function checkWorkspacePlacement(
  input: {
    providerBinding: unknown;
    allocation: string | null;
    recordedAdmission?: RecordedWorkspaceBillingAdmission;
    factoryWorkspace?: WorkspaceSpecRecord['spec'];
  },
  env: Env,
  principal: V1Principal
): Promise<{ ok: true; freshAdmission?: FreshBillingAdmission } | { ok: false; reason: string }> {
  const parsed = SandboxProviderBindingSchema.safeParse(input.providerBinding);
  if (!parsed.success) return { ok: false, reason: 'workspace_binding_invalid' };
  const binding = parsed.data;
  if (
    input.factoryWorkspace?.factoryGrantId !== undefined &&
    binding.kind !== 'cloudflare-containers'
  ) {
    return { ok: false, reason: 'factory_managed_compute_required' };
  }
  if (binding.kind === 'cloudflare-containers') {
    const allocation =
      input.allocation === null ? undefined : getSandboxAllocation(input.allocation);
    if (input.allocation !== null && allocation === undefined) {
      return { ok: false, reason: 'workspace_binding_invalid' };
    }
    if (input.recordedAdmission?.admitted) return { ok: true };
    const admission = await managedComputeAdmission(env, principal, allocation);
    if (!admission.admitted) return { ok: false, reason: 'managed_compute_not_paid' };
    return {
      ok: true,
      freshAdmission: {
        // The legacy managed-compute allowlist admits shadow compute without a meter lookup.
        policy: admission.policy ?? 'shadow',
        admitted: true,
      },
    };
  }
  if (binding.kind === 'aws-ec2') {
    const ready = await byocEntitlement(env, principal);
    return ready !== null && ready.credentialId === binding.source.credentialId
      ? { ok: true }
      : { ok: false, reason: 'byoc_not_ready' };
  }
  // Vercel, Cloudflare and the legacy kinds are retired: they never start compute.
  return { ok: false, reason: 'workspace_binding_retired' };
}

/**
 * The minimum balance check on billable chat turns and builds. The token is the
 * Worker-internal credential the request already derived; it never leaves the Worker.
 */
export async function assertBillableBalance(
  env: Env,
  token: string,
  orgId: string | null
): Promise<void> {
  const result = await validateBalanceOnly(token, orgId ?? undefined, env);
  if (result.success) return;
  logRefusal('cloud_agent_sandbox_v1_balance_refused', {
    status: result.status,
    hasOrganization: orgId !== null,
  });
  if (result.status === 402) {
    throw new V1Failure(402, 'insufficient_credits', CLOUD_AGENT_INSUFFICIENT_CREDITS_MESSAGE);
  }
  throw new V1Failure(503, 'balance_unavailable', 'The account balance is unavailable', {
    retryable: true,
    retryAfterSeconds: 2,
  });
}

/** Rechecking a running build's live entitlement: a denial, a retryable unknown, or allowed. */
export type LiveBuildAdmission =
  | { ok: true; admission?: FreshBillingAdmission }
  | { ok: false; reason: string; retryable: boolean };

/** The target admission result a build preflight uses to decide its compute balance requirement. */
export type EnvironmentBuildTargetAdmission = {
  policy: ComputeBillingPolicy | null;
  skipComputeBalance: boolean;
};

function builderAllocationForTarget(
  target: Extract<EnvironmentBuildTarget, { provider: 'cloudflare-containers' }>
): SandboxAllocation {
  const allocation = getSandboxAllocation({
    provider: { id: 'cloudflare-containers', account: 'kilo' },
    instanceType: target.instance,
  });
  if (allocation === undefined) {
    throw new Error(`No kilo-managed allocation serves builder instance ${target.instance}`);
  }
  return allocation;
}

/** Each builder instance maps to one fixed billing service for the life of the isolate. */
const BUILDER_TARGET_SERVICES: Record<string, string | null> = Object.fromEntries(
  CLOUDFLARE_CONTAINERS_INSTANCES.map(instance => [
    instance,
    managedComputeService(
      builderAllocationForTarget({ provider: 'cloudflare-containers', instance })
    ),
  ])
);

/**
 * Returns the managed compute policy for an environment build target without denying shadow.
 * A lookup failure leaves the balance requirement in place so this preflight does not change
 * availability during a meter outage.
 */
export async function environmentBuildTargetPolicy(
  env: Env,
  principal: V1Principal,
  target: EnvironmentBuildTarget
): Promise<BillingPolicyAdmission | null> {
  if (target.provider !== 'cloudflare-containers') return null;
  const service = BUILDER_TARGET_SERVICES[target.instance] ?? null;
  if (service === null) return null;
  try {
    const pending = cachedBillingPolicyForOwner(env, principal, service);
    return pending instanceof Promise ? await pending : pending;
  } catch {
    return null;
  }
}

/**
 * The live builder gate. Initial target resolution already requires provider enrollment, but a
 * saved BYOC connection can outlive the owner's enrollment, so launch and renewal check it
 * again. A billing or connection lookup that cannot answer is retryable, never a denial: a
 * transient outage must not stop a healthy build.
 */
export async function admitLiveEnvironmentBuildTarget(
  env: Env,
  principal: V1Principal,
  target: EnvironmentBuildTarget,
  options?: { recordedAdmission?: boolean }
): Promise<LiveBuildAdmission> {
  const owner = {
    userId: principal.userId,
    ...(principal.orgId === null ? {} : { orgId: principal.orgId }),
  };
  if (target.provider === 'aws-ec2' && enrolledByocOwner(env.BYOC_AWS_IDS, owner) === undefined) {
    return { ok: false, reason: 'byoc_not_enrolled', retryable: false };
  }
  if (target.provider === 'vercel') {
    return { ok: false, reason: 'provider_retired', retryable: false };
  }
  const identity = await assertOrganizationAccess(env, principal);
  if (!identity.ok) return identity;
  // A launched build reused its recorded admission; keep the live BYOC check for BYOC targets.
  if (options?.recordedAdmission === true && target.provider === 'cloudflare-containers') {
    return { ok: true };
  }
  try {
    const admission = await admitEnvironmentBuildTarget(env, principal, target);
    return admission.policy === null
      ? { ok: true }
      : { ok: true, admission: { policy: admission.policy, admitted: true } };
  } catch (error) {
    if (error instanceof V1Failure) {
      return { ok: false, reason: error.code, retryable: error.status === 503 };
    }
    throw error;
  }
}

/**
 * The builder-target compute gate for `POST /v1/environments/:id/builds`. The build target is
 * resolved from the saved environment first, because a build can select a managed Cloudflare
 * builder even when the caller has BYOC enrolled. The free native builder is refused: a
 * managed builder needs paid managed compute or the rollout's managed-compute allowlist, and a
 * BYOC builder needs the ready connection that named its credential.
 */
export async function admitEnvironmentBuildTarget(
  env: Env,
  principal: V1Principal,
  target: EnvironmentBuildTarget
): Promise<EnvironmentBuildTargetAdmission> {
  if (target.provider === 'cloudflare-containers') {
    const allocation = builderAllocationForTarget(target);
    const allowlisted = sandboxV1AllowlistAdmits(
      readSandboxV1Allowlist(env.SANDBOX_V1_MANAGED_COMPUTE_IDS),
      principal.userId,
      principal.orgId
    );
    if (allowlisted) {
      // The compatibility allowlist still admits without requiring the meter
      // policy, but the balance waiver uses the actual policy when readable.
      let policyAdmission: BillingPolicyAdmission | null = null;
      try {
        const service = managedComputeService(allocation);
        if (service !== null) {
          const pending = cachedBillingPolicyForOwner(env, principal, service);
          policyAdmission = pending instanceof Promise ? await pending : pending;
        }
      } catch {
        policyAdmission = null;
        logControlDiagnostic(
          'cloud_agent_environment_build_policy_unavailable',
          {
            reason: 'billing_policy_unavailable',
            hasOrganization: principal.orgId !== null,
            allowlisted: true,
          },
          'warn'
        );
      }
      return {
        policy: policyAdmission?.policy ?? null,
        skipComputeBalance: policyAdmission !== null && managedComputeSkipsBalance(policyAdmission),
      };
    }
    const admission = await managedComputeAdmission(env, principal, allocation);
    if (!admission.admitted) {
      logRefusal('cloud_agent_sandbox_v1_admission_refused', {
        reason: 'builder_managed_compute_not_paid',
        hasOrganization: principal.orgId !== null,
      });
      throw forbidden(
        'byoc_or_paid_compute_required',
        'Environment builds require a ready BYOC connection or paid managed compute'
      );
    }
    return {
      policy: admission.policy ?? null,
      skipComputeBalance: admission.policy === 'exempt',
    };
  }
  if (target.provider === 'vercel') {
    logRefusal('cloud_agent_sandbox_v1_admission_refused', {
      reason: 'builder_provider_retired',
      provider: target.provider,
      hasOrganization: principal.orgId !== null,
    });
    throw forbidden('provider_retired', 'Vercel compute has been retired');
  }
  const byoc = await byocEntitlement(env, principal);
  if (byoc === null || byoc.credentialId !== target.credentialId) {
    logRefusal('cloud_agent_sandbox_v1_admission_refused', {
      reason: 'builder_byoc_not_ready',
      provider: target.provider,
      hasOrganization: principal.orgId !== null,
    });
    throw forbidden(
      'byoc_or_paid_compute_required',
      'Environment builds require a ready BYOC connection or paid managed compute'
    );
  }
  return { policy: null, skipComputeBalance: false };
}
