import 'server-only';
import { TRPCClientError } from '@trpc/client';
import { TRPCError } from '@trpc/server';
import {
  getSandboxAllocation,
  getSandboxAllocationProvider,
  sandboxAllocationSchema,
  sandboxSelectionCapabilitiesSchema,
  type SandboxSelectionCapabilities,
} from '@kilocode/worker-utils/sandbox-allocation';
import { providerSupports } from '@kilocode/worker-utils/sandbox-provider-capabilities';
import { readCloudAgentErrorFields } from '@kilocode/app-shared/cloud-agent-error';
import type { TRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import {
  createCloudAgentNextClient,
  type GetSandboxSelectionOptionsInput,
} from '@/lib/cloud-agent-next/cloud-agent-client';
import { createCloudAgentControlToken } from '@/lib/cloud-agent-next/request-control-token';
import { createNativeUtsSessionClient } from './personal-session-read';
import { CONTROL_PLANE_UPSTREAM_BUDGET_MS, untilAborted } from '@/lib/bounded-service-fetch';
import {
  assertCurrentBrowserAuthority,
  createScopedBrowserTrpcClient,
  mintScopedBrowserToken,
  resolveScopedBrowserSession,
} from './scoped-browser-session';

/**
 * The one check for whether an owner may save a sandbox allocation. Cloud Agent
 * settings and repository environments both save allocations, so both validate
 * a newly chosen key here against what the Worker offers the owner.
 */

type SandboxRepositoryType = NonNullable<GetSandboxSelectionOptionsInput['repositoryType']>;
const ALLOCATION_OFFERS_SCOPE = 'cloud-agent-next:allocation-offers.read';
export type SandboxOffersContext = Pick<
  TRPCContext,
  | 'user'
  | 'headersList'
  | 'userBearerFamily'
  | 'signedOrganizationId'
  | 'utsSignedOrganizationId'
  | 'scopedUtsBrowserSession'
  | 'webSessionId'
  | 'webSessionPepper'
  | 'utsBrowserSession'
>;

function staleSession(): TRPCError {
  return new TRPCError({
    code: 'UNAUTHORIZED',
    message: 'Browser session is no longer current',
  });
}

function unavailable(): TRPCError {
  return new TRPCError({
    code: 'SERVICE_UNAVAILABLE',
    message: 'Sandbox allocation offers are unavailable',
  });
}

const errors = { stale: staleSession, unavailable };

function forbiddenOffers(): TRPCError {
  return new TRPCError({
    code: 'FORBIDDEN',
    message: 'Sandbox allocation offers access denied',
  });
}

type MintedOffersScope = {
  token: string;
  issuer: string;
  environment: string;
  origin: string;
};

/**
 * One mint per request, tenant and browser session. A settings read asks for the unfiltered,
 * GitHub and GitLab views together; they share this grant but each sends its own read.
 */
const utsOffersScopeMints = new WeakMap<Headers, Map<string, Promise<MintedOffersScope>>>();

function mintUtsOffersScope(
  ctx: SandboxOffersContext,
  organizationId: string,
  budget: AbortSignal
): Promise<MintedOffersScope> {
  const headers = ctx.headersList;
  if (!headers) return mintUtsOffersScopeOnce(ctx, organizationId, budget);
  const key = `${organizationId}\n${ctx.webSessionId ?? ''}`;
  let mints = utsOffersScopeMints.get(headers);
  if (!mints) {
    mints = new Map();
    utsOffersScopeMints.set(headers, mints);
  }
  const requestMints = mints;
  let shared = requestMints.get(key);
  if (!shared) {
    shared = mintUtsOffersScopeOnce(ctx, organizationId, budget).catch(error => {
      requestMints.delete(key);
      throw error;
    });
    requestMints.set(key, shared);
  }
  // Every read keeps its own deadline even while it awaits another read's shared mint.
  return untilAborted(shared, budget, unavailable);
}

/**
 * Mints the tenant's offers scope through the live browser session's own UTS grant. The scope
 * names the signed-in user and that tenant and nothing else; the shared mint proves that binding
 * before any request carries the token. Uses the caller's read budget.
 */
async function mintUtsOffersScopeOnce(
  ctx: SandboxOffersContext,
  organizationId: string,
  budget: AbortSignal
): Promise<MintedOffersScope> {
  if (budget.aborted) throw unavailable();
  if (ctx.scopedUtsBrowserSession !== true) throw staleSession();
  const resolved = resolveScopedBrowserSession(ctx, errors);
  // Revalidate the current primary authority after org-access checks so a superseded generation
  // cannot authorize settings writes while its old UTS handle is awaiting after-response retirement.
  await assertCurrentBrowserAuthority(resolved, errors, budget);
  const minted = await mintScopedBrowserToken(
    resolved,
    { scope: ALLOCATION_OFFERS_SCOPE, org: organizationId },
    {
      ...errors,
      budget,
      // UTS refuses an organization the subject cannot act in; that is authorization, not an outage.
      denied: forbiddenOffers,
    }
  );
  return {
    token: minted.token,
    issuer: resolved.setup.issuer,
    environment: resolved.setup.environment,
    origin: resolved.origin,
  };
}

/** Reads one tenant's offers with the request's single mint. */
async function readUtsSandboxCapabilities(
  ctx: SandboxOffersContext,
  organizationId: string,
  repositoryType: SandboxRepositoryType | undefined,
  capability: 'review' | undefined
): Promise<SandboxSelectionCapabilities> {
  const tenant = organizationId.toLowerCase();
  const budget = AbortSignal.timeout(CONTROL_PLANE_UPSTREAM_BUDGET_MS);
  if (budget.aborted) throw unavailable();
  const minted = await mintUtsOffersScope(ctx, tenant, budget);
  if (budget.aborted) throw unavailable();

  const client = createScopedBrowserTrpcClient(minted.origin, minted.token, budget);
  const input: GetSandboxSelectionOptionsInput = {
    kilocodeOrganizationId: tenant,
    ...(repositoryType ? { repositoryType } : {}),
    ...(capability ? { capability } : {}),
  };
  let result: unknown;
  try {
    result = await client.query('getSandboxSelectionOptions', input, { signal: budget });
  } catch (error) {
    if (error instanceof TRPCClientError) {
      const { code } = readCloudAgentErrorFields(error);
      if (code === 'UNAUTHORIZED') throw staleSession();
      if (code === 'FORBIDDEN') throw forbiddenOffers();
    }
    throw unavailable();
  }
  const parsed = sandboxSelectionCapabilitiesSchema.safeParse(result);
  if (!parsed.success) throw unavailable();
  return parsed.data;
}

export async function loadSandboxCapabilities(
  ctx: SandboxOffersContext,
  organizationId: string | undefined,
  repositoryType?: SandboxRepositoryType,
  capability?: 'review'
): Promise<SandboxSelectionCapabilities> {
  if (organizationId !== undefined && ctx.scopedUtsBrowserSession === true) {
    return readUtsSandboxCapabilities(ctx, organizationId, repositoryType, capability);
  }

  const client =
    ctx.userBearerFamily === 'uts' && organizationId !== undefined
      ? createNativeUtsSessionClient(ctx, organizationId)
      : createCloudAgentNextClient(
          await createCloudAgentControlToken(ctx.user, ctx.headersList, {
            organizationId,
            tokenSource: 'cloud-agent',
          })
        );
  return client.getSandboxSelectionOptions({
    ...(organizationId ? { kilocodeOrganizationId: organizationId } : {}),
    ...(repositoryType ? { repositoryType } : {}),
    ...(capability ? { capability } : {}),
  });
}

export function findSandboxOption(
  capabilities: SandboxSelectionCapabilities,
  allocation: string
): SandboxSelectionCapabilities['options'][number] | undefined {
  return capabilities.options.find(
    option => getSandboxAllocation(option.allocation) === allocation
  );
}

export function getSavedAllocationReason(
  capabilities: SandboxSelectionCapabilities,
  allocation: string,
  repositoryType?: SandboxRepositoryType
): string | undefined {
  if (!capabilities.enabled) return 'Sandbox selection is not enabled for this owner';
  const option = findSandboxOption(capabilities, allocation);
  if (!option) return 'This sandbox allocation is no longer offered';
  return repositoryType
    ? (option.repositoryUnavailableReason ?? option.unavailableReason)
    : option.unavailableReason;
}

export function assertAllocationOffered(
  capabilities: SandboxSelectionCapabilities,
  allocation: string,
  repositoryType?: SandboxRepositoryType
): void {
  const reason = getSavedAllocationReason(capabilities, allocation, repositoryType);
  if (reason) {
    throw new TRPCError({ code: 'BAD_REQUEST', message: reason });
  }
}

/**
 * Whether a provider ships the command-line tools a code review publishes
 * with. `scmCliTools` is the review capability gate; provider names are never
 * compared here. Mirrors the Worker's `sandboxAllocationProviderCapabilityReason`.
 */
export function allocationSupportsCodeReview(allocation: string): boolean {
  const parsed = sandboxAllocationSchema.safeParse(allocation);
  return (
    parsed.success && providerSupports(getSandboxAllocationProvider(parsed.data), 'scmCliTools')
  );
}

/**
 * The one check that an organization may save a code-review compute choice:
 * the allocation is still offered and its provider can run a review. Both
 * refusals use the same reason the settings picker shows.
 */
export function assertReviewAllocationOffered(
  capabilities: SandboxSelectionCapabilities,
  allocation: string,
  repositoryType?: SandboxRepositoryType
): void {
  assertAllocationOffered(capabilities, allocation, repositoryType);
  if (!allocationSupportsCodeReview(allocation)) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'This compute allocation cannot run code reviews',
    });
  }
}
