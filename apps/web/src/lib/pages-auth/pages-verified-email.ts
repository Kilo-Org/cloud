import 'server-only';
import {
  getDeliveredEmailAddress,
  getLowerDomainFromEmail,
} from '@kilocode/web-shared/lib/email-address';
import { canonicalizeSsoDomain } from '@kilocode/app-shared/organizations/sso-domain';
import {
  hasProvenPrimaryAddress,
  hasTrustedMethodObservation,
  type MailboxEnrollmentOptions,
  type MailboxMethod,
} from '@/lib/user/verified-address';

/**
 * Whether Pages may treat `primaryEmail` as verified for invitation claims.
 *
 * Accepts any non-WorkOS provider trusted by `hasProvenPrimaryAddress`, plus a WorkOS SSO
 * row whose exact address matches (ignoring case only) and whose `hosted_domain` equals the
 * address's lowercased domain. Interactive WorkOS sign-in sets `hosted_domain` only after
 * verifying SSO domain authority; SCIM-provisioned rows leave `hosted_domain` null and do
 * not qualify.
 *
 * Every qualifying row must carry a trusted mailbox proof observation: stored
 * `uts_import_proof` observations are validated fail-closed, and unresolved handoff receipts
 * or production-only serving apply to both non-WorkOS and WorkOS rows.
 */
export function hasPagesVerifiedPrimaryAddress(
  primaryEmail: string,
  providers: readonly MailboxMethod[],
  options: MailboxEnrollmentOptions = {}
): boolean {
  if (
    hasProvenPrimaryAddress(
      primaryEmail,
      providers.filter(row => row.provider !== 'workos'),
      options
    )
  ) {
    return true;
  }

  const primary = getDeliveredEmailAddress(primaryEmail);
  const primaryDomain = getLowerDomainFromEmail(primary);
  if (primaryDomain === null) return false;
  const canonicalPrimaryDomain = canonicalizeSsoDomain(primaryDomain);

  return providers.some(
    row =>
      row.provider === 'workos' &&
      getDeliveredEmailAddress(row.email) === primary &&
      row.hosted_domain !== null &&
      row.hosted_domain === row.hosted_domain.toLowerCase() &&
      canonicalizeSsoDomain(row.hosted_domain) === canonicalPrimaryDomain &&
      hasTrustedMethodObservation(row, options)
  );
}
