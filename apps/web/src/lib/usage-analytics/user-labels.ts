import { and, eq, exists, inArray, or, sql } from 'drizzle-orm';
import type { TRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import { readDb } from '@kilocode/web-shared/lib/drizzle';
import {
  kilocode_users,
  organization_membership_removals,
  organization_memberships,
  organizations,
  user_auth_provider,
} from '@kilocode/db/schema';
import type { AuthProviderId } from '@kilocode/db/schema-types';
import type { OrganizationRole } from '@kilocode/app-shared/organizations';
import {
  ensureOrganizationAccess,
  getOrganizationsAccessRoles,
} from '@kilocode/web-shared/routers/organizations/utils';
import {
  activeOrganizationJoinCondition,
  organizationMembershipJoinCondition,
  parentOrganizationJoinCondition,
  parentOrganizationsTable,
} from '@kilocode/worker-utils/organization-membership';

export const MAX_USER_LABEL_LOOKUP_IDS = 1_000;

export type ResolvedOrgUser = {
  id: string;
  name: string | null;
  email: string | null;
};

export function canonicalOrganizationIds(organizationIds: readonly string[]): string[] {
  return [...new Set(organizationIds.map(id => id.toLowerCase()))];
}

/**
 * Resolves the caller's role in each requested organization. A single
 * organization goes through the per-organization check so an allowlisted
 * support grant resolves too; a batch uses the batched role map.
 */
export async function orgUserLabelAccessByOrg(
  ctx: TRPCContext,
  organizationIds: readonly string[]
): Promise<Map<string, OrganizationRole>> {
  if (organizationIds.length === 1) {
    return new Map([[organizationIds[0], await ensureOrganizationAccess(ctx, organizationIds[0])]]);
  }
  return getOrganizationsAccessRoles(ctx, [...organizationIds]);
}

/** Only owner/billing_manager of every requested org may resolve other members' labels. */
export function canSeeAllOrgMembers(
  organizationIds: readonly string[],
  accessByOrg: ReadonlyMap<string, OrganizationRole>
): boolean {
  return (
    organizationIds.length > 0 &&
    organizationIds.every(orgId => {
      const role = accessByOrg.get(orgId);
      return role === 'owner' || role === 'billing_manager';
    })
  );
}

export function allowedOrgUserLookupIds(
  canSeeAllMembers: boolean,
  callerUserId: string,
  userIds: string[] | undefined
): string[] | undefined {
  if (canSeeAllMembers) return userIds;
  if (userIds === undefined) return [callerUserId];
  return userIds.filter(id => id === callerUserId);
}

export async function lookupOrgUsers(
  organizationIds: string[],
  allowedIds: string[] | undefined,
  canSeeAllMembers: boolean
): Promise<Map<string, ResolvedOrgUser>> {
  if (allowedIds !== undefined && allowedIds.length === 0) return new Map();

  const visibility = orgUserLabelVisibility(organizationIds);
  const columns = {
    id: kilocode_users.id,
    name: kilocode_users.google_user_name,
    email: kilocode_users.google_user_email,
  };
  let rows: ResolvedOrgUser[];
  if (allowedIds === undefined) {
    const visibleMembers = orgUserLabelVisibleMemberIds(organizationIds).as('visible_org_members');
    rows = await readDb
      .select(columns)
      .from(visibleMembers)
      .innerJoin(kilocode_users, eq(kilocode_users.id, visibleMembers.id))
      .limit(MAX_USER_LABEL_LOOKUP_IDS);
  } else {
    rows = await readDb
      .select(columns)
      .from(kilocode_users)
      .where(and(inArray(kilocode_users.id, allowedIds), visibility))
      .limit(MAX_USER_LABEL_LOOKUP_IDS);
  }

  const usersById = new Map<string, ResolvedOrgUser>(
    rows.map(row => [
      row.id,
      {
        id: row.id,
        name: row.name,
        email: row.email,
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
      const legacyRows = await readDb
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

  return usersById;
}

export function formatResolvedOrgUserLabel(
  user: ResolvedOrgUser,
  fallback: string,
  preferNameOverEmail: boolean
): string {
  const primary = preferNameOverEmail ? user.name : user.email;
  const secondary = preferNameOverEmail ? user.email : user.name;
  return primary || secondary || fallback;
}

/**
 * Resolves display labels for a user-dimension breakdown using the same
 * visibility boundary as `resolveOrgUsers`: callers who are not
 * owner/billing_manager of every requested organization only resolve their own
 * id, and never legacy `oauth/*` aliases.
 */
export async function resolveBreakdownUserLabels(
  ctx: TRPCContext,
  rawOrganizationIds: readonly string[],
  userIds: readonly string[],
  preferNameOverEmail: boolean,
  resolvedAccessByOrg?: ReadonlyMap<string, OrganizationRole>
): Promise<Map<string, string>> {
  if (userIds.length === 0 || rawOrganizationIds.length === 0) return new Map();

  const organizationIds = canonicalOrganizationIds(rawOrganizationIds);
  const accessByOrg = resolvedAccessByOrg ?? (await orgUserLabelAccessByOrg(ctx, organizationIds));
  const canSeeAllMembers = canSeeAllOrgMembers(organizationIds, accessByOrg);
  const allowedIds = allowedOrgUserLookupIds(canSeeAllMembers, ctx.user.id, [...userIds]);
  const usersById = await lookupOrgUsers(organizationIds, allowedIds, canSeeAllMembers);

  const labels = new Map<string, string>();
  for (const [id, user] of usersById) {
    labels.set(id, formatResolvedOrgUserLabel(user, id, preferNameOverEmail));
  }
  return labels;
}

// Member ids visible for user labels, driven from the membership side so the
// unfiltered preload joins by those ids instead of scanning `kilocode_users`
// with a correlated visibility predicate per row.
function orgUserLabelVisibleMemberIds(organizationIds: string[]) {
  const currentMembers = readDb
    .select({ id: organization_memberships.kilo_user_id })
    .from(organization_memberships)
    .where(inArray(organization_memberships.organization_id, organizationIds));

  const formerChildMembers = readDb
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

function orgUserLabelVisibility(organizationIds: string[]) {
  const currentMembership = readDb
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
  const formerChildMembership = readDb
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

function parseLegacyOAuthUserId(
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
