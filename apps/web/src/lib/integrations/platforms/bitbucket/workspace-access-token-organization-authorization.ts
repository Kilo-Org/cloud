import 'server-only';

import { kilocode_users, organization_memberships, organizations } from '@kilocode/db/schema';
import { BITBUCKET_INTEGRATION_MANAGEMENT_DENIED_MESSAGE } from '@kilocode/app-shared/integrations-errors';
import {
  ORGANIZATION_BILLING_ROLES,
  type OrganizationRole,
} from '@kilocode/app-shared/organizations';
import { buildBitbucketOrganizationCredentialLockKey } from '@kilocode/worker-utils/bitbucket-workspace-access-token';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import type { DrizzleConnection, DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { loadEffectiveMembershipRows } from '@kilocode/web-shared/lib/organizations/effective-membership';
import { tryLockOrganizationMembershipMutation } from '@kilocode/web-shared/lib/organizations/organizations';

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
  | 'organization_not_found'
  | 'credential_conflict';

export class BitbucketWorkspaceAccessTokenOrganizationAuthorizationError extends Error {
  constructor(readonly code: BitbucketWorkspaceAccessTokenAuthorizationErrorCode) {
    super(
      code === 'organization_not_found'
        ? 'The organization was not found'
        : code === 'credential_conflict'
          ? 'The organization membership is changing. Try again.'
          : BITBUCKET_INTEGRATION_MANAGEMENT_DENIED_MESSAGE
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

function liveBitbucketActor(userId: string) {
  return and(
    eq(kilocode_users.id, userId),
    isNull(kilocode_users.blocked_at),
    isNull(kilocode_users.blocked_reason)
  );
}

// SCIM takes FOR UPDATE on these users before locking any organization. Match the FK's
// weaker lock on enrollment, before taking an organization or membership lock.
export async function lockBitbucketEnrollmentUser(tx: DrizzleTransaction, userId: string) {
  const [actor] = await tx
    .select({ id: kilocode_users.id })
    .from(kilocode_users)
    .where(liveBitbucketActor(userId))
    .for('key share');
  return actor !== undefined;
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
    .where(and(eq(organizations.id, organizationId), isNull(organizations.deleted_at)))
    .for('update');
  return organization !== undefined;
}

/** The single predicate for roles that make a direct organization membership a manager row. */
export function isDirectOrganizationManagerRole(role: OrganizationRole): boolean {
  return ORGANIZATION_BILLING_ROLES.some(allowed => allowed === role);
}

/**
 * The organizations where `userId` holds a manager role **directly**. Read-only and lock-free:
 * callers that need mutation ordering take their own locks before checking membership.
 */
export async function loadDirectManagerOrganizationIds(
  connection: DrizzleConnection,
  userId: string
): Promise<string[]> {
  const rows = await connection
    .select({
      organizationId: organization_memberships.organization_id,
      role: organization_memberships.role,
    })
    .from(organization_memberships)
    .where(eq(organization_memberships.kilo_user_id, userId));
  const organizationIds = rows
    .filter(row => isDirectOrganizationManagerRole(row.role))
    .map(row => row.organizationId);
  return [...new Set(organizationIds)];
}

export async function requireBitbucketWorkspaceAccessTokenOrganizationManager(
  tx: DrizzleTransaction,
  organizationId: string,
  actorUserId: string,
  authority: BitbucketOrganizationManagerAuthority
): Promise<BitbucketWorkspaceAccessTokenAuthorizedActor> {
  const [actor] = await tx
    .select({
      id: kilocode_users.id,
      email: kilocode_users.google_user_email,
      name: kilocode_users.google_user_name,
      isAdmin: kilocode_users.is_admin,
    })
    .from(kilocode_users)
    .where(liveBitbucketActor(actorUserId))
    .for('update');
  if (!actor) {
    throw new BitbucketWorkspaceAccessTokenOrganizationAuthorizationError('unauthorized');
  }
  if (!(await lockBitbucketOrganizationRow(tx, organizationId))) {
    throw new BitbucketWorkspaceAccessTokenOrganizationAuthorizationError('organization_not_found');
  }

  if (authority === 'staff') {
    if (!actor.isAdmin) {
      throw new BitbucketWorkspaceAccessTokenOrganizationAuthorizationError('unauthorized');
    }
  } else {
    if (!(await tryLockOrganizationMembershipMutation(tx, organizationId, actorUserId))) {
      throw new BitbucketWorkspaceAccessTokenOrganizationAuthorizationError('credential_conflict');
    }
    const [membership] = await tx
      .select({ id: organization_memberships.id, role: organization_memberships.role })
      .from(organization_memberships)
      .where(
        and(
          eq(organization_memberships.organization_id, organizationId),
          eq(organization_memberships.kilo_user_id, actorUserId)
        )
      )
      .for('update');
    if (!membership || !isDirectOrganizationManagerRole(membership.role)) {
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
  if (!(await lockBitbucketEnrollmentUser(tx, userId))) return false;
  if (!(await lockBitbucketOrganizationRow(tx, organizationId))) return false;
  if (!(await tryLockOrganizationMembershipMutation(tx, organizationId, userId))) return false;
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
  return row !== undefined && isDirectOrganizationManagerRole(row.role);
}

export async function hasEffectiveBitbucketCodeReviewManagerRole(
  tx: DrizzleTransaction,
  organizationId: string,
  userId: string
): Promise<'authorized' | 'denied' | 'contended'> {
  if (!(await lockBitbucketEnrollmentUser(tx, userId))) return 'denied';
  const id = organizationId.toLowerCase();
  const fields = {
    id: organizations.id,
    parent: organizations.parent_organization_id,
    deletedAt: organizations.deleted_at,
  };
  const [before] = await tx.select(fields).from(organizations).where(eq(organizations.id, id));
  if (!before || before.deletedAt !== null) return 'denied';

  // Role changes and SCIM lock the same organization rows and membership keys in ID order.
  const ids = before.parent === null ? [id] : [id, before.parent].sort();
  const locked = await tx
    .select(fields)
    .from(organizations)
    .where(inArray(organizations.id, ids))
    .orderBy(organizations.id)
    .for('update');
  const child = locked.find(row => row.id === id);
  if (!child || child.deletedAt !== null || child.parent !== before.parent) return 'denied';
  for (const memberOrg of ids) {
    if (!(await tryLockOrganizationMembershipMutation(tx, memberOrg, userId))) return 'contended';
  }
  // The shared membership query excludes deleted parents and applies the route's inheritance rules.
  const rows = await loadEffectiveMembershipRows(userId, id, tx);
  return rows.some(row => isDirectOrganizationManagerRole(row.role)) ? 'authorized' : 'denied';
}
