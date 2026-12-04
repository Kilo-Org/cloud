import { successResult } from '@kilocode/web-shared/lib/maybe-result';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { revokeWebSessions } from '@kilocode/web-shared/lib/web-session-revocation';
import {
  browserSessionSetup,
  isAppOriginSubmission,
} from '@kilocode/web-shared/lib/uts-bff/browser-session';
import { cookieValues } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import { servesUtsBrowserSignIn } from '@kilocode/web-shared/lib/uts-bff/browser-signin-ramp';
import {
  endInitialBrowserSession,
  hasBrowserBinding,
  hasScopedBrowserAuthority,
  readBrowserAuthority,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import { NextResponse } from 'next/server';
import {
  auditAuthRoute,
  authAuditRequestFromHeaders,
  type AuthAuditAttempt,
} from '@/lib/auth/auth-audit';

export async function POST(request: Request) {
  const cookie = request.headers.get('cookie');
  const refused = () => NextResponse.json({ error: 'browser_action_unavailable' }, { status: 409 });
  if (hasScopedBrowserAuthority(cookie)) return refused();
  const bound = hasBrowserBinding(cookie);
  const attempt: AuthAuditAttempt = { action: 'auth.sign_out', method: 'web' };
  return auditAuthRoute(
    authAuditRequestFromHeaders(request.headers, '/api/auth/revoke-web-session'),
    attempt,
    async () => {
      if (bound) {
        attempt.failureReason = 'browser_action_unavailable';
        if ((await servesUtsBrowserSignIn(cookie)) || request.headers.has('authorization')) {
          return refused();
        }
        try {
          const setup = browserSessionSetup(undefined, undefined, 'existing');
          if (
            setup === null ||
            !isAppOriginSubmission(setup, request) ||
            cookieValues(cookie, setup.cookies.session).length !== 0
          ) {
            return refused();
          }
          const secure = setup.appOrigin.startsWith('https://');
          const selected = await readBrowserAuthority(cookie, secure);
          if (selected.kind !== 'initial') return refused();
          const auth = await getUserFromAuth({
            adminOnly: false,
            DANGEROUS_allowBlockedUsers: true,
            requestHeaders: request.headers,
          });
          if (
            !auth.user ||
            auth.browserSessionFamily === 'uts' ||
            auth.webSessionPepper === undefined ||
            !(await endInitialBrowserSession(
              cookie,
              secure,
              selected.authority,
              auth.user.id,
              auth.webSessionPepper,
              true
            ))
          ) {
            return refused();
          }
          delete attempt.failureReason;
          attempt.userId = auth.user.id;
          return NextResponse.json(successResult());
        } catch {
          return refused();
        }
      }
      const auth = await getUserFromAuth({
        adminOnly: false,
        DANGEROUS_allowBlockedUsers: true,
      });
      const { user } = auth;

      if (auth.sessionCheckUnavailable) {
        // A UTS browser session UTS could not check is not "no session": nothing is revoked, and
        // the 503 with `Retry-After` tells the browser its sign-out has not happened yet.
        attempt.failureReason = 'session_check_unavailable';
        return auth.authFailedResponse;
      }
      if (auth.browserSessionFamily === 'uts') {
        attempt.failureReason = 'browser_action_unavailable';
        return refused();
      }

      if (user) {
        attempt.userId = user.id;
        await revokeWebSessions(user.id, undefined, true);
      } else {
        // The browser still signs out locally; the call had no session to end.
        attempt.failureReason = 'no_session';
      }

      return NextResponse.json(successResult());
    }
  );
}
