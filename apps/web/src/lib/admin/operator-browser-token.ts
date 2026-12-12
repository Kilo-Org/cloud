import { TRPCError } from '@trpc/server';
import {
  existingBrowserSessionSetup,
  mintFromRequestSession,
} from '@kilocode/web-shared/lib/uts-bff/browser-session';
import type { StaffBrowserContext } from './staff-credentials';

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
  if (ctx.webSessionId === undefined || ctx.headersList?.has('authorization')) {
    throw staleBrowserSession();
  }
  const mint = await mintFromRequestSession({
    session: ctx.utsBrowserSession,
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
    throw new TRPCError({ code: 'FORBIDDEN', message: 'uts_step_up_required' });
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
