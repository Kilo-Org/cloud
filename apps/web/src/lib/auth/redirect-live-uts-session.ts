import 'server-only';
import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import {
  hasUtsBrowserCookie,
  SessionCheckUnavailableError,
} from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import { getBrowserSessionState } from '@kilocode/web-shared/lib/user/server';
import getSignInCallbackUrl from '@/lib/getSignInCallbackUrl';

/**
 * Redirects a browser with a live UTS session into the app. Only a browser that carries a UTS
 * cookie can name a session, so only it pays for the session read. An explicit reauth or the
 * `?uts=1` opt-in skips the redirect. A bound but dead handle returns without clearing cookies so
 * the caller can continue to the UTS start flow and rotate the handle on publication.
 */
export async function redirectIfLiveUtsSession(params: NextAppSearchParams): Promise<void> {
  if (params.reauth !== undefined || params.uts === '1') return;
  const headersList = await headers();
  const cookieHeader = headersList.get('cookie');
  if (!hasUtsBrowserCookie(cookieHeader)) return;

  const state = await getBrowserSessionState();
  if (state.status === 'unavailable') {
    throw new SessionCheckUnavailableError(state.retryAfterSeconds);
  }
  if (state.status === 'signed_in') redirect(getSignInCallbackUrl(params));
}
