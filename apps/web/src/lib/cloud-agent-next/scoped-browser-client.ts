import 'server-only';
import { createTRPCUntypedClient, httpLink } from '@trpc/client';
import { TRPCError } from '@trpc/server';
import { decodeJwt } from 'jose';
import {
  KILO_WEB_CLIENT_ID,
  resourceOriginOf,
  UtsAccessTokenClaimsSchema,
} from '@kilocode/uts-contracts';
import { CLOUD_AGENT_NEXT_AUDIENCE } from '@kilocode/worker-utils/internal-service-token-audiences';
import { NEXTAUTH_URL } from '@kilocode/web-shared/lib/config.server';
import {
  browserSessionSetup,
  decodeBrowserSessionCookie,
} from '@kilocode/web-shared/lib/uts-bff/browser-session';
import { isBrowserSessionBindingCurrent } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import type { KiloWebClient } from '@kilocode/web-shared/lib/uts-bff/kilo-web-client';
import { readBrowserAuthority } from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import type { TRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import { CONTROL_PLANE_UPSTREAM_BUDGET_MS, untilAborted } from '@/lib/bounded-service-fetch';
import { getResourceDelegationAuthority } from '@/lib/auth/resource-delegation';
import { lookupRequiredSso } from '@/lib/organizations/workos-authority';

export type ScopedBrowserContext = Pick<
  TRPCContext,
  'user' | 'headersList' | 'scopedUtsBrowserSession' | 'webSessionId' | 'webSessionPepper'
>;

export type ScopedCloudAgentTarget = Parameters<KiloWebClient['mintAccountToken']>[1];

export function staleBrowserSession(): TRPCError {
  return new TRPCError({ code: 'UNAUTHORIZED', message: 'Browser session is no longer current' });
}

function readClaims(token: string) {
  try {
    return UtsAccessTokenClaimsSchema.safeParse(decodeJwt(token)).data;
  } catch {
    return undefined;
  }
}

export type ScopedCloudAgentClient = {
  query(path: string, input: unknown, options?: { signal?: AbortSignal }): Promise<unknown>;
  mutation(path: string, input: unknown): Promise<unknown>;
};

/**
 * Mint one `kilo-web` browser-session grant for `target` and return a tRPC client bound to the
 * Cloud Agent Next origin. The caller never sends a legacy bearer: a request that carries an
 * `Authorization` header, a stale browser binding, or a mint that does not name exactly this
 * person, session, scope and organization is refused before any request is made. An
 * organization-bound target also requires the organization's SSO sign-in and membership.
 */
export async function createScopedCloudAgentClient(
  ctx: ScopedBrowserContext,
  target: ScopedCloudAgentTarget,
  unavailable: () => TRPCError,
  outerSignal?: AbortSignal
): Promise<ScopedCloudAgentClient> {
  const timeout = AbortSignal.timeout(CONTROL_PLANE_UPSTREAM_BUDGET_MS);
  const { scope, org } = target;
  const signal = outerSignal === undefined ? timeout : AbortSignal.any([outerSignal, timeout]);
  if (signal.aborted) throw unavailable();
  const { headersList, webSessionId, webSessionPepper } = ctx;
  if (
    ctx.scopedUtsBrowserSession !== true ||
    !headersList ||
    headersList.has('authorization') ||
    !webSessionId ||
    webSessionPepper === undefined
  ) {
    throw staleBrowserSession();
  }
  const setup = browserSessionSetup(undefined, undefined, 'existing');
  const origin = setup && resourceOriginOf(setup.environment, CLOUD_AGENT_NEXT_AUDIENCE);
  if (setup === null || origin === null) throw unavailable();

  const authority = await untilAborted(
    readBrowserAuthority(headersList.get('cookie'), NEXTAUTH_URL.startsWith('https://')),
    signal,
    unavailable
  );
  if (signal.aborted) throw unavailable();
  if (authority.kind === 'unavailable') throw unavailable();
  if (
    authority.kind !== 'current' ||
    authority.authority.family !== 'uts' ||
    authority.authority.user_id !== ctx.user.id
  ) {
    throw staleBrowserSession();
  }
  const credential = decodeBrowserSessionCookie(authority.credential);
  if (!credential || !isBrowserSessionBindingCurrent(credential.binding, webSessionPepper)) {
    throw staleBrowserSession();
  }
  if (org !== undefined) {
    const session = await untilAborted(
      setup.client.readSession(credential.handle),
      signal,
      unavailable
    );
    if (session.kind === 'invalid_session') throw staleBrowserSession();
    if (session.kind !== 'ok') throw unavailable();
    if (session.value.subject !== ctx.user.id || session.value.session_id !== webSessionId) {
      throw staleBrowserSession();
    }
    const sso = await untilAborted(
      lookupRequiredSso(org).catch(() => {
        throw unavailable();
      }),
      signal,
      unavailable
    );
    // Only an organization whose effective policy requires SSO is held to it; an organization that
    // merely holds an optional WorkOS connection keeps reading its own organization-bound data.
    if (
      sso !== null &&
      (session.value.sso_organization !== sso.id ||
        session.value.sso_connection === undefined ||
        !sso.connectionIds.includes(session.value.sso_connection))
    ) {
      throw new TRPCError({ code: 'FORBIDDEN', message: 'Sign in with this organization’s SSO' });
    }
    await untilAborted(
      getResourceDelegationAuthority(ctx.user, { headers: headersList, organizationId: org }),
      signal,
      unavailable
    );
  }
  if (signal.aborted) throw unavailable();
  const minted = await untilAborted(
    setup.client.mintAccountToken(credential.handle, target),
    signal,
    unavailable
  );
  if (signal.aborted) throw unavailable();
  if (minted.kind === 'invalid_session') throw staleBrowserSession();
  if (org !== undefined && minted.kind === 'failed' && minted.httpStatus === 403) {
    throw new TRPCError({ code: 'FORBIDDEN', message: 'Organization access denied' });
  }
  if (minted.kind !== 'ok') throw unavailable();

  const claims = readClaims(minted.value);
  if (
    claims?.iss !== setup.issuer ||
    claims.env !== setup.environment ||
    claims.client_id !== KILO_WEB_CLIENT_ID ||
    claims.org !== org ||
    claims.aud !== CLOUD_AGENT_NEXT_AUDIENCE ||
    claims.scope !== scope ||
    claims.sid !== webSessionId ||
    claims.sub !== ctx.user.id ||
    claims.act !== undefined ||
    claims.req !== undefined ||
    claims.bot_user !== undefined
  ) {
    throw unavailable();
  }
  return createTRPCUntypedClient({
    links: [
      httpLink({
        url: `${origin}/trpc`,
        headers: { authorization: `Bearer ${minted.value}` },
        fetch: (url, init) => {
          signal.throwIfAborted();
          return fetch(url, { ...init, signal, redirect: 'error', cache: 'no-store' });
        },
      }),
    ],
  });
}
