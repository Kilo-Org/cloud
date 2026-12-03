import type { NextRequest } from 'next/server';
import type { UUID } from 'node:crypto';
import * as z from 'zod';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { isGoneOrDeletingBlockedReason } from '@kilocode/db/user-soft-delete';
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
  carryGuidedWebSignIn,
  ownsBrowserReservation,
  consumeBrowserContinuation,
  hasBrowserBinding,
  readBrowserAuthority,
  readBrowserContinuation,
  releaseBrowserAuthority,
  reserveBrowserAuthority,
  type BrowserAuthority,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import {
  legacyBrowserFactsSchema,
  legacyBrowserReturnPath,
  pendingLegacyBrowserProof,
} from '@/lib/auth/legacy-browser-attempt';
import { publishLegacyBrowserSignIn } from '@/lib/auth/legacy-browser-publication';
import {
  discardUtsAuthHandoff,
  recordAcceptedUtsAccountImport,
} from '@/lib/auth/uts-account-import';
import { authFailureRedirectUrl, ssoSignInRedirectUrl } from '@/lib/auth/redirect-urls';
import {
  createPendingLinkForDifferentOAuth,
  pendingLinkPageUrl,
  setPendingLinkCookie,
} from '@/lib/auth/pending-link';
import { createOrUpdateUser, findUserByEmail, findUserIdByAuthProvider } from '@/lib/user';
import {
  GUIDED_ENROLLMENT_RESUME_PATH,
  guidedLegacyIntent,
  guidedMigrationEnvironment,
  guidedLegacyReturn,
  guidedPagePath,
  guidedRefusalPath,
  MOVE_ACCOUNT_PATH,
} from '@/lib/auth/guided-migration-config';
import { completeGuidedEnrollment } from '@/lib/auth/guided-enrollment';
import { verifyGuidedWorkosAccount } from '@/lib/auth/guided-migration-workos';
import { processSSOUserLogin } from '@/lib/user/sso';
import {
  getImpactTrackingContextFromAuthFlow,
  getInvitationTokenFromCallbackPath,
} from '@/lib/user/next-auth-options';
import PostHogClient from '@kilocode/web-shared/lib/posthog';

