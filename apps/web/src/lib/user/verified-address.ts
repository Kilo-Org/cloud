import type { user_auth_provider } from '@kilocode/db/schema';
import {
  UTS_OAUTH_PROVIDERS,
  googleEmailIsAuthoritative,
  type UtsOAuthProvider,
} from '@kilocode/uts-contracts';
import {
  hosted_domain_specials,
  utsProviderIdForWebProvider,
} from '@kilocode/web-shared/lib/auth/constants';
import { getDeliveredEmailAddress } from '@kilocode/web-shared/lib/email-address';
import {
  MAILBOX_OBSERVATION_WINDOW_MS,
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
  providers: readonly MailboxMethod[],
  options: MailboxEnrollmentOptions = {}
): boolean {
  return hasProvenPrimaryAddress(primaryEmail, providers, options);
}

export type MailboxMethod = Pick<
  typeof user_auth_provider.$inferSelect,
  'provider' | 'email' | 'hosted_domain' | 'provider_account_id' | 'uts_import_proof'
>;

/** A non-cancelled handoff receipt that still withdraws its method's mailbox proof. */
export type MailboxHandoffReceipt = {
  provider: string;
  providerAccountId: string;
  receiptAt: string | null;
  cancelled?: boolean;
};

export type MailboxEnrollmentOptions = {
  /** Whether Web serves production, where only production proof observations count. */
  servingProduction?: boolean;
  /** Non-cancelled handoff receipts carrying `receipt_at`. */
  handoffReceipts?: readonly MailboxHandoffReceipt[];
};

function subjectMatches(method: MailboxMethod, subject: string): boolean {
  if (subject === method.provider_account_id) return true;
  if (method.provider !== 'openai' && method.provider !== 'claude') return false;
  return method.provider_account_id.endsWith(`#${subject}`);
}

function withdrawnByHandoff(
  method: MailboxMethod,
  proof: { observedAt: string } | null,
  receipts: readonly MailboxHandoffReceipt[]
): boolean {
  const matching = receipts.filter(
    receipt =>
      receipt.cancelled !== true &&
      receipt.receiptAt !== null &&
      receipt.provider === method.provider &&
      receipt.providerAccountId === method.provider_account_id
  );
  if (matching.length === 0) return false;
  if (proof === null) return true;
  const observed = Date.parse(proof.observedAt);
  if (!Number.isFinite(observed)) return true;
  return matching.some(receipt => {
    const receiptAt = Date.parse(receipt.receiptAt ?? '');
    if (!Number.isFinite(receiptAt)) return true;
    return !(observed > receiptAt + MAILBOX_OBSERVATION_WINDOW_MS);
  });
}

/**
 * The delivered mailbox this method proves, or null when it proves none. A legacy row without a
 * proof keeps the provider semantics of `verifiedProviderEmail`. Any non-null observation must be
 * a complete, parseable proof of this exact method and address: a receipt-only observation,
 * malformed JSON, mismatch, non-authoritative Google proof, non-production proof while serving
 * production, or a receipt not superseded by a newer proof never falls back to legacy semantics.
 */
function provenMethodEmail(
  method: MailboxMethod,
  options: MailboxEnrollmentOptions
): string | null {
  const receipts = options.handoffReceipts ?? [];
  if (method.uts_import_proof === null) {
    if (withdrawnByHandoff(method, null, receipts)) return null;
    return verifiedProviderEmail(method);
  }
  const parsed = utsAuthMethodProofSchema.safeParse(method.uts_import_proof);
  if (!parsed.success) return null;
  const proof = parsed.data;
  if (proof.provider !== method.provider) return null;
  if (proof.providerAccountId !== method.provider_account_id) return null;
  if (!subjectMatches(method, proof.subject)) return null;
  if (proof.verifiedEmail === null) return null;
  const verified = getDeliveredEmailAddress(proof.verifiedEmail);
  if (verified !== getDeliveredEmailAddress(method.email)) return null;
  if (withdrawnByHandoff(method, proof, receipts)) return null;
  if (options.servingProduction && proof.sourceEnvironment !== 'production') return null;
  if (method.provider === 'google') {
    const hasHostedDomain =
      !!proof.googleHostedDomain &&
      proof.googleHostedDomain !== hosted_domain_specials.non_workspace_google_account;
    if (!googleEmailIsAuthoritative(verified, hasHostedDomain)) return null;
  }
  return verified;
}

/**
 * Whether a stored method proves the account's primary address under the full mailbox-proof
 * rules above. Legacy proofless methods retain their existing provider-semantics behavior.
 */
export function hasProvenPrimaryAddress(
  primaryEmail: string,
  rows: readonly MailboxMethod[],
  options: MailboxEnrollmentOptions = {}
): boolean {
  const primary = getDeliveredEmailAddress(primaryEmail);
  return rows.some(method => provenMethodEmail(method, options) === primary);
}

/**
 * Whether a stored method carries a proof observation (or an unresolved handoff receipt on a
 * proofless method) that fails closed instead of proving the primary address. A legacy proofless
 * method that was not withdrawn is not untrusted: it simply has not proved the address.
 */
export function hasUntrustedMailboxProof(
  primaryEmail: string,
  rows: readonly MailboxMethod[],
  options: MailboxEnrollmentOptions = {}
): boolean {
  const primary = getDeliveredEmailAddress(primaryEmail);
  const receipts = options.handoffReceipts ?? [];
  return rows.some(method => {
    if (method.uts_import_proof !== null) return provenMethodEmail(method, options) !== primary;
    return withdrawnByHandoff(method, null, receipts);
  });
}

/**
 * Whether a domain-verified WorkOS SSO method carries either no proof observation or a complete,
 * current WorkOS proof for its own subject. A WorkOS proof records no mailbox claim, so pages
 * verification relies on the verified domain; an invalid or withdrawn observation still fails
 * closed instead of falling back to that domain.
 */
export function hasValidWorkosDomainMethod(
  method: MailboxMethod,
  options: MailboxEnrollmentOptions = {}
): boolean {
  const receipts = options.handoffReceipts ?? [];
  if (method.uts_import_proof === null) {
    return !withdrawnByHandoff(method, null, receipts);
  }
  const parsed = utsAuthMethodProofSchema.safeParse(method.uts_import_proof);
  if (!parsed.success) return false;
  const proof = parsed.data;
  if (method.provider !== 'workos' || proof.provider !== 'workos') return false;
  if (proof.providerAccountId !== method.provider_account_id) return false;
  if (!subjectMatches(method, proof.subject)) return false;
  if (withdrawnByHandoff(method, proof, receipts)) return false;
  if (options.servingProduction && proof.sourceEnvironment !== 'production') return false;
  return true;
}

/**
 * Whether an email sign-in may enroll this delivered mailbox on the account that owns it, or which
 * of the account's OAuth providers must prove the account first.
 */
export function mailboxEnrollment(
  mailbox: string,
  rows: readonly MailboxMethod[],
  options: MailboxEnrollmentOptions = {}
): { kind: 'enrollable' } | { kind: 'step_up'; providers: UtsOAuthProvider[] } {
  if (rows.length === 0 || hasProvenPrimaryAddress(mailbox, rows, options))
    return { kind: 'enrollable' };
  const held = new Set<string>(rows.map(row => utsProviderIdForWebProvider(row.provider)));
  return { kind: 'step_up', providers: UTS_OAUTH_PROVIDERS.filter(p => held.has(p)) };
}
