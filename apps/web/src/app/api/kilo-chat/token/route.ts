import 'server-only';
import { headers } from 'next/headers';
import { NextResponse } from 'next/server';
import { issueKiloChatToken } from '@/lib/kilo-chat/token';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';

/**
 * POST /api/kilo-chat/token
 *
 * Mints the short-lived credential the browser sends to the kilo-chat Cloudflare
 * Worker. `KILO_CHAT_TOKEN_ISSUER=uts` selects a UTS `kilo-chat:chat.use` token
 * minted from the request's live `kilo-web` browser session for every request;
 * `legacy-and-uts-additive` selects it only for a request the auth boundary
 * resolved to that scoped UTS browser session, keeping an admitted legacy browser
 * on legacy; every other value keeps the legacy HS256 Kilo JWT that the worker
 * has always verified.
 *
 * The browser authenticates to this endpoint via the NextAuth session cookie
 * (same-origin). The returned token is sent as `Authorization: Bearer <token>`
 * to the worker's HTTP endpoints (cross-origin).
 *
 * Deliberate fail-closed scope of the UTS arm: `getUserFromAuth` accepting the
 * request is necessary but not sufficient. The mint requires the account's
 * current scoped `kilo-web` browser authority (family `uts`, matching subject and
 * credential binding); a live standalone UTS session cookie that Web auth alone
 * accepts gets `401 uts_session_stale` — no widening, and never a legacy fallback.
 */
export async function POST() {
  const auth = await getUserFromAuth({ adminOnly: false });
  if (auth.authFailedResponse) return auth.authFailedResponse;
  if (!auth.user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  const issuance = await issueKiloChatToken({
    user: auth.user,
    deviceSessionId: auth.deviceSessionId,
    browserSessionFamily: auth.browserSessionFamily,
    scopedUtsBrowserSession: auth.scopedUtsBrowserSession,
    webSessionId: auth.webSessionId,
    webSessionPepper: auth.webSessionPepper,
    cookieHeader: (await headers()).get('cookie'),
  });
  if (issuance.kind === 'refused') {
    return NextResponse.json(
      { error: issuance.error },
      {
        status: issuance.status,
        ...(issuance.retryAfterSeconds === null
          ? {}
          : { headers: { 'Retry-After': String(issuance.retryAfterSeconds) } }),
      }
    );
  }
  return NextResponse.json(issuance.response);
}
