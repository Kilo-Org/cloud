import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import * as z from 'zod';
import { captureException } from '@sentry/nextjs';

import { callerAddressFromHeaders } from '@/lib/auth/caller-address';
import { checkFirewallRateLimit, firewallRateLimitRefusal } from '@/lib/auth/firewall-rate-limit';
import {
  createAuthenticationOptions,
  verifyAuthentication,
  verifyAuthenticationOwner,
  PasskeyVerificationError,
} from '@/lib/auth/passkey';
import { authenticationResponseSchema } from '@/lib/auth/passkey-response';
import {
  auditAuthRoute,
  authAuditRequestFromHeaders,
  type AuthAuditAttempt,
} from '@/lib/auth/auth-audit';
import { findUserById } from '@kilocode/web-shared/lib/user/find-user-by-id';
import {
  browserSessionCookieNames,
  cookieValues,
  utsBrowserSessionEnvironment,
} from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import {
  PASSKEY_BROWSER_SESSION_CURRENT,
  PASSKEY_BROWSER_SESSION_STATUS,
  PASSKEY_WEB_SIGN_IN_HEADER,
  type PasskeyBrowserSessionError,
} from '@/lib/auth/passkey-browser-session';

/**
 * Vercel Firewall rate-limit rules applied by this route.
 * `passkey-authentication-options` covers `{ action: 'options' }`;
 * `passkey-authentication-verify` covers `{ action: 'verify' }`. Both rules
 * live in the project's firewall configuration and must be created there with
 * these exact ids. When a check returns an error the branch returns
 * 503 RATE_LIMIT_UNAVAILABLE; the shared check reports that condition to
 * Sentry.
 */
const OPTIONS_RATE_LIMIT_ID = 'passkey-authentication-options';
const VERIFY_RATE_LIMIT_ID = 'passkey-authentication-verify';

/**
 * Usernameless passkey sign-in. `{ action: 'options' }` mints discoverable
 * credential options and stores the challenge server-side;
 * `{ action: 'verify', challengeId, response }` verifies the assertion against
 * that stored challenge and returns a one-time `{ ticket }` the sign-in
 * provider exchanges for a session. The route is unauthenticated by design.
 * The enabled normal Web form can opt into an already-current result or a
 * refusal instead of receiving a ticket while a UTS cookie holds the browser.
 *
 * Error contract: 400 invalid request, 401 `{ error }` with a stable
 * `PasskeyVerificationError` code on refusal, 429 when the client exceeds the
 * firewall rule for its action, 503 `RATE_LIMIT_UNAVAILABLE` when the firewall
 * check cannot be evaluated.
 */
const requestSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('options') }),
  z.object({
    action: z.literal('verify'),
    challengeId: z.string().uuid(),
    response: authenticationResponseSchema,
  }),
]);

export async function POST(request: NextRequest) {
  // Ticket redemption records a successful sign-in; a ticketless check only
  // inspects the existing session. A refusal records the response's stable code,
  // attributed to the credential's account once the assertion names one.
  const attempt: AuthAuditAttempt = {
    action: 'auth.sign_in',
    method: 'passkey',
    skipSuccessRow: true,
  };
  return auditAuthRoute(
    authAuditRequestFromHeaders(request.headers, '/api/auth/passkey/authenticate'),
    attempt,
    () => authenticate(request, attempt)
  );
}

