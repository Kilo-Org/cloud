import {
  browserSessionResponse,
  browserSessionSetup,
} from '@kilocode/web-shared/lib/uts-bff/browser-session';
import { getBrowserSessionState } from '@kilocode/web-shared/lib/user/server';

/**
 * The browser's session as the server decides it, for the app's own pages where
 * `UTS_BROWSER_SESSIONS` is on: its family and what `useSession` may show (`signed_in`), never a
 * handle, a session id, a pepper or a token. 404 wherever `UTS_BROWSER_SESSIONS` is off.
 *
 * This read writes no cookie of either family in any answer and ends nothing at UTS. It may
 * finish after another tab's sign-in replaced the cookies it was sent, so an expiry here could
 * destroy that newer session. `signed_out` (no session behind the NextAuth cookie, or no cookie)
 * and `ended` (a UTS cookie that names no session this request may use: no well-formed handle, an
 * ambiguous cookie, `invalid_session`, a rotated pepper, no account) answer 401 with no identity
 * and no NextAuth session in a UTS cookie's place; a refused account answers its status; a
 * session that could not be checked answers 503 with `Retry-After`. Only an explicit
 * `POST /api/auth/uts/end`, or a sign-in that replaces the session, retires these cookies.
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
    case 'signed_out':
      return browserSessionResponse({ status: 401, json: { status: state.status } });
  }
}
