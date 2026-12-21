import { TRPCError } from '@trpc/server';
import { UTS_STEP_UP_REQUIRED_MESSAGE } from '@kilocode/web-shared/lib/admin/admin-step-up-messages';
import { NEXTAUTH_URL } from '@kilocode/web-shared/lib/config.server';
import {
  decodeBrowserSessionCookie,
  existingBrowserSessionSetup,
  mintFromRequestSession,
} from '@kilocode/web-shared/lib/uts-bff/browser-session';
import {
  browserReservationIsLive,
  readBrowserAuthority,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import type { StaffBrowserContext } from './staff-credentials';

const SECURE_BROWSER = NEXTAUTH_URL.startsWith('https://');

/** The tRPC code a UTS refusal answers with, from the HTTP status UTS refused it with. */
export function utsRefusalCode(httpStatus: number) {
  switch (httpStatus) {
    case 400:
      return 'BAD_REQUEST' as const;
    case 401:
      return 'UNAUTHORIZED' as const;
    case 403:
      return 'FORBIDDEN' as const;
    case 404:
      return 'NOT_FOUND' as const;
    default:
      return 'CONFLICT' as const;
  }
}

function staleBrowserSession(): TRPCError {
  return new TRPCError({ code: 'UNAUTHORIZED', message: 'Browser session is no longer current' });
}

/** Mints one issuer-gated staff scope from the browser session the admin guard admitted. */
export async function mintOperatorBrowserToken(
  ctx: StaffBrowserContext,
  params: { scope: string; unavailable: () => TRPCError }
): Promise<string> {
  const setup = existingBrowserSessionSetup();
  // The STS grant and the staff token both exist only for the production issuer.
  if (setup === null || setup.environment !== 'production') throw params.unavailable();
  const session = ctx.utsBrowserSession;
  if (
    ctx.webSessionId === undefined ||
    !ctx.headersList ||
    ctx.headersList.has('authorization') ||
    !session ||
    session.generation === null ||
    session.reservationLive
  ) {
    throw staleBrowserSession();
  }

  // A sign-out can reserve the authority after the request authenticates.
  const selected = await readBrowserAuthority(ctx.headersList.get('cookie'), SECURE_BROWSER).catch(
    () => {
      throw params.unavailable();
    }
  );
  if (selected.kind === 'unavailable') throw params.unavailable();
  if (
    selected.kind !== 'current' ||
    selected.authority.family !== 'uts' ||
    selected.authority.user_id !== ctx.user.id ||
    selected.authority.generation !== session.generation ||
    browserReservationIsLive(selected.authority) ||
    decodeBrowserSessionCookie(selected.credential)?.handle !== session.handle ||
    session.expiresAt <= Math.floor(Date.now() / 1000)
  ) {
    throw staleBrowserSession();
  }

  const mint = await mintFromRequestSession({
    session,
    userId: ctx.user.id,
    webSessionId: ctx.webSessionId,
    target: { scope: params.scope },
    setup,
    requireSessionDeadline: true,
  });
  if (mint.kind === 'issued') return mint.token;
  if (mint.kind === 'invalid_session') throw staleBrowserSession();
  if (mint.kind === 'retryable') throw params.unavailable();
  if (mint.error === 'insufficient_user_authentication') {
    throw new TRPCError({ code: 'FORBIDDEN', message: UTS_STEP_UP_REQUIRED_MESSAGE });
  }
  if (mint.reason === 'denied') {
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: `UTS refused the ${params.scope} scope for this browser session.`,
    });
  }
  if (mint.rejectedClaim === 'sid' || mint.rejectedClaim === 'sub') throw staleBrowserSession();
  if (mint.rejectedClaim !== undefined) {
    throw new TRPCError({ code: 'BAD_GATEWAY', message: 'Invalid UTS staff token' });
  }
  throw params.unavailable();
}