async function verifyBrowserSession(
  request: NextRequest,
  verifyOwner: (appOrigin: string) => Promise<string>
): Promise<Response | null> {
  const environment = utsBrowserSessionEnvironment();
  if (environment === null) return null;
  const cookieHeader = request.headers.get('cookie');
  if (cookieValues(cookieHeader, browserSessionCookieNames(environment).session).length === 0) {
    return null;
  }

  // Keep the UTS client and signing-key reader out of flag-off and native submissions.
  const bff = await import('@kilocode/web-shared/lib/uts-bff/browser-session');
  const refuse = (error: PasskeyBrowserSessionError, retryAfterSeconds?: number | null) =>
    bff.browserSessionResponse({
      status: PASSKEY_BROWSER_SESSION_STATUS[error],
      json: { error },
      retryAfterSeconds,
    });

  try {
    const setup = bff.browserSessionSetup();
    if (setup === null) return refuse('browser_session_unavailable');
    const fetchSite = request.headers.get('sec-fetch-site');
    if (
      (fetchSite !== null && fetchSite !== 'same-origin') ||
      !bff.isAppOriginSubmission(setup, request)
    ) {
      return NextResponse.json({ error: 'INVALID_REQUEST' }, { status: 403 });
    }
    const verifiedUserId = await verifyOwner(setup.appOrigin);
    const current = await bff.readBoundBrowserSubject(setup, cookieHeader);
    if (current.status === 'unavailable') {
      return refuse('browser_session_unavailable', current.retryAfterSeconds);
    }
    if (current.status === 'ended') return refuse('browser_session_ended');
    if (current.status === 'refused') return refuse('browser_session_refused');
    if (current.status === 'admitted' && current.userId === verifiedUserId) {
      return bff.browserSessionResponse({
        status: 200,
        json: { outcome: PASSKEY_BROWSER_SESSION_CURRENT },
      });
    }
    // The passkey attests its owner, not that the owner still has an account.
    if (!(await findUserById(verifiedUserId))) return refuse('browser_session_refused');
    return refuse(
      current.status === 'missing_account' ? 'browser_session_ended' : 'different_browser_account'
    );
  } catch (error) {
    if (error instanceof PasskeyVerificationError) throw error;
    captureException(error, { tags: { operation: 'passkey_browser_session_check' } });
    return refuse('browser_session_unavailable');
  }
}

async function authenticate(request: NextRequest, attempt: AuthAuditAttempt): Promise<Response> {
  const body = await request.json().catch(() => undefined);
  const parsed = requestSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: 'INVALID_REQUEST' }, { status: 400 });
  }

  attempt.metadata = { step: parsed.data.action };
  try {
    if (parsed.data.action === 'options') {
      const limit = await checkFirewallRateLimit(OPTIONS_RATE_LIMIT_ID, {
        source: 'passkey_authenticate_options',
        request,
        rateLimitKey: `passkey-options:${callerAddressFromHeaders(request.headers)}`,
      });
      const refusal = firewallRateLimitRefusal(limit);
      if (refusal) return refusal;

      const { challengeId, options } = await createAuthenticationOptions();
      return NextResponse.json({ challengeId, options });
    }

    const limit = await checkFirewallRateLimit(VERIFY_RATE_LIMIT_ID, {
      source: 'passkey_authenticate_verify',
      request,
      rateLimitKey: `passkey-verify:${callerAddressFromHeaders(request.headers)}`,
    });
    const refusal = firewallRateLimitRefusal(limit);
    if (refusal) return refusal;

    const { challengeId, response } = parsed.data;
    const onOwner = (kiloUserId: string) => {
      attempt.userId = kiloUserId;
    };
    // An opt-in to the normal Web sign-in response, not proof of origin or subject.
    if (request.headers.get(PASSKEY_WEB_SIGN_IN_HEADER) === '1') {
      const browserReply = await verifyBrowserSession(request, appOrigin =>
        verifyAuthenticationOwner(challengeId, response, appOrigin, onOwner)
      );
      if (browserReply !== null) return browserReply;
    }
    const { ticket } = await verifyAuthentication(challengeId, response, onOwner);
    return NextResponse.json({ ticket });
  } catch (error) {
    if (error instanceof PasskeyVerificationError) {
      // A refusal stored under the credential's owner hashes the owner's
      // email. Only a refusal pays for the read: a success writes no row here.
      // A failed read leaves the hash out; the refusal is answered unchanged.
      if (attempt.userId) {
        try {
          attempt.email = (await findUserById(attempt.userId))?.google_user_email ?? null;
        } catch (lookupError) {
          captureException(lookupError, { tags: { operation: 'passkey_refusal_owner_email' } });
        }
      }
      return NextResponse.json({ error: error.code }, { status: 401 });
    }
    throw error;
  }
}
