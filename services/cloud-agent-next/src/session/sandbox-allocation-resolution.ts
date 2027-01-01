import { TRPCError } from '@trpc/server';
import { logger } from '../logger.js';
import { isTrustedCodeReviewAllocationOrigin } from '../session-identity.js';
import type { WorkerDb } from '@kilocode/db/client';
import { getSandboxAllocationCandidates, type ProfileOwner } from '@kilocode/cloud-agent-profile';
import { repoFullNameFromGitUrl } from '@kilocode/worker-utils/git-url';
import {
  allocationSupportsMultiRepository,
  getSandboxAllocationProvider,
  isSelectableSandboxAllocation,
  type SandboxAllocation,
} from '@kilocode/worker-utils/sandbox-allocation';
import { egressRequestSupported } from '@kilocode/worker-utils/sandbox-provider-capabilities';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import { isMultiRepositoryEnvironment } from '../environment-build/reference.js';
import {
  assertSandboxAllocationAvailable,
  getSandboxSelectionSnapshot,
  isRetiredSandboxAllocation,
  isSandboxAllocationAvailable,
  matchesSandboxSelectionSnapshot,
  resolveSandboxSelectionSnapshot,
  type SandboxAllocationCapability,
  type SandboxSelectionSnapshot,
} from '../sandbox-selection.js';
import { requiredProviderCapability } from '../session-identity.js';
import type { Env } from '../types.js';
import type {
  SessionCreateRequest,
  SessionRepositoryRequest,
  SessionRuntimeIntent,
} from './session-requests.js';

export type RepositoryAllocationTarget = {
  platform: 'github' | 'gitlab';
  fullName: string;
};

type SelectionOwner = { userId: string; orgId?: string };
type EnvironmentRequest = Pick<SessionCreateRequest, 'environment'>['environment'];

export function repositoryAllocationTarget(
  repository: SessionRepositoryRequest
): RepositoryAllocationTarget | undefined {
  if (repository.type === 'github') return { platform: 'github', fullName: repository.repo };
  if (repository.type === 'gitlab') {
    const fullName = repoFullNameFromGitUrl(repository.url, repository.url);
    return fullName ? { platform: 'gitlab', fullName } : undefined;
  }
  return undefined;
}

function profileOwner(owner: SelectionOwner): ProfileOwner {
  return owner.orgId
    ? { type: 'organization', id: owner.orgId }
    : { type: 'user', id: owner.userId };
}

/**
 * Whether a create asks for an egress policy: an allowlist or an egress audit.
 * Session registration reads it for the intent fingerprint and to require a
 * selectable allocation. Whether a provider can enforce the policy is a
 * separate question: `egressRequestSupported` answers it for every gate.
 */
export function requestNeedsEgressPolicy(runtime: SessionRuntimeIntent | undefined): boolean {
  return runtime?.egressMode === 'allowlist' || runtime?.egressAudit === true;
}

function selectableAllocations(candidates: (string | undefined)[]) {
  return candidates.filter(isSelectableSandboxAllocation);
}

function enforcesRequestedEgress(
  allocation: SandboxAllocation,
  runtime: SessionRuntimeIntent | undefined
): boolean {
  return egressRequestSupported(getSandboxAllocationProvider(allocation), runtime ?? {});
}

/**
 * Resolves the sandbox allocation that an owner's saved settings give a
 * repository: the environment's own allocation when the owner can use it, then
 * the saved repository override, then the saved context default.
 *
 * A candidate is used only when it is a selectable key and the owner's current
 * selection capabilities offer it (`isSandboxAllocationAvailable`). A key that
 * later becomes unavailable, or that is retired, is skipped and the next
 * candidate applies; the saved key is never disabled or deleted. The
 * environment allocation is not part of the egress skip below: it is chosen
 * whenever it is available, and `assertEgressPolicyAllocation` at start fails
 * it with the reason when its provider cannot enforce the policy. An owner
 * default whose provider cannot enforce the egress policy that `runtime` asks
 * for is skipped. Resolution returns `undefined` when selection is disabled for
 * the owner or no candidate is available; the session then runs on the platform
 * default.
 *
 * `withSavedSandboxAllocation` stores the result as the create's saved
 * allocation unless the client named one of its own, and `allocateNewSession`
 * treats a defined value as the requested allocation. That caller validates it
 * once more with `assertSandboxAllocationAvailable`, which refuses a value the
 * owner can no longer use: a retired key with its own message, disabled
 * selection, or the picker's reason. `assertEnvironmentSupportsSandbox` then
 * rejects the allocated sandbox of a multi-repository environment when it is
 * the shared one.
 *
 * The new-session picker does not know the egress policy, so it can show a
 * default that a restricted session skips.
 */
