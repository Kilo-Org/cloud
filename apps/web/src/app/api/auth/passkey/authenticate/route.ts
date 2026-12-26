import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import * as z from 'zod';
import { captureException } from '@sentry/nextjs';

import { callerAddressFromHeaders } from '@/lib/auth/caller-address';
import { checkFirewallRateLimit, firewallRateLimitRefusal } from '@/lib/auth/firewall-rate-limit';
import {
  createAuthenticationOptions,
  passkeyCredentialExists,
  verifyAuthentication,
  verifyAuthenticationOwner,
  verifyAuthenticationOwnerCredential,
  PasskeyVerificationError,
} from '@/lib/auth/passkey';
import { BoundedJsonTooLargeError, readBoundedJson } from '@/lib/auth/bounded-json';
import { authenticationResponseSchema } from '@/lib/auth/passkey-response';
import {
  auditAuthRoute,
  authAuditRequestFromHeaders,
  type AuthAuditAttempt,
  type AuthAuditRequest,
} from '@/lib/auth/auth-audit';
import { findUserById } from '@kilocode/web-shared/lib/user/find-user-by-id';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { isGoneOrDeletingBlockedReason } from '@kilocode/db/user-soft-delete';
import { getLowerDomainFromEmail } from '@kilocode/web-shared/lib/email-address';
import { isBlockedAccount } from '@kilocode/web-shared/lib/user/account-status';
import { isUserBlacklistedByDomain } from '@kilocode/web-shared/lib/user/domain-gates';
import { resolveSsoAuthorityForDomain } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import { legacyBrowserReturnPath } from '@/lib/auth/legacy-browser-attempt';
import { publishLegacyBrowserSignIn } from '@/lib/auth/legacy-browser-publication';
import { recordAcceptedUtsAccountImport } from '@/lib/auth/uts-account-import';
import { servesUtsBrowserSignIn } from '@kilocode/web-shared/lib/uts-bff/browser-signin';
import { randomBytes } from 'node:crypto';
import {
  browserSessionPepperBinding,
  isBrowserSessionBindingCurrent,
} from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import {
  consumeBrowserContinuation,
  hasBrowserBinding,
  hasScopedBrowserAuthority,
  readBrowserAuthority,
  readBrowserContinuation,
  releaseBrowserAuthority,
  staleBrowserAuthorityCookies,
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
 * The unmarked request uses the native one-time ticket flow. On deployments serving UTS browser
 * sessions (production and local development), browser passkeys can only confirm an existing UTS
 * session; new browser sign-ins start at UTS. On unregistered deployments, a browser an earlier
 * UTS sign-in bound keeps today's answers: a signed-out (ended) binding reauthenticates with its
 * passkey into a NextAuth session, and an unconfirmed request on a never-used (initial) binding
 * keeps the native ticket.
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
    receipt: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
    callbackUrl: z.string().optional(),
  }),
  z.object({
    action: z.literal('verify'),
    challengeId: z.string().uuid(),
    response: authenticationResponseSchema,
  }),
]);

/**
 * Switch on: `confirm` checks the current UTS session; `refuse` is a marked browser that did not
 * ask. Switch off: `reauth` is a marked browser that asked, `ticket` one that did not.
 */
type WebPasskeyRequest = {
  cookieHeader: string | null;
  mode: 'confirm' | 'refuse' | 'reauth' | 'ticket';
};

export async function POST(request: NextRequest) {
  const route = '/api/auth/passkey/authenticate';
  const cookieHeader = request.headers.get('cookie');
  const marked = hasBrowserBinding(cookieHeader) || hasScopedBrowserAuthority(cookieHeader);
  const confirm = request.headers.get(PASSKEY_WEB_SIGN_IN_HEADER) === '1';
  let web: WebPasskeyRequest | null = null;
  if (!servesUtsBrowserSignIn()) {
    if (marked) web = { cookieHeader, mode: confirm ? 'reauth' : 'ticket' };
  } else if (confirm || marked) {
    web = { cookieHeader, mode: confirm ? 'confirm' : 'refuse' };
  }
  const attempt: AuthAuditAttempt = {
    action: 'auth.sign_in',
    method: 'passkey',
    skipSuccessRow: true,
  };
  const audit = web ? { route, ip: null } : authAuditRequestFromHeaders(request.headers, route);
  return auditAuthRoute(audit, attempt, () => authenticate(request, attempt, web, audit));
}

