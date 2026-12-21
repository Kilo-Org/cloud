import { successResult } from '@kilocode/web-shared/lib/maybe-result';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  revokeWebSessionById,
  revokeWebSessions,
} from '@kilocode/web-shared/lib/web-session-revocation';
import { revokeStepUpProofsForSession } from '@kilocode/web-shared/lib/admin/step-up-store';
import { bumpBrowserSessionReadEpoch } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import {
  existingBrowserSessionSetup,
  isAppOriginSubmission,
  retiredNextAuthSessionCookies,
} from '@kilocode/web-shared/lib/uts-bff/browser-session';
import { cookieValues } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import { expiredDbscCookies } from '@kilocode/web-shared/lib/uts-bff/dbsc';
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

/**
 * The revocation's optional account binding, read once for both branches. An absent body keeps the
 * unbounded sign-out; a malformed one is refused rather than silently losing its binding.
 */
async function readExpectedUserId(
  request: Request
): Promise<{ ok: true; expectedUserId: string | undefined; localOnly: boolean } | { ok: false }> {
  const raw = await request.text();
  if (raw.length === 0) return { ok: true, expectedUserId: undefined, localOnly: false };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false };
  }
  const body = LegacyRevocationBodySchema.safeParse(parsed);
  return body.success
    ? {
        ok: true,
        expectedUserId: body.data.expectedUserId,
        localOnly: body.data.localOnly === true,
      }
    : { ok: false };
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

/** A revoked legacy session id stays refused for 30 days, past any legacy JWT lifetime. */
const WEB_SESSION_REVOCATION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Revoke this one legacy session and its step-up proofs in a single
 * transaction, then bump the read epoch so this isolate stops answering the
 * session from a warm read. False when the revocation could not be written:
 * the caller answers 503 and expires no cookie, so the sign-out can retry
 * instead of leaving a copied JWT live behind a cleared cookie.
 */
async function revokeLocalWebSession(userId: string, webSessionId: string): Promise<boolean> {
  try {
    await db.transaction(async tx => {
      await revokeWebSessionById(
        userId,
        webSessionId,
        new Date(Date.now() + WEB_SESSION_REVOCATION_TTL_MS),
        tx
      );
      await revokeStepUpProofsForSession(userId, webSessionId, 'session_revoked', tx);
    });
  } catch {
    return false;
  }
  bumpBrowserSessionReadEpoch();
  return true;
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
        attempt.failureReason = 'invalid_request';
        return NextResponse.json({ error: 'invalid_request' }, { status: 400 });
      }
      const expectedUserId = requested.expectedUserId;
      const localOnly = requested.localOnly;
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
          if (auth.sessionCheckUnavailable || auth.browserSessionFamily === 'uts') {
            return refused();
          }
          if (!auth.user) {
            if (localOnly) {
              attempt.failureReason = 'no_session';
              return localNoSessionResponse();
            }
            return refused();
          }
          attempt.userId = auth.user.id;
          attempt.email = auth.user.google_user_email;
          if (auth.webSessionPepper === undefined) {
            return refused();
          }
          if (expectedUserId !== undefined && auth.user.id !== expectedUserId) {
            // Another tab signed in as someone else between the check and this retry. Ending the
            // binding now would sign the newer account out, so answer without touching either.
            attempt.failureReason = 'session_changed';
            return NextResponse.json({ error: 'session_changed' }, { status: 409 });
          }
          if (localOnly) {
            // Clear only this browser's cookies: no pepper rotation and no UTS end touches
            // the account's other browsers. A named session is revoked first, in one
            // transaction with its step-up proofs, so a copied JWT stops resolving; a
            // failure answers 503 and expires no cookie.
            if (
              auth.webSessionId &&
              !(await revokeLocalWebSession(auth.user.id, auth.webSessionId))
            ) {
              attempt.failureReason = 'revocation_unavailable';
              return NextResponse.json(
                { error: 'revocation_unavailable', retryable: true },
                { status: 503 }
              );
            }
            delete attempt.failureReason;
            attempt.userId = auth.user.id;
            return revokedBrowserSessionResponse(cookie);
          }
          const endedSession = signOutEndedSession(auth);
          if (!(await endUtsBrowserSessionsFor(setup.environment, auth.user.id, endedSession))) {
            // UTS must end the account's sessions before the legacy pepper rotates, so the
            // browser's cookie stays valid for an account-bound retry.
            attempt.failureReason = 'uts_revocation_unavailable';
            return NextResponse.json(
              { error: 'uts_revocation_unavailable', retryable: true },
              { status: 503 }
            );
          }
          if (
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
          return revokedBrowserSessionResponse(cookie);
        } catch {
          return refused();
        }
      }
      // The legacy branch takes the binding parsed at the top; the initial-binding branch above
      // takes the same one.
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
        attempt.email = user.google_user_email;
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
          attempt.userId = user.id;
          return revokedBrowserSessionResponse(cookie);
        }
        attempt.userId = user.id;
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
      attempt.failureReason = 'no_session';
      if (localOnly) {
        return localNoSessionResponse();
      }
      return NextResponse.json(successResult({ revoked: false }));
    }
  );
}
