import { createHmac } from 'node:crypto';
import { callerAddressFromHeaders } from '@/lib/auth/caller-address';
import { checkFirewallRateLimit } from '@/lib/auth/firewall-rate-limit';
import type { WebFirewallRateLimitId } from '@kilocode/web-shared/lib/firewall-rate-limit-manifest';
import { findUserByNormalizedEmail, getWorkOSOrganization } from '@/lib/user';
import { validateMagicLinkSignupEmail } from '@/lib/schemas/email';
import { isEmailSignupDisabled } from '@/lib/auth/email-signup-switch';
import { isBlockedTLD } from '@kilocode/web-shared/lib/user/domain-gates';
import { isEmailBlacklisted } from '@kilocode/web-shared/lib/blacklist-domains-config';
import { readNextAuthSecret } from '@kilocode/web-shared/lib/tokens';
import {
  resolveSsoAuthorityForDomain,
  type SsoDomainAuthority,
} from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import { normalizeSsoEmailDomain } from '@kilocode/app-shared/organizations/sso-domain';
import { getLowerDomainFromEmail, normalizeEmail } from '@kilocode/web-shared/lib/email-address';
import { isGmailDomain, type AuthErrorType } from '@kilocode/web-shared/lib/auth/constants';

const MAGIC_LINK_EMAIL_RATE_LIMIT_ID = 'magic-link-email';
const SIGN_IN_CODE_EMAIL_IP_RATE_LIMIT_ID = 'sign-in-code-email-ip';

/**
 * Vercel Firewall rate limits that apply to sign-in code email volume. Each
 * rule lives in the project's firewall configuration; a send runs only when
 * every rule answers, so a rule that is not configured refuses the send and
 * the gap is reported to Sentry at most once a minute through the shared
 * firewall reporter.
 *
 * - `magic-link-email` counts sends per normalized address.
 * - `sign-in-code-email-ip` counts sends per caller address.
 */
async function getMagicLinkEmailRateLimitKey(email: string): Promise<string> {
  const emailHash = createHmac('sha256', await readNextAuthSecret())
    .update(normalizeEmail(email))
    .digest('base64url');
  return `magic-link-email:${emailHash}`;
}

/**
 * Applies the per-address and per-caller firewall rules and reports whether the
 * send is refused. Every rule must answer `allowed`: an exhausted budget, a
 * rule that is not configured, and a limiter that cannot answer all refuse, so
 * an email leaves only when the budget was confirmed. Rules run in order so a
 * per-address refusal never spends the caller's IP allowance.
 * Runs before the eligibility rules: these refusals cost nothing downstream.
 *
 * Exported so a caller can run this budget check before an expensive
 * pre-eligibility step (the native OTP route runs it before device-proof
 * admission) and then pass `sendBudgetAlreadyChecked` below, so the firewall
 * allowance is spent exactly once per request.
 */
export async function isSendBudgetRefused(email: string, request: Request): Promise<boolean> {
  const rules: Array<[WebFirewallRateLimitId, string]> = [
    [MAGIC_LINK_EMAIL_RATE_LIMIT_ID, await getMagicLinkEmailRateLimitKey(email)],
    [
      SIGN_IN_CODE_EMAIL_IP_RATE_LIMIT_ID,
      `${SIGN_IN_CODE_EMAIL_IP_RATE_LIMIT_ID}:${callerAddressFromHeaders(request.headers)}`,
    ],
  ];

  for (const [ruleId, rateLimitKey] of rules) {
    const decision = await checkFirewallRateLimit(ruleId, {
      source: 'email_signin_eligibility',
      request,
      rateLimitKey,
    });
    if (decision !== 'allowed') {
      return true;
    }
  }

  return false;
}

export type DomainSignInEligibility =
  | { ok: true; existingUser: boolean }
  | {
      ok: false;
      status: number;
      errorCode: Extract<AuthErrorType, 'BLOCKED' | 'SSO_ERROR'>;
      ssoOrganizationId?: string;
    };

/**
 * Checks whether an email's domain is allowed to sign in at all: not
 * blacklisted, not a blocked TLD (new users only), and not subject to
 * mandatory SSO. This is the shared core enforced for EVERY sign-in path —
 * mirrors the checks inline in the NextAuth `signIn` callback
 * (lib/user/next-auth-options.ts) so that no provider can bypass forced SSO or
 * the domain blacklist.
 *
 * Does NOT rate limit and does NOT apply magic-link-specific signup email
 * rules (lowercase/no-plus) — those are the caller's concern.
 */
