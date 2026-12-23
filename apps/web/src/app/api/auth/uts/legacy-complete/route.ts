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
  existingBrowserSessionSetup,
  isAppOriginSubmission,
} from '@kilocode/web-shared/lib/uts-bff/browser-session';
import {
  browserSessionPepperBinding,
  cookieValues,
  isBrowserSessionBindingCurrent,
} from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import { servesUtsBrowserSignIn } from '@kilocode/web-shared/lib/uts-bff/browser-signin';
import {
  ownsBrowserReservation,
  consumeBrowserContinuation,
  hasBrowserBinding,
  isUtsRolloutRefusal,
  readBrowserAuthority,
  readBrowserContinuation,
  releaseBrowserAuthority,
  reserveBrowserAuthority,
  type BrowserAuthority,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import {
  consumeRecoveryBindingReceipt,
  consumeWorkOsProvenanceReceipt,
  legacyBrowserFactsSchema,
  legacyBrowserReturnPath,
  pendingLegacyBrowserProof,
  readWorkOsProvenanceReceipt,
} from '@/lib/auth/legacy-browser-attempt';
import { publishLegacyBrowserSignIn } from '@/lib/auth/legacy-browser-publication';
import {
  discardUtsAuthHandoff,
  recordAcceptedUtsAccountImport,
} from '@/lib/auth/uts-account-import';
import { authFailureRedirectUrl, ssoSignInRedirectUrl } from '@/lib/auth/redirect-urls';
import { authAuditCode, authAuditRequestFromHeaders, recordAuthEvent } from '@/lib/auth/auth-audit';
import {
  createPendingLinkForDifferentOAuth,
  pendingLinkPageUrl,
  setPendingLinkCookie,
} from '@/lib/auth/pending-link';
import {
  createOrUpdateUser,
  findUserByAuthProvider,
  findUserByEmail,
  RecoveryBindingMismatchError,
  SsoRequiredDomainError,
} from '@/lib/user';
import { processSSOUserLogin } from '@/lib/user/sso';
import {
  getImpactTrackingContextFromAuthFlow,
  getInvitationTokenFromCallbackPath,
} from '@/lib/user/next-auth-options';
import PostHogClient from '@kilocode/web-shared/lib/posthog';

const ROUTE = '/api/auth/uts/legacy-complete';

type Settled<T> = { ok: true; value: T } | { ok: false; error: unknown };

/**
 * Attaches a rejection handler immediately so an independently started prefetch cannot raise an
 * unhandled rejection while an earlier refusal is being decided. The caller rethrows in
 * precedence order with {@link takeSettled}.
 */
function settle<T>(work: Promise<T>): Promise<Settled<T>> {
  return work.then(
    value => ({ ok: true as const, value }),
    error => ({ ok: false as const, error })
  );
}

async function takeSettled<T>(result: Promise<Settled<T>>): Promise<T> {
  const settled = await result;
  if (!settled.ok) throw settled.error;
  return settled.value;
}

export async function POST(request: NextRequest): Promise<Response> {
  const cookieHeader = request.headers.get('cookie');
  const issuance = browserSessionSetup();
  const requireReauth = issuance === null;
  const setup =
    issuance ?? (hasBrowserBinding(cookieHeader) ? existingBrowserSessionSetup() : null);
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
  // Once the proof names its provider, every refusal is a failed sign-in in the audit log,
  // attributed to the account that provider identity already belongs to, when there is one.
  let failedSignIn: { method: string; userId: string | null } | undefined;
  const refused = async (status: number, error: string, location?: string) => {
    if (status === 403) denied = true;
    if (failedSignIn !== undefined) {
      await recordAuthEvent(authAuditRequestFromHeaders(request.headers, ROUTE), {
        action: 'auth.sign_in',
        outcome: 'failure',
        method: failedSignIn.method,
        failureReason: authAuditCode(error) ?? 'refused',
        ...(failedSignIn.userId === null ? {} : { userId: failedSignIn.userId }),
      }).catch(() => warnExceptInTest('Could not schedule the legacy sign-in failure audit'));
    }
    return browserSessionResponse({ status, json: { status: 'refused', error, location } });
  };
  const secure = setup.appOrigin.startsWith('https://');
  let claim: { authority: BrowserAuthority; receipt: string } | undefined;
  try {
    const selected = await readBrowserAuthority(cookieHeader, secure);
    if (selected.kind === 'unavailable') return unavailable();
    if (requireReauth && selected.kind !== 'ended') return refused(409, 'fresh_sign_in_required');
    if (
      selected.kind === 'unbound' ||
      selected.kind === 'missing_credential' ||
      selected.kind === 'recoverable' ||
      selected.kind === 'stale'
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
    if (!facts.success) return refused(409, 'fresh_sign_in_required');
    const reauth = facts.data.scopedReauth === true;
    // A scoped reauth runs on the NextAuth path only where the ramp does not serve this browser
    // UTS; there it finishes from any ended generation. A browser UTS serves finishes a legacy
    // reauth only after a rollout refusal.
    if (
      (requireReauth && !reauth) ||
      (reauth &&
        (selected.kind !== 'ended' ||
          (!requireReauth && !isUtsRolloutRefusal(authority) && servesUtsBrowserSignIn())))
    ) {
      return refused(409, 'fresh_sign_in_required');
    }
    const { account, verifiedEmail, githubMailboxProof } = facts.data;
    const location = legacyBrowserReturnPath(facts.data.returnPath, setup.appOrigin);
    const provider = account.provider;
    handoffId = z.uuid().safeParse(facts.data.utsImportHandoffId).data;
    failedSignIn = { method: provider, userId: null };
    if (provider === 'openai' && reauth) return refused(409, 'fresh_sign_in_required');
    let organizationId =
      account.organization_id && account.connection_id ? account.organization_id : undefined;
    let connectionId =
      account.organization_id && account.connection_id ? account.connection_id : undefined;
    const needsWorkOsReceipt = provider === 'workos' && !(organizationId && connectionId);
    // Independent preflight reads start together; each is consumed below in the original
    // refusal order so precedence and audit attribution stay identical.
    const existingLookup = settle(findUserByAuthProvider(provider, account.provider_account_id));
    const browserStateRead = settle(
      reauth
        ? Promise.resolve({ status: 'signed_out', retirement: 'none' } as const)
        : getBrowserSessionState({ authorityRead: selected, requestHeaders: request.headers })
    );
    const emailBlacklistedRead = settle(isEmailBlacklisted(account.google_user_email));
    const workOsProvenanceRead = settle(
      needsWorkOsReceipt
        ? readWorkOsProvenanceReceipt(
            proof.proof_hash,
            authority.binding_hash,
            authority.generation
          )
        : Promise.resolve(null)
    );
    const lookup = await takeSettled(existingLookup);
    const existingId = lookup?.userId ?? null;
    const existing = lookup?.user ?? null;
    // The binding settlement must still match after it settles. A park that
    // named an account (`proof.user_id !== null`) matches either the linked
    // provider owner (`existingId`) or a verified non-WorkOS email auto-link
    // target (`autoLinkCandidate.id`) bound at park time. A pre-cutover park
    // that named no account stores no sibling receipt, so capture this read's
    // pepper binding here when an existing account matches at preflight.
    // WorkOS first-time linking rotates `web_session_pepper` itself in
    // `settleWorkosMethod`, so only non-WorkOS email auto-links bind to the
    // pre-settlement pepper. Gate the email lookup on the same mailbox-proof
    // condition (`verifiedEmail || githubMailboxProof === true`) as the holder
    // check below: in production `createOrUpdateUser` auto-links by email only
    // with mailbox proof (`onlyHasFakeLogin` is dev-only placeholder auth).
    const canAutoLinkByEmail = verifiedEmail || githubMailboxProof === true;
    const autoLinkCandidate =
      !existing && provider !== 'workos' && canAutoLinkByEmail
        ? ((await findUserByEmail(account.google_user_email)) ?? null)
        : null;
    const resolvedUserId = existingId ?? autoLinkCandidate?.id ?? null;
    failedSignIn = { method: provider, userId: resolvedUserId };
    if (proof.user_id !== null && proof.user_id !== resolvedUserId)
      return refused(409, 'fresh_sign_in_required');
    const recoveryCandidate = existing ?? autoLinkCandidate;
    let expectedRecoveryBinding =
      proof.user_id === null && recoveryCandidate
        ? browserSessionPepperBinding(recoveryCandidate.web_session_pepper ?? null)
        : null;
    const domain = getLowerDomainFromEmail(
      existing?.google_user_email ?? account.google_user_email
    );
    const claimedDomain = getLowerDomainFromEmail(account.google_user_email);
    const wave2Domain = domain && claimedDomain ? domain : null;
    const blockedTldRead = settle(
      wave2Domain !== null && !existing
        ? isBlockedTLD(account.google_user_email)
        : Promise.resolve(false)
    );
    const ssoRead = settle(
      wave2Domain !== null &&
        wave2Domain !== 'gmail.com' &&
        provider !== 'workos' &&
        provider !== 'fake-login'
        ? resolveSsoAuthorityForDomain(wave2Domain)
        : Promise.resolve(null)
    );
    const cookieUts = cookieValues(cookieHeader, setup.cookies.session).length > 0;
    const browserState = await takeSettled(browserStateRead);
    if (browserState.status === 'unavailable') return unavailable(browserState.retryAfterSeconds);
    if (browserState.status === 'refused') return refused(403, 'browser_session_refused');
    if (browserState.status === 'signed_in' && browserState.family === 'uts') {
      const current = await getUserFromAuth({ adminOnly: false });
      if (current.sessionCheckUnavailable)
        return unavailable(current.sessionCheckUnavailable.retryAfterSeconds);
      const holder =
        existing ??
        (canAutoLinkByEmail
          ? (autoLinkCandidate ??
            (provider === 'workos' ? await findUserByEmail(account.google_user_email) : null))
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
      (prior === null ||
        browserState.status !== 'signed_out' ||
        browserState.retirement !== 'pending')
    )
      return refused(409, 'browser_session_ended');
    if (
      (existing &&
        (isBlockedAccount(existing) || isGoneOrDeletingBlockedReason(existing.blocked_reason))) ||
      (await takeSettled(emailBlacklistedRead))
    ) {
      return refused(403, 'BLOCKED');
    }
    if (!domain || !claimedDomain) return refused(403, 'USER-NOT-FOUND');
    if (await takeSettled(blockedTldRead)) return refused(403, 'BLOCKED');
    const sso = await takeSettled(ssoRead);
    if (sso) {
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
    // A WorkOS settlement rechecks the exact organization and connection the
    // callback verified. Preflight reads the sibling provenance receipt
    // non-destructively so a retryable 503 during prior-session retirement
    // keeps both the main proof and its receipt intact; the receipt is deleted
    // only after retirement succeeds and the main proof is claimed. An unmarked
    // pre-cutover continuation has neither and is refused 409.
    if (needsWorkOsReceipt && !(await takeSettled(workOsProvenanceRead)))
      return refused(409, 'fresh_sign_in_required');
    const retirement = `legacy-retirement:${receipt}`;
    const ownsRetirement = ownsBrowserReservation(authority, retirement, 'issue');
    if (
      prior !== null &&
      browserState.status === 'signed_out' &&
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
    if (needsWorkOsReceipt) {
      const provenance = await consumeWorkOsProvenanceReceipt(
        proof.proof_hash,
        authority.binding_hash,
        authority.generation
      );
      organizationId = provenance?.organizationId;
      connectionId = provenance?.connectionId;
      if (!organizationId || !connectionId) return refused(409, 'fresh_sign_in_required');
    }
    if (proof.user_id !== null) {
      // The park named this account, so it captured the account's pepper binding on a
      // sibling receipt. Consume it now and compare against a fresh primary read: a
      // rotation between park and claim (sign-out everywhere, recovery) refuses the
      // proof here, before any settlement publishes a session. Retain the consumed
      // binding in `expectedRecoveryBinding` so both settlement branches recheck it
      // after settlement against the exact user row they hand to publication.
      const recoveryBindingRead = settle(
        consumeRecoveryBindingReceipt(
          proof.proof_hash,
          authority.binding_hash,
          authority.generation
        )
      );
      const freshRead = settle(findUserById(proof.user_id, db));
      const binding = await takeSettled(recoveryBindingRead);
      if (!binding) return refused(409, 'fresh_sign_in_required');
      expectedRecoveryBinding = binding.pepperBinding;
      const fresh = await takeSettled(freshRead);
      if (
        !fresh ||
        !isBrowserSessionBindingCurrent(binding.pepperBinding, fresh.web_session_pepper ?? null)
      ) {
        return refused(409, 'fresh_sign_in_required');
      }
    } else if (expectedRecoveryBinding !== null && recoveryCandidate !== null) {
      // An unnamed park resolved an existing account before claiming (either
      // by provider or as an email auto-link target). Recheck its live pepper
      // before settlement so a rotation during pre-claim retirement refuses
      // before linking a new provider onto the account.
      const fresh = await findUserById(recoveryCandidate.id, db);
      if (
        !fresh ||
        !isBrowserSessionBindingCurrent(expectedRecoveryBinding, fresh.web_session_pepper ?? null)
      ) {
        return refused(409, 'fresh_sign_in_required');
      }
    }

    const { affiliateTrackingId, trackingContext } = await getImpactTrackingContextFromAuthFlow(
      request.headers
    );
    if (provider === 'workos') {
      if (!organizationId || !connectionId) return refused(409, 'fresh_sign_in_required');
      // Strict settlement: the restored ids are re-verified against the
      // domain's live WorkOS authority inside `processSSOUserLogin`.
      const result = await processSSOUserLogin(
        { ...account, organization_id: organizationId, connection_id: connectionId },
        request.headers,
        affiliateTrackingId,
        trackingContext,
        getInvitationTokenFromCallbackPath(location)
      );
      if (typeof result === 'string')
        return refused(403, 'SSO-REFUSED', legacyBrowserReturnPath(result, setup.appOrigin));
      const settledLookup = await findUserByAuthProvider(provider, account.provider_account_id);
      const user = settledLookup?.user ?? null;
      if (!user) return refused(409, 'fresh_sign_in_required');
      failedSignIn.userId = user.id;
      if (isBlockedAccount(user)) return refused(409, 'fresh_sign_in_required');
      const primaryDomain = getLowerDomainFromEmail(user.google_user_email);
      if (!primaryDomain) return refused(409, 'fresh_sign_in_required');
      const sso = await resolveSsoAuthorityForDomain(primaryDomain);
      if (sso.status !== 'required') return refused(409, 'fresh_sign_in_required');
      if (
        expectedRecoveryBinding !== null &&
        !isBrowserSessionBindingCurrent(expectedRecoveryBinding, user.web_session_pepper ?? null)
      ) {
        return refused(409, 'fresh_sign_in_required');
      }
      const response = await publishLegacyBrowserSignIn(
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
      if (!response.ok) return refused(409, 'fresh_sign_in_required');
      claim = undefined;
      await recordAcceptedUtsAccountImport(user.id, account, handoffId);
      return response;
    }
    // Settlement resolves existing-account links before requiring mailbox proof for signup.
    const effectiveEmailVerified = verifiedEmail || githubMailboxProof === true;
    let result: Awaited<ReturnType<typeof createOrUpdateUser>>;
    try {
      result = await createOrUpdateUser(
        { ...account, email_verified: effectiveEmailVerified },
        proof.captcha_guid === null
          ? undefined
          : z.custom<UUID>(value => z.uuid().safeParse(value).success).parse(proof.captcha_guid),
        verifiedEmail,
        request.headers,
        affiliateTrackingId,
        trackingContext,
        true,
        undefined,
        // Rechecked inside the settlement transaction: a domain that became
        // SSO-required after the pre-check refuses there instead of settling.
        {
          forbidSsoRequiredDomain: true,
          ...(expectedRecoveryBinding !== null ? { expectedRecoveryBinding } : {}),
          ...(githubMailboxProof === null
            ? {}
            : { resolveEmailProof: async () => githubMailboxProof }),
        }
      );
    } catch (error) {
      if (error instanceof RecoveryBindingMismatchError) {
        return refused(409, 'fresh_sign_in_required');
      }
      if (!(error instanceof SsoRequiredDomainError)) throw error;
      const domain = getLowerDomainFromEmail(account.google_user_email);
      return domain
        ? refused(403, 'SSO-REQUIRED', ssoSignInRedirectUrl(domain))
        : refused(409, 'fresh_sign_in_required');
    }
    if (!result.success) {
      if (result.error === 'DIFFERENT-OAUTH') failedSignIn.userId = result.targetUserId;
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
    failedSignIn.userId = result.user.id;
    if (isBlockedAccount(result.user)) return refused(403, 'BLOCKED');
    if (expectedRecoveryBinding === null) {
      // A proof parked with no account binding proved only a fresh signup,
      // never a recovery generation for a pre-existing account. Refuse if
      // settlement unexpectedly landed on an existing account.
      if (!result.isNew) {
        return refused(409, 'fresh_sign_in_required');
      }
    } else {
      // Compare the retained binding (captured at proof-read time for an
      // unnamed park, or consumed from the sibling receipt for a named park)
      // after settlement, before publishing: against the settled row itself
      // and against a fresh primary re-read of that account, so a rotation
      // at any point during settlement publishes nothing.
      const fresh = await findUserById(result.user.id, db);
      if (
        !fresh ||
        !isBrowserSessionBindingCurrent(
          expectedRecoveryBinding,
          result.user.web_session_pepper ?? null
        ) ||
        !isBrowserSessionBindingCurrent(expectedRecoveryBinding, fresh.web_session_pepper ?? null)
      ) {
        return refused(409, 'fresh_sign_in_required');
      }
    }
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
