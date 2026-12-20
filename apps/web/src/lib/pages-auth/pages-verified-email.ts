import 'server-only';
import {
  getDeliveredEmailAddress,
  getLowerDomainFromEmail,
} from '@kilocode/web-shared/lib/email-address';
import {
  hasValidWorkosDomainMethod,
  hasVerifiedPrimaryAddress,
  type MailboxEnrollmentOptions,
  type MailboxMethod,
} from '@/lib/user/verified-address';

/**
 * Whether Pages may treat `primaryEmail` as verified for invitation claims.
 *
 * Accepts any provider trusted by `hasVerifiedPrimaryAddress`, plus a WorkOS SSO
 * row whose exact address matches (ignoring case only) and whose `hosted_domain`
 * equals the address's lowercased domain. Interactive WorkOS sign-in sets
 * `hosted_domain` only after verifying SSO domain authority; SCIM-provisioned
 * rows leave `hosted_domain` null and do not qualify.
 */
export function hasPagesVerifiedPrimaryAddress(
  primaryEmail: string,
  providers: readonly MailboxMethod[],
  options: MailboxEnrollmentOptions = {}
): boolean {
  if (hasVerifiedPrimaryAddress(primaryEmail, providers, options)) return true;

  const primary = getDeliveredEmailAddress(primaryEmail);
  const primaryDomain = getLowerDomainFromEmail(primary);
  if (primaryDomain === null) return false;

  return providers.some(
    row =>
      row.provider === 'workos' &&
      getDeliveredEmailAddress(row.email) === primary &&
      row.hosted_domain === primaryDomain &&
      hasValidWorkosDomainMethod(row, options)
  );
}
