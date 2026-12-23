import { TRPCError } from '@trpc/server';
import {
  type BrowserRecoveryClearTarget,
  UTS_KEYS_REVOKE_KID_SCOPE,
  UTS_RECOVERY_CLEAR_SCOPE,
} from '@kilocode/uts-contracts';
import { NEXTAUTH_URL } from '@kilocode/web-shared/lib/config.server';
import {
  decodeBrowserSessionCookie,
  existingBrowserSessionSetup,
  mintFromRequestSession,
} from '@kilocode/web-shared/lib/uts-bff/browser-session';
import { isLiveRequestSession } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import {
  browserReservationIsLive,
  readBrowserAuthority,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import type { StaffBrowserContext } from './staff-credentials';
import { STEP_UP_REQUIRED_ERROR } from './admin-error-codes';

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
  params: {
    scope: string;
    revokeKid?: string;
    recoveryClear?: BrowserRecoveryClearTarget;
    unavailable: () => TRPCError;
  }
): Promise<string> {
  const setup = existingBrowserSessionSetup();
  // The STS grant and the staff token both exist only for the production issuer.
  if (setup === null || setup.environment !== 'production') throw params.unavailable();
  const session = ctx.utsBrowserSession;
  if (
    ctx.webSessionId === undefined ||
    !ctx.headersList ||
    ctx.headersList.has('authorization') ||
    !isLiveRequestSession(session)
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
    !isLiveRequestSession(session)
  ) {
    throw staleBrowserSession();
  }

  const mint = await mintFromRequestSession({
    session,
    userId: ctx.user.id,
    webSessionId: ctx.webSessionId,
    target: {
      scope: params.scope,
      ...(params.revokeKid === undefined ? {} : { revokeKid: params.revokeKid }),
      ...(params.recoveryClear === undefined ? {} : { recoveryClear: params.recoveryClear }),
    },
    setup,
    requireSessionDeadline: true,
  });
  if (mint.kind === 'issued') {
    const binding = mint.claims.decision_binding;
    if (
      (params.scope === UTS_KEYS_REVOKE_KID_SCOPE || params.revokeKid !== undefined) &&
      (params.revokeKid === undefined ||
        binding === undefined ||
        binding.action !== 'revoke_kid' ||
        binding.kid !== params.revokeKid)
    ) {
      throw new TRPCError({ code: 'BAD_GATEWAY', message: 'Invalid UTS staff token' });
    }
    if (
      (params.recoveryClear !== undefined && params.scope !== UTS_RECOVERY_CLEAR_SCOPE) ||
      (params.scope === UTS_RECOVERY_CLEAR_SCOPE &&
        binding !== undefined &&
        (params.recoveryClear === undefined ||
          binding.action !== 'recovery_clear' ||
          binding.subject !== params.recoveryClear.subject ||
          binding.operation_id !== params.recoveryClear.operation_id))
    ) {
      throw new TRPCError({ code: 'BAD_GATEWAY', message: 'Invalid UTS staff token' });
    }
    return mint.token;
  }
  if (mint.kind === 'invalid_session') throw staleBrowserSession();
  if (mint.kind === 'retryable') throw params.unavailable();
  if (mint.error === 'insufficient_user_authentication') {
    throw new TRPCError({ code: 'FORBIDDEN', message: STEP_UP_REQUIRED_ERROR });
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
