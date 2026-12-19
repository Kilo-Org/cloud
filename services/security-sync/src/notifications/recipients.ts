import type { WorkerDb } from '@kilocode/db/client';
import { kilocode_users, organization_memberships, organizations } from '@kilocode/db/schema';
import { eq, and, inArray, isNull } from 'drizzle-orm';

export type SecurityNotificationOwner =
  | { organizationId: string; userId?: never }
  | { userId: string; organizationId?: never };

export type SecurityNotificationOwnerKey = `org:${string}` | `user:${string}`;

export function securityNotificationOwnerKey(
  owner: SecurityNotificationOwner
): SecurityNotificationOwnerKey {
  return isOrganizationNotificationOwner(owner)
    ? `org:${owner.organizationId}`
    : `user:${owner.userId}`;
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
  if (!isOrganizationNotificationOwner(owner)) {
    const rows = await db
      .select({ id: kilocode_users.id })
      .from(kilocode_users)
      .where(
        and(
          eq(kilocode_users.id, owner.userId),
          isNull(kilocode_users.blocked_at),
          isNull(kilocode_users.blocked_reason)
        )
      );
    return rows.length > 0 ? [owner.userId] : [];
  }

  const rows = await db
    .select({ userId: organization_memberships.kilo_user_id })
    .from(organization_memberships)
    .innerJoin(organizations, eq(organizations.id, organization_memberships.organization_id))
    .innerJoin(kilocode_users, eq(kilocode_users.id, organization_memberships.kilo_user_id))
    .where(
      and(
        eq(organization_memberships.organization_id, owner.organizationId),
        eq(organization_memberships.role, 'owner'),
        isNull(organizations.deleted_at),
        isNull(kilocode_users.blocked_at),
        isNull(kilocode_users.blocked_reason)
      )
    );

  return [...new Set(rows.map(row => row.userId))];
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
      recipients.get(`user:${row.id}`)?.add(row.id);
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
      recipients.get(`org:${row.organizationId}`)?.add(row.userId);
    }
  }

  return recipients;
}
