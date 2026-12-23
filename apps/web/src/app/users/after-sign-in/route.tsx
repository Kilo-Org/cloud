import { getProfileRedirectPath } from '@/lib/user/profile-redirect-path';
import { PRESERVED_SIGN_IN_QUERY_PARAMS } from '@/lib/auth/sign-in-navigation';
import {
  AFTER_SIGN_IN_ATTRIBUTION_PROOF_COOKIE,
  clearAfterSignInAttributionProofCookie,
  verifyAfterSignInAttributionProofForRequest,
} from '@/lib/auth/after-sign-in-attribution-proof';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { isBlockedAccount } from '@kilocode/web-shared/lib/user/account-status';
import { isValidCallbackPath } from '@/lib/getSignInCallbackUrl';
import { maybeInterceptWithSurvey } from '@/lib/survey-redirect';
import PostHogClient from '@kilocode/web-shared/lib/posthog';
import { getAffiliateAttribution } from '@/lib/affiliate-attribution';
import { recordAffiliateAttributionAndQueueParentEvent } from '@/lib/impact/affiliate-events';
import { logImpactReferralDebug } from '@/lib/impact/debug';
import {
  IMPACT_APP_TRACKED_CLICK_ID_COOKIE,
  IMPACT_CLICK_ID_COOKIE,
  resolveImpactAffiliateTrackingId,
} from '@/lib/impact/affiliate-utils';
import {
  countryCodeFromHeaders,
  localeFromHeaders,
  queueImpactAdvocateParticipantRegistration,
  recordImpactAffiliateTouch,
  recordImpactReferralTouch,
} from '@/lib/impact/referral';
import {
  parseImpactAffiliateTouchFromUrl,
  parseImpactReferralTouchFromUrl,
  redactLandingPathForLogs,
} from '@/lib/impact/referral-utils';
import { after, type NextRequest, NextResponse } from 'next/server';
import { APP_URL } from '@kilocode/web-shared/lib/constants';
import { browserLandingPath } from '@/lib/app-link-safe-redirect';
import { isOpenclawAdvisorCallback } from '@/lib/signup-source';
import { isCreditCampaignCallback, lookupCampaignBySlug } from '@/lib/credit-campaigns';

/**
 * Resolves a product identifier from the signup entry point. Returns null when
 * the entry point is generic (e.g. /get-started, /profile) so we leave the
 * property unset rather than guessing.
 */
const TRACKING_REDIRECT_PARAMS = PRESERVED_SIGN_IN_QUERY_PARAMS;

function signInPathWithPreservedTrackingParams(url: URL): string {
  const params = new URLSearchParams();
  const callbackPath = url.searchParams.get('callbackPath');

  if (callbackPath && isValidCallbackPath(callbackPath)) {
    params.set('callbackPath', callbackPath);
  }

  if (url.searchParams.get('signup') === 'true') {
    params.set('signup', 'true');
  }

  for (const param of TRACKING_REDIRECT_PARAMS) {
    const value = url.searchParams.get(param)?.trim();
    if (value) {
      params.set(param, value);
    }
  }

  return `/users/sign_in${params.size > 0 ? `?${params.toString()}` : ''}`;
}

async function resolveSignupProduct(
  callbackPath: string | null,
  hasSource: boolean
): Promise<string | null> {
  if (hasSource) return 'kilo-code'; // IDE install flow
  if (!callbackPath) return null;
  if (callbackPath.startsWith('/claw')) return 'kiloclaw';
  if (callbackPath.startsWith('/cloud')) return 'cloud-agent';
  if (callbackPath.startsWith('/code-reviews')) return 'code-reviews';
  if (callbackPath.startsWith('/install')) return 'kilo-code';
  // Exact-pathname match via shared helper — a naive startsWith check would
  // also attribute `/openclaw-advisor-fake` and any sibling path sharing the
  // prefix. The account-verification bonus path already uses this helper for
  // the same reason; keeping both sides on the shared check prevents the two
  // attribution paths from drifting.
  if (isOpenclawAdvisorCallback(callbackPath)) return 'openclaw-security-advisor';
  // Admin-managed URL campaigns (/c/<slug>). Bucketed under a single product
  // key so PostHog doesn't fragment analytics across every slug;
  // per-campaign breakdown is available via credit_transactions.credit_category.
  // DB-verify the slug exists so a manually crafted /c/<garbage> callback
  // doesn't leak a phantom `credit-campaign` attribution event.
  const campaignMatch = isCreditCampaignCallback(callbackPath);
  if (campaignMatch) {
    const campaign = await lookupCampaignBySlug(campaignMatch.slug);
    if (campaign) return 'credit-campaign';
  }
  return null;
}

