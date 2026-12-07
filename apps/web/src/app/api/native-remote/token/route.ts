import 'server-only';
import { NextResponse } from 'next/server';
import { decodeJwt } from 'jose';
import { z } from 'zod';
import { KILO_WEB_CLIENT_ID, UtsAccessTokenClaimsSchema } from '@kilocode/uts-contracts';
import { getUserFromSessionForCredentialIssuance } from '@kilocode/web-shared/lib/user/server';
import {
  browserSessionSetup,
  decodeBrowserSessionCookie,
  isAppOriginSubmission,
} from '@kilocode/web-shared/lib/uts-bff/browser-session';
import { isBrowserSessionBindingCurrent } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import { readBrowserAuthority } from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';

const scope = 'session-sync:grants.exchange';
const orgParamsSchema = z.array(z.uuid()).max(1);

function failure(status: number, error: string) {
  return NextResponse.json({ error }, { status, headers: { 'Cache-Control': 'no-store' } });
}

function staleSession() {
  return failure(401, 'A current UTS browser session is required');
}

function unavailable() {
  return failure(503, 'Session Sync authorization is unavailable');
}

function claimsOf(token: string) {
  try {
    return UtsAccessTokenClaimsSchema.safeParse(decodeJwt(token)).data;
  } catch {
    return undefined;
  }
}

export async function POST(request: Request) {
  if (process.env.NODE_ENV !== 'development' || request.headers.has('authorization')) {
    return failure(403, 'Native Remote credentials are only available to the local preview');
  }

  const setup = browserSessionSetup(undefined, undefined, 'existing');
  if (setup?.environment !== 'development') return unavailable();
  if (!isAppOriginSubmission(setup, request)) return failure(403, 'Invalid preview origin');
  const orgParams = orgParamsSchema.safeParse(new URL(request.url).searchParams.getAll('org'));
  if (!orgParams.success) return failure(400, 'Expected one organization ID');
  const org = orgParams.data[0]?.toLowerCase();

  const auth = await getUserFromSessionForCredentialIssuance();
  if (!auth.user) {
    if (auth.sessionCheckUnavailable) return unavailable();
    return auth.authFailedResponse;
  }
  if (
    auth.browserSessionFamily !== 'uts' ||
    !auth.webSessionId ||
    auth.webSessionPepper === undefined
  ) {
    return staleSession();
  }

  const authority = await readBrowserAuthority(request.headers.get('cookie'), false);
  if (authority.kind === 'unavailable') return unavailable();
  if (
    authority.kind !== 'current' ||
    authority.authority.family !== 'uts' ||
    authority.authority.user_id !== auth.user.id
  ) {
    return staleSession();
  }
  const credential = decodeBrowserSessionCookie(authority.credential);
  if (!credential || !isBrowserSessionBindingCurrent(credential.binding, auth.webSessionPepper)) {
    return staleSession();
  }

  const mint = await setup.client.mintAccountToken(credential.handle, { scope, org });
  if (mint.kind === 'invalid_session') return staleSession();
  if (mint.kind !== 'ok') {
    return mint.kind === 'failed' && mint.httpStatus === 403
      ? failure(403, 'Session Sync authorization was refused')
      : unavailable();
  }
  const claims = claimsOf(mint.value);
  if (
    claims?.iss !== setup.issuer ||
    claims.env !== setup.environment ||
    claims.client_id !== KILO_WEB_CLIENT_ID ||
    claims.aud !== 'session-sync' ||
    claims.scope !== scope ||
    claims.sid !== auth.webSessionId ||
    claims.sub !== auth.user.id ||
    claims.org !== org ||
    claims.act !== undefined ||
    claims.req !== undefined ||
    claims.bot_user !== undefined
  ) {
    return unavailable();
  }
  return NextResponse.json({ token: mint.value }, { headers: { 'Cache-Control': 'no-store' } });
}