export async function checkDomainSignInEligibility(
  email: string,
  options?: {
    /**
     * The account row the caller already loaded for this address. Pass it to skip the
     * normalized-email lookup the check would otherwise repeat; eligibility then reads the
     * same existing-user facts (presence and stored address) that lookup would return.
     */
    knownExistingUser?: { google_user_email: string };
    /**
     * The SSO authority for the domain being checked, already read by the caller in the
     * same query that loaded the account. Pass it to skip the resolver read when it names
     * the domain this check decides; a preloaded authority for another domain is ignored
     * and the domain is resolved live, exactly as without the option.
     */
    preloadedSsoAuthority?: SsoDomainAuthority;
  }
): Promise<DomainSignInEligibility> {
  const knownExistingUser = options?.knownExistingUser;
  const preloadedSsoAuthority = options?.preloadedSsoAuthority;

  // The domain whose authority can be resolved before the account lookup settles:
  // the known account's stored domain when the caller supplied it, otherwise the
  // presented address's domain. The blacklist lookup, the account lookup and this
  // speculative resolve run in parallel; outcomes are evaluated below in the
  // original precedence (blacklist, account faults, blocked TLD, SSO), so a
  // refused or faulted earlier check still decides the result.
  const speculativeSource = knownExistingUser?.google_user_email ?? email;
  const normalizedSpeculativeDomain = normalizeSsoEmailDomain(speculativeSource);
  const speculativeDomain =
    normalizedSpeculativeDomain ?? getLowerDomainFromEmail(speculativeSource);
  const preloadedForSpeculative =
    preloadedSsoAuthority !== undefined &&
    normalizedSpeculativeDomain !== null &&
    preloadedSsoAuthority.domain === normalizedSpeculativeDomain
      ? preloadedSsoAuthority
      : undefined;
  // we don't need to check gmail domains for SSO for now.
  // This is mostly an optimization so we don't hit the DB on every gmail login since they defacto aren't using SSO
  const speculativeSso: Promise<SsoDomainAuthority | undefined> =
    preloadedForSpeculative !== undefined
      ? Promise.resolve(preloadedForSpeculative)
      : speculativeDomain !== null && !isGmailDomain(speculativeDomain)
        ? resolveSsoAuthorityForDomain(speculativeDomain)
        : Promise.resolve(undefined);

  const [blacklistResult, userResult, ssoResult] = await Promise.allSettled([
    isEmailBlacklisted(email),
    knownExistingUser !== undefined
      ? Promise.resolve(knownExistingUser)
      : findUserByNormalizedEmail(email),
    speculativeSso,
  ] as const);

  if (blacklistResult.status === 'rejected') {
    throw blacklistResult.reason;
  }
  if (blacklistResult.value) {
    return { ok: false, status: 403, errorCode: 'BLOCKED' };
  }

  if (userResult.status === 'rejected') {
    throw userResult.reason;
  }
  const existingUser = userResult.value;

  // Block new signups from blocked TLDs (existing users can still sign in)
  if (!existingUser && (await isBlockedTLD(email))) {
    return { ok: false, status: 403, errorCode: 'BLOCKED' };
  }

  const rawDomainToCheck = existingUser?.google_user_email ?? email;
  const normalizedDomainToCheck = normalizeSsoEmailDomain(rawDomainToCheck);
  const domainToCheck = normalizedDomainToCheck ?? getLowerDomainFromEmail(rawDomainToCheck);
  if (domainToCheck && !isGmailDomain(domainToCheck)) {
    let ssoAuthority: SsoDomainAuthority;
    if (
      preloadedSsoAuthority !== undefined &&
      normalizedDomainToCheck !== null &&
      preloadedSsoAuthority.domain === normalizedDomainToCheck
    ) {
      ssoAuthority = preloadedSsoAuthority;
    } else if (
      normalizedDomainToCheck !== null &&
      normalizedDomainToCheck === normalizedSpeculativeDomain
    ) {
      // The account lookup settled on the domain that was resolved speculatively.
      if (ssoResult.status === 'rejected') {
        throw ssoResult.reason;
      }
      ssoAuthority = ssoResult.value ?? (await resolveSsoAuthorityForDomain(domainToCheck));
    } else {
      // The stored account's domain differs from the presented address's domain,
      // so the speculative authority names the wrong domain: resolve this one live.
      ssoAuthority = await resolveSsoAuthorityForDomain(domainToCheck);
    }

    if (ssoAuthority.status === 'misconfigured') {
      return { ok: false, status: 503, errorCode: 'SSO_ERROR' };
    }
    if (ssoAuthority.status === 'required') {
      const workosOrganization = await getWorkOSOrganization(domainToCheck);
      if (!workosOrganization) {
        return { ok: false, status: 503, errorCode: 'SSO_ERROR' };
      }
      return {
        ok: false,
        status: 403,
        errorCode: 'SSO_ERROR',
        ssoOrganizationId: workosOrganization.id,
      };
    }
  }

  return { ok: true, existingUser: !!existingUser };
}

