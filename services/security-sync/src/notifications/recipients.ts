import type { WorkerDb } from '@kilocode/db/client';
import { kilocode_users, organization_memberships, organizations } from '@kilocode/db/schema';
import { eq, and, inArray, isNull } from 'drizzle-orm';

export type SecurityNotificationOwner =
  | { organizationId: string; userId?: never }
  | { userId: string; organizationId?: never };

export type SecurityNotificationOwnerKey = `org:${string}` | `user:${string}`;

export const SECURITY_NOTIFICATION_ORG_OWNER_KEY_PREFIX = 'org:';
export const SECURITY_NOTIFICATION_USER_OWNER_KEY_PREFIX = 'user:';

export function organizationNotificationOwnerKey(organizationId: string): `org:${string}` {
  return `${SECURITY_NOTIFICATION_ORG_OWNER_KEY_PREFIX}${organizationId}`;
}

export function userNotificationOwnerKey(userId: string): `user:${string}` {
  return `${SECURITY_NOTIFICATION_USER_OWNER_KEY_PREFIX}${userId}`;
}

export function securityNotificationOwnerKey(
  owner: SecurityNotificationOwner
): SecurityNotificationOwnerKey {
  return isOrganizationNotificationOwner(owner)
    ? organizationNotificationOwnerKey(owner.organizationId)
    : userNotificationOwnerKey(owner.userId);
}

export function isOrganizationNotificationOwner(
  owner: SecurityNotificationOwner
): owner is { organizationId: string; userId?: never } {
  return 'organizationId' in owner && Boolean(owner.organizationId);
}

export async function resolveNotificationRecipientUserIds(
  db: WorkerDb,
  owner: SecurityNotificationOwner
): Promise<string[]> {
  const recipients = await resolveNotificationRecipientUserIdsForOwners(db, [owner]);
  return [...(recipients.get(securityNotificationOwnerKey(owner)) ?? [])];
}

/**
 * Resolves recipients for many owners, issuing at most one grouped membership query for all
 * enabled organization owners.
 */
export async function resolveNotificationRecipientUserIdsForOwners(
  db: WorkerDb,
  owners: SecurityNotificationOwner[]
): Promise<Map<SecurityNotificationOwnerKey, Set<string>>> {
  const recipients = new Map<SecurityNotificationOwnerKey, Set<string>>();
  const organizationIds: string[] = [];
  const userIds: string[] = [];

  for (const owner of owners) {
    const key = securityNotificationOwnerKey(owner);
    if (recipients.has(key)) continue;
    recipients.set(key, new Set());
    if (isOrganizationNotificationOwner(owner)) {
      organizationIds.push(owner.organizationId);
    } else {
      userIds.push(owner.userId);
    }
  }

  if (userIds.length > 0) {
    const rows = await db
      .select({ id: kilocode_users.id })
      .from(kilocode_users)
      .where(
        and(
          inArray(kilocode_users.id, userIds),
          isNull(kilocode_users.blocked_at),
          isNull(kilocode_users.blocked_reason)
        )
      );

    for (const row of rows) {
      recipients.get(userNotificationOwnerKey(row.id))?.add(row.id);
    }
  }

  if (organizationIds.length > 0) {
    const rows = await db
      .select({
        organizationId: organization_memberships.organization_id,
        userId: organization_memberships.kilo_user_id,
      })
      .from(organization_memberships)
      .innerJoin(organizations, eq(organizations.id, organization_memberships.organization_id))
      .innerJoin(kilocode_users, eq(kilocode_users.id, organization_memberships.kilo_user_id))
      .where(
        and(
          inArray(organization_memberships.organization_id, organizationIds),
          eq(organization_memberships.role, 'owner'),
          isNull(organizations.deleted_at),
          isNull(kilocode_users.blocked_at),
          isNull(kilocode_users.blocked_reason)
        )
      );

    for (const row of rows) {
      recipients.get(organizationNotificationOwnerKey(row.organizationId))?.add(row.userId);
    }
  }

  return recipients;
}
