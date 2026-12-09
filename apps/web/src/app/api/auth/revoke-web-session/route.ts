import { successResult } from '@kilocode/web-shared/lib/maybe-result';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { revokeWebSessions } from '@kilocode/web-shared/lib/web-session-revocation';
import {
  browserSessionSetup,
  isAppOriginSubmission,
} from '@kilocode/web-shared/lib/uts-bff/browser-session';
import { cookieValues } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import { servesUtsBrowserSignIn } from '@kilocode/web-shared/lib/uts-bff/browser-signin';
import {
  endInitialBrowserSession,
  hasBrowserBinding,
  hasScopedBrowserAuthority,
  readBrowserAuthority,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import { NextResponse } from 'next/server';
import { z } from 'zod';
import { isSameOriginSubmission } from '@/lib/auth/same-origin';
import {
  auditAuthRoute,
  authAuditRequestFromHeaders,
  type AuthAuditAttempt,
} from '@/lib/auth/auth-audit';

/**
 * The legacy revocation's optional binding: the account the browser last observed. A retry for an
 * account that is no longer the cookie's must not rotate the newer account's pepper.
 */
const LegacyRevocationBodySchema = z.strictObject({
  expectedUserId: z.string().min(1).max(255).optional(),
});

export async function POST(request: Request) {
  // Browser-only and same-origin: a bearer never ends a browser session here, and a page of
  // another origin never asks this browser to. Both are refused before any cookie is inspected.
  const setup = browserSessionSetup(undefined, undefined, 'existing');
  const sameOrigin =
    setup === null ? isSameOriginSubmission(request) : isAppOriginSubmission(setup, request);
  if (request.headers.has('authorization') || !sameOrigin) {
    return NextResponse.json({ error: 'forbidden' }, { status: 403 });
  }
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
        if (servesUtsBrowserSignIn()) {
          return refused();
        }
        try {
          if (setup === null || cookieValues(cookie, setup.cookies.session).length !== 0) {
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
      // Only the legacy branch takes a body; an absent body stays the unbounded sign-out. A
      // malformed one is refused rather than silently losing its binding.
      const requested = LegacyRevocationBodySchema.safeParse(
        await request.json().catch(() => ({}))
      );
      if (!requested.success) {
        attempt.failureReason = 'invalid_request';
        return NextResponse.json({ error: 'invalid_request' }, { status: 400 });
      }
      const expectedUserId = requested.data.expectedUserId;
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
        if (expectedUserId !== undefined && user.id !== expectedUserId) {
          // Another tab signed in as someone else between the check and this retry. Revoking now
          // would rotate the newer account's pepper, so answer without touching either session.
          attempt.failureReason = 'session_changed';
          return NextResponse.json({ error: 'session_changed' }, { status: 409 });
        }
        attempt.userId = user.id;
        await revokeWebSessions(user.id, undefined, true);
        return NextResponse.json(successResult({ revoked: true }));
      }
      // The browser still signs out locally; the call had no session to end, and says so instead
      // of answering exactly like a completed revocation.
      attempt.failureReason = 'no_session';
      return NextResponse.json(successResult({ revoked: false }));
    }
  );
}
