import { NextResponse } from 'next/server';
import { KILO_API_DEV_FIXTURES_WRITE_SCOPE as scope } from '@kilocode/uts-contracts';
import { getUserFromSessionForCredentialIssuance } from '@kilocode/web-shared/lib/user/server';
import {
  existingBrowserSessionSetup,
  isAppOriginSubmission,
  mintFromRequestSession,
} from '@kilocode/web-shared/lib/uts-bff/browser-session';
import { primaryDatabaseWriteHost } from '@kilocode/web-shared/lib/drizzle';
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
  const setup = existingBrowserSessionSetup();
  if (setup?.environment !== 'development' || !isAppOriginSubmission(setup, request))
    return forbidden();
  if (request.headers.has('authorization') || request.headers.has('dpop')) return stale();

  try {
    if (!loopbackHosts.includes(await primaryDatabaseWriteHost())) return forbidden();
  } catch {
    return unavailable();
  }

  const auth = await getUserFromSessionForCredentialIssuance({ requestHeaders: request.headers });
  if (!auth.user) {
    if (auth.sessionCheckUnavailable)
      return unavailable(auth.sessionCheckUnavailable.retryAfterSeconds);
    return auth.authFailedResponse.status === 403 ? forbidden() : stale();
  }
  if (!auth.webSessionId) return stale();
  const mint = await mintFromRequestSession({
    session: auth.utsBrowserSession,
    userId: auth.user.id,
    webSessionId: auth.webSessionId,
    target: { scope },
    setup,
  });
  if (mint.kind === 'invalid_session') return stale();
  if (mint.kind === 'retryable') return unavailable(mint.retryAfterSeconds);
  if (mint.kind === 'refused') return mint.reason === 'denied' ? forbidden() : unavailable();
  return auth.user;
}
