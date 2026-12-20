import 'server-only';
import {
  getDeliveredEmailAddress,
  getLowerDomainFromEmail,
} from '@kilocode/web-shared/lib/email-address';
import { utsAuthMethodProofSchema } from '@kilocode/web-shared/lib/uts-bff/auth-method-proof';
import {
  hasProvenPrimaryAddress,
  subjectMatches,
  withdrawnByHandoff,
  type MailboxEnrollmentOptions,
  type MailboxMethod,
} from '@/lib/user/verified-address';

type PagesVerifiedEmailProvider = MailboxMethod;

export type PagesVerifiedEmailOptions = MailboxEnrollmentOptions & {
  /** The account is quarantined by UTS mailbox-proof authority or a pending correction/hold. */
  quarantined?: boolean;
};

/**
 * Whether Pages may treat `primaryEmail` as verified for invitation claims.
 *
 * Non-WorkOS methods must prove the address under the full UTS mailbox-proof rules: schema-valid
 * import proof, provider/method/subject binding, authoritative Google hosted domain, production
 * proof when serving production, and no unresolved handoff withdrawal (legacy proofless rows
 * retain their provider semantics unless withdrawn). A WorkOS SSO row also qualifies when its
 * exact address matches (ignoring case only) and `hosted_domain` equals the address's lowercased
 * domain; interactive WorkOS sign-in sets `hosted_domain` only after verifying SSO domain
 * authority, while SCIM-provisioned rows leave it null and do not qualify. WorkOS rows carrying
 * an import proof must pass the same schema, binding, serving-environment, and withdrawal checks.
 *
 * A quarantined account never qualifies, and an empty provider list has no proof.
 */
export function hasPagesVerifiedPrimaryAddress(
  primaryEmail: string,
  providers: readonly PagesVerifiedEmailProvider[],
  options: PagesVerifiedEmailOptions = {}
): boolean {
  if (options.quarantined) return false;
  if (providers.length === 0) return false;

  const proofOptions: MailboxEnrollmentOptions = {
    ...(options.servingProduction === undefined
      ? {}
      : { servingProduction: options.servingProduction }),
    ...(options.handoffReceipts === undefined ? {} : { handoffReceipts: options.handoffReceipts }),
  };
  if (
    hasProvenPrimaryAddress(
      primaryEmail,
      providers.filter(row => row.provider !== 'workos'),
      proofOptions
    )
  ) {
    return true;
  }

  const primary = getDeliveredEmailAddress(primaryEmail);
  const primaryDomain = getLowerDomainFromEmail(primary);
  if (primaryDomain === null) return false;
  const receipts = options.handoffReceipts ?? [];

  return providers.some(row => {
    if (row.provider !== 'workos') return false;
    if (row.hosted_domain === null || row.hosted_domain === '@@sso_unknown@@') return false;
    if (row.hosted_domain !== primaryDomain) return false;
    if (getDeliveredEmailAddress(row.email) !== primary) return false;

    if (row.uts_import_proof === null) {
      return !withdrawnByHandoff(row, null, receipts);
    }
    const parsed = utsAuthMethodProofSchema.safeParse(row.uts_import_proof);
    if (!parsed.success) return false;
    const proof = parsed.data;
    if (proof.provider !== row.provider) return false;
    if (proof.providerAccountId !== row.provider_account_id) return false;
    if (!subjectMatches(row, proof.subject)) return false;
    if (withdrawnByHandoff(row, proof, receipts)) return false;
    if (options.servingProduction && proof.sourceEnvironment !== 'production') return false;
    return true;
  });
}
