import type { User } from '@kilocode/db/schema';
import { getStytchStatus, handleSignupPromotion, type SignupSource } from '@/lib/stytch';
import { isValidCallbackPath } from '@/lib/getSignInCallbackUrl';
import { browserLandingPath } from '@/lib/app-link-safe-redirect';
import { maybeInterceptWithSurvey } from '@/lib/survey-redirect';
import { isOpenclawAdvisorCallback } from '@/lib/signup-source';
import { isCreditCampaignCallback, lookupCampaignBySlug } from '@/lib/credit-campaigns';

export type CompleteAccountVerificationOptions = {
  telemetryId: string | null;
  callbackPath: string | null;
  headers: Headers;
};

export type CompleteAccountVerificationResult = {
  status: boolean | null;
  redirectUrl: string | null;
};

/**
 * Runs Stytch verification, signup attribution and promotion, and resolves the
 * post-verification destination. Shared by the server component page (direct
 * visits) and the API route (client-side telemetry submission).
 */
export async function completeAccountVerification(
  user: User,
  { telemetryId, callbackPath, headers }: CompleteAccountVerificationOptions
): Promise<CompleteAccountVerificationResult> {
  // The bonus must only fire on the atomic transition from
  // has_validation_stytch=null to non-null. Taking this from the conditional
  // UPDATE result (instead of the pre-request user snapshot) ensures at most
  // one concurrent request can attribute a signup promotion.
  const { status: stytchStatus, isFirstValidation } = await getStytchStatus(
    user,
    telemetryId,
    headers
  );

  const isValidCallback = callbackPath !== null && isValidCallbackPath(callbackPath);

  // Resolve signup attribution and strip `/c/<slug>` callbacks. Any credit-
  // campaign URL is a one-shot signup-entry URL; once the bonus has been
  // granted (or correctly skipped because the campaign doesn't exist / the
  // user was already validated) there's nothing useful for the landing page
  // to show the now-signed-in user beyond the "for new accounts" message. So
  // we route the user to `/get-started` instead — symmetric with the
  // dead-callback case and with any other generic signup.
  //
  // Attribution (setting `signupSource`) still requires the transition-to-new-
  // user guard (`isFirstValidation`) plus a DB confirmation that the slug
  // exists — that prevents a manually crafted `/c/<garbage>` from leaking a
  // phantom `credit-campaign` PostHog tag or triggering a useless grant call.
  // The strip decision is independent: it fires for every `/c/<slug>` callback
  // so the redirect on the post-validation pass (where `isFirstValidation` is
  // already false) still routes to `/get-started`.
  let signupSource: SignupSource = null;
  // Strip on ANY /c/ callback path, not just well-formed ones. Motivation:
  // isValidCallbackPath only checks `.startsWith('/c/')`, so a manually
  // crafted `/c/Summit` (uppercase) or `/c/xx` (too short) passes the
  // callback whitelist but fails the stricter isCreditCampaignCallback
  // slug-format guard. Without unconditional stripping, the redirect would
  // bounce the user to the malformed URL post-signup, which then routes to
  // `/` — a pointless extra hop. Stripping at the prefix level makes the
  // "all /c/ callbacks resolve to /get-started post-signup" invariant
  // hold universally.
  let stripCreditCampaignCallback = callbackPath !== null && callbackPath.startsWith('/c/');
  if (isValidCallback) {
    if (isOpenclawAdvisorCallback(callbackPath)) {
      if (isFirstValidation) signupSource = { kind: 'openclaw-security-advisor' };
    } else {
      const campaignMatch = isCreditCampaignCallback(callbackPath);
      if (campaignMatch) {
        stripCreditCampaignCallback = true;
        if (isFirstValidation) {
          const campaign = await lookupCampaignBySlug(campaignMatch.slug);
          if (campaign) {
            signupSource = {
              kind: 'credit-campaign',
              slug: campaignMatch.slug,
            };
          }
        }
      }
    }
  }

  await handleSignupPromotion(user, stytchStatus || false, signupSource);

  if (stytchStatus === null) {
    return { status: stytchStatus, redirectUrl: null };
  }

  const hasUsableCallback = isValidCallback && !stripCreditCampaignCallback;
  const finalDestination = hasUsableCallback ? callbackPath : '/get-started';
  const redirectUrl = browserLandingPath(maybeInterceptWithSurvey(user, finalDestination));

  return { status: stytchStatus, redirectUrl };
}