export async function resolveSavedSandboxAllocation(args: {
  db: WorkerDb;
  env: Env;
  /** The invocation's context, for a secret read's bundle revalidation. */
  ctx?: SecretsExecutionContext;
  owner: SelectionOwner;
  target?: RepositoryAllocationTarget;
  capability?: SandboxAllocationCapability;
  environmentAllocation?: string;
  runtime?: SessionRuntimeIntent;
  /** Precomputed or in-flight selection snapshot, so callers do not fetch them twice. */
  capabilities?: SandboxSelectionSnapshot | Promise<SandboxSelectionSnapshot>;
  /** Receives the snapshot used for this resolution so callers can reuse it. */
  onCapabilities?: (capabilities: SandboxSelectionSnapshot) => void;
}): Promise<SandboxAllocation | undefined> {
  const { db, env, owner, target, capability, environmentAllocation } = args;
  const selectionOptions = {
    ...(capability ? { capability } : {}),
    ...(args.ctx === undefined ? {} : { ctx: args.ctx }),
  };
  const candidates = await getSandboxAllocationCandidates(db, profileOwner(owner), target);
  const ownerDefaults = selectableAllocations([
    candidates.repositoryAllocation,
    candidates.contextAllocation,
  ]).filter(allocation => enforcesRequestedEgress(allocation, args.runtime));
  const allocations = [...selectableAllocations([environmentAllocation]), ...ownerDefaults];
  if (allocations.length === 0) return undefined;

  const snapshot = await resolveSandboxSelectionSnapshot(
    env,
    owner,
    selectionOptions,
    args.capabilities === undefined ? undefined : await args.capabilities
  );
  args.onCapabilities?.(snapshot);
  const capabilities = snapshot.capabilities;
  if (!capabilities.enabled) return undefined;

  for (const allocation of allocations) {
    // The same check as the picker, so a saved choice that the picker offered is
    // never skipped here.
    if (isSandboxAllocationAvailable(capabilities, allocation)) return allocation;
  }
  return undefined;
}

/** The allocation requested for a create: the client's choice, else the saved one. */
export function requestedSandboxAllocation(
  input: Pick<SessionCreateRequest, 'runtime' | 'savedSandboxAllocation'>
): SandboxAllocation | undefined {
  return input.runtime?.sandboxAllocation ?? input.savedSandboxAllocation ?? undefined;
}

/** Provider tool capability for a create, from the trusted origin signals only. */
export function allocationCapabilityFor(
  input: Pick<SessionCreateRequest, 'options'>,
  billingOrigin: string | undefined
): SandboxAllocationCapability | undefined {
  return requiredProviderCapability({
    createdOnPlatform: input.options?.createdOnPlatform,
    billingOrigin,
  });
}

/**
 * Resolves the saved allocation once. A client's choice wins and is validated by
 * the caller, so settings are read only when the client named none and an
 * earlier call has not read them already.
 */
export async function withSavedSandboxAllocation(
  input: SessionCreateRequest,
  args: {
    db: WorkerDb;
    env: Env;
    userId: string;
    billingOrigin?: string;
    ctx?: SecretsExecutionContext;
    capabilities?: SandboxSelectionSnapshot;
    onCapabilities?: (capabilities: SandboxSelectionSnapshot) => void;
  }
): Promise<SessionCreateRequest> {
  if (
    input.runtime?.sandboxAllocation !== undefined ||
    input.savedSandboxAllocation !== undefined
  ) {
    return input;
  }
  const capability = allocationCapabilityFor(input, args.billingOrigin);
  // Code review keeps its trusted `crv-` sandbox unless the payload names an
  // allocation (the organization's saved compute choice); Cloud Agent saved
  // settings never apply to it.
  if (capability === 'review') return { ...input, savedSandboxAllocation: null };
  const target = repositoryAllocationTarget(input.repository);
  const saved = await resolveSavedSandboxAllocation({
    db: args.db,
    env: args.env,
    ...(args.ctx === undefined ? {} : { ctx: args.ctx }),
    owner: { userId: args.userId, orgId: input.options?.kilocodeOrganizationId },
    ...(target ? { target } : {}),
    ...(capability ? { capability } : {}),
    ...(input.environmentSandboxAllocation
      ? { environmentAllocation: input.environmentSandboxAllocation }
      : {}),
    ...(input.runtime ? { runtime: input.runtime } : {}),
    ...(args.capabilities ? { capabilities: args.capabilities } : {}),
    ...(args.onCapabilities ? { onCapabilities: args.onCapabilities } : {}),
  });
  return { ...input, savedSandboxAllocation: saved ?? null };
}

