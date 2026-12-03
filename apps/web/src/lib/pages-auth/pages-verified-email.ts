import 'server-only';
import type { user_auth_provider } from '@kilocode/db/schema';
import {
  getDeliveredEmailAddress,
  getLowerDomainFromEmail,
} from '@kilocode/web-shared/lib/email-address';
import { hasVerifiedPrimaryAddress } from '@/lib/user/verified-address';

type PagesVerifiedEmailProvider = Pick<
  typeof user_auth_provider.$inferSelect,
  'provider' | 'email' | 'hosted_domain'
>;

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
  providers: readonly PagesVerifiedEmailProvider[]
): boolean {
  if (hasVerifiedPrimaryAddress(primaryEmail, providers)) return true;

  const primary = getDeliveredEmailAddress(primaryEmail);
  const primaryDomain = getLowerDomainFromEmail(primary);
  if (primaryDomain === null) return false;

  return providers.some(
    row =>
      row.provider === 'workos' &&
      getDeliveredEmailAddress(row.email) === primary &&
      row.hosted_domain === primaryDomain
  );
}
