import type { WorkerDb } from '@kilocode/db/client';
import { organization_memberships } from '@kilocode/db/schema';
import { eq, and, inArray } from 'drizzle-orm';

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
  if (!isOrganizationNotificationOwner(owner)) return [owner.userId];

  const rows = await db
    .select({ userId: organization_memberships.kilo_user_id })
    .from(organization_memberships)
    .where(
      and(
        eq(organization_memberships.organization_id, owner.organizationId),
        eq(organization_memberships.role, 'owner')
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

  for (const owner of owners) {
    const key = securityNotificationOwnerKey(owner);
    if (recipients.has(key)) continue;
    if (isOrganizationNotificationOwner(owner)) {
      recipients.set(key, new Set());
      organizationIds.push(owner.organizationId);
    } else {
      recipients.set(key, new Set([owner.userId]));
    }
  }

  if (organizationIds.length === 0) return recipients;

  const rows = await db
    .select({
      organizationId: organization_memberships.organization_id,
      userId: organization_memberships.kilo_user_id,
    })
    .from(organization_memberships)
    .where(
      and(
        inArray(organization_memberships.organization_id, organizationIds),
        eq(organization_memberships.role, 'owner')
      )
    );

  for (const row of rows) {
    recipients.get(`org:${row.organizationId}`)?.add(row.userId);
  }

  return recipients;
}
