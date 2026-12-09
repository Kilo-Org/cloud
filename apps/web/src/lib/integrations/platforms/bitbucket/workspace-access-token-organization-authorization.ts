import 'server-only';

import { kilocode_users, organization_memberships, organizations } from '@kilocode/db/schema';
import { ORGANIZATION_BILLING_ROLES } from '@kilocode/app-shared/organizations';
import { buildBitbucketOrganizationCredentialLockKey } from '@kilocode/worker-utils/bitbucket-workspace-access-token';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import type { DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { lockOrganizationMembershipMutation } from '@kilocode/web-shared/lib/organizations/organizations';

export type BitbucketWorkspaceAccessTokenAuthorizedActor = {
  id: string;
  email: string | null;
  name: string | null;
};

/**
 * How the request boundary admitted the actor. `member` needs a locked owner or
 * billing membership. `staff` means the staff guard already admitted the actor
 * at the procedure boundary: the transaction re-reads the locked staff role so
 * a revoked role cannot finish the change, and claims no second proof.
 */
export type BitbucketOrganizationManagerAuthority = 'member' | 'staff';

export type BitbucketWorkspaceAccessTokenAuthorizationErrorCode =
  | 'unauthorized'
  | 'organization_not_found';

export class BitbucketWorkspaceAccessTokenOrganizationAuthorizationError extends Error {
  constructor(readonly code: BitbucketWorkspaceAccessTokenAuthorizationErrorCode) {
    super(
      code === 'organization_not_found'
        ? 'The organization was not found'
        : 'The current user cannot manage this organization integration'
    );
    this.name = 'BitbucketWorkspaceAccessTokenOrganizationAuthorizationError';
  }
}

export async function lockBitbucketWorkspaceAccessTokenOrganization(
  tx: DrizzleTransaction,
  organizationId: string
): Promise<void> {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${buildBitbucketOrganizationCredentialLockKey(organizationId)}, 0))`
  );
}

/** Limit each bind statement, including a contended advisory or row lock. */
export async function setBitbucketEnrollmentTimeouts(tx: DrizzleTransaction, remainingMs: number) {
  const timeout = `${Math.max(100, Math.min(3_000, remainingMs))}ms`;
  await tx.execute(
    sql`SELECT set_config('lock_timeout', ${timeout}, true), set_config('statement_timeout', ${timeout}, true)`
  );
}

// Organization role changes take this row before the membership advisory lock.
export async function lockBitbucketOrganizationRow(tx: DrizzleTransaction, organizationId: string) {
  const [organization] = await tx
    .select({ id: organizations.id })
    .from(organizations)
    .where(eq(organizations.id, organizationId))
    .for('update');
  return organization !== undefined;
}

export async function requireBitbucketWorkspaceAccessTokenOrganizationManager(
  tx: DrizzleTransaction,
  organizationId: string,
  actorUserId: string,
  authority: BitbucketOrganizationManagerAuthority
): Promise<BitbucketWorkspaceAccessTokenAuthorizedActor> {
  if (!(await lockBitbucketOrganizationRow(tx, organizationId))) {
    throw new BitbucketWorkspaceAccessTokenOrganizationAuthorizationError('organization_not_found');
  }

  const [actor] = await tx
    .select({
      id: kilocode_users.id,
      email: kilocode_users.google_user_email,
      name: kilocode_users.google_user_name,
      isAdmin: kilocode_users.is_admin,
    })
    .from(kilocode_users)
    .where(
      and(
        eq(kilocode_users.id, actorUserId),
        isNull(kilocode_users.blocked_at),
        isNull(kilocode_users.blocked_reason)
      )
    )
    .for('update');
  if (!actor) {
    throw new BitbucketWorkspaceAccessTokenOrganizationAuthorizationError('unauthorized');
  }

  if (authority === 'staff') {
    if (!actor.isAdmin) {
      throw new BitbucketWorkspaceAccessTokenOrganizationAuthorizationError('unauthorized');
    }
  } else {
    const [membership] = await tx
      .select({ id: organization_memberships.id })
      .from(organization_memberships)
      .where(
        and(
          eq(organization_memberships.organization_id, organizationId),
          eq(organization_memberships.kilo_user_id, actorUserId),
          inArray(organization_memberships.role, ORGANIZATION_BILLING_ROLES)
        )
      )
      .for('update');
    if (!membership) {
      throw new BitbucketWorkspaceAccessTokenOrganizationAuthorizationError('unauthorized');
    }
  }

  return { id: actor.id, email: actor.email, name: actor.name };
}

/**
 * Whether `userId` holds a manager role **directly** in the organization. The token broker
 * admits a release only through a direct `organization_memberships` row, so a role inherited
 * from a parent organization does not qualify.
 */
export async function hasDirectOrganizationManagerRole(
  tx: DrizzleTransaction,
  organizationId: string,
  userId: string
): Promise<boolean> {
  // The canonical membership-mutation lock: a concurrent demotion serializes with this read.
  await lockOrganizationMembershipMutation(tx, organizationId, userId);
  const [row] = await tx
    .select({ role: organization_memberships.role })
    .from(organization_memberships)
    .where(
      and(
        eq(organization_memberships.organization_id, organizationId),
        eq(organization_memberships.kilo_user_id, userId)
      )
    )
    .limit(1);
  return row !== undefined && ORGANIZATION_BILLING_ROLES.some(role => role === row.role);
}
