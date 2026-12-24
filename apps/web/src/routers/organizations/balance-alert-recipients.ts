import 'server-only';
import { TRPCError } from '@trpc/server';
import { eq, inArray } from 'drizzle-orm';
import {
  kilocode_users,
  organization_memberships,
  organization_sso_domains,
} from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { getLowerDomainFromEmail } from '@kilocode/web-shared/lib/email-address';
import {
  canonicalStoredSsoDomainKey,
  normalizeSsoDomain,
} from '@kilocode/app-shared/organizations/sso-domain';

/**
 * Balance alerts go only to people the organization can speak for: its own and its parent's
 * members, and addresses at a verified SSO domain. A member's own email domain proves nothing,
 * because anyone can register at a public mailbox provider. An address already saved stays valid,
 * so an unrelated edit never fails on it.
 */
export async function assertBalanceAlertRecipientsAllowed(
  organization: { id: string; parentOrganizationId: string | null },
  recipients: readonly string[],
  savedRecipients: readonly string[]
): Promise<void> {
  const saved = new Set(savedRecipients.map(email => email.toLowerCase()));
  const added = recipients.map(email => email.toLowerCase()).filter(email => !saved.has(email));
  if (added.length === 0) return;

  const organizationIds = [
    organization.id,
    ...(organization.parentOrganizationId === null ? [] : [organization.parentOrganizationId]),
  ];
  const [members, ssoDomains] = await Promise.all([
    db
      .select({ email: kilocode_users.google_user_email })
      .from(organization_memberships)
      .innerJoin(kilocode_users, eq(kilocode_users.id, organization_memberships.kilo_user_id))
      .where(inArray(organization_memberships.organization_id, organizationIds)),
    db
      .select({ domain: organization_sso_domains.domain })
      .from(organization_sso_domains)
      .where(inArray(organization_sso_domains.organization_id, organizationIds)),
  ]);

  const memberEmails = new Set(members.map(member => member.email.toLowerCase()));
  const verifiedDomains = new Set(ssoDomains.map(row => canonicalStoredSsoDomainKey(row.domain)));

  const refused = added.some(email => {
    const domain = getLowerDomainFromEmail(email);
    const normalizedDomain = domain === null ? null : normalizeSsoDomain(domain);
    return (
      !memberEmails.has(email) &&
      !(normalizedDomain !== null && verifiedDomains.has(normalizedDomain))
    );
  });
  if (refused) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message:
        'Balance alerts can only go to organization members or addresses at your verified SSO domain.',
    });
  }
}
