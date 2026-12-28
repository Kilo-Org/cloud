import 'server-only';
import { NextResponse } from 'next/server';
import { z } from 'zod';
import { getUserFromSessionForCredentialIssuance } from '@kilocode/web-shared/lib/user/server';
import { SESSION_SYNC_GRANTS_EXCHANGE_SCOPE } from '@kilocode/uts-contracts';
import {
  existingBrowserSessionSetup,
  isAppOriginSubmission,
  mintFromRequestSession,
} from '@kilocode/web-shared/lib/uts-bff/browser-session';

const scope = SESSION_SYNC_GRANTS_EXCHANGE_SCOPE;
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

export async function POST(request: Request) {
  if (process.env.NODE_ENV !== 'development' || request.headers.has('authorization')) {
    return failure(403, 'Native Remote credentials are only available to the local preview');
  }

  const setup = existingBrowserSessionSetup();
  if (setup?.environment !== 'development') return unavailable();
  if (!isAppOriginSubmission(setup, request)) return failure(403, 'Invalid preview origin');
  const orgParams = orgParamsSchema.safeParse(new URL(request.url).searchParams.getAll('org'));
  if (!orgParams.success) return failure(400, 'Expected one organization ID');
  const org = orgParams.data[0]?.toLowerCase();

  const auth = await getUserFromSessionForCredentialIssuance({ requestHeaders: request.headers });
  if (!auth.user) {
    if (auth.sessionCheckUnavailable) return unavailable();
    return auth.authFailedResponse;
  }
  if (!auth.webSessionId) return staleSession();
  const mint = await mintFromRequestSession({
    session: auth.utsBrowserSession,
    userId: auth.user.id,
    webSessionId: auth.webSessionId,
    target: { scope, org },
    setup,
  });
  if (mint.kind === 'invalid_session') return staleSession();
  if (mint.kind !== 'issued') {
    return mint.kind === 'refused' && mint.reason === 'denied'
      ? failure(403, 'Session Sync authorization was refused')
      : unavailable();
  }
  return NextResponse.json({ token: mint.token }, { headers: { 'Cache-Control': 'no-store' } });
}
