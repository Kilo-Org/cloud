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
import { db } from '@kilocode/web-shared/lib/drizzle';
import { getLowerDomainFromEmail } from '@kilocode/web-shared/lib/email-address';
import { isBlockedAccount } from '@kilocode/web-shared/lib/user/account-status';
import { isUserBlacklistedByDomain } from '@kilocode/web-shared/lib/user/domain-gates';
import { resolveSsoAuthorityForDomain } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import { publishLegacyBrowserSignIn } from '@/lib/auth/legacy-browser-publication';
import {
  browserSessionCookieNames,
  cookieValues,
  utsBrowserSessionEnvironment,
} from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import { randomBytes } from 'node:crypto';
import {
  hasBrowserBinding,
  consumeBrowserContinuation,
  hasScopedBrowserAuthority,
  readBrowserAuthority,
  readBrowserContinuation,
  storeBrowserContinuation,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import {
  PASSKEY_BROWSER_SESSION_CURRENT,
  PASSKEY_BROWSER_SESSION_READY,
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
  z.object({ action: z.literal('continue'), receipt: z.string().regex(/^[A-Za-z0-9_-]{43}$/) }),
  z.object({
    action: z.literal('verify'),
    challengeId: z.string().uuid(),
    response: authenticationResponseSchema,
  }),
]);

export async function POST(request: NextRequest) {
  const route = '/api/auth/passkey/authenticate';
  const environment =
    request.headers.get(PASSKEY_WEB_SIGN_IN_HEADER) === '1' ? utsBrowserSessionEnvironment() : null;
  const cookieHeader = environment === null ? null : request.headers.get('cookie');
  const web =
    environment === null
      ? null
      : {
          cookieHeader,
          untrackedUtsCookie:
            !hasBrowserBinding(cookieHeader) &&
            !hasScopedBrowserAuthority(cookieHeader) &&
            cookieValues(cookieHeader, browserSessionCookieNames(environment).session).length > 0
              ? cookieHeader
              : null,
        };
  const attempt: AuthAuditAttempt = {
    action: 'auth.sign_in',
    method: 'passkey',
    skipSuccessRow: true,
  };
  return auditAuthRoute(
    web === null ? authAuditRequestFromHeaders(request.headers, route) : { route, ip: null },
    attempt,
    () => authenticate(request, attempt, web)
  );
}

async function verifyBrowserSession(
  request: NextRequest,
  cookieHeader: string,
  verifyOwner: (appOrigin: string) => Promise<string>
): Promise<Response> {
  if (request.headers.has('authorization')) {
    return NextResponse.json({ error: 'INVALID_REQUEST' }, { status: 403 });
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
    return refuse('browser_session_unavailable');
  }
}

