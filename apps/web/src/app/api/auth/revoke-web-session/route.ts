import { successResult } from '@kilocode/web-shared/lib/maybe-result';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { revokeWebSessions } from '@kilocode/web-shared/lib/web-session-revocation';
import {
  hasBrowserBinding,
  hasScopedBrowserAuthority,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import { NextResponse } from 'next/server';
import {
  auditAuthRoute,
  authAuditRequestFromHeaders,
  type AuthAuditAttempt,
} from '@/lib/auth/auth-audit';

export async function POST(request: Request) {
  const cookie = request.headers.get('cookie');
  if (hasBrowserBinding(cookie) || hasScopedBrowserAuthority(cookie)) {
    return NextResponse.json({ error: 'browser_action_unavailable' }, { status: 409 });
  }
  const attempt: AuthAuditAttempt = { action: 'auth.sign_out', method: 'web' };
  return auditAuthRoute(
    authAuditRequestFromHeaders(request.headers, '/api/auth/revoke-web-session'),
    attempt,
    async () => {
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
        return NextResponse.json({ error: 'browser_action_unavailable' }, { status: 409 });
      }

      if (user) {
        attempt.userId = user.id;
        await revokeWebSessions(user.id);
      } else {
        // The browser still signs out locally; the call had no session to end.
        attempt.failureReason = 'no_session';
      }

      return NextResponse.json(successResult());
    }
  );
}
