import { randomBytes } from 'node:crypto';
import {
  kilocode_users,
  organization_memberships,
  organization_service_accounts,
  type OrganizationServiceAccount,
} from '@kilocode/db/schema';
import type { DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { and, eq, sql } from 'drizzle-orm';
import {
  enqueueUserAuthority,
  membershipRemovedEvent,
  webAuthorityEnabled,
} from '@kilocode/web-shared/lib/uts-bff/web-authority-outbox';

export const SERVICE_ACCOUNT_SUSPENDED_REASON = 'service-account-suspended';
export const SERVICE_ACCOUNT_DELETED_REASON = 'service-account-deleted';

/**
 * Projects the canonical `organization_service_accounts.name` onto the user row
 * that existing readers still consult. Call inside the transaction that writes
 * the canonical name so the compatibility copy cannot drift.
 */
export async function syncOrganizationServiceAccountDisplayName(
  tx: DrizzleTransaction,
  input: { kiloUserId: string; name: string }
): Promise<void> {
  await tx
    .update(kilocode_users)
    .set({ google_user_name: input.name })
    .where(eq(kilocode_users.id, input.kiloUserId));
}

/**
 * Transactionally tears down one live service account: marks the account
 * deleted and suspended, rotates its token pepper, blocks the backing user,
 * removes its organization membership, and enqueues authority revoke plus
 * membership-removed events.
 */
export async function teardownOrganizationServiceAccount(
  tx: DrizzleTransaction,
  account: Pick<OrganizationServiceAccount, 'id' | 'organization_id' | 'kilo_user_id'>
): Promise<{ kiloUserId: string }> {
  const nowIso = new Date().toISOString();
  await tx
    .update(organization_service_accounts)
    .set({ deleted_at: nowIso, status: 'suspended' })
    .where(eq(organization_service_accounts.id, account.id));

  await tx
    .update(kilocode_users)
    .set({ api_token_pepper: randomBytes(32).toString('hex') })
    .where(eq(kilocode_users.id, account.kilo_user_id));

  await tx
    .update(kilocode_users)
    .set({
      blocked_at: sql`COALESCE(${kilocode_users.blocked_at}, ${nowIso})`,
      blocked_reason: SERVICE_ACCOUNT_DELETED_REASON,
    })
    .where(eq(kilocode_users.id, account.kilo_user_id));

  await tx
    .delete(organization_memberships)
    .where(
      and(
        eq(organization_memberships.organization_id, account.organization_id),
        eq(organization_memberships.kilo_user_id, account.kilo_user_id)
      )
    );

  const actor = 'system:service-account-deletion';
  await enqueueUserAuthority(
    tx,
    account.kilo_user_id,
    { kind: 'revoke', body: { actor, reason: 'access_block' } },
    webAuthorityEnabled()
      ? await membershipRemovedEvent(tx, {
          subject: account.kilo_user_id,
          organizationId: account.organization_id,
          change: 'removed',
          actor,
        })
      : undefined
  );

  return { kiloUserId: account.kilo_user_id };
}