/** The same request without a compute choice, so its session runs on the default. */
export function withoutSandboxAllocation(input: SessionCreateRequest): SessionCreateRequest {
  const runtime = input.runtime;
  if (runtime === undefined) return input;
  const { sandboxAllocation: _dropped, ...rest } = runtime;
  return {
    ...input,
    runtime: Object.keys(rest).length === 0 ? undefined : rest,
    savedSandboxAllocation: null,
  };
}

/**
 * Whether the trusted code-review caller supplied this allocation. Only that
 * origin and caller may fall back when the saved choice stops being offered;
 * a public request keeps the direct refusal.
 */
export function isTrustedCodeReviewAllocationRequest(
  input: Pick<SessionCreateRequest, 'runtime' | 'options'>,
  args: { billingOrigin?: string; internalServiceWorkload?: string; botGrantPlatform?: string }
): boolean {
  if (input.runtime?.sandboxAllocation === undefined) return false;
  return (
    allocationCapabilityFor(input, args.billingOrigin) === 'review' &&
    isTrustedCodeReviewAllocationOrigin({
      ...(args.internalServiceWorkload === undefined
        ? {}
        : { internalServiceWorkload: args.internalServiceWorkload }),
      ...(args.botGrantPlatform === undefined ? {} : { botGrantPlatform: args.botGrantPlatform }),
    })
  );
}

/**
 * The trusted code-review Worker forwards the organization's saved compute
 * choice. If that choice is no longer offered (entitlement lapsed, billing
 * changed, the key was retired), the review must still run: drop it, run on the
 * dedicated default and record one structured reason. The reason is the same
 * one the settings picker shows, because `assertSandboxAllocationAvailable`
 * owns it. A direct request from any other caller is still refused there.
 */
export async function withTrustedCodeReviewAllocationFallback(
  input: SessionCreateRequest,
  args: {
    env: Env;
    userId: string;
    billingOrigin?: string;
    internalServiceWorkload?: string;
    botGrantPlatform?: string;
    ctx?: SecretsExecutionContext;
    capabilities?: SandboxSelectionSnapshot;
    onCapabilities?: (capabilities: SandboxSelectionSnapshot) => void;
  }
): Promise<SessionCreateRequest> {
  const allocation = input.runtime?.sandboxAllocation;
  if (
    allocation === undefined ||
    !isTrustedCodeReviewAllocationRequest(input, {
      ...(args.billingOrigin === undefined ? {} : { billingOrigin: args.billingOrigin }),
      ...(args.internalServiceWorkload === undefined
        ? {}
        : { internalServiceWorkload: args.internalServiceWorkload }),
      ...(args.botGrantPlatform === undefined ? {} : { botGrantPlatform: args.botGrantPlatform }),
    })
  ) {
    return input;
  }
  const orgId = input.options?.kilocodeOrganizationId;
  const owner = { userId: args.userId, ...(orgId === undefined ? {} : { orgId }) };
  const selectionOptions = {
    capability: 'review' as const,
    ...(args.ctx === undefined ? {} : { ctx: args.ctx }),
  };
  let snapshot =
    args.capabilities !== undefined &&
    matchesSandboxSelectionSnapshot(args.capabilities, owner, selectionOptions)
      ? args.capabilities
      : undefined;
  try {
    if (snapshot === undefined && !isRetiredSandboxAllocation(allocation)) {
      snapshot = await getSandboxSelectionSnapshot(args.env, owner, selectionOptions);
    }
    if (snapshot !== undefined) args.onCapabilities?.(snapshot);
    await assertSandboxAllocationAvailable(
      args.env,
      owner,
      allocation,
      'review',
      args.ctx,
      snapshot
    );
    return input;
  } catch (error) {
    if (!(error instanceof TRPCError)) throw error;
    logger
      .withFields({
        orgId: input.options?.kilocodeOrganizationId ?? '(personal)',
        sandboxAllocation: allocation,
        reason: error.message,
      })
      .warn('Code review compute allocation is unavailable; using the default');
    return withoutSandboxAllocation(input);
  }
}

/**
 * A V2 environment keeps every repository in one workspace and gives each
 * repository its own contained capability, so it needs a sandbox that one
 * session owns. Every new session already has a contained credential grant,
 * because containment is mandatory, so this check covers the sandbox alone. A
 * session on the shared sandbox fails before it registers, with the reason.
 * `allocation` is the one the session will use, and `undefined` is the default
 * isolated sandbox.
 */
export function assertEnvironmentSupportsSandbox(input: {
  environment: EnvironmentRequest;
  allocation: SandboxAllocation | undefined;
}): void {
  if (!isMultiRepositoryEnvironment(input.environment)) return;
  const { allocation } = input;
  if (allocation !== undefined && !allocationSupportsMultiRepository(allocation)) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'A multi-repository environment cannot run on the shared sandbox',
    });
  }
}
