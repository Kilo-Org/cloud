import 'server-only';

import { and, eq, inArray, sql } from 'drizzle-orm';
import {
  OPEN_SUPPORT_ACCESS_GRANT_STATUSES,
  support_access_grant_events,
  support_access_grants,
  type SupportAccessGrantKind,
} from '@kilocode/db/schema';
import type { DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import type { SupportActionClass } from '@kilocode/web-shared/lib/admin/support-access';

export type RevokedSupportGrant = {
  id: string;
  organizationId: string;
  actionClass: SupportActionClass;
};

/**
 * Revokes every open grant held by `actorKiloUserId` in the caller's
 * transaction, or only those of `grantKind` when it is given, so a permission
 * removal and the grant revocation commit together. Events are written in the
 * same transaction as the status change.
 */
export async function revokeOpenSupportGrants(
  tx: DrizzleTransaction,
  params: {
    actorKiloUserId: string;
    reason: string;
    performedByKiloUserId?: string | null;
    grantKind?: SupportAccessGrantKind;
  }
): Promise<RevokedSupportGrant[]> {
  const revoked = await revokeOpenSupportGrantsForActors(tx, {
    actorKiloUserIds: [params.actorKiloUserId],
    reason: params.reason,
    performedByKiloUserId: params.performedByKiloUserId,
    grantKind: params.grantKind,
  });
  return revoked;
}

/**
 * Batch form of `revokeOpenSupportGrants`: revokes every open grant held by
 * any actor in `actorKiloUserIds` in the caller's transaction. Used by account
 * blocking so every blocked account's open grants close atomically with the
 * block update.
 */
export async function revokeOpenSupportGrantsForActors(
  tx: DrizzleTransaction,
  params: {
    actorKiloUserIds: string[];
    reason: string;
    performedByKiloUserId?: string | null;
    grantKind?: SupportAccessGrantKind;
  }
): Promise<RevokedSupportGrant[]> {
  if (params.actorKiloUserIds.length === 0) return [];
  const revoked = await tx
    .update(support_access_grants)
    .set({
      status: 'revoked',
      revoked_at: sql`now()`,
      revoked_by_kilo_user_id: params.performedByKiloUserId ?? null,
      revoke_reason: params.reason,
      request_expires_at: null,
    })
    .where(
      and(
        inArray(support_access_grants.actor_kilo_user_id, params.actorKiloUserIds),
        inArray(support_access_grants.status, [...OPEN_SUPPORT_ACCESS_GRANT_STATUSES]),
        params.grantKind === undefined
          ? undefined
          : eq(support_access_grants.grant_kind, params.grantKind)
      )
    )
    .returning({
      id: support_access_grants.id,
      organizationId: support_access_grants.organization_id,
      actionClass: support_access_grants.action_class,
    });

  if (revoked.length > 0) {
    await tx.insert(support_access_grant_events).values(
      revoked.map(grant => ({
        grant_id: grant.id,
        event_type: 'revoked' as const,
        performed_by_kilo_user_id: params.performedByKiloUserId ?? null,
        organization_id: grant.organizationId,
        action_class: grant.actionClass,
        metadata: { cause: params.reason },
      }))
    );
  }

  return revoked;
}
