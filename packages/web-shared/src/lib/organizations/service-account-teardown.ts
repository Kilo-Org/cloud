import { randomBytes } from 'node:crypto';
import {
  kilocode_users,
  organization_memberships,
  organization_service_accounts,
  organizations,
} from '@kilocode/db/schema';
import type { DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm';
import {
  enqueueUserAuthority,
  membershipRemovedEvent,
  webAuthorityEnabled,
} from '@kilocode/web-shared/lib/uts-bff/web-authority-outbox';

export const SERVICE_ACCOUNT_SUSPENDED_REASON = 'service-account-suspended';
export const SERVICE_ACCOUNT_DELETED_REASON = 'service-account-deleted';

const SERVICE_ACCOUNT_TEARDOWN_ACTOR = 'system:service-account-deletion';

/**
 * Serializes service-account lifecycle writes for one organization. Every caller
 * takes this advisory lock before locking the organization row, so quota checks,
 * idempotent creation, single-account deletion and organization-wide teardown
 * cannot interleave.
 */
export async function lockOrganizationServiceAccountMutations(
  tx: DrizzleTransaction,
  organizationId: string
): Promise<void> {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended('org_service_accounts:' || ${organizationId.toLowerCase()}, 0))`
  );
}

/**
 * Takes the service-account advisory lock, then shares the organization row so a
 * concurrent organization soft-delete cannot race a live service-account write.
 * Returns false when the organization is missing or already soft-deleted.
 */
export async function lockLiveOrganizationForServiceAccountMutation(
  tx: DrizzleTransaction,
  organizationId: string
): Promise<boolean> {
  await lockOrganizationServiceAccountMutations(tx, organizationId);
  const [organization] = await tx
    .select({ id: organizations.id })
    .from(organizations)
    .where(and(eq(organizations.id, organizationId), isNull(organizations.deleted_at)))
    .for('share')
    .limit(1);
  return organization != null;
}

/**
 * Canonical transactional teardown shared by single-account deletion and
 * organization soft-delete. Locks live accounts in ascending id order, then
 * updates their backing users and removes their memberships before writing UTS
 * authority events. Already soft-deleted accounts are skipped, keeping repeated
 * organization teardown idempotent.
 */
export async function teardownOrganizationServiceAccounts(
  tx: DrizzleTransaction,
  organizationId: string,
  options: { serviceAccountId?: string } = {}
): Promise<string[]> {
  const liveAccounts = await tx
    .select({
      id: organization_service_accounts.id,
      kiloUserId: organization_service_accounts.kilo_user_id,
    })
    .from(organization_service_accounts)
    .where(
      and(
        eq(organization_service_accounts.organization_id, organizationId),
        isNull(organization_service_accounts.deleted_at),
        ...(options.serviceAccountId !== undefined
          ? [eq(organization_service_accounts.id, options.serviceAccountId)]
          : [])
      )
    )
    .orderBy(asc(organization_service_accounts.id))
    .for('update');

  if (liveAccounts.length === 0) return [];

  const nowIso = new Date().toISOString();
  const accountIds = liveAccounts.map(account => account.id);

  await tx
    .update(organization_service_accounts)
    .set({ deleted_at: nowIso, status: 'suspended' })
    .where(
      and(
        inArray(organization_service_accounts.id, accountIds),
        isNull(organization_service_accounts.deleted_at)
      )
    );

  for (const account of liveAccounts) {
    await tx
      .update(kilocode_users)
      .set({
        api_token_pepper: randomBytes(32).toString('hex'),
        blocked_at: sql`COALESCE(${kilocode_users.blocked_at}, ${nowIso})`,
        blocked_reason: SERVICE_ACCOUNT_DELETED_REASON,
      })
      .where(eq(kilocode_users.id, account.kiloUserId));
  }

  for (const account of liveAccounts) {
    await tx
      .delete(organization_memberships)
      .where(
        and(
          eq(organization_memberships.organization_id, organizationId),
          eq(organization_memberships.kilo_user_id, account.kiloUserId)
        )
      );
  }

  for (const account of liveAccounts) {
    await enqueueUserAuthority(
      tx,
      account.kiloUserId,
      { kind: 'revoke', body: { actor: SERVICE_ACCOUNT_TEARDOWN_ACTOR, reason: 'access_block' } },
      webAuthorityEnabled()
        ? await membershipRemovedEvent(tx, {
            subject: account.kiloUserId,
            organizationId,
            change: 'removed',
            actor: SERVICE_ACCOUNT_TEARDOWN_ACTOR,
          })
        : undefined
    );
  }

  return liveAccounts.map(account => account.kiloUserId);
}
