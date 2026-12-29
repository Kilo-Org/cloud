import { handleBrowserSessionCheck } from './response';

/**
 * The browser's verified status without account or credential data. Switching off issuance
 * leaves this read available for established scoped sessions.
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
export async function GET(request?: Request): Promise<Response> {
  return handleBrowserSessionCheck(request, false);
}
