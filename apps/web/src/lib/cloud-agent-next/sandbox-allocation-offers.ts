import 'server-only';
import { createTRPCUntypedClient, httpLink, TRPCClientError } from '@trpc/client';
import { TRPCError } from '@trpc/server';
import { decodeJwt } from 'jose';
import {
  KILO_WEB_CLIENT_ID,
  resourceOriginOf,
  UtsAccessTokenClaimsSchema,
} from '@kilocode/uts-contracts';
import {
  getSandboxAllocation,
  getSandboxAllocationProvider,
  sandboxAllocationSchema,
  sandboxSelectionCapabilitiesSchema,
  type SandboxSelectionCapabilities,
} from '@kilocode/worker-utils/sandbox-allocation';
import { providerSupports } from '@kilocode/worker-utils/sandbox-provider-capabilities';
import { CLOUD_AGENT_NEXT_AUDIENCE } from '@kilocode/worker-utils/internal-service-token-audiences';
import { NEXTAUTH_URL } from '@kilocode/web-shared/lib/config.server';
import {
  browserSessionSetup,
  decodeBrowserSessionCookie,
} from '@kilocode/web-shared/lib/uts-bff/browser-session';
import { isBrowserSessionBindingCurrent } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import { readBrowserAuthority } from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import type { TRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import { createControlTokenForRequest } from '@/lib/auth/resource-delegation';
import {
  createCloudAgentNextClient,
  type GetSandboxSelectionOptionsInput,
} from '@/lib/cloud-agent-next/cloud-agent-client';
import { CONTROL_PLANE_UPSTREAM_BUDGET_MS, untilAborted } from '@/lib/bounded-service-fetch';

/**
 * The one check for whether an owner may save a sandbox allocation. Cloud Agent
 * settings and repository environments both save allocations, so both validate
 * a newly chosen key here against what the Worker offers the owner.
 */

type SandboxRepositoryType = NonNullable<GetSandboxSelectionOptionsInput['repositoryType']>;
const ALLOCATION_OFFERS_SCOPE = 'cloud-agent-next:allocation-offers.read';

export type SandboxOffersContext = Pick<
  TRPCContext,
  'user' | 'headersList' | 'scopedUtsBrowserSession' | 'webSessionId' | 'webSessionPepper'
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

function forbiddenOffers(): TRPCError {
  return new TRPCError({
    code: 'FORBIDDEN',
    message: 'Sandbox allocation offers access denied',
  });
}

function readClaims(token: string) {
  try {
    return UtsAccessTokenClaimsSchema.safeParse(decodeJwt(token)).data;
  } catch {
    return undefined;
  }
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
 * names the signed-in user and that tenant and nothing else; the claims below repeat that
 * binding before any request carries the token. Uses the caller's read budget.
 */
async function mintUtsOffersScopeOnce(
  ctx: SandboxOffersContext,
  organizationId: string,
  budget: AbortSignal
): Promise<MintedOffersScope> {
  if (budget.aborted) throw unavailable();
  const { headersList, webSessionId, webSessionPepper } = ctx;
  if (
    ctx.scopedUtsBrowserSession !== true ||
    !headersList ||
    headersList.has('authorization') ||
    !webSessionId ||
    webSessionPepper === undefined
  ) {
    throw staleSession();
  }
  const setup = browserSessionSetup(undefined, undefined, 'existing');
  const origin = setup && resourceOriginOf(setup.environment, CLOUD_AGENT_NEXT_AUDIENCE);
  if (setup === null || origin === null) throw unavailable();

  const authority = await untilAborted(
    readBrowserAuthority(headersList.get('cookie'), NEXTAUTH_URL.startsWith('https://')),
    budget,
    unavailable
  );
  if (budget.aborted) throw unavailable();
  if (authority.kind === 'unavailable') throw unavailable();
  if (
    authority.kind !== 'current' ||
    authority.authority.family !== 'uts' ||
    authority.authority.user_id !== ctx.user.id
  ) {
    throw staleSession();
  }
  const credential = decodeBrowserSessionCookie(authority.credential);
  if (!credential || !isBrowserSessionBindingCurrent(credential.binding, webSessionPepper)) {
    throw staleSession();
  }
  const minted = await untilAborted(
    setup.client.mintAccountToken(credential.handle, {
      scope: ALLOCATION_OFFERS_SCOPE,
      org: organizationId,
    }),
    budget,
    unavailable
  );
  if (budget.aborted) throw unavailable();
  if (minted.kind === 'invalid_session') throw staleSession();
  if (minted.kind !== 'ok') {
    // UTS refuses an organization the subject cannot act in; that is authorization, not an outage.
    if (minted.kind === 'failed' && minted.httpStatus === 403) throw forbiddenOffers();
    throw unavailable();
  }

  const claims = readClaims(minted.value);
  if (
    claims?.iss !== setup.issuer ||
    claims.env !== setup.environment ||
    claims.client_id !== KILO_WEB_CLIENT_ID ||
    claims.aud !== CLOUD_AGENT_NEXT_AUDIENCE ||
    claims.scope !== ALLOCATION_OFFERS_SCOPE ||
    claims.sid !== webSessionId ||
    claims.sub !== ctx.user.id ||
    claims.org !== organizationId ||
    claims.act !== undefined ||
    claims.req !== undefined ||
    claims.bot_user !== undefined
  ) {
    throw unavailable();
  }
  return { token: minted.value, issuer: setup.issuer, environment: setup.environment, origin };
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

  const client = createTRPCUntypedClient({
    links: [
      httpLink({
        url: `${minted.origin}/trpc`,
        headers: { authorization: `Bearer ${minted.token}` },
        fetch: (url, init) => {
          budget.throwIfAborted();
          return fetch(url, { ...init, redirect: 'error', cache: 'no-store' });
        },
      }),
    ],
  });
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
      if (error.data?.code === 'UNAUTHORIZED') throw staleSession();
      if (error.data?.code === 'FORBIDDEN') throw forbiddenOffers();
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

  const { token } = await createControlTokenForRequest(ctx.user, 'cloud-agent-next', {
    headers: ctx.headersList,
    ...(organizationId ? { organizationId } : {}),
    tokenSource: 'cloud-agent',
  });
  return createCloudAgentNextClient(token).getSandboxSelectionOptions({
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