async function scopedPasskeyRequest(
  request: NextRequest,
  { cookieHeader, mode }: WebPasskeyRequest,
  body: z.infer<typeof requestSchema>,
  audit: AuthAuditRequest
): Promise<Response | null> {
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
    if (mode === 'ticket') {
      if (selected.kind !== 'initial') return refuse('browser_session_refused');
      audit.ip = authAuditRequestFromHeaders(request.headers).ip;
      return null;
    }
    if (mode === 'reauth') {
      if (selected.kind !== 'ended') return refuse('browser_session_ended');
      const { authority } = selected;
      if (body.action === 'options') {
        const { challengeId, options } = await createAuthenticationOptions();
        await storeBrowserContinuation(challengeId, authority, {
          kind: 'passkey_start',
          facts: 'passkey_reauth',
        });
        // The ceremony starts on the selected authority, so the answer also expires the
        // predecessor generations this browser still sends; no binding preflight is needed.
        return bff.browserSessionResponse({
          status: 200,
          json: { challengeId, options },
          setCookies: staleBrowserAuthorityCookies(selected, cookieHeader, secure),
        });
      }
      if (body.action === 'verify') {
        const claimed = await consumeBrowserContinuation(
          body.challengeId,
          authority,
          'passkey_start',
          null
        );
        if (claimed?.facts !== 'passkey_reauth') return refuse('browser_session_ended');
        const { userId: owner, credentialId } = await verifyAuthenticationOwnerCredential(
          body.challengeId,
          body.response,
          setup.appOrigin
        );
        // The account's current pepper binding travels with the receipt too: continue
        // compares it against a fresh primary read, so a rotation between verify and
        // continue refuses instead of publishing under the old generation.
        const ownerUser = await findUserById(owner, db);
        const receipt = randomBytes(32).toString('base64url');
        await storeBrowserContinuation(receipt, authority, {
          kind: 'legacy_sign_in',
          user_id: owner,
          // The credential that verified travels with the parked proof: the
          // finish below refuses when it no longer belongs to the owner.
          facts: {
            kind: 'passkey_reauth',
            credentialId,
            pepperBinding: browserSessionPepperBinding(ownerUser?.web_session_pepper ?? null),
          },
        });
        return bff.browserSessionResponse({
          status: 200,
          json: { outcome: PASSKEY_BROWSER_SESSION_READY, receipt },
        });
      }
      const proof = await readBrowserContinuation(body.receipt, 'legacy_sign_in');
      // A receipt parked before the credential was bound into the facts (the
      // bare 'passkey_reauth' string) names no credential to recheck, so it
      // cannot finish: continuations are short-lived and the ceremony restarts.
      const reauthFacts = z
        .object({ kind: z.literal('passkey_reauth'), credentialId: z.string().min(1) })
        .safeParse(proof?.facts);
      if (
        proof?.binding_hash !== authority.binding_hash ||
        proof.generation !== authority.generation ||
        !reauthFacts.success ||
        proof.user_id === null
      )
        return refuse('browser_session_ended');
      const user = await findUserById(proof.user_id, db);
      if (
        !user ||
        isGoneOrDeletingBlockedReason(user.blocked_reason) ||
        isBlockedAccount(user) ||
        (await isUserBlacklistedByDomain(user, db))
      ) {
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
      // Compare the pepper binding captured at verify time against a fresh primary
      // read, after the receipt is consumed and before anything publishes. A
      // rotation in between, or a receipt carrying no binding, refuses and
      // releases the authority.
      const pepperBinding = z.object({ pepperBinding: z.string().min(1) }).safeParse(proof.facts);
      const freshUser = pepperBinding.success ? await findUserById(proof.user_id, db) : null;
      if (
        !pepperBinding.success ||
        !freshUser ||
        !isBrowserSessionBindingCurrent(
          pepperBinding.data.pepperBinding,
          freshUser.web_session_pepper ?? null
        )
      ) {
        await releaseBrowserAuthority(authority, body.receipt);
        return refuse('browser_session_refused');
      }
      if (!(await passkeyCredentialExists(user.id, reauthFacts.data.credentialId))) {
        await releaseBrowserAuthority(authority, body.receipt);
        return refuse('browser_session_refused');
      }
      let published = false;
      try {
        const response = await publishLegacyBrowserSignIn(
          request,
          authority,
          body.receipt,
          {
            user: freshUser,
            method: 'passkey',
            isNewUser: false,
            returnPath: legacyBrowserReturnPath(body.callbackUrl, setup.appOrigin),
          },
          secure
        );
        published = response.ok;
        if (published) {
          await recordAcceptedUtsAccountImport(user.id, {
            provider: 'passkey',
            provider_account_id: user.id,
          });
        }
        return response;
      } finally {
        if (!published) await releaseBrowserAuthority(authority, body.receipt);
      }
    }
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
        json: { challengeId, options },
        setCookies: staleBrowserAuthorityCookies(selected, cookieHeader, secure),
      });
    }
    let verifiedOwner: string | null = null;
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
      verifiedOwner = await verifyAuthenticationOwner(
        body.challengeId,
        body.response,
        setup.appOrigin
      );
    }
    const current = await bff.readBoundBrowserSubject(
      setup,
      `${setup.cookies.session}=${selected.credential}`
    );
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
  web: WebPasskeyRequest | null,
  audit: AuthAuditRequest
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

      if (web !== null) {
        const scoped = await scopedPasskeyRequest(request, web, parsed.data, audit);
        if (scoped !== null) return scoped;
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
    if (web !== null) {
      const scoped = await scopedPasskeyRequest(request, web, parsed.data, audit);
      if (scoped !== null) return scoped;
    }
    if (parsed.data.action === 'continue') {
      return NextResponse.json({ error: 'INVALID_REQUEST' }, { status: 403 });
    }

    const { challengeId, response } = parsed.data;
    const onOwner = (kiloUserId: string) => {
      attempt.userId = kiloUserId;
    };
    const { ticket } = await verifyAuthentication(challengeId, response, onOwner);
    return NextResponse.json({ ticket }, { headers: { 'Cache-Control': 'no-store' } });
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
