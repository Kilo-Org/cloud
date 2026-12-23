import { randomBytes } from 'node:crypto';
import {
  kilocode_users,
  organization_memberships,
  organization_service_accounts,
  type OrganizationServiceAccount,
} from '@kilocode/db/schema';
import { and, asc, eq, isNull, sql } from 'drizzle-orm';
import type { DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import {
  enqueueUserAuthority,
  membershipRemovedEvent,
  webAuthorityEnabled,
} from '@kilocode/web-shared/lib/uts-bff/web-authority-outbox';

export const SERVICE_ACCOUNT_SUSPENDED_REASON = 'service-account-suspended';
export const SERVICE_ACCOUNT_DELETED_REASON = 'service-account-deleted';

const SERVICE_ACCOUNT_DELETION_ACTOR = 'system:service-account-deletion';

/**
 * Mirrors a service account's canonical display name
 * (`organization_service_accounts.name`) onto its backing user row. Call inside
 * the transaction that changed the canonical name.
 */
export async function mirrorServiceAccountDisplayName(
  tx: DrizzleTransaction,
  kiloUserId: string,
  name: string
): Promise<void> {
  await tx
    .update(kilocode_users)
    .set({ google_user_name: name })
    .where(eq(kilocode_users.id, kiloUserId));
}

/**
 * Updates the canonical display name for a service account and mirrors it onto
 * the backing user in one transaction. Returns null when the user is not a
 * service account, so callers can fall back to the ordinary profile column.
 */
export async function updateServiceAccountDisplayName(
  tx: DrizzleTransaction,
  input: { kiloUserId: string; name: string }
): Promise<OrganizationServiceAccount | null> {
  const [existing] = await tx
    .select()
    .from(organization_service_accounts)
    .where(eq(organization_service_accounts.kilo_user_id, input.kiloUserId))
    .for('update')
    .limit(1);
  if (!existing) return null;

  const [updated] = await tx
    .update(organization_service_accounts)
    .set({ name: input.name })
    .where(eq(organization_service_accounts.id, existing.id))
    .returning();
  await mirrorServiceAccountDisplayName(tx, input.kiloUserId, input.name);
  return updated ?? existing;
}

export type ServiceAccountTeardownTarget = {
  id: string;
  organizationId: string;
  kiloUserId: string;
};

/**
 * Tears down one service account row, its backing user credentials, its
 * organization membership, and its authority events. Shared by direct
 * service-account deletion and organization soft deletion so both lifecycle
 * transitions cannot diverge.
 */
export async function teardownOrganizationServiceAccount(
  tx: DrizzleTransaction,
  target: ServiceAccountTeardownTarget
): Promise<{ kiloUserId: string }> {
  const nowIso = new Date().toISOString();
  await tx
    .update(organization_service_accounts)
    .set({ deleted_at: nowIso, status: 'suspended' })
    .where(eq(organization_service_accounts.id, target.id));

  await tx
    .update(kilocode_users)
    .set({ api_token_pepper: randomBytes(32).toString('hex') })
    .where(eq(kilocode_users.id, target.kiloUserId));

  await tx
    .update(kilocode_users)
    .set({
      blocked_at: sql`COALESCE(${kilocode_users.blocked_at}, ${nowIso})`,
      blocked_reason: SERVICE_ACCOUNT_DELETED_REASON,
    })
    .where(eq(kilocode_users.id, target.kiloUserId));

  await tx
    .delete(organization_memberships)
    .where(
      and(
        eq(organization_memberships.organization_id, target.organizationId),
        eq(organization_memberships.kilo_user_id, target.kiloUserId)
      )
    );

  await enqueueUserAuthority(
    tx,
    target.kiloUserId,
    {
      kind: 'revoke',
      body: { actor: SERVICE_ACCOUNT_DELETION_ACTOR, reason: 'access_block' },
    },
    webAuthorityEnabled()
      ? await membershipRemovedEvent(tx, {
          subject: target.kiloUserId,
          organizationId: target.organizationId,
          change: 'removed',
          actor: SERVICE_ACCOUNT_DELETION_ACTOR,
        })
      : undefined
  );

  return { kiloUserId: target.kiloUserId };
}

/**
 * Tears down every live service account owned by an organization. Callers must
 * run this inside the same transaction (and authority writer fence) as the
 * organization soft delete.
 */
export async function teardownOrganizationServiceAccounts(
  tx: DrizzleTransaction,
  organizationId: string
): Promise<string[]> {
  const accounts = await tx
    .select({
      id: organization_service_accounts.id,
      organizationId: organization_service_accounts.organization_id,
      kiloUserId: organization_service_accounts.kilo_user_id,
    })
    .from(organization_service_accounts)
    .where(
      and(
        eq(organization_service_accounts.organization_id, organizationId),
        isNull(organization_service_accounts.deleted_at)
      )
    )
    .orderBy(asc(organization_service_accounts.id))
    .for('update');

  const userIds: string[] = [];
  for (const account of accounts) {
    await teardownOrganizationServiceAccount(tx, account);
    userIds.push(account.kiloUserId);
  }
  return userIds;
}
