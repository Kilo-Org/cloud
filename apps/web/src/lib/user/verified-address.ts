import type { user_auth_provider } from '@kilocode/db/schema';
import { UTS_OAUTH_PROVIDERS, type UtsOAuthProvider } from '@kilocode/uts-contracts';
import { utsProviderIdForWebProvider } from '@kilocode/web-shared/lib/auth/constants';
import { getDeliveredEmailAddress } from '@kilocode/web-shared/lib/email-address';
import {
  utsAuthMethodObservationSchema,
  utsAuthMethodProofSchema,
} from '@kilocode/web-shared/lib/uts-bff/auth-method-proof';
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

export type MailboxMethod = Pick<
  typeof user_auth_provider.$inferSelect,
  'provider' | 'email' | 'hosted_domain' | 'provider_account_id' | 'uts_import_proof'
>;

/**
 * Whether an email sign-in may enroll this delivered mailbox on the account that owns it, or which
 * of the account's OAuth providers must prove the account first.
 */
export function mailboxEnrollment(
  mailbox: string,
  rows: readonly MailboxMethod[]
): { kind: 'enrollable' } | { kind: 'step_up'; providers: UtsOAuthProvider[] } {
  // A method whose import observation is not a full proof of this mailbox
  // (a receipt-only withdrawal, or a proof of a different address) does not
  // verify the primary address, whatever its provider row claims. Legacy
  // rows carry no observation and keep the provider-semantics rule.
  const provenMethods = rows.filter(method => {
    if (method.uts_import_proof === null) return true;
    const observation = utsAuthMethodObservationSchema.safeParse(method.uts_import_proof);
    if (!observation.success) return true;
    const proof = utsAuthMethodProofSchema.safeParse(method.uts_import_proof);
    return (
      proof.success &&
      proof.data.providerAccountId === method.provider_account_id &&
      proof.data.verifiedEmail !== null &&
      getDeliveredEmailAddress(proof.data.verifiedEmail) === mailbox
    );
  });
  if (rows.length === 0 || hasVerifiedPrimaryAddress(mailbox, provenMethods))
    return { kind: 'enrollable' };
  const held = new Set<string>(rows.map(row => utsProviderIdForWebProvider(row.provider)));
  return { kind: 'step_up', providers: UTS_OAUTH_PROVIDERS.filter(p => held.has(p)) };
}
