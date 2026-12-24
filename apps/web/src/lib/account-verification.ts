import { and, eq, gt, isNull } from 'drizzle-orm';
import { device_auth_requests, type User } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { normalizeDeviceAuthUserCode } from '@/lib/device-auth/user-code';
import { getStytchStatus, handleSignupPromotion, type SignupSource } from '@/lib/stytch';
import { isValidCallbackPath } from '@/lib/getSignInCallbackUrl';
import { browserLandingPath } from '@/lib/app-link-safe-redirect';
import { maybeInterceptWithSurvey } from '@/lib/survey-redirect';
import { openclawAdvisorCallbackCode } from '@/lib/signup-source';
import { isCreditCampaignCallback, lookupCampaignBySlug } from '@/lib/credit-campaigns';

export type CompleteAccountVerificationOptions = {
  telemetryId: string;
  callbackPath: string | null;
  headers: Headers;
};

export type CompleteAccountVerificationResult = {
  status: boolean | null;
  redirectUrl: string | null;
};

/**
 * Binds a live, unclaimed device-auth request to the signup it attributes, and
 * reports whether this call did so. One request attributes one account: without
 * the claim, one code would earn the bonus for every account that names it.
 */
async function claimDeviceAuthCodeForSignup(code: string, userId: string): Promise<boolean> {
  const claimed = await db
    .update(device_auth_requests)
    .set({ kilo_user_id: userId })
    .where(
      and(
        eq(device_auth_requests.user_code, normalizeDeviceAuthUserCode(code)),
        eq(device_auth_requests.status, 'pending'),
        isNull(device_auth_requests.kilo_user_id),
        gt(device_auth_requests.expires_at, new Date().toISOString())
      )
    )
    .returning({ id: device_auth_requests.id });
  return claimed.length > 0;
}

/**
 * Resolves the post-verification redirect destination for an already-validated
 * user without mutating state.
 */
export function resolveAccountVerificationRedirect(
  user: Pick<User, 'customer_source'>,
  callbackPath: string | null
): string {
  const isValidCallback = callbackPath !== null && isValidCallbackPath(callbackPath);
  // Strip on ANY /c/ callback path, not just well-formed ones. Motivation:
  // isValidCallbackPath only checks `.startsWith('/c/')`, so a manually
  // crafted `/c/Summit` (uppercase) or `/c/xx` (too short) passes the
  // callback whitelist but fails the stricter isCreditCampaignCallback
  // slug-format guard. Without unconditional stripping, the redirect would
  // bounce the user to the malformed URL post-signup, which then routes to
  // `/` — a pointless extra hop. Stripping at the prefix level makes the
  // "all /c/ callbacks resolve to /get-started post-signup" invariant
  // hold universally.
  const stripCreditCampaignCallback = callbackPath !== null && callbackPath.startsWith('/c/');
  const hasUsableCallback = isValidCallback && !stripCreditCampaignCallback;
  const finalDestination = hasUsableCallback ? callbackPath : '/get-started';
  return browserLandingPath(maybeInterceptWithSurvey(user, finalDestination));
}

/**
 * Runs Stytch verification, signup attribution and promotion, and resolves the
 * post-verification destination. Invoked only by the same-origin POST API route
 * after client-side telemetry collection — never from GET /account-verification.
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

  // Attribution (setting `signupSource`) still requires the transition-to-new-
  // user guard (`isFirstValidation`) plus a DB confirmation that the slug
  // exists — that prevents a manually crafted `/c/<garbage>` from leaking a
  // phantom `credit-campaign` PostHog tag or triggering a useless grant call.
  let signupSource: SignupSource = null;
  if (isValidCallback && isFirstValidation) {
    const openclawCode = openclawAdvisorCallbackCode(callbackPath);
    if (openclawCode !== null) {
      if (await claimDeviceAuthCodeForSignup(openclawCode, user.id)) {
        signupSource = { kind: 'openclaw-security-advisor' };
      }
    } else {
      const campaignMatch = isCreditCampaignCallback(callbackPath);
      if (campaignMatch) {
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

  await handleSignupPromotion(user, stytchStatus || false, signupSource);

  if (stytchStatus === null) {
    return { status: stytchStatus, redirectUrl: null };
  }

  return {
    status: stytchStatus,
    redirectUrl: resolveAccountVerificationRedirect(user, callbackPath),
  };
}
