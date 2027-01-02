import { agent_environment_profiles } from '@kilocode/db/schema';
import { count, eq, and, isNull, or, sql, type SQL } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import { TRPCError } from '@trpc/server';
import { MAX_OWNER_PROFILES } from './contracts/profiles';
import type { ProfileDatabase, ProfileOwner, ProfileTransaction } from './types';

type OwnerScopedTable = {
  owned_by_user_id: AnyPgColumn;
  owned_by_organization_id: AnyPgColumn;
};

/**
 * Build the owner-scoped predicate shared by every owner-scoped table: the
 * active owner column matches and the opposite owner column is null.
 */
export function buildOwnerCondition(table: OwnerScopedTable, owner: ProfileOwner): SQL {
  if (owner.type === 'user') {
    return and(eq(table.owned_by_user_id, owner.id), isNull(table.owned_by_organization_id)) as SQL;
  }
  return and(eq(table.owned_by_organization_id, owner.id), isNull(table.owned_by_user_id)) as SQL;
}

/**
 * Build the owner columns for an owner-scoped insert, setting the active owner
 * column and explicitly nulling the opposite one.
 */
export function buildOwnerColumns(owner: ProfileOwner) {
  return owner.type === 'user'
    ? { owned_by_user_id: owner.id, owned_by_organization_id: null }
    : { owned_by_organization_id: owner.id, owned_by_user_id: null };
}

/**
 * Build ownership condition for profile queries.
 */
export function buildOwnershipCondition(owner: ProfileOwner) {
  return buildOwnerCondition(agent_environment_profiles, owner);
}

/**
 * Build the ownership predicate for a viewer who may also access their own
 * personal profile in an organization context. An empty personal user id is
 * treated as absent so it never becomes an invalid UUID predicate.
 */
export function buildViewerOwnershipCondition(owner: ProfileOwner, personalUserId?: string): SQL {
  if (owner.type !== 'organization' || !personalUserId) {
    return buildOwnershipCondition(owner);
  }
  const ownerCondition = buildOwnershipCondition(owner);
  return (
    or(ownerCondition, buildOwnershipCondition({ type: 'user', id: personalUserId })) ??
    ownerCondition
  );
}

/**
 * Test whether an owner-scoped row belongs exclusively to the given owner.
 */
export function rowBelongsToOwner(
  row: { owned_by_organization_id: string | null; owned_by_user_id: string | null },
  owner: ProfileOwner
): boolean {
  return owner.type === 'organization'
    ? row.owned_by_organization_id === owner.id && row.owned_by_user_id === null
    : row.owned_by_user_id === owner.id && row.owned_by_organization_id === null;
}

export type EffectiveDefaultLookupOptions = {
  owner: ProfileOwner;
  personalUserId?: string;
  /** Defaults to true; organization-scoped credentials set false. */
  includePersonalDefault?: boolean;
};

export type EffectiveDefaultLookup = {
  condition: SQL;
  orderBy: SQL | null;
};

/**
 * Single precedence rule for effective-default profile lookup.
 *
 * A personal default only participates when the owner is an organization, a
 * personal user id is supplied, and personal defaults are not excluded. When
 * it participates it is ordered ahead of the organization default; otherwise
 * only the owner's own default is selected.
 */
export function buildEffectiveDefaultLookup(
  options: EffectiveDefaultLookupOptions
): EffectiveDefaultLookup {
  const { owner } = options;
  const personalUserId =
    owner.type === 'organization' &&
    options.personalUserId &&
    options.includePersonalDefault !== false
      ? options.personalUserId
      : undefined;

  if (personalUserId === undefined) {
    return {
      condition: and(
        eq(agent_environment_profiles.is_default, true),
        buildOwnershipCondition(owner)
      ) as SQL,
      orderBy: null,
    };
  }

  return {
    condition: and(
      eq(agent_environment_profiles.is_default, true),
      or(
        buildOwnershipCondition({ type: 'user', id: personalUserId }),
        buildOwnershipCondition(owner)
      )
    ) as SQL,
    orderBy: sql`case when ${agent_environment_profiles.owned_by_user_id} = ${personalUserId} then 0 else 1 end`,
  };
}

/**
 * Build the filter for a profile child-table read.
 *
 * Without an owner this only matches the profile id, preserving callers that
 * authorize separately. With an owner it also requires an ownership-matching
 * profile row in the same statement, so a concurrently issued collection read
 * never returns another owner's rows.
 */
