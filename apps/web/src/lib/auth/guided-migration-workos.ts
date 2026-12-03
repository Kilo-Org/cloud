import 'server-only';
import { z } from 'zod';
import { and, eq } from 'drizzle-orm';
import { organization_memberships } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { OrgRoleSchema } from '@kilocode/uts-contracts';
import type { User } from '@kilocode/db/schema';
import { getWorkOsClient } from '@/lib/workos';
import { getLowerDomainFromEmail } from '@kilocode/web-shared/lib/email-address';
import { resolveSsoAuthorityForDomain } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';

export const guidedWorkosProfile = z.object({
  organization_id: z.string().min(1).max(255),
  connection_id: z.string().min(1).max(255),
});

export async function verifyGuidedWorkosAccount(
  user: Pick<User, 'id' | 'google_user_email'>,
  facts: unknown
) {
  const parsed = guidedWorkosProfile.safeParse(facts);
  const domain = getLowerDomainFromEmail(user.google_user_email);
  if (!parsed.success || !domain) return undefined;
  try {
    const policy = await resolveSsoAuthorityForDomain(domain);
    if (policy.status !== 'required') return undefined;
    const workos = await getWorkOsClient();
    const [organization, membership] = await Promise.all([
      workos.organizations.getOrganization(parsed.data.organization_id),
      db.query.organization_memberships.findFirst({
        where: and(
          eq(organization_memberships.organization_id, policy.sourceOrganizationId),
          eq(organization_memberships.kilo_user_id, user.id)
        ),
        columns: { role: true },
      }),
    ]);
    if (!OrgRoleSchema.safeParse(membership?.role).success) return undefined;
    if (
      organization.id !== parsed.data.organization_id ||
      organization.externalId !== policy.sourceOrganizationId
    )
      return undefined;
    return {
      appOrganizationId: policy.sourceOrganizationId,
      workosOrganizationId: organization.id,
    };
  } catch {
    return undefined;
  }
}
