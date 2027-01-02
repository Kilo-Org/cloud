import 'server-only';
import { createTRPCUntypedClient, httpLink } from '@trpc/client';
import type { TRPCError } from '@trpc/server';
import { resourceOriginOf } from '@kilocode/uts-contracts';
import { CLOUD_AGENT_NEXT_AUDIENCE } from '@kilocode/worker-utils/internal-service-token-audiences';
import type { TRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import {
  decodeBrowserSessionCookie,
  existingBrowserSessionSetup,
  mintFromRequestSession,
  type BrowserSessionSetup,
  type MintFromRequestSessionInput,
  type MintFromRequestSessionOutcome,
} from '@kilocode/web-shared/lib/uts-bff/browser-session';
import {
  isBrowserSessionBindingCurrent,
  isLiveRequestSession,
} from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import {
  browserReservationIsLive,
  readBrowserAuthority,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import { NEXTAUTH_URL } from '@kilocode/web-shared/lib/config.server';
import { untilAborted } from '@/lib/bounded-service-fetch';

const SECURE_BROWSER = NEXTAUTH_URL.startsWith('https://');

export type ScopedBrowserContext = Pick<
  TRPCContext,
  'user' | 'headersList' | 'webSessionId' | 'webSessionPepper' | 'utsBrowserSession'
>;

export type ScopedBrowserSessionErrors = {
  stale: () => TRPCError;
  unavailable: () => TRPCError;
};

export type ResolvedScopedBrowserSession = {
  session: NonNullable<ScopedBrowserContext['utsBrowserSession']>;
  userId: string;
  headersList: Headers;
  webSessionId: string;
  webSessionPepper: string | null;
  setup: BrowserSessionSetup;
  origin: string;
};

/**
 * Resolves the request's scoped browser-session prerequisites and canonical Cloud Agent origin.
 * Every scoped flow refuses a bearer-carrying request, a missing session id, pepper or session,
 * and an unconfigured issuer before it reads authority or mints.
 */
export function resolveScopedBrowserSession(
  ctx: ScopedBrowserContext,
  errors: ScopedBrowserSessionErrors
): ResolvedScopedBrowserSession {
  const { headersList, webSessionId, webSessionPepper } = ctx;
  if (
    !headersList ||
    headersList.has('authorization') ||
    !webSessionId ||
    webSessionPepper === undefined
  ) {
    throw errors.stale();
  }
  const session = ctx.utsBrowserSession;
  if (!isLiveRequestSession(session)) throw errors.stale();
  const setup = existingBrowserSessionSetup();
  const origin = setup && resourceOriginOf(setup.environment, CLOUD_AGENT_NEXT_AUDIENCE);
  if (setup === null || origin === null) throw errors.unavailable();
  return {
    session,
    userId: ctx.user.id,
    headersList,
    webSessionId,
    webSessionPepper,
    setup,
    origin,
  };
}

/**
 * Revalidates the primary browser authority against the resolved session: an ended or
 * unavailable authority, another family/user/generation, a live reservation, a mismatched
 * credential handle or a rotated pepper binding all block the destructive or privileged mint.
 */
export async function assertCurrentBrowserAuthority(
  resolved: ResolvedScopedBrowserSession,
  errors: ScopedBrowserSessionErrors,
  budget?: AbortSignal
): Promise<void> {
  const { session } = resolved;
  const read = readBrowserAuthority(resolved.headersList.get('cookie'), SECURE_BROWSER);
  const authority = budget ? await untilAborted(read, budget, errors.unavailable) : await read;
  if (budget?.aborted || authority.kind === 'unavailable') throw errors.unavailable();
  // The session may have expired while the authority read was in flight.
  if (!isLiveRequestSession(session)) throw errors.stale();
  if (
    authority.kind !== 'current' ||
    authority.authority.family !== 'uts' ||
    authority.authority.user_id !== resolved.userId ||
    authority.authority.generation !== session.generation ||
    browserReservationIsLive(authority.authority)
  ) {
    throw errors.stale();
  }
  const credential = decodeBrowserSessionCookie(authority.credential);
  if (
    !credential ||
    credential.handle !== session.handle ||
    !isBrowserSessionBindingCurrent(credential.binding, resolved.webSessionPepper)
  ) {
    throw errors.stale();
  }
}

export type ScopedBrowserToken = Extract<MintFromRequestSessionOutcome, { kind: 'issued' }>;

/**
 * Mints the flow's target from the revalidated session and maps the shared outcome: an invalid
 * session is stale, a denied organization target uses the caller's refusal when it has one, and
 * every other failure is unavailable. An optional budget bounds the mint.
 */
export async function mintScopedBrowserToken(
  resolved: ResolvedScopedBrowserSession,
  target: MintFromRequestSessionInput['target'],
  options: ScopedBrowserSessionErrors & {
    budget?: AbortSignal;
    denied?: () => TRPCError;
  }
): Promise<ScopedBrowserToken> {
  const work = mintFromRequestSession({
    session: resolved.session,
    userId: resolved.userId,
    webSessionId: resolved.webSessionId,
    target,
    setup: resolved.setup,
    ...(options.budget ? { signal: options.budget } : {}),
  });
  const minted = options.budget
    ? await untilAborted(work, options.budget, options.unavailable)
    : await work;
  if (options.budget?.aborted) throw options.unavailable();
  if (minted.kind === 'invalid_session') throw options.stale();
  if (minted.kind === 'refused') {
    if (minted.reason === 'denied' && options.denied) throw options.denied();
    throw options.unavailable();
  }
  if (minted.kind !== 'issued') throw options.unavailable();
  return minted;
}

/**
 * The shared scoped tRPC client: only the minted Bearer token reaches the canonical origin, the
 * fetch refuses redirects and caches, and an optional signal bounds the request. An optional
 * `requestTimeoutMs` starts a fresh timeout for each issued request.
 */
export function createScopedBrowserTrpcClient(
  origin: string,
  token: string,
  signal?: AbortSignal,
  requestTimeoutMs?: number
) {
  return createTRPCUntypedClient({
    links: [
      httpLink({
        url: `${origin}/trpc`,
        headers: { authorization: `Bearer ${token}` },
        fetch: (url, init) => {
          signal?.throwIfAborted();
          const signals: AbortSignal[] = [];
          if (requestTimeoutMs !== undefined) signals.push(AbortSignal.timeout(requestTimeoutMs));
          if (signal) signals.push(signal);
          if (init?.signal) signals.push(init.signal);
          const requestSignal = signals.length > 1 ? AbortSignal.any(signals) : signals[0];
          requestSignal?.throwIfAborted();
          return fetch(url, {
            ...init,
            ...(requestSignal ? { signal: requestSignal } : {}),
            redirect: 'error',
            cache: 'no-store',
          });
        },
      }),
    ],
  });
}
