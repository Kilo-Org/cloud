import { TRPCError } from '@trpc/server';
import { decodeJwt } from 'jose';
import {
  KILO_WEB_CLIENT_ID,
  UTS_ENDPOINTS,
  UTS_PASSKEY_STEP_UP_PATH,
  UtsAccessTokenClaimsSchema,
  audienceOfScope,
} from '@kilocode/uts-contracts';
import { NEXTAUTH_URL } from '@kilocode/web-shared/lib/config.server';
import {
  browserSessionSetup,
  decodeBrowserSessionCookie,
} from '@kilocode/web-shared/lib/uts-bff/browser-session';
import { isBrowserSessionBindingCurrent } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import {
  browserReservationIsLive,
  readBrowserAuthority,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';

const SECURE_BROWSER = NEXTAUTH_URL.startsWith('https://');

/** One `/admin` page path, or an exact `/admin` path with a query or fragment. */
const ADMIN_RETURN_PATH = /^\/admin(?:\/|\?|#|$)/;
const MAX_RETURN_PATH_LENGTH = 2048;
/** The Web session id the issuer page and its verification are bound to (a UUID). */
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * The issuer page that proves a fresh passkey for this browser session, then returns to
 * `returnPath`. A non-admin or ambiguous path falls back to `/admin`, so the generated URL
 * can never carry an open redirect. `sessionId` binds the page and its ceremony to this
 * request's session, so another tab that replaced the issuer cookie cannot complete it.
 */
export function utsStepUpUrl(returnPath: string, sessionId?: string): string {
  const adminPath =
    returnPath.length <= MAX_RETURN_PATH_LENGTH &&
    ADMIN_RETURN_PATH.test(returnPath) &&
    !returnPath.includes('//') &&
    !returnPath.includes('@') &&
    !returnPath.includes('\\')
      ? returnPath
      : '/admin';
  const query = new URLSearchParams({ return_to: adminPath });
  if (sessionId !== undefined && SESSION_ID.test(sessionId)) {
    query.set('session_id', sessionId);
  }
  return `${UTS_ENDPOINTS.production.issuer}${UTS_PASSKEY_STEP_UP_PATH}?${query.toString()}`;
}

/** The browser session this request authenticated with, as the staff routes read it. */
export type OperatorBrowserContext = {
  user: { id: string };
  headersList?: Headers;
  webSessionId?: string;
  webSessionPepper?: string | null;
};

function staleBrowserSession(): TRPCError {
  return new TRPCError({ code: 'UNAUTHORIZED', message: 'Browser session is no longer current' });
}

function accessTokenClaims(token: string) {
  try {
    // UTS returned this over its pinned transport; the checks below are shape and binding.
    return UtsAccessTokenClaimsSchema.safeParse(decodeJwt(token)).data;
  } catch {
    return undefined;
  }
}

/**
 * The approving operator's own token for one staff scope, minted only from the browser session
 * this request authenticated with: the scoped authority cookie must name this admin, its pepper
 * binding must still be current, and the live UTS session behind the handle must be the very
 * session (`webSessionId`) and account the admin guard stepped up. Any mismatch is a stale browser
 * session, never a fallback to another credential.
 */
export async function mintOperatorBrowserToken(
  ctx: OperatorBrowserContext,
  params: { scope: string; unavailable: () => TRPCError }
): Promise<string> {
  const setup = browserSessionSetup(undefined, undefined, 'existing');
  // The STS grant and the staff token both exist only for the production issuer.
  if (setup === null || setup.environment !== 'production') throw params.unavailable();
  if (
    !ctx.headersList ||
    ctx.headersList.has('authorization') ||
    ctx.webSessionId === undefined ||
    ctx.webSessionPepper === undefined
  ) {
    throw staleBrowserSession();
  }
  const selected = await readBrowserAuthority(ctx.headersList.get('cookie'), SECURE_BROWSER);
  if (selected.kind === 'unavailable') throw params.unavailable();
  if (
    selected.kind !== 'current' ||
    selected.authority.family !== 'uts' ||
    browserReservationIsLive(selected.authority) ||
    selected.authority.user_id !== ctx.user.id
  ) {
    throw staleBrowserSession();
  }
  const credential = decodeBrowserSessionCookie(selected.credential);
  if (!credential || !isBrowserSessionBindingCurrent(credential.binding, ctx.webSessionPepper)) {
    throw staleBrowserSession();
  }
  const read = await setup.client.readSession(credential.handle);
  if (read.kind === 'invalid_session') throw staleBrowserSession();
  if (read.kind !== 'ok') throw params.unavailable();
  if (read.value.session_id !== ctx.webSessionId || read.value.subject !== ctx.user.id) {
    throw staleBrowserSession();
  }
  const mint = await setup.client.mintAccountToken(credential.handle, { scope: params.scope });
  if (mint.kind === 'invalid_session') throw staleBrowserSession();
  if (mint.kind === 'retryable') throw params.unavailable();
  if (mint.kind === 'failed' && mint.error === 'insufficient_user_authentication') {
    // The session is live but its passkey proof is stale or absent (an SSO sign-in). The
    // operator continues on the issuer's step-up page and retries this action.
    throw new TRPCError({ code: 'FORBIDDEN', message: 'uts_step_up_required' });
  }
  if (mint.kind !== 'ok') {
    if (mint.httpStatus === 403) {
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: `UTS refused the ${params.scope} scope for this browser session.`,
      });
    }
    throw params.unavailable();
  }
  const claims = accessTokenClaims(mint.value);
  if (
    claims?.iss !== setup.issuer ||
    claims.env !== setup.environment ||
    claims.client_id !== KILO_WEB_CLIENT_ID ||
    claims.aud !== audienceOfScope(params.scope) ||
    claims.scope !== params.scope ||
    claims.sid !== ctx.webSessionId ||
    claims.sub !== ctx.user.id ||
    claims.act !== undefined ||
    claims.req !== undefined ||
    claims.bot_user !== undefined
  ) {
    throw new TRPCError({ code: 'BAD_GATEWAY', message: 'Invalid UTS staff token' });
  }
  return mint.value;
}
