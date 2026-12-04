import type { user_auth_provider } from '@kilocode/db/schema';
import { getDeliveredEmailAddress } from '@kilocode/web-shared/lib/email-address';

// Only these providers verify the stored address in every legacy Web writer. Other linked
// methods prove the provider subject, not necessarily the profile's email address.
export function verifiedProviderEmail(
  identity: Pick<typeof user_auth_provider.$inferSelect, 'provider' | 'email'>
): string | null {
  return identity.provider === 'google' ||
    identity.provider === 'anaconda' ||
    identity.provider === 'email'
    ? getDeliveredEmailAddress(identity.email)
    : null;
}
