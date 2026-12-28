import { organizations } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { and, eq, isNull, or } from 'drizzle-orm';
import { isUniqueViolation } from '@/lib/db-errors';
import { advanceOrganizationAuthorityVersion } from '@kilocode/web-shared/lib/uts-bff/web-authority-outbox';
import { invalidateAllSsoDiscoveryWorkosFallback } from '@/lib/auth/sso-discovery-workos-fallback';
import { invalidateOrganizationSsoStatus } from '@/lib/organizations/sso-status';
import { invalidateOrganizationSsoPolicyCache } from '@kilocode/web-shared/lib/organizations/organization-sso-policy-cache';

/**
 * A WorkOS organization cannot be recorded as this Kilo organization's
 * external organization: the organization is gone, it already points at a
 * different WorkOS organization, or another live organization already holds
 * the WorkOS id under the unique index.
 */
export class WorkOsOrganizationLinkError extends Error {}

/**
 * Record the WorkOS organization that belongs to a Kilo organization.
 *
 * `organizations.external_org_id` is what directory sync matches an activation
 * against, so the reciprocal link WorkOS stores in `externalId` must have a
 * local counterpart before a directory can adopt the organization. The update
 * only writes an unset link or the same one: replacing a different link would
 * silently redirect directory ownership and SSO checks to another WorkOS
 * organization. The unique index allows one live row per WorkOS organization;
 * a driver error from it is reported as a link error rather than an opaque 500.
 */
export async function linkWorkOsOrganization(
  organizationId: string,
  workOsOrganizationId: string
): Promise<void> {
  try {
    const { rowCount } = await db.transaction(async tx => {
      const updated = await tx
        .update(organizations)
        .set({ external_org_id: workOsOrganizationId })
        .where(
          and(
            eq(organizations.id, organizationId),
            isNull(organizations.deleted_at),
            or(
              isNull(organizations.external_org_id),
              eq(organizations.external_org_id, workOsOrganizationId)
            )
          )
        );
      if (updated.rowCount === 1) await advanceOrganizationAuthorityVersion(tx, organizationId);
      return updated;
    });
    if (rowCount === 1) {
      invalidateOrganizationSsoStatus(organizationId);
      invalidateOrganizationSsoPolicyCache(organizationId);
      invalidateAllSsoDiscoveryWorkosFallback();
      return;
    }

    const [organization] = await db
      .select({
        externalOrgId: organizations.external_org_id,
        deletedAt: organizations.deleted_at,
      })
      .from(organizations)
      .where(eq(organizations.id, organizationId))
      .limit(1);
    if (!organization || organization.deletedAt !== null) {
      throw new WorkOsOrganizationLinkError(`Organization ${organizationId} is not live`);
    }
    throw new WorkOsOrganizationLinkError(
      `Organization ${organizationId} is already linked to WorkOS organization ${organization.externalOrgId}`
    );
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw new WorkOsOrganizationLinkError(
        `WorkOS organization ${workOsOrganizationId} is already linked to another live organization`
      );
    }
    throw error;
  }
}
