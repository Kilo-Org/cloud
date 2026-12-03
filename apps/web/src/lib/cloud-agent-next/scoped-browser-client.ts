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
import { readBrowserAuthority } from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import type { TRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import { CONTROL_PLANE_UPSTREAM_BUDGET_MS, untilAborted } from '@/lib/bounded-service-fetch';

export type ScopedBrowserContext = Pick<
  TRPCContext,
  'user' | 'headersList' | 'scopedUtsBrowserSession' | 'webSessionId' | 'webSessionPepper'
>;

type PersonalCloudAgentScope =
  | 'cloud-agent-next:sessions.read'
  | 'cloud-agent-next:pending-interactions.read'
  | 'cloud-agent-next:sessions.delete'
  | 'cloud-agent-next:hosted-workspace-sessions.delete-personal';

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
 * Mint one personal `kilo-web` browser-session grant for `scope` and return a tRPC client bound to
 * the Cloud Agent Next origin. The caller never sends a legacy bearer: a request that carries an
 * `Authorization` header, a stale browser binding, or a mint that does not name exactly this
 * person, session and scope is refused before any request is made.
 */
export async function createScopedCloudAgentClient(
  ctx: ScopedBrowserContext,
  scope: PersonalCloudAgentScope,
  unavailable: () => TRPCError,
  outerSignal?: AbortSignal
): Promise<ScopedCloudAgentClient> {
  const timeout = AbortSignal.timeout(CONTROL_PLANE_UPSTREAM_BUDGET_MS);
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
  const minted = await untilAborted(
    setup.client.mintAccountToken(credential.handle, { scope }),
    signal,
    unavailable
  );
  if (signal.aborted) throw unavailable();
  if (minted.kind === 'invalid_session') throw staleBrowserSession();
  if (minted.kind !== 'ok') throw unavailable();

  const claims = readClaims(minted.value);
  if (
    claims?.iss !== setup.issuer ||
    claims.env !== setup.environment ||
    claims.client_id !== KILO_WEB_CLIENT_ID ||
    claims.aud !== CLOUD_AGENT_NEXT_AUDIENCE ||
    claims.scope !== scope ||
    claims.sid !== webSessionId ||
    claims.sub !== ctx.user.id ||
    claims.org !== undefined ||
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
