import { readNextAuthSecret } from '@kilocode/web-shared/lib/tokens';
import {
  browserSessionResponse,
  existingBrowserSessionSetup,
  isAppOriginSubmission,
} from '@kilocode/web-shared/lib/uts-bff/browser-session';
import {
  DBSC_PENDING_COOKIE,
  DBSC_REGISTRATION_HEADER,
  dbscOriginSupported,
  pendingDbscRegistration,
} from '@kilocode/web-shared/lib/uts-bff/dbsc';
import {
  cookieValues,
  utsBrowserSessionEnvironment,
} from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import {
  hasBrowserBinding,
  hasScopedBrowserAuthority,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import { getBrowserSessionStateWithAuthority } from '@kilocode/web-shared/lib/user/server';
import {
  browserSessionCheckOutcome,
  logBrowserSessionCheck,
} from '@/lib/auth/browser-session-check-log';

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
  const cookieHeader = request?.headers.get('cookie') ?? null;
  if (
    utsBrowserSessionEnvironment() === null &&
    !hasBrowserBinding(cookieHeader) &&
    !hasScopedBrowserAuthority(cookieHeader)
  ) {
    logBrowserSessionCheck(request, 'route_unavailable');
    return browserSessionResponse({ status: 404 });
  }
  const { state, authorityRead } = await getBrowserSessionStateWithAuthority({
    requestHeaders: request?.headers,
  });
  const outcome = browserSessionCheckOutcome(state);
  logBrowserSessionCheck(request, outcome);
  switch (state.status) {
    case 'signed_in': {
      const response = browserSessionResponse({
        status: 200,
        json: {
          status: 'signed_in',
          family: state.family,
          expires: state.expires,
          isNewUser: state.isNewUser,
        },
      });
      if (
        state.family !== 'uts' ||
        authorityRead?.kind !== 'current' ||
        request?.headers.get('sec-fetch-site') !== 'same-origin' ||
        cookieHeader === null ||
        cookieValues(cookieHeader, DBSC_PENDING_COOKIE).length !== 1
      ) {
        return response;
      }
      try {
        const setup = existingBrowserSessionSetup();
        if (
          !setup ||
          !dbscOriginSupported(setup.appOrigin) ||
          !isAppOriginSubmission(setup, request)
        ) {
          return response;
        }
        const registration = pendingDbscRegistration(
          await readNextAuthSecret(),
          setup.appOrigin,
          authorityRead.authority.generation,
          cookieHeader
        );
        if (registration !== null) response.headers.set(DBSC_REGISTRATION_HEADER, registration);
      } catch {
        // A failed device binding must never downgrade the signed-in answer.
        console.warn(JSON.stringify({ event: 'uts.session.dbsc_unavailable' }));
      }
      return response;
    }
    case 'unavailable':
      return browserSessionResponse({
        status: 503,
        json: { status: 'unavailable' },
        retryAfterSeconds: state.retryAfterSeconds,
      });
    case 'refused':
      return browserSessionResponse({ status: state.httpStatus, json: { status: 'refused' } });
    case 'signed_out':
      return browserSessionResponse({ status: 401, json: { status: outcome } });
  }
}
