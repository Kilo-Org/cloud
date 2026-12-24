import { successResult } from '@kilocode/web-shared/lib/maybe-result';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { revokeWebSessions } from '@kilocode/web-shared/lib/web-session-revocation';
import {
  existingBrowserSessionSetup,
  isAppOriginSubmission,
  retiredNextAuthSessionCookies,
} from '@kilocode/web-shared/lib/uts-bff/browser-session';
import { expiredDbscCookies } from '@kilocode/web-shared/lib/uts-bff/dbsc';
import {
  hasBrowserBinding,
  hasScopedBrowserAuthority,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import { NextResponse } from 'next/server';
import { z } from 'zod';
import { isSameOriginSubmission } from '@/lib/auth/same-origin';
import { readBoundedRequestBytes } from '@/lib/auth/bounded-json';
import { revokeLocalWebSession } from '@/lib/auth/revoke-local-web-session';
import { endUtsBrowserSessionsFor, signOutEndedSession } from '@/lib/auth/uts-sign-out-everywhere';
import { SIGN_OUT_CLEAR_SITE_DATA } from '@/lib/auth/sign-out-scope';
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
  localOnly: z.boolean().optional(),
});
const MAX_REVOKE_BODY_BYTES = 16 * 1024;

/**
 * The revocation's optional account binding, read once for both branches. An absent body keeps the
 * unbounded sign-out; a malformed one is refused rather than silently losing its binding.
 */
async function readExpectedUserId(
  request: Request
): Promise<
  | { ok: true; expectedUserId: string | undefined; localOnly: boolean }
  | { ok: false; reason: 'invalid_request' | 'payload_too_large' }
> {
  const read = await readBoundedRequestBytes(request, MAX_REVOKE_BODY_BYTES);
  if (!read.ok) {
    return {
      ok: false,
      reason: read.reason === 'too_large' ? 'payload_too_large' : 'invalid_request',
    };
  }
  if (read.bytes.byteLength === 0) {
    return { ok: true, expectedUserId: undefined, localOnly: false };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(read.bytes));
  } catch {
    return { ok: false, reason: 'invalid_request' };
  }
  const body = LegacyRevocationBodySchema.safeParse(parsed);
  return body.success
    ? {
        ok: true,
        expectedUserId: body.data.expectedUserId,
        localOnly: body.data.localOnly === true,
      }
    : { ok: false, reason: 'invalid_request' };
}

/**
 * The confirmed revocation's answer also expires this request's NextAuth session cookies, so the
 * caller needs no second, unbound NextAuth sign-out request: between the two requests another tab
 * could sign in, and the second request would then discard that newer session's cookie. The
 * `x-kilo-session-cleared` header tells a current caller no second NextAuth sign-out is needed.
 * The DBSC bound cookie the request presented expires with them.
 */
function revokedBrowserSessionResponse(cookieHeader: string | null): NextResponse {
  const response = NextResponse.json(successResult({ revoked: true }));
  for (const setCookie of [
    ...retiredNextAuthSessionCookies(cookieHeader),
    ...expiredDbscCookies(cookieHeader),
  ]) {
    response.headers.append('set-cookie', setCookie);
  }
  response.headers.set('x-kilo-session-cleared', '1');
  response.headers.set('Clear-Site-Data', SIGN_OUT_CLEAR_SITE_DATA);
  return response;
}

/**
 * A bound local-only retry that found no live session: mark the sign-out settled without emitting
 * `Set-Cookie` expirations so a late response can never delete a newer tab's replacement cookie by
 * fixed NextAuth cookie name.
 */
function localNoSessionResponse(): NextResponse {
  return NextResponse.json(successResult({ revoked: false }), {
    headers: { 'x-kilo-session-cleared': '1', 'Clear-Site-Data': SIGN_OUT_CLEAR_SITE_DATA },
  });
}

export async function POST(request: Request) {
  // Browser-only and same-origin: a bearer never ends a browser session here, and a page of
  // another origin never asks this browser to. Both are refused before any cookie is inspected.
  const setup = existingBrowserSessionSetup();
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
      // Both branches read the binding before they touch a cookie or a pepper, so a retry for an
      // account that is no longer the cookie's never rotates the newer account's session.
      const requested = await readExpectedUserId(request);
      if (!requested.ok) {
        attempt.failureReason = requested.reason;
        return requested.reason === 'payload_too_large'
          ? NextResponse.json({ error: 'PAYLOAD_TOO_LARGE' }, { status: 413 })
          : NextResponse.json({ error: 'invalid_request' }, { status: 400 });
      }
      const expectedUserId = requested.expectedUserId;
      const localOnly = requested.localOnly;
      if (bound) {
        attempt.failureReason = 'browser_action_unavailable';
        return refused();
      }
      const auth = await getUserFromAuth({
        adminOnly: false,
        DANGEROUS_allowBlockedUsers: true,
      });
      const { user } = auth;
      if (user) {
        attempt.userId = user.id;
        attempt.email = user.google_user_email;
      } else if (auth.refusedAccount) {
        attempt.userId = auth.refusedAccount.id;
        attempt.email = auth.refusedAccount.email;
      }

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
        if (localOnly) {
          // Clear only this browser's cookies: no pepper rotation and no UTS end touches
          // the account's other browsers. A named session is revoked first, in one
          // transaction with its step-up proofs, so a copied JWT stops resolving; a
          // failure answers 503 and expires no cookie.
          if (auth.webSessionId && !(await revokeLocalWebSession(user.id, auth.webSessionId))) {
            attempt.failureReason = 'revocation_unavailable';
            return NextResponse.json(
              { error: 'revocation_unavailable', retryable: true },
              { status: 503 }
            );
          }
          delete attempt.failureReason;
          return revokedBrowserSessionResponse(cookie);
        }
        const endedSession = signOutEndedSession(auth);
        if (!(await endUtsBrowserSessionsFor(setup?.environment, user.id, endedSession))) {
          // UTS must end the account's sessions before the legacy pepper rotates, so the
          // browser's cookie stays valid for an account-bound retry.
          attempt.failureReason = 'uts_revocation_unavailable';
          return NextResponse.json(
            { error: 'uts_revocation_unavailable', retryable: true },
            { status: 503 }
          );
        }
        const revocation = await revokeWebSessions(user.id);
        if (revocation === null) {
          // The account vanished between the session check and the rotation: nothing was revoked.
          attempt.failureReason = 'no_session';
          return NextResponse.json(successResult({ revoked: false }));
        }
        return revokedBrowserSessionResponse(cookie);
      }
      // No live session existed to revoke; answer `revoked: false` so callers distinguish an empty
      // revocation from a confirmed global sign-out. For a bound local-only retry, settle without
      // emitting `Set-Cookie` expirations so a late response cannot clear a replacement NextAuth
      // cookie from another tab.
      attempt.failureReason =
        auth.refusalReason ?? (auth.authorizationRefused ? 'authorization_refused' : 'no_session');
      if (localOnly) {
        return localNoSessionResponse();
      }
      return NextResponse.json(successResult({ revoked: false }));
    }
  );
}
