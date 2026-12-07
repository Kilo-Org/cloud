import { NextResponse } from 'next/server';
import { decodeJwt } from 'jose';
import {
  KILO_API_AUDIENCE,
  KILO_API_DEV_FIXTURES_WRITE_SCOPE as scope,
  KILO_WEB_CLIENT_ID,
  UtsAccessTokenClaimsSchema,
} from '@kilocode/uts-contracts';
import { getUserFromSessionForCredentialIssuance } from '@kilocode/web-shared/lib/user/server';
import {
  browserSessionSetup,
  decodeBrowserSessionCookie,
  isAppOriginSubmission,
} from '@kilocode/web-shared/lib/uts-bff/browser-session';
import { primaryDatabaseWriteHost } from '@kilocode/web-shared/lib/drizzle';
import { isBrowserSessionBindingCurrent } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import {
  browserReservationIsLive,
  readBrowserAuthority,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import { z } from 'zod';

const loopbackHosts = ['localhost', '127.0.0.1', '[::1]'];

const amountSchema = z.object({
  dollarAmount: z
    .number()
    .positive()
    .refine(amount => Number.isSafeInteger(Math.ceil(amount * 1_000_000))),
});

export async function readDevCreditAmount(request: Request) {
  return amountSchema.safeParse(await request.json().catch(() => undefined)).data?.dollarAmount;
}

export async function authorizeDevFixture(request: Request) {
  const forbidden = () =>
    NextResponse.json({ error: 'Development fixture access denied' }, { status: 403 });
  const stale = () =>
    NextResponse.json({ error: 'Sign in again to use development fixtures' }, { status: 401 });
  const unavailable = (retryAfter: number | null = null) =>
    NextResponse.json(
      { error: 'Development session verification unavailable' },
      {
        status: 503,
        headers: retryAfter === null ? undefined : { 'Retry-After': String(retryAfter) },
      }
    );
  if (process.env.NODE_ENV !== 'development') return forbidden();
  const setup = browserSessionSetup(undefined, undefined, 'existing');
  if (setup?.environment !== 'development' || !isAppOriginSubmission(setup, request))
    return forbidden();
  if (request.headers.has('authorization') || request.headers.has('dpop')) return stale();

  try {
    if (!loopbackHosts.includes(await primaryDatabaseWriteHost())) return forbidden();
  } catch {
    return unavailable();
  }

  const selected = await readBrowserAuthority(request.headers.get('cookie'), false);
  if (selected.kind === 'unavailable') return unavailable();
  if (
    selected.kind !== 'current' ||
    selected.authority.family !== 'uts' ||
    browserReservationIsLive(selected.authority)
  ) {
    return stale();
  }

  const auth = await getUserFromSessionForCredentialIssuance();
  if (!auth.user) {
    if (auth.sessionCheckUnavailable)
      return unavailable(auth.sessionCheckUnavailable.retryAfterSeconds);
    return auth.authFailedResponse.status === 403 ? forbidden() : stale();
  }
  if (
    auth.browserSessionFamily !== 'uts' ||
    auth.webSessionId === undefined ||
    auth.webSessionPepper === undefined ||
    auth.user.id !== selected.authority.user_id
  )
    return stale();

  const credential = decodeBrowserSessionCookie(selected.credential);
  if (!credential || !isBrowserSessionBindingCurrent(credential.binding, auth.webSessionPepper))
    return stale();

  const mint = await setup.client.mintAccountToken(credential.handle, { scope });
  if (mint.kind === 'invalid_session') return stale();
  if (mint.kind === 'retryable') return unavailable(mint.retryAfterSeconds);
  if (mint.kind !== 'ok') return mint.httpStatus === 403 ? forbidden() : unavailable();

  try {
    const claims = UtsAccessTokenClaimsSchema.safeParse(decodeJwt(mint.value)).data;
    if (
      claims?.iss !== setup.issuer ||
      claims.env !== setup.environment ||
      claims.aud !== KILO_API_AUDIENCE ||
      claims.client_id !== KILO_WEB_CLIENT_ID ||
      claims.scope !== scope ||
      claims.sid !== auth.webSessionId ||
      claims.sub !== auth.user.id ||
      claims.org !== undefined ||
      claims.act !== undefined ||
      claims.req !== undefined ||
      claims.bot_user !== undefined
    )
      return unavailable();
  } catch {
    return unavailable();
  }
  return auth.user;
}
