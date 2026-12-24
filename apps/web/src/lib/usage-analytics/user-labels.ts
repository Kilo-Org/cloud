import { and, eq, exists, inArray, or, sql } from 'drizzle-orm';
import { readDb, type DrizzleConnection } from '@kilocode/web-shared/lib/drizzle';
import {
  kilocode_users,
  organization_membership_removals,
  organization_memberships,
  organizations,
  user_auth_provider,
} from '@kilocode/db/schema';
import type { AuthProviderId } from '@kilocode/db/schema-types';
import {
  activeOrganizationJoinCondition,
  organizationMembershipJoinCondition,
  parentOrganizationJoinCondition,
  parentOrganizationsTable,
} from '@kilocode/worker-utils/organization-membership';
import { timedUsageQuery } from '@/lib/usage-query';

export const MAX_USER_LABEL_LOOKUP_IDS = 1_000;

export type OrgUserLabel = {
  id: string;
  name: string | null;
  email: string | null;
};

// Member ids visible for user labels, driven from the membership side so the
// unfiltered preload joins by those ids instead of scanning `kilocode_users`
// with a correlated visibility predicate per row.
export function orgUserLabelVisibleMemberIds(
  organizationIds: string[],
  db: DrizzleConnection = readDb
) {
  const currentMembers = db
    .select({ id: organization_memberships.kilo_user_id })
    .from(organization_memberships)
    .where(inArray(organization_memberships.organization_id, organizationIds));

  const formerChildMembers = db
    .select({ id: organization_membership_removals.kilo_user_id })
    .from(organization_membership_removals)
    .innerJoin(
      organizations,
      activeOrganizationJoinCondition(organization_membership_removals.organization_id)
    )
    .innerJoin(parentOrganizationsTable, parentOrganizationJoinCondition())
    .innerJoin(
      organization_memberships,
      organizationMembershipJoinCondition({
        organizationIdColumn: parentOrganizationsTable.id,
        kiloUserId: organization_membership_removals.kilo_user_id,
      })
    )
    .where(inArray(organization_membership_removals.organization_id, organizationIds));

  return currentMembers.union(formerChildMembers);
}

export function orgUserLabelVisibility(organizationIds: string[], db: DrizzleConnection = readDb) {
  const currentMembership = db
    .select({ one: sql`1` })
    .from(organization_memberships)
    .where(
      and(
        eq(organization_memberships.kilo_user_id, kilocode_users.id),
        inArray(organization_memberships.organization_id, organizationIds)
      )
    );

  // The removal and the parent membership must belong to the same child-parent pair.
  // A parent membership alone must not expose someone who never belonged to the child.
  const formerChildMembership = db
    .select({ one: sql`1` })
    .from(organization_membership_removals)
    .innerJoin(
      organizations,
      activeOrganizationJoinCondition(organization_membership_removals.organization_id)
    )
    .innerJoin(parentOrganizationsTable, parentOrganizationJoinCondition())
    .innerJoin(
      organization_memberships,
      organizationMembershipJoinCondition({
        organizationIdColumn: parentOrganizationsTable.id,
        kiloUserId: organization_membership_removals.kilo_user_id,
      })
    )
    .where(
      and(
        eq(organization_membership_removals.kilo_user_id, kilocode_users.id),
        inArray(organization_membership_removals.organization_id, organizationIds)
      )
    );

  return or(exists(currentMembership), exists(formerChildMembership));
}

export function parseLegacyOAuthUserId(
  userId: string
): { provider: AuthProviderId; providerAccountId: string } | null {
  if (!userId.startsWith('oauth/')) return null;
  const separatorIndex = userId.indexOf(':');
  if (separatorIndex <= 'oauth/'.length) return null;

  const provider = userId.slice('oauth/'.length, separatorIndex);
  const providerAccountId = userId.slice(separatorIndex + 1);
  if (providerAccountId === '') return null;

  switch (provider) {
    case 'apple':
    case 'email':
    case 'google':
    case 'github':
    case 'gitlab':
    case 'linkedin':
    case 'discord':
    case 'fake-login':
    case 'workos':
      return { provider, providerAccountId };
    default:
      return null;
  }
}

function legacyOAuthProviderKey(provider: AuthProviderId, providerAccountId: string): string {
  return `${provider}:${providerAccountId}`;
}

/**
 * Resolves display labels for user ids visible to the caller's organization
 * scope. `userIds` undefined asks for a bounded preload of every visible
 * member; otherwise only the requested ids are looked up. Callers without
 * owner/billing_manager access to every organization can resolve only their
 * own canonical id and never legacy OAuth aliases.
 */
