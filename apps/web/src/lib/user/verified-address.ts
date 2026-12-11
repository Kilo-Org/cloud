import type { user_auth_provider } from '@kilocode/db/schema';
import { getDeliveredEmailAddress } from '@kilocode/web-shared/lib/email-address';
import { verifiedProviderEmail } from '@kilocode/web-shared/lib/user/verified-provider-email';

/**
 * Whether the account holds a sign-in method that verified its primary
 * address. An explicitly linked method verifies only its own address, so a row
 * for a different address does not count. The comparison ignores case only:
 * `normalizeEmail` strips `+` aliases, which can name a different mailbox.
 *
 * An empty `providers` list is false. Callers that also accept an account with
 * no provider rows say so themselves.
 */
export function hasVerifiedPrimaryAddress(
  primaryEmail: string,
  providers: readonly Pick<
    typeof user_auth_provider.$inferSelect,
    'provider' | 'email' | 'hosted_domain'
  >[]
): boolean {
  const primary = getDeliveredEmailAddress(primaryEmail);
  return providers.some(provider => verifiedProviderEmail(provider) === primary);
}