export type EmailSignInEligibility =
  | { ok: true }
  | {
      ok: false;
      status: number;
      errorCode:
        | 'BLOCKED'
        | 'EMAIL-SIGNUP-DISABLED'
        | 'INVALID_EMAIL'
        | 'SIGNUP-RATE-LIMITED'
        | 'SSO_ERROR';
      body: Record<string, unknown>;
    };

/**
 * Applies the static rules for a new account's magic-link option without
 * creating a token, sending mail, or consuming a rate-limit allowance.
 */
export async function isNewAccountEligibleForMagicLink(email: string): Promise<boolean> {
  if (isEmailSignupDisabled() || !validateMagicLinkSignupEmail(email).valid) {
    return false;
  }

  if (await isEmailBlacklisted(email)) {
    return false;
  }

  return !(await isBlockedTLD(email));
}

/**
 * Checks whether an email is eligible for email sign-in: not rate limited,
 * not blacklisted, not SSO-enforced for its domain, and (for new users) not
 * blocked by TLD or signup email rules.
 *
 * For NEW users (signup), enforces:
 * - Email signup is enabled (EMAIL_SIGNUPS_ENABLED)
 * - Email must be lowercase
 * - Email cannot contain a + character
 *
 * For EXISTING users (sign-in), these restrictions are NOT enforced.
 */
export async function checkEmailSignInEligibility(
  email: string,
  request: Request,
  options: { sendBudgetAlreadyChecked?: boolean } = {}
): Promise<EmailSignInEligibility> {
  if (!options.sendBudgetAlreadyChecked && (await isSendBudgetRefused(email, request))) {
    return {
      ok: false,
      status: 429,
      errorCode: 'SIGNUP-RATE-LIMITED',
      body: { success: false, error: 'Rate limit exceeded. Please try again later.' },
    };
  }

  const domainEligibility = await checkDomainSignInEligibility(email);
  if (!domainEligibility.ok) {
    if (domainEligibility.errorCode === 'BLOCKED') {
      return {
        ok: false,
        status: domainEligibility.status,
        errorCode: 'BLOCKED',
        body: { success: false, error: 'BLOCKED' },
      };
    }
    // SSO_ERROR
    if (domainEligibility.status === 503) {
      return {
        ok: false,
        status: 503,
        errorCode: 'SSO_ERROR',
        body: { success: false, error: 'SSO configuration error. Contact your administrator.' },
      };
    }
    return {
      ok: false,
      status: domainEligibility.status,
      errorCode: 'SSO_ERROR',
      body: {
        success: false,
        error: 'Sign in with your organization SSO provider.',
        ssoOrganizationId: domainEligibility.ssoOrganizationId,
      },
    };
  }

  if (!domainEligibility.existingUser) {
    if (isEmailSignupDisabled()) {
      return {
        ok: false,
        status: 403,
        errorCode: 'EMAIL-SIGNUP-DISABLED',
        body: { success: false, error: 'EMAIL-SIGNUP-DISABLED' },
      };
    }

    // For new users, enforce stricter email validation
    const signupValidation = validateMagicLinkSignupEmail(email);
    if (!signupValidation.valid) {
      return {
        ok: false,
        status: 400,
        errorCode: 'INVALID_EMAIL',
        body: { success: false, error: signupValidation.error },
      };
    }
  }

  return { ok: true };
}
