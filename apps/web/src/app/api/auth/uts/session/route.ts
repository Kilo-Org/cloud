import { headers } from 'next/headers';
import {
  browserSessionResponse,
  browserSessionSetup,
  endedSessionCookies,
} from '@kilocode/web-shared/lib/uts-bff/browser-session';
import { getBrowserSessionState } from '@kilocode/web-shared/lib/user/server';

/**
 * The browser's session as the server decides it, for the app's own pages where
 * `UTS_BROWSER_SESSIONS` is on: its family and what `useSession` may show (`signed_in`), never a
 * handle, a session id, a pepper or a token. Neither family's cookie is re-signed here, and this
 * read ends nothing at UTS. A browser whose NextAuth cookie holds no session (`signed_out`), or
 * whose UTS cookie holds no well-formed handle, gets every session cookie of either family it sent
 * expired, so no other account's session answers for it later; a refused account keeps its
 * cookies; a session that could not be checked answers 503 with `Retry-After` and keeps every
 * cookie. 404 wherever `UTS_BROWSER_SESSIONS` is off.
 *
 * A UTS cookie whose handle names no session this request may use (UTS answered
 * `invalid_session`, which may follow an end it committed but did not publish; a rotated pepper;
 * no account; an ambiguous cookie) answers `ended` with no identity and no NextAuth session in its
 * place, and keeps every cookie. Only an explicit `POST /api/auth/uts/end` or a sign-in that
 * replaces the session asks UTS to end it, and only that end, once UTS confirms it, clears it.
 */
export async function GET(): Promise<Response> {
  const setup = browserSessionSetup();
  if (setup === null) return browserSessionResponse({ status: 404 });
  const state = await getBrowserSessionState();
  switch (state.status) {
    case 'signed_in':
      return browserSessionResponse({
        status: 200,
        json: { status: 'signed_in', family: state.family, session: state.session },
      });
    case 'unavailable':
      return browserSessionResponse({
        status: 503,
        json: { status: 'unavailable' },
        retryAfterSeconds: state.retryAfterSeconds,
      });
    case 'refused':
      return browserSessionResponse({ status: state.httpStatus, json: { status: 'refused' } });
    case 'ended':
      return browserSessionResponse({
        status: 401,
        json: { status: 'ended' },
        setCookies:
          state.retirement === 'none'
            ? endedSessionCookies(setup, (await headers()).get('cookie'))
            : [],
      });
    case 'signed_out':
      return browserSessionResponse({
        status: 401,
        json: { status: 'signed_out' },
        setCookies: endedSessionCookies(setup, (await headers()).get('cookie')),
      });
  }
}
