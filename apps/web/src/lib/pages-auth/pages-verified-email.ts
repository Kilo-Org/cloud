import 'server-only';
import { normalizeSsoDomain } from '@kilocode/app-shared/organizations/sso-domain';
import {
  getDeliveredEmailAddress,
  getLowerDomainFromEmail,
} from '@kilocode/web-shared/lib/email-address';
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
 * row whose exact address matches (ignoring case only) and whose `hosted_domain` names the
 * address's domain in either its stored Unicode or canonical ASCII form. Interactive WorkOS
 * sign-in sets `hosted_domain` only after resolving SSO domain authority; SCIM-provisioned
 * rows leave `hosted_domain` null and do not qualify.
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
  const normalizedPrimaryDomain = normalizeSsoDomain(primaryDomain);

  return providers.some(row => {
    if (
      row.provider !== 'workos' ||
      getDeliveredEmailAddress(row.email) !== primary ||
      row.hosted_domain === null ||
      row.hosted_domain !== row.hosted_domain.trim() ||
      row.hosted_domain !== row.hosted_domain.toLowerCase()
    ) {
      return false;
    }
    const domainMatches =
      normalizedPrimaryDomain !== null
        ? normalizeSsoDomain(row.hosted_domain) === normalizedPrimaryDomain
        : row.hosted_domain === primaryDomain;
    return domainMatches && hasTrustedMethodObservation(row, options);
  });
}
