import { randomBytes } from 'node:crypto';
import { organizationServiceAccountsLockKey } from '@kilocode/db';
import { SERVICE_ACCOUNT_DELETED_REASON } from '@kilocode/db/user-soft-delete-reasons';
import {
  kilocode_users,
  organization_memberships,
  organization_service_accounts,
  organizations,
} from '@kilocode/db/schema';
import type { DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm';
import {
  enqueueUserAuthorities,
  membershipRemovedEvent,
  webAuthorityEnabled,
} from '@kilocode/web-shared/lib/uts-bff/web-authority-outbox';

export const SERVICE_ACCOUNT_SUSPENDED_REASON = 'service-account-suspended';
export { SERVICE_ACCOUNT_DELETED_REASON };

const SERVICE_ACCOUNT_TEARDOWN_ACTOR = 'system:service-account-deletion';

/**
 * Serializes service-account lifecycle writes for one organization. Service-account
 * writers take this advisory lock before sharing the organization row, so quota
 * checks, idempotent creation, single-account deletion and organization-wide
 * teardown cannot interleave. Organization soft-delete instead serializes through
 * the organization row's exclusive lock and must not acquire this advisory lock
 * while holding organization row locks, which would invert the lock order.
 */
export async function lockOrganizationServiceAccountMutations(
  tx: DrizzleTransaction,
  organizationId: string
): Promise<void> {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${organizationServiceAccountsLockKey(organizationId)}, 0))`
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

  const [firstAccount] = liveAccounts;
  if (!firstAccount) return [];

  const nowIso = new Date().toISOString();
  const accountIds = liveAccounts.map(account => account.id);
  const userIds = liveAccounts.map(account => account.kiloUserId);

  await tx
    .update(organization_service_accounts)
    .set({ deleted_at: nowIso, status: 'suspended' })
    .where(
      and(
        inArray(organization_service_accounts.id, accountIds),
        isNull(organization_service_accounts.deleted_at)
      )
    );

  const peppers = userIds.map(userId => ({
    userId,
    pepper: randomBytes(32).toString('hex'),
  }));
  const pepperCases = sql.join(
    peppers.map(
      ({ userId, pepper }) => sql`WHEN ${kilocode_users.id} = ${userId} THEN ${pepper}::text`
    ),
    sql` `
  );
  await tx
    .update(kilocode_users)
    .set({
      api_token_pepper: sql`CASE ${pepperCases} END`,
      blocked_at: sql`COALESCE(${kilocode_users.blocked_at}, ${nowIso})`,
      blocked_reason: SERVICE_ACCOUNT_DELETED_REASON,
    })
    .where(inArray(kilocode_users.id, userIds));

  await tx
    .delete(organization_memberships)
    .where(
      and(
        eq(organization_memberships.organization_id, organizationId),
        inArray(organization_memberships.kilo_user_id, userIds)
      )
    );

  // Every torn-down account's membership is gone before the events are built, so the
  // recipient list is identical for each subject and can be read once.
  const membershipRemoved = webAuthorityEnabled()
    ? await membershipRemovedEvent(tx, {
        subject: firstAccount.kiloUserId,
        organizationId,
        change: 'removed',
        actor: SERVICE_ACCOUNT_TEARDOWN_ACTOR,
      })
    : undefined;
  await enqueueUserAuthorities(
    tx,
    liveAccounts.flatMap(account => [
      {
        subject: account.kiloUserId,
        kind: 'revoke' as const,
        body: { actor: SERVICE_ACCOUNT_TEARDOWN_ACTOR, reason: 'access_block' as const },
      },
      ...(membershipRemoved ? [{ subject: account.kiloUserId, ...membershipRemoved }] : []),
    ])
  );

  return userIds;
}