export async function GET(request: NextRequest) {
  const url = new URL(request.url);
  const { user } = await getUserFromAuth({
    adminOnly: false,
    DANGEROUS_allowBlockedUsers: true,
  });

  let responsePath: string;

  if (!user) {
    responsePath = signInPathWithPreservedTrackingParams(url);
  } else if (isBlockedAccount(user)) {
    responsePath = '/account-blocked';
  } else {
    const callbackPath = url.searchParams.get('callbackPath');
    const validCallbackPath =
      callbackPath && isValidCallbackPath(callbackPath) ? callbackPath : null;
    const hasSource = !!url.searchParams.get('source');

    if (user.has_validation_stytch === null) {
      // Unverified new user: the destination is always account verification,
      // so avoid profile/org lookups whose result would be discarded.
      const signupDestination = validCallbackPath ?? (hasSource ? '/sign-in-to-editor' : null);
      // New user: stamp which product they signed up for. Derived from the
      // already-validated destination rather than the raw callbackPath query
      // param, so the value cannot be user-tampered. This runs exactly once per
      // signup because has_validation_stytch is set after account verification
      // completes.
      const product = await resolveSignupProduct(validCallbackPath, hasSource);
      if (product && signupDestination) {
        PostHogClient().capture({
          distinctId: user.google_user_email,
          event: 'signup_product_attributed',
          properties: {
            first_product_signup: product,
            signup_destination: signupDestination,
            $set_once: { first_product_signup: product },
          },
        });
      }

      // For new users needing verification, only pass callbackPath if explicitly provided.
      // Otherwise, account-verification will redirect to /get-started by default.
      responsePath = validCallbackPath
        ? `/account-verification?callbackPath=${encodeURIComponent(validCallbackPath)}`
        : '/account-verification';
    } else {
      if (validCallbackPath) {
        responsePath = validCallbackPath;
      } else if (hasSource) {
        // this is passed through by the sign-in page via cookie, too
        responsePath = '/sign-in-to-editor';
      } else {
        responsePath = await getProfileRedirectPath(user);
      }
      responsePath = maybeInterceptWithSurvey(user, responsePath);
    }
  }

  const proofCookieValue = request.cookies.get(AFTER_SIGN_IN_ATTRIBUTION_PROOF_COOKIE)?.value;
  let attributionProofValid = false;
  if (user && !isBlockedAccount(user)) {
    attributionProofValid = await verifyAfterSignInAttributionProofForRequest({
      token: proofCookieValue,
      userId: user.id,
      requestUrl: url,
    });
  }

  const referralTouch = parseImpactReferralTouchFromUrl(url);
  const urlImRefParam = url.searchParams.get('im_ref')?.trim() || null;
  const ignoreUrlImRefForReferralTouch = Boolean(
    referralTouch?.opaqueTrackingValue && urlImRefParam
  );

  // Resolve the Impact click ID: prefer the explicit URL param, fall back to
  // the shared parent-domain cookie written by kilo.ai. This is intentionally
  // separate from Impact's native IR_<campaignId> UTT cookie.
  const { affiliateTrackingId, impactCookieValue } = resolveImpactAffiliateTrackingId({
    imRefParam: urlImRefParam,
    sharedImpactCookieValue: request.cookies.get(IMPACT_CLICK_ID_COOKIE)?.value?.trim() || null,
    appTrackedImpactCookieValue:
      request.cookies.get(IMPACT_APP_TRACKED_CLICK_ID_COOKIE)?.value?.trim() || null,
    ignoreImRefParam: ignoreUrlImRefForReferralTouch,
  });

  const affiliateTouch = affiliateTrackingId
    ? parseImpactAffiliateTouchFromUrl(url, affiliateTrackingId)
    : null;

  logImpactReferralDebug('After sign-in resolved Impact tracking context', {
    userId: user?.id ?? null,
    responsePath: redactLandingPathForLogs(responsePath),
    affiliateTrackingIdPresent: Boolean(affiliateTrackingId?.trim()),
    impactCookieValuePresent: Boolean(impactCookieValue?.trim()),
    affiliateTouchPresent: Boolean(affiliateTouch),
    referralTouchPresent: Boolean(referralTouch),
    referralCookieValuePresent: Boolean(referralTouch?.opaqueTrackingValue),
    ignoredUrlImRefForReferralTouch: ignoreUrlImRefForReferralTouch,
    callbackPath: redactLandingPathForLogs(url.searchParams.get('callbackPath')),
  });

  if (user && attributionProofValid && affiliateTouch) {
    const userId = user.id;
    const touch = affiliateTouch;
    after(async () => {
      try {
        logImpactReferralDebug('After sign-in recording Impact affiliate touch', {
          userId,
          landingPath: redactLandingPathForLogs(touch.landingPath),
          trackingValueLength: touch.trackingValueLength,
          isTrackingValueAccepted: touch.isTrackingValueAccepted,
        });
        await recordImpactAffiliateTouch({
          product: touch.product,
          userId,
          touch,
        });
      } catch (error) {
        console.error('[after-sign-in] failed to record affiliate touch', {
          userId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    });
  }

  if (user && attributionProofValid && referralTouch) {
    const userId = user.id;
    const touch = referralTouch;
    // Read request headers synchronously; they are not reliably available inside after().
    const locale = localeFromHeaders(request.headers);
    const countryCode = countryCodeFromHeaders(request.headers);
    after(async () => {
      try {
        logImpactReferralDebug('After sign-in recording Impact Advocate referral touch', {
          userId,
          landingPath: redactLandingPathForLogs(touch.landingPath),
          rsCodePresent: Boolean(touch.rsCode?.trim()),
          trackingValueLength: touch.trackingValueLength,
          isTrackingValueAccepted: touch.isTrackingValueAccepted,
        });
        await recordImpactReferralTouch({
          userId,
          touch,
        });
      } catch (error) {
        console.error('[after-sign-in] failed to record referral touch', {
          userId,
          error: error instanceof Error ? error.message : String(error),
        });
      }

      try {
        logImpactReferralDebug('After sign-in queueing Impact Advocate participant registration', {
          userId,
          landingPath: redactLandingPathForLogs(touch.landingPath),
          localePresent: Boolean(locale?.trim()),
          countryCode,
        });
        await queueImpactAdvocateParticipantRegistration({
          user,
          referralTouch: touch,
          locale,
          countryCode,
        });
      } catch (error) {
        console.error('[after-sign-in] failed to enqueue Impact Advocate registration', {
          userId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    });
  }

  let impactAffiliateAttributionProcessed = false;
  if (user && attributionProofValid && affiliateTrackingId) {
    const userId = user.id;
    const trackingId = affiliateTrackingId;
    const customerEmail = user.google_user_email;
    const persistAffiliateAttribution = async (): Promise<boolean> => {
      try {
        const existingAttribution = await getAffiliateAttribution(userId, 'impact');

        logImpactReferralDebug('After sign-in checked Impact affiliate attribution row', {
          userId,
          existingAttributionPresent: Boolean(existingAttribution),
          trackingIdLength: trackingId.length,
        });

        if (!existingAttribution) {
          await recordAffiliateAttributionAndQueueParentEvent({
            userId,
            provider: 'impact',
            trackingId,
            customerEmail,
            eventDate: new Date(),
          });
        }
        return true;
      } catch (error) {
        console.error('[after-sign-in] failed to persist affiliate attribution', {
          userId,
          error: error instanceof Error ? error.message : String(error),
        });
        return false;
      }
    };

    if (impactCookieValue) {
      // The app-tracked marker cookie can only be written on this redirect
      // response, so cookie-derived attribution must finish first. Otherwise a
      // persistence failure would burn the marker and suppress the retry on the
      // next sign-in.
      impactAffiliateAttributionProcessed = await persistAffiliateAttribution();
    } else {
      // URL-only im_ref attribution has no marker cookie to set; deferring it
      // keeps failures retryable because the next sign-in still resolves the
      // same im_ref.
      after(async () => {
        await persistAffiliateAttribution();
      });
    }
  }

  const response = NextResponse.redirect(new URL(browserLandingPath(responsePath), APP_URL));

  // Only set the marker after we've confirmed a user is present and the
  // cookie-based attribution path has been processed (recorded or skipped
  // because one already existed). Without this guard, an unauthenticated hit
  // or a failed persistence would burn the marker and suppress the fallback on
  // the next real sign-in.
  if (user && attributionProofValid && impactCookieValue && impactAffiliateAttributionProcessed) {
    logImpactReferralDebug('After sign-in setting app-tracked Impact click cookie marker', {
      userId: user.id,
      impactCookieValueLength: impactCookieValue.length,
    });
    response.cookies.set(IMPACT_APP_TRACKED_CLICK_ID_COOKIE, impactCookieValue, {
      path: '/',
      httpOnly: true,
      secure: true,
      sameSite: 'lax',
      maxAge: 365 * 24 * 60 * 60, // 1 year
    });
  }

  if (user && proofCookieValue !== undefined) {
    response.headers.append(
      'set-cookie',
      clearAfterSignInAttributionProofCookie(
        APP_URL.startsWith('https://') || url.protocol === 'https:'
      )
    );
  }

  return response;
}