export async function POST(request: NextRequest): Promise<Response> {
  const cookieHeader = request.headers.get('cookie');
  const issuance = browserSessionSetup();
  const reauth = issuance === null;
  const setup =
    issuance ??
    (hasBrowserBinding(cookieHeader)
      ? browserSessionSetup(undefined, undefined, 'existing')
      : null);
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
  let handoffId: string | undefined;
  let denied = false;
  const refused = (status: number, error: string, location?: string) => {
    if (status === 403) denied = true;
    return browserSessionResponse({ status, json: { status: 'refused', error, location } });
  };
  const secure = setup.appOrigin.startsWith('https://');
  let claim: { authority: BrowserAuthority; receipt: string } | undefined;
  try {
    const selected = await readBrowserAuthority(cookieHeader, secure);
    if (selected.kind === 'unavailable') return unavailable();
    if (reauth && selected.kind !== 'ended') return refused(409, 'fresh_sign_in_required');
    if (
      selected.kind === 'unbound' ||
      selected.kind === 'missing_credential' ||
      selected.kind === 'recoverable'
    ) {
      return refused(409, 'fresh_sign_in_required');
    }
    const { authority } = selected;
    const [attempt, duplicate] = request.nextUrl.searchParams.getAll('attempt');
    const receipt = pendingLegacyBrowserProof(
      cookieHeader,
      secure,
      authority.generation,
      duplicate === undefined ? (attempt ?? null) : null
    );
    if (receipt === null) return refused(409, 'fresh_sign_in_required');
    const proof = await readBrowserContinuation(receipt, 'legacy_sign_in');
    if (
      proof?.binding_hash !== authority.binding_hash ||
      proof.generation !== authority.generation
    ) {
      return refused(409, 'fresh_sign_in_required');
    }
    const facts = legacyBrowserFactsSchema.safeParse(proof.facts);
    if (!facts.success || (facts.data.scopedReauth === true) !== reauth)
      return refused(409, 'fresh_sign_in_required');
    const { account, verifiedEmail, githubMailboxProof } = facts.data;
    const location = legacyBrowserReturnPath(facts.data.returnPath, setup.appOrigin);
    const provider = account.provider;
    const movingAccount = guidedLegacyReturn(location);
    handoffId = z.uuid().safeParse(facts.data.utsImportHandoffId).data;
    if (provider === 'openai' && reauth) return refused(409, 'fresh_sign_in_required');
    const enrollment = facts.data.guidedProof === true ? guidedLegacyIntent(location) : null;
    if (enrollment?.kind === 'enroll') {
      // "Create an account" from the guided move: a verified email creates the account here and
      // the issuer flow resumes as that account. It never settles as an ordinary sign-in.
      const moveAccount = guidedPagePath(MOVE_ACCOUNT_PATH, enrollment.flow ?? undefined);
      const domain = getLowerDomainFromEmail(account.google_user_email);
      if (
        attempt === undefined ||
        reauth ||
        selected.kind !== 'initial' ||
        provider !== 'email' ||
        !verifiedEmail ||
        !domain ||
        (await isEmailBlacklisted(account.google_user_email)) ||
        (await isBlockedTLD(account.google_user_email))
      ) {
        return refused(409, 'fresh_sign_in_required', moveAccount);
      }
      const sso = await resolveSsoAuthorityForDomain(domain);
      if (sso.status === 'misconfigured') return unavailable();
      if (sso.status === 'required') return refused(409, 'fresh_sign_in_required', moveAccount);
      const enrolled = await completeGuidedEnrollment({
        receipt,
        proof,
        facts: facts.data,
        headers: request.headers,
        attempt,
        flow: enrollment.flow,
      });
      if (enrolled.status !== 'completed') {
        return enrolled.status === 'unavailable'
          ? unavailable()
          : refused(409, 'fresh_sign_in_required', moveAccount);
      }
      if (enrolled.webAuthorizationState !== undefined) {
        // The resumed Web authorization may finish only as the new account: bind it to this
        // receipt's own binding and generation, or do not resume.
        const carried = await carryGuidedWebSignIn(
          cookieHeader,
          secure,
          enrolled.webAuthorizationState,
          {
            userId: enrolled.userId,
            proof: { binding: authority.binding_hash, generation: authority.generation },
          }
        );
        if (carried === 'unavailable') return unavailable();
        if (carried !== 'carried') return refused(409, 'fresh_sign_in_required', moveAccount);
      }
      const resume = new URLSearchParams({ attempt, flow: enrollment.flow ?? '' });
      return browserSessionResponse({
        status: 200,
        json: {
          outcome: 'guided_enrollment_completed',
          location:
            enrollment.flow === null
              ? '/users/sign_in'
              : `${GUIDED_ENROLLMENT_RESUME_PATH}?${resume}`,
        },
      });
    }
    const existingId = await findUserIdByAuthProvider(provider, account.provider_account_id);
    if (proof.user_id !== null && proof.user_id !== existingId)
      return refused(409, 'fresh_sign_in_required');
    // A guided proof keeps its purpose while parked: once the move is paused or the receipt no
    // longer names it, the receipt is refused rather than settled as an ordinary sign-in.
    if (facts.data.guidedProof === true && movingAccount === null)
      return refused(409, 'fresh_sign_in_required');
    const existing = existingId ? await findUserById(existingId, db) : null;
    if (movingAccount && (!existing || provider === 'fake-login'))
      return refused(
        403,
        'fresh_sign_in_required',
        guidedRefusalPath('another-method', movingAccount.flowId)
      );
    const cookieUts = cookieValues(cookieHeader, setup.cookies.session).length > 0;
    const browserState = reauth
      ? ({ status: 'signed_out' } as const)
      : await getBrowserSessionState();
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
        denied = true;
        return refused(409, 'different_browser_account');
      }
      if (!(await consumeBrowserContinuation(receipt, authority, 'legacy_sign_in', null))) {
        return refused(409, 'fresh_sign_in_required');
      }
      denied = true;
      return browserSessionResponse({
        status: 200,
        json: {
          status: 'current',
          location,
          ...(provider === 'openai' ? { offerChatGptConnection: true } : {}),
        },
      });
    }
    const prior =
      selected.kind === 'current' && authority.family === 'uts'
        ? `${setup.cookies.session}=${selected.credential}`
        : selected.kind === 'initial' && cookieUts
          ? cookieHeader
          : null;
    if (
      authority.family === 'uts' &&
      (prior === null || browserState.status !== 'ended' || browserState.retirement !== 'pending')
    )
      return refused(409, 'browser_session_ended');
    if (
      (existing &&
        (isBlockedAccount(existing) || isGoneOrDeletingBlockedReason(existing.blocked_reason))) ||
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
    const retirement = `legacy-retirement:${receipt}`;
    const ownsRetirement = ownsBrowserReservation(authority, retirement, 'issue');
    if (
      prior !== null &&
      browserState.status === 'ended' &&
      browserState.retirement === 'pending'
    ) {
      if (
        !ownsRetirement &&
        !(await reserveBrowserAuthority(
          authority.binding_hash,
          authority.generation,
          retirement,
          'issue',
          db,
          proof.expires_at
        ))
      )
        return refused(409, 'fresh_sign_in_required');
      const end = await endBrowserSession(setup, prior, authority.family === 'uts');
      if (end.kind !== 'ended') return unavailable(end.retryAfterSeconds);
      if (
        !(await consumeBrowserContinuation(
          receipt,
          authority,
          'legacy_sign_in',
          'issue',
          receipt,
          retirement
        ))
      )
        return refused(409, 'fresh_sign_in_required');
    } else if (
      !(ownsRetirement
        ? await consumeBrowserContinuation(
            receipt,
            authority,
            'legacy_sign_in',
            'issue',
            receipt,
            retirement
          )
        : await consumeBrowserContinuation(receipt, authority, 'legacy_sign_in', 'issue'))
    ) {
      return refused(409, 'fresh_sign_in_required');
    }
    claim = { authority, receipt };

    if (movingAccount && existing) {
      const guidedWorkos =
        provider === 'workos'
          ? await verifyGuidedWorkosAccount(existing, facts.data.guidedWorkosProfile)
          : undefined;
      if (provider === 'workos' && !guidedWorkos)
        return refused(
          403,
          'fresh_sign_in_required',
          guidedRefusalPath('company-help', movingAccount.flowId)
        );
      const response = await publishLegacyBrowserSignIn(
        request,
        authority,
        receipt,
        {
          user: existing,
          method: provider,
          providerSubject: account.provider_account_id,
          isNewUser: false,
          guidedWorkos,
          ssoSourceOrganizationId: guidedWorkos?.appOrganizationId,
          returnPath: location,
        },
        secure
      );
      if (!response.ok) return refused(409, 'fresh_sign_in_required');
      claim = undefined;
      await recordAcceptedUtsAccountImport(existing.id, account, handoffId);
      return response;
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
      if (!user || isBlockedAccount(user)) return refused(409, 'fresh_sign_in_required');
      const primaryDomain = getLowerDomainFromEmail(user.google_user_email);
      if (!primaryDomain) return refused(409, 'fresh_sign_in_required');
      const sso = await resolveSsoAuthorityForDomain(primaryDomain);
      if (sso.status !== 'required') return refused(409, 'fresh_sign_in_required');
      const response = await publishLegacyBrowserSignIn(
        request,
        authority,
        receipt,
        {
          user,
          method: provider,
          providerSubject: account.provider_account_id,
          guidedWorkos:
            guidedMigrationEnvironment() === null
              ? undefined
              : await verifyGuidedWorkosAccount(user, facts.data.guidedWorkosProfile),
          isNewUser: false,
          ssoSourceOrganizationId: sso.sourceOrganizationId,
          returnPath: location,
        },
        secure
      );
      if (!response.ok) return refused(409, 'fresh_sign_in_required');
      claim = undefined;
      await recordAcceptedUtsAccountImport(user.id, account, handoffId);
      return response;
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
              new URL(location, setup.appOrigin).searchParams.get('callbackPath'),
              handoffId
            )
          : null;
      if (pending) {
        await setPendingLinkCookie(pending.secret);
        handoffId = undefined;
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
        providerSubject: account.provider_account_id,
        isNewUser: result.isNew,
        returnPath: location,
      },
      secure
    );
    if (!response.ok) return refused(409, 'fresh_sign_in_required');
    claim = undefined;
    await recordAcceptedUtsAccountImport(result.user.id, account, handoffId);
    if (result.deferredSignInEvent) {
      try {
        PostHogClient().capture(result.deferredSignInEvent);
      } catch {
        warnExceptInTest('Could not emit the confirmed Web bridge sign-in event');
      }
    }
    return response;
  } catch {
    return claim === undefined ? unavailable() : refused(409, 'fresh_sign_in_required');
  } finally {
    if (denied || claim !== undefined) await discardUtsAuthHandoff(handoffId);
    if (claim !== undefined) {
      await releaseBrowserAuthority(claim.authority, claim.receipt).catch(() =>
        warnExceptInTest('Could not release the original Web sign-in claim')
      );
    }
  }
}
