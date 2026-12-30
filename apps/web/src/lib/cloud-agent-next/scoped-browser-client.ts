import 'server-only';
import { createTRPCUntypedClient, httpLink } from '@trpc/client';
import { TRPCError } from '@trpc/server';
import { resourceOriginOf } from '@kilocode/uts-contracts';
import { CLOUD_AGENT_NEXT_AUDIENCE } from '@kilocode/worker-utils/internal-service-token-audiences';
import {
  existingBrowserSessionSetup,
  mintFromRequestSession,
} from '@kilocode/web-shared/lib/uts-bff/browser-session';
import type { KiloWebClient } from '@kilocode/web-shared/lib/uts-bff/kilo-web-client';
import type { TRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import { CONTROL_PLANE_UPSTREAM_BUDGET_MS, untilAborted } from '@/lib/bounded-service-fetch';
import { getResourceDelegationAuthority } from '@/lib/auth/resource-delegation';
import { lookupRequiredSso } from '@/lib/organizations/workos-authority';

export type ScopedBrowserContext = Pick<
  TRPCContext,
  | 'user'
  | 'headersList'
  | 'scopedUtsBrowserSession'
  | 'utsBrowserSession'
  | 'webSessionId'
  | 'webSessionPepper'
>;

export type ScopedCloudAgentTarget = Parameters<KiloWebClient['mintAccountToken']>[1];

export function staleBrowserSession(): TRPCError {
  return new TRPCError({ code: 'UNAUTHORIZED', message: 'Browser session is no longer current' });
}

export type ScopedCloudAgentClient = {
  query(path: string, input: unknown, options?: { signal?: AbortSignal }): Promise<unknown>;
  mutation(path: string, input: unknown): Promise<unknown>;
};

type SsoAuthority = Awaited<ReturnType<typeof lookupRequiredSso>>;
type DelegationAuthority = Awaited<ReturnType<typeof getResourceDelegationAuthority>>;

// A request's Headers instance is its identity: entries never cross request boundaries and are
// collected with the request. Batched reads share one in-flight/resolved answer per scope.
const ssoAuthoritiesByRequest = new WeakMap<Headers, Map<string, Promise<SsoAuthority>>>();
const delegationAuthoritiesByRequest = new WeakMap<
  Headers,
  Map<string, Promise<DelegationAuthority>>
>();

function sharedLookupRequiredSso(org: string, headers: Headers): Promise<SsoAuthority> {
  const key = org.toLowerCase();
  let entries = ssoAuthoritiesByRequest.get(headers);
  if (!entries) {
    entries = new Map();
    ssoAuthoritiesByRequest.set(headers, entries);
  }
  const requestEntries = entries;
  let shared = requestEntries.get(key);
  if (!shared) {
    shared = lookupRequiredSso(org, headers).catch(error => {
      requestEntries.delete(key);
      throw error;
    });
    requestEntries.set(key, shared);
  }
  return shared;
}

function sharedGetResourceDelegationAuthority(
  user: ScopedBrowserContext['user'],
  headers: Headers,
  org: string
): Promise<DelegationAuthority> {
  const key = `${user.id}\n${org.toLowerCase()}`;
  let entries = delegationAuthoritiesByRequest.get(headers);
  if (!entries) {
    entries = new Map();
    delegationAuthoritiesByRequest.set(headers, entries);
  }
  const requestEntries = entries;
  let shared = requestEntries.get(key);
  if (!shared) {
    shared = getResourceDelegationAuthority(user, { headers, organizationId: org }).catch(error => {
      requestEntries.delete(key);
      throw error;
    });
    requestEntries.set(key, shared);
  }
  return shared;
}

/**
 * Mint one `kilo-web` browser-session grant for `target` and return a tRPC client bound to the
 * Cloud Agent Next origin. The caller never sends a legacy bearer: a request that carries an
 * `Authorization` header, a stale browser binding, or a mint that does not name exactly this
 * person, session, scope and organization is refused before any request is made. An
 * organization-bound target also requires the organization's SSO sign-in and membership.
 *
 * The auth boundary already resolved the authority generation and the issuer's session (its
 * handle, expiry and WorkOS identity); this mints from those facts and re-reads neither.
 */
export async function createScopedCloudAgentClient(
  ctx: ScopedBrowserContext,
  target: ScopedCloudAgentTarget,
  unavailable: () => TRPCError,
  outerSignal?: AbortSignal
): Promise<ScopedCloudAgentClient> {
  const timeout = AbortSignal.timeout(CONTROL_PLANE_UPSTREAM_BUDGET_MS);
  const { org } = target;
  const signal = outerSignal === undefined ? timeout : AbortSignal.any([outerSignal, timeout]);
  if (signal.aborted) throw unavailable();
  const { headersList, webSessionId, webSessionPepper, utsBrowserSession } = ctx;
  if (
    ctx.scopedUtsBrowserSession !== true ||
    utsBrowserSession === undefined ||
    !headersList ||
    headersList.has('authorization') ||
    !webSessionId ||
    webSessionPepper === undefined
  ) {
    throw staleBrowserSession();
  }
  const setup = existingBrowserSessionSetup();
  const origin = setup && resourceOriginOf(setup.environment, CLOUD_AGENT_NEXT_AUDIENCE);
  if (setup === null || origin === null) throw unavailable();

  if (org !== undefined) {
    // The organization's SSO requirement and this account's authority for it are independent
    // reads: both must hold before the mint, and neither depends on the other's answer.
    const [sso] = await Promise.all([
      untilAborted(
        sharedLookupRequiredSso(org, headersList).catch(() => {
          throw unavailable();
        }),
        signal,
        unavailable
      ),
      untilAborted(
        sharedGetResourceDelegationAuthority(ctx.user, headersList, org),
        signal,
        unavailable
      ),
    ]);
    // Only an organization whose effective policy requires SSO is held to it; an organization
    // that merely holds an optional WorkOS connection keeps reading its own organization-bound
    // data. A session that proves no SSO sign-in, or one for a different payer, is refused.
    if (
      sso !== null &&
      (utsBrowserSession.sso === null ||
        utsBrowserSession.sso.organization !== sso.id ||
        !sso.connectionIds.includes(utsBrowserSession.sso.connection))
    ) {
      throw new TRPCError({ code: 'FORBIDDEN', message: 'Sign in with this organization’s SSO' });
    }
  }
  if (signal.aborted) throw unavailable();
  const minted = await untilAborted(
    mintFromRequestSession({
      session: utsBrowserSession,
      userId: ctx.user.id,
      webSessionId,
      target,
      setup,
      signal,
    }),
    signal,
    unavailable
  );
  if (signal.aborted) throw unavailable();
  if (minted.kind === 'invalid_session') throw staleBrowserSession();
  if (minted.kind === 'retryable') throw unavailable();
  if (minted.kind === 'refused') {
    if (org !== undefined && minted.reason === 'denied') {
      throw new TRPCError({ code: 'FORBIDDEN', message: 'Organization access denied' });
    }
    throw unavailable();
  }
  return createTRPCUntypedClient({
    links: [
      httpLink({
        url: `${origin}/trpc`,
        headers: { authorization: `Bearer ${minted.token}` },
        fetch: (url, init) => {
          // Start the Worker query budget when the request is issued, not when the
          // grant was minted: setup can overlap other reads before this query begins.
          const requestSignal = init?.signal;
          const querySignal = AbortSignal.any([
            AbortSignal.timeout(CONTROL_PLANE_UPSTREAM_BUDGET_MS),
            ...(outerSignal ? [outerSignal] : []),
            ...(requestSignal ? [requestSignal] : []),
          ]);
          querySignal.throwIfAborted();
          return fetch(url, {
            ...init,
            signal: querySignal,
            redirect: 'error',
            cache: 'no-store',
          });
        },
      }),
    ],
  });
}