export async function resolveVisibleOrgUsers(options: {
  organizationIds: string[];
  userIds?: string[];
  selfUserId: string;
  canSeeAllMembers: boolean;
  db?: DrizzleConnection;
}): Promise<OrgUserLabel[]> {
  const { organizationIds, userIds, selfUserId, canSeeAllMembers, db = readDb } = options;
  const visibility = orgUserLabelVisibility(organizationIds, db);

  // Omitting `userIds` asks for an initial bounded preload of every visible
  // member. Non-admin callers still only learn about themselves.
  const allowedIds: string[] | undefined = canSeeAllMembers
    ? userIds
    : userIds === undefined
      ? [selfUserId]
      : userIds.filter(id => id === selfUserId);

  if (allowedIds !== undefined && allowedIds.length === 0) return [];

  const columns = {
    id: kilocode_users.id,
    name: kilocode_users.google_user_name,
    email: kilocode_users.google_user_email,
  };
  let rows: { id: string; name: string | null; email: string | null }[];
  if (allowedIds === undefined) {
    const visibleMembers = orgUserLabelVisibleMemberIds(organizationIds, db).as(
      'visible_org_members'
    );
    rows = await db
      .select(columns)
      .from(visibleMembers)
      .innerJoin(kilocode_users, eq(kilocode_users.id, visibleMembers.id))
      .limit(MAX_USER_LABEL_LOOKUP_IDS);
  } else {
    rows = await db
      .select(columns)
      .from(kilocode_users)
      .where(and(inArray(kilocode_users.id, allowedIds), visibility))
      .limit(MAX_USER_LABEL_LOOKUP_IDS);
  }

  const usersById = new Map(
    rows.map(r => [
      r.id,
      {
        id: r.id,
        name: r.name,
        email: r.email,
      },
    ])
  );

  // An alias can map to a different account. Self-only lookups must use the canonical ID.
  const legacyLookups = (allowedIds ?? [])
    .filter(id => canSeeAllMembers && !usersById.has(id))
    .map(id => ({ id, parsed: parseLegacyOAuthUserId(id) }))
    .filter((lookup): lookup is { id: string; parsed: NonNullable<typeof lookup.parsed> } =>
      Boolean(lookup.parsed)
    );

  if (legacyLookups.length > 0) {
    const legacyIdsByProviderKey = new Map(
      legacyLookups.map(lookup => [
        legacyOAuthProviderKey(lookup.parsed.provider, lookup.parsed.providerAccountId),
        lookup.id,
      ])
    );
    const legacyConditions = legacyLookups.map(lookup =>
      and(
        eq(user_auth_provider.provider, lookup.parsed.provider),
        eq(user_auth_provider.provider_account_id, lookup.parsed.providerAccountId)
      )
    );
    const legacyWhere = or(...legacyConditions);

    if (legacyWhere) {
      const legacyRows = await db
        .select({
          provider: user_auth_provider.provider,
          providerAccountId: user_auth_provider.provider_account_id,
          name: kilocode_users.google_user_name,
          email: kilocode_users.google_user_email,
        })
        .from(user_auth_provider)
        .innerJoin(kilocode_users, eq(user_auth_provider.kilo_user_id, kilocode_users.id))
        .where(and(legacyWhere, visibility));

      for (const row of legacyRows) {
        const id = legacyIdsByProviderKey.get(
          legacyOAuthProviderKey(row.provider, row.providerAccountId)
        );
        if (!id) continue;
        usersById.set(id, {
          id,
          name: row.name,
          email: row.email,
        });
      }
    }
  }

  if (allowedIds === undefined) {
    return Array.from(usersById.values());
  }
  return allowedIds.flatMap(id => {
    const user = usersById.get(id);
    return user ? [user] : [];
  });
}

export function formatUserBreakdownLabel(
  key: string,
  user: OrgUserLabel | undefined,
  salesDemo: boolean
): string {
  if (!user) return key;
  if (salesDemo) return user.name || user.email || key;
  return user.email || user.name || key;
}

function failureReason(error: unknown): string {
  if (error !== null && typeof error === 'object') {
    if ('code' in error && typeof error.code === 'string') return error.code;
    if (error instanceof Error) return error.name;
  }
  return 'unknown';
}

/**
 * Resolves display labels for user breakdown keys in an authorized organization
 * scope. Empty keys and personal scopes return without touching the database.
 * A failed lookup is logged with a sanitized reason and returns an empty map so
 * the breakdown still renders its raw keys.
 */
export async function resolveUserBreakdownLabels(options: {
  keys: string[];
  organizationIds: string[] | null;
  selfUserId: string;
  canSeeAllMembers: boolean;
  salesDemo: boolean;
  route: string;
  period?: string;
}): Promise<Map<string, string>> {
  const { keys, organizationIds, selfUserId, canSeeAllMembers, salesDemo, route, period } = options;
  if (!organizationIds || organizationIds.length === 0) return new Map();

  const uniqueKeys = [...new Set(keys.filter(key => key !== ''))];
  if (uniqueKeys.length === 0) return new Map();

  const organizationIdsLower = [...new Set(organizationIds.map(id => id.toLowerCase()))];
  try {
    const users = await timedUsageQuery(
      {
        db: readDb,
        route,
        queryLabel: 'breakdown_user_labels',
        scope: 'org',
        period: period ?? null,
        omitErrorMessage: true,
        snapshot: true,
      },
      tx =>
        resolveVisibleOrgUsers({
          db: tx,
          organizationIds: organizationIdsLower,
          userIds: uniqueKeys,
          selfUserId,
          canSeeAllMembers,
        })
    );
    const usersById = new Map(users.map(user => [user.id, user]));

    return new Map(
      uniqueKeys.map(key => [key, formatUserBreakdownLabel(key, usersById.get(key), salesDemo)])
    );
  } catch (error) {
    console.error(
      JSON.stringify({ type: 'user_labels_omitted', route, reason: failureReason(error) })
    );
    return new Map();
  }
}
