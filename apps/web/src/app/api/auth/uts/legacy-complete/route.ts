import type { NextRequest } from 'next/server';
import type { UUID } from 'node:crypto';
import * as z from 'zod';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { warnExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import { getLowerDomainFromEmail } from '@kilocode/web-shared/lib/email-address';
import { isEmailBlacklisted } from '@kilocode/web-shared/lib/blacklist-domains-config';
import { resolveSsoAuthorityForDomain } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import { isBlockedAccount } from '@kilocode/web-shared/lib/user/account-status';
import { isBlockedTLD } from '@kilocode/web-shared/lib/user/domain-gates';
import { findUserById } from '@kilocode/web-shared/lib/user/find-user-by-id';
import { getBrowserSessionState, getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import {
  browserSessionResponse,
  browserSessionSetup,
  endBrowserSession,
  isAppOriginSubmission,
} from '@kilocode/web-shared/lib/uts-bff/browser-session';
import { cookieValues } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import {
  consumeBrowserContinuation,
  readBrowserAuthority,
  readBrowserContinuation,
  releaseBrowserAuthority,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import {
  legacyBrowserFactsSchema,
  legacyBrowserReturnPath,
  pendingLegacyBrowserProof,
} from '@/lib/auth/legacy-browser-attempt';
import { publishLegacyBrowserSignIn } from '@/lib/auth/legacy-browser-publication';
import { authFailureRedirectUrl, ssoSignInRedirectUrl } from '@/lib/auth/redirect-urls';
import {
  createPendingLinkForDifferentOAuth,
  pendingLinkPageUrl,
  setPendingLinkCookie,
} from '@/lib/auth/pending-link';
import { createOrUpdateUser, findUserByEmail, findUserIdByAuthProvider } from '@/lib/user';
import { processSSOUserLogin } from '@/lib/user/sso';
import {
  getImpactTrackingContextFromAuthFlow,
  getInvitationTokenFromCallbackPath,
} from '@/lib/user/next-auth-options';
import PostHogClient from '@kilocode/web-shared/lib/posthog';

export async function POST(request: NextRequest): Promise<Response> {
  const setup = browserSessionSetup();
  if (setup === null) return browserSessionResponse({ status: 404 });
  if (!isAppOriginSubmission(setup, request) || request.headers.has('authorization')) {
    return browserSessionResponse({ status: 403 });
  }
  const unavailable = (retryAfterSeconds?: number | null) =>
    browserSessionResponse({
      status: 503,
      json: { status: 'unavailable' },
      retryAfterSeconds,
    });
  const refused = (status: number, error: string, location?: string) =>
    browserSessionResponse({
      status,
      json: { status: 'refused', error, location },
    });
  const secure = setup.appOrigin.startsWith('https://');
  const cookieHeader = request.headers.get('cookie');
  try {
    const selected = await readBrowserAuthority(cookieHeader, secure);
    if (selected.kind === 'unavailable') return unavailable();
    if (
      selected.kind === 'unbound' ||
      (selected.kind === 'ended' && selected.authority.state === 'live')
    ) {
      return refused(409, 'fresh_sign_in_required');
    }
    const { authority } = selected;
    const receipt = pendingLegacyBrowserProof(cookieHeader, secure, authority.generation);
    if (receipt === null) return refused(409, 'fresh_sign_in_required');
    const proof = await readBrowserContinuation(receipt, 'legacy_sign_in');
    if (
      proof?.binding_hash !== authority.binding_hash ||
      proof.generation !== authority.generation
    ) {
      return refused(409, 'fresh_sign_in_required');
    }
    const facts = legacyBrowserFactsSchema.safeParse(proof.facts);
    if (!facts.success) return refused(409, 'fresh_sign_in_required');
    const { account, verifiedEmail, githubMailboxProof } = facts.data;
    const location = legacyBrowserReturnPath(facts.data.returnPath, setup.appOrigin);
    const provider = account.provider;
    const existingId = await findUserIdByAuthProvider(provider, account.provider_account_id);
    if (proof.user_id !== null && proof.user_id !== existingId)
      return refused(409, 'fresh_sign_in_required');
    const existing = existingId ? await findUserById(existingId, db) : null;
    const cookieUts = cookieValues(cookieHeader, setup.cookies.session).length > 0;
    const browserState = await getBrowserSessionState();
    if (browserState.status === 'unavailable') return unavailable(browserState.retryAfterSeconds);
    if (browserState.status === 'refused') return refused(403, 'browser_session_refused');
    if (browserState.status === 'signed_in' && browserState.family === 'uts') {
      const current = await getUserFromAuth({ adminOnly: false });
      if (current.sessionCheckUnavailable)
        return unavailable(current.sessionCheckUnavailable.retryAfterSeconds);
      const holder =
        existing ??
        (verifiedEmail || githubMailboxProof === true
          ? await findUserByEmail(account.google_user_email)
          : null);
      if (
        !current.user ||
        current.browserSessionFamily !== 'uts' ||
        current.user.id !== holder?.id
      ) {
        return refused(409, 'different_browser_account');
      }
      if (!(await consumeBrowserContinuation(receipt, authority, 'legacy_sign_in', null))) {
        return refused(409, 'fresh_sign_in_required');
      }
      return browserSessionResponse({ status: 200, json: { status: 'current', location } });
    }
    if (authority.family === 'uts' && browserState.status !== 'signed_in') {
      return refused(409, 'browser_session_ended');
    }
    if (
      (existing && isBlockedAccount(existing)) ||
      (await isEmailBlacklisted(account.google_user_email))
    ) {
      return refused(403, 'BLOCKED');
    }
    const domain = getLowerDomainFromEmail(
      existing?.google_user_email ?? account.google_user_email
    );
    const claimedDomain = getLowerDomainFromEmail(account.google_user_email);
    if (!domain || !claimedDomain) return refused(403, 'USER-NOT-FOUND');
    if (!existing && (await isBlockedTLD(account.google_user_email)))
      return refused(403, 'BLOCKED');
    if (domain !== 'gmail.com' && provider !== 'workos' && provider !== 'fake-login') {
      const sso = await resolveSsoAuthorityForDomain(domain);
      if (sso.status === 'misconfigured') return unavailable();
      if (sso.status === 'required')
        return refused(403, 'SSO-REQUIRED', ssoSignInRedirectUrl(domain));
    }
    if (
      provider !== 'email' &&
      provider !== 'workos' &&
      provider !== 'fake-login' &&
      proof.captcha_guid === null
    ) {
      return refused(403, 'INVALID_VERIFICATION');
    }
    if (!(await consumeBrowserContinuation(receipt, authority, 'legacy_sign_in', 'issue'))) {
      return refused(409, 'fresh_sign_in_required');
    }
    if (cookieUts && browserState.status === 'ended' && browserState.retirement === 'pending') {
      const end = await endBrowserSession(setup, cookieHeader);
      if (end.kind !== 'ended') return unavailable(end.retryAfterSeconds);
    }

    const { affiliateTrackingId, trackingContext } = await getImpactTrackingContextFromAuthFlow(
      request.headers
    );
    if (provider === 'workos') {
      const result = await processSSOUserLogin(
        account,
        request.headers,
        affiliateTrackingId,
        trackingContext,
        getInvitationTokenFromCallbackPath(location)
      );
      if (typeof result === 'string')
        return refused(403, 'SSO-REFUSED', legacyBrowserReturnPath(result, setup.appOrigin));
      const id = await findUserIdByAuthProvider(provider, account.provider_account_id);
      const user = id ? await findUserById(id, db) : null;
      if (!user || isBlockedAccount(user)) return unavailable();
      const primaryDomain = getLowerDomainFromEmail(user.google_user_email);
      if (!primaryDomain) return unavailable();
      const sso = await resolveSsoAuthorityForDomain(primaryDomain);
      if (sso.status !== 'required') return unavailable();
      return await publishLegacyBrowserSignIn(
        request,
        authority,
        receipt,
        {
          user,
          method: provider,
          isNewUser: false,
          ssoSourceOrganizationId: sso.sourceOrganizationId,
          returnPath: location,
        },
        secure
      );
    }
    const result = await createOrUpdateUser(
      account,
      proof.captcha_guid === null
        ? undefined
        : z.custom<UUID>(value => z.uuid().safeParse(value).success).parse(proof.captcha_guid),
      verifiedEmail,
      request.headers,
      affiliateTrackingId,
      trackingContext,
      true,
      undefined,
      githubMailboxProof === null ? {} : { resolveEmailProof: async () => githubMailboxProof }
    );
    if (!result.success) {
      const pending =
        result.error === 'DIFFERENT-OAUTH'
          ? await createPendingLinkForDifferentOAuth(
              account,
              result,
              new URL(location, setup.appOrigin).searchParams.get('callbackPath')
            )
          : null;
      await releaseBrowserAuthority(authority, receipt);
      if (pending) {
        await setPendingLinkCookie(pending.secret);
        return refused(409, result.error, pendingLinkPageUrl);
      }
      const failure = authFailureRedirectUrl(
        result.error,
        false,
        result.error === 'SIGNUP-STEP-UP' ? result.methods : undefined
      );
      return refused(403, result.error, legacyBrowserReturnPath(failure, setup.appOrigin));
    }
    if (isBlockedAccount(result.user)) return refused(403, 'BLOCKED');
    const response = await publishLegacyBrowserSignIn(
      request,
      authority,
      receipt,
      {
        user: result.user,
        method: provider,
        isNewUser: result.isNew,
        returnPath: location,
      },
      secure
    );
    if (response.ok && result.deferredSignInEvent) {
      try {
        PostHogClient().capture(result.deferredSignInEvent);
      } catch {
        warnExceptInTest('Could not emit the confirmed Web bridge sign-in event');
      }
    }
    return response;
  } catch {
    return unavailable();
  }
}