async function scopedPasskeyRequest(
  request: NextRequest,
  cookieHeader: string | null,
  body: z.infer<typeof requestSchema>
): Promise<Response> {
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
      request.headers.has('authorization') ||
      (fetchSite !== null && fetchSite !== 'same-origin') ||
      !bff.isAppOriginSubmission(setup, request)
    ) {
      return bff.browserSessionResponse({ status: 403, json: { error: 'INVALID_REQUEST' } });
    }
    const secure = setup.appOrigin.startsWith('https://');
    const selected = await readBrowserAuthority(cookieHeader, secure);
    if (selected.kind === 'unavailable') return refuse('browser_session_unavailable');
    if (
      selected.kind === 'unbound' ||
      (selected.kind === 'ended' && selected.authority.state === 'live')
    ) {
      return refuse('browser_session_ended');
    }
    const { authority } = selected;
    const subject = authority.user_id;
    const currentUts = selected.kind === 'current' && authority.family === 'uts';
    if (
      !currentUts &&
      cookieValues(cookieHeader, setup.cookies.session).length > 0 &&
      authority.state === 'initial'
    ) {
      return refuse('browser_session_ended');
    }
    if (body.action === 'options') {
      const { challengeId, options } = await createAuthenticationOptions();
      await storeBrowserContinuation(challengeId, authority, {
        kind: 'passkey_start',
        user_id: subject,
      });
      return bff.browserSessionResponse({ status: 200, json: { challengeId, options } });
    }
    let verifiedOwner: string | null = null;
    if (body.action === 'verify') {
      if (!(await consumeBrowserContinuation(body.challengeId, authority, 'passkey_start', null))) {
        return refuse('browser_session_ended');
      }
      verifiedOwner = await verifyAuthenticationOwner(
        body.challengeId,
        body.response,
        setup.appOrigin
      );
      if (!currentUts) {
        if (subject !== null && verifiedOwner !== subject)
          return refuse('different_browser_account');
        const receipt = randomBytes(32).toString('base64url');
        await storeBrowserContinuation(receipt, authority, {
          kind: 'legacy_sign_in',
          user_id: verifiedOwner,
          facts: 'passkey',
        });
        return bff.browserSessionResponse({
          status: 200,
          json: { outcome: PASSKEY_BROWSER_SESSION_READY, receipt },
        });
      }
    }
    if (!currentUts && body.action === 'continue') {
      const proof = await readBrowserContinuation(body.receipt, 'legacy_sign_in');
      if (
        proof?.binding_hash !== authority.binding_hash ||
        proof.generation !== authority.generation ||
        proof.facts !== 'passkey' ||
        proof.user_id === null
      )
        return refuse('browser_session_ended');
      const user = await findUserById(proof.user_id, db);
      if (!user || isBlockedAccount(user) || (await isUserBlacklistedByDomain(user, db))) {
        return refuse('browser_session_refused');
      }
      const domain = getLowerDomainFromEmail(user.google_user_email);
      if (
        !domain ||
        (domain !== 'gmail.com' &&
          (await resolveSsoAuthorityForDomain(domain)).status !== 'not_required')
      ) {
        return refuse('browser_session_refused');
      }
      if (!(await consumeBrowserContinuation(body.receipt, authority, 'legacy_sign_in', 'issue'))) {
        return refuse('browser_session_ended');
      }
      return await publishLegacyBrowserSignIn(
        request,
        authority,
        body.receipt,
        {
          user,
          method: 'passkey',
          isNewUser: false,
        },
        secure
      );
    }
    if (selected.kind !== 'current' || authority.family !== 'uts' || subject === null) {
      return refuse('browser_session_ended');
    }
    const current = await bff.readBoundBrowserSubject(
      setup,
      `${setup.cookies.session}=${selected.credential}`
    );
    if (current.status === 'unavailable')
      return refuse('browser_session_unavailable', current.retryAfterSeconds);
    if (current.status === 'refused') return refuse('browser_session_refused');
    if (current.status !== 'admitted' || current.userId !== subject)
      return refuse('browser_session_ended');
    if (verifiedOwner !== null && verifiedOwner !== current.userId) {
      return refuse(
        (await findUserById(verifiedOwner, db))
          ? 'different_browser_account'
          : 'browser_session_refused'
      );
    }
    if (body.action === 'continue') {
      if (!(await consumeBrowserContinuation(body.receipt, authority, 'passkey_current', null))) {
        return refuse('browser_session_ended');
      }
      return bff.browserSessionResponse({
        status: 200,
        json: { outcome: PASSKEY_BROWSER_SESSION_CURRENT },
      });
    }
    const receipt = randomBytes(32).toString('base64url');
    await storeBrowserContinuation(receipt, authority, {
      kind: 'passkey_current',
      user_id: subject,
    });
    return bff.browserSessionResponse({
      status: 200,
      json: { outcome: PASSKEY_BROWSER_SESSION_CURRENT, receipt },
    });
  } catch (error) {
    if (error instanceof PasskeyVerificationError) throw error;
    return refuse('browser_session_unavailable');
  }
}

async function authenticate(
  request: NextRequest,
  attempt: AuthAuditAttempt,
  web: { cookieHeader: string | null; untrackedUtsCookie: string | null } | null
): Promise<Response> {
  const body = await request.json().catch(() => undefined);
  const parsed = requestSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: 'INVALID_REQUEST' }, { status: 400 });
  }

  const rawUtsCookie = web?.untrackedUtsCookie ?? null;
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

      if (web !== null && rawUtsCookie === null) {
        return await scopedPasskeyRequest(request, web.cookieHeader, parsed.data);
      }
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
    if (web !== null && rawUtsCookie === null) {
      return await scopedPasskeyRequest(request, web.cookieHeader, parsed.data);
    }
    if (parsed.data.action === 'continue') {
      return NextResponse.json({ error: 'INVALID_REQUEST' }, { status: 403 });
    }

    const { challengeId, response } = parsed.data;
    if (rawUtsCookie !== null) {
      return await verifyBrowserSession(request, rawUtsCookie, appOrigin =>
        verifyAuthenticationOwner(challengeId, response, appOrigin)
      );
    }
    const onOwner = (kiloUserId: string) => {
      attempt.userId = kiloUserId;
    };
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