export function buildProfileCollectionCondition(
  profileIdColumn: AnyPgColumn,
  profileId: string,
  owner?: ProfileOwner
) {
  const matchesProfile = eq(profileIdColumn, profileId);
  if (!owner) return matchesProfile;
  return and(
    matchesProfile,
    sql`EXISTS (SELECT 1 FROM ${agent_environment_profiles} WHERE ${agent_environment_profiles.id} = ${profileId} AND ${buildOwnershipCondition(owner)})`
  );
}

/**
 * Test whether a profile exists and is owned by the specified owner, selecting only its id.
 */
export async function profileExistsForOwner(
  db: ProfileDatabase,
  profileId: string,
  owner: ProfileOwner
): Promise<boolean> {
  const [profile] = await db
    .select({ id: agent_environment_profiles.id })
    .from(agent_environment_profiles)
    .where(and(eq(agent_environment_profiles.id, profileId), buildOwnershipCondition(owner)))
    .limit(1);

  return profile !== undefined;
}

/**
 * Verify that a profile exists and is owned by the specified owner.
 * @throws TRPCError with NOT_FOUND if profile doesn't exist or isn't owned by the owner
 */
export async function verifyProfileOwnership(
  db: ProfileDatabase,
  profileId: string,
  owner: ProfileOwner
) {
  const [profile] = await db
    .select()
    .from(agent_environment_profiles)
    .where(and(eq(agent_environment_profiles.id, profileId), buildOwnershipCondition(owner)))
    .limit(1);

  if (!profile) {
    throw new TRPCError({
      code: 'NOT_FOUND',
      message: 'Profile not found',
    });
  }

  return profile;
}

/**
 * Take a transaction-scoped advisory lock keyed on the owner and scope.
 * Organization IDs are normalized to lowercase; user IDs keep their spelling.
 */
export async function lockOwnerScope(
  db: ProfileTransaction,
  scope: string,
  owner: ProfileOwner
): Promise<void> {
  const ownerId = owner.type === 'organization' ? owner.id.toLowerCase() : owner.id;
  const key = `${scope}:${owner.type}:${ownerId}`;
  await db.execute(
    sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${key}, 0))`
  );
}

/**
 * Serialize owner-scoped profile writes that need the whole owner ordered:
 * profile creation (including the owner profile limit check) and default-profile
 * selection. A transaction-scoped advisory lock keyed on the owner, so the count
 * and insert of every create, and every clear-then-set default flip, for that
 * owner are ordered units. The key names the owner instead of locking its row,
 * because a row lock on the user or organization row would queue behind
 * unrelated credit and membership writes.
 *
 * Takes a transaction, so the lock and the write it guards are one unit.
 */
export async function lockProfileCreation(
  db: ProfileTransaction,
  owner: ProfileOwner
): Promise<void> {
  await lockOwnerScope(db, 'agent-environment-profile-creation', owner);
}

/**
 * Reject a create that would take an owner past {@link MAX_OWNER_PROFILES}.
 * Callers hold the owner's creation lock in the same transaction, so the count
 * cannot move before the insert it guards and sees the insert's snapshot.
 */
export async function assertOwnerProfileLimit(
  db: ProfileTransaction,
  owner: ProfileOwner
): Promise<void> {
  const [row] = await db
    .select({ n: count() })
    .from(agent_environment_profiles)
    .where(buildOwnershipCondition(owner));

  if (Number(row.n) >= MAX_OWNER_PROFILES) {
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: `Profiles are limited to ${MAX_OWNER_PROFILES} per user or organization`,
    });
  }
}

/**
 * Like {@link verifyProfileOwnership} but takes a row lock so a concurrent
 * delete, bind, or settings write serializes on the profile row.
 * Requires an open transaction: outside one Postgres releases the FOR UPDATE
 * lock at the end of this statement.
 */
export async function lockProfileOwnership(
  db: ProfileDatabase,
  profileId: string,
  owner: ProfileOwner
) {
  const [profile] = await db
    .select()
    .from(agent_environment_profiles)
    .where(and(eq(agent_environment_profiles.id, profileId), buildOwnershipCondition(owner)))
    .limit(1)
    .for('update');

  if (!profile) {
    throw new TRPCError({
      code: 'NOT_FOUND',
      message: 'Profile not found',
    });
  }

  return profile;
}
