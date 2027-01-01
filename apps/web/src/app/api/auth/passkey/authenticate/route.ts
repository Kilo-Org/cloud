import { randomBytes } from 'node:crypto';
import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import * as z from 'zod';
import { captureException } from '@sentry/nextjs';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { findUserById } from '@kilocode/web-shared/lib/user/find-user-by-id';

import { callerAddressFromHeaders } from '@/lib/auth/caller-address';
import { checkFirewallRateLimit, firewallRateLimitRefusal } from '@/lib/auth/firewall-rate-limit';
import {
  createAuthenticationOptions,
  verifyAuthentication,
  verifyAuthenticationOwner,
  PasskeyVerificationError,
} from '@/lib/auth/passkey';
import { BoundedJsonTooLargeError, readBoundedJson } from '@/lib/auth/bounded-json';
import { authenticationResponseSchema } from '@/lib/auth/passkey-response';
import type { PasskeyOptionsResponse } from '@kilocode/uts-contracts';
import {
  auditAuthRoute,
  authAuditRequestFromHeaders,
  type AuthAuditAttempt,
} from '@/lib/auth/auth-audit';
import {
  consumeBrowserContinuation,
  hasBrowserBinding,
  hasScopedBrowserAuthority,
  readBrowserAuthority,
  staleBrowserAuthorityCookies,
  storeBrowserContinuation,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import {
  PASSKEY_BROWSER_SESSION_CURRENT,
  PASSKEY_BROWSER_SESSION_RECEIPT_PATTERN,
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
 * Browsers can only confirm a current UTS session. Native clients still mint a
 * one-time ticket for passkey management without a browser session.
 *
 * Error contract: 400 invalid request, 401 `{ error }` with a stable
 * `PasskeyVerificationError` code on refusal, 429 when the client exceeds the
 * firewall rule for its action, 503 `RATE_LIMIT_UNAVAILABLE` when the firewall
 * check cannot be evaluated.
 */
const requestSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('options') }),
  z.object({
    action: z.literal('continue'),
    receipt: z.string().regex(PASSKEY_BROWSER_SESSION_RECEIPT_PATTERN),
    callbackUrl: z.string().optional(),
  }),
  z.object({
    action: z.literal('verify'),
    challengeId: z.string().uuid(),
    response: authenticationResponseSchema,
  }),
]);

type WebPasskeyRequest = {
  cookieHeader: string | null;
  mode: 'confirm' | 'refuse';
};

export async function POST(request: NextRequest) {
  const route = '/api/auth/passkey/authenticate';
  const cookieHeader = request.headers.get('cookie');
  const marked =
    request.headers.has('origin') ||
    request.headers.has('sec-fetch-site') ||
    request.headers.has(PASSKEY_WEB_SIGN_IN_HEADER) ||
    hasBrowserBinding(cookieHeader) ||
    hasScopedBrowserAuthority(cookieHeader);
  const confirm = request.headers.get(PASSKEY_WEB_SIGN_IN_HEADER) === '1';
  const web: WebPasskeyRequest | null = marked
    ? { cookieHeader, mode: confirm ? 'confirm' : 'refuse' }
    : null;
  const attempt: AuthAuditAttempt = {
    action: 'auth.sign_in',
    method: 'passkey',
    skipSuccessRow: true,
  };
  const audit = web ? { route, ip: null } : authAuditRequestFromHeaders(request.headers, route);
  return auditAuthRoute(audit, attempt, () => authenticate(request, attempt, web));
}

async function scopedPasskeyRequest(
  request: NextRequest,
  { cookieHeader, mode }: WebPasskeyRequest,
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
    if (mode === 'refuse') return refuse('browser_session_refused');
    const setup = bff.existingBrowserSessionSetup();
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
    if (selected.kind !== 'current' || selected.authority.family !== 'uts') {
      return refuse('browser_session_ended');
    }
    const { authority } = selected;
    const subject = authority.user_id;
    if (subject === null) return refuse('browser_session_ended');
    if (body.action === 'options') {
      const { challengeId, options } = await createAuthenticationOptions();
      await storeBrowserContinuation(challengeId, authority, {
        kind: 'passkey_start',
        user_id: subject,
      });
      return bff.browserSessionResponse({
        status: 200,
        json: {
          challengeId,
          options,
        } satisfies PasskeyOptionsResponse<typeof options>,
        setCookies: staleBrowserAuthorityCookies(selected, cookieHeader, secure),
      });
    }
    let verifiedOwner: string | null = null;
    let current: Awaited<ReturnType<typeof bff.readBoundBrowserSubject>>;
    if (body.action === 'verify') {
      const claimed = await consumeBrowserContinuation(
        body.challengeId,
        authority,
        'passkey_start',
        null
      );
      if (!claimed || claimed.user_id !== subject || claimed.facts !== null) {
        return refuse('browser_session_ended');
      }
      const [ownerResult, currentResult] = await Promise.allSettled([
        verifyAuthenticationOwner(body.challengeId, body.response, setup.appOrigin),
        bff.readBoundBrowserSubject(setup, `${setup.cookies.session}=${selected.credential}`),
      ]);
      if (ownerResult.status === 'rejected') throw ownerResult.reason;
      if (currentResult.status === 'rejected') throw currentResult.reason;
      verifiedOwner = ownerResult.value;
      current = currentResult.value;
    } else {
      current = await bff.readBoundBrowserSubject(
        setup,
        `${setup.cookies.session}=${selected.credential}`
      );
    }
    if (current.status === 'unavailable')
      return refuse('browser_session_unavailable', current.retryAfterSeconds);
    if (current.status === 'refused') return refuse('browser_session_refused');
    if (
      current.status === 'missing_account' &&
      verifiedOwner !== null &&
      !(await findUserById(verifiedOwner, db))
    ) {
      return refuse('browser_session_refused');
    }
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
  web: WebPasskeyRequest | null
): Promise<Response> {
  let body: unknown;
  try {
    body = await readBoundedJson(request, 64 * 1024);
  } catch (error) {
    if (!(error instanceof BoundedJsonTooLargeError)) throw error;
    return NextResponse.json({ error: 'PAYLOAD_TOO_LARGE' }, { status: 413 });
  }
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

      if (web !== null) return await scopedPasskeyRequest(request, web, parsed.data);
      const { challengeId, options } = await createAuthenticationOptions();
      return NextResponse.json({
        challengeId,
        options,
      } satisfies PasskeyOptionsResponse<typeof options>);
    }

    const limit = await checkFirewallRateLimit(VERIFY_RATE_LIMIT_ID, {
      source: 'passkey_authenticate_verify',
      request,
      rateLimitKey: `passkey-verify:${callerAddressFromHeaders(request.headers)}`,
    });
    const refusal = firewallRateLimitRefusal(limit);
    if (refusal) return refusal;
    if (web !== null) return await scopedPasskeyRequest(request, web, parsed.data);
    if (parsed.data.action === 'continue') {
      return NextResponse.json({ error: 'INVALID_REQUEST' }, { status: 403 });
    }

    const { challengeId, response } = parsed.data;
    const onOwner = (kiloUserId: string) => {
      attempt.userId = kiloUserId;
    };
    return NextResponse.json(await verifyAuthentication(challengeId, response, onOwner), {
      headers: { 'Cache-Control': 'no-store' },
    });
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
