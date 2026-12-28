import type { user_auth_provider } from '@kilocode/db/schema';
import { googleEmailIsAuthoritative } from '@kilocode/uts-contracts';
import { hosted_domain_specials } from '@kilocode/web-shared/lib/auth/constants';
import { getDeliveredEmailAddress } from '@kilocode/web-shared/lib/email-address';

// Only these providers verify the stored address in every legacy Web writer. Other linked
// methods prove the provider subject, not necessarily the profile's email address. A Google row
// proves only an address Google is authoritative for: a Gmail address or a Workspace account.
export function verifiedProviderEmail(
  identity: Pick<typeof user_auth_provider.$inferSelect, 'provider' | 'email' | 'hosted_domain'>
): string | null {
  if (identity.provider === 'anaconda' || identity.provider === 'email')
    return getDeliveredEmailAddress(identity.email);
  if (identity.provider !== 'google') return null;
  const email = getDeliveredEmailAddress(identity.email);
  const hasHostedDomain =
    !!identity.hosted_domain &&
    identity.hosted_domain !== hosted_domain_specials.non_workspace_google_account;
  return googleEmailIsAuthoritative(email, hasHostedDomain) ? email : null;
}
