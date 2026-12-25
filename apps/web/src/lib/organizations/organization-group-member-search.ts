import 'server-only';
import { and, asc, eq, ilike, or } from 'drizzle-orm';
import { kilocode_users, organization_memberships } from '@kilocode/db/schema';
import { readDb } from '@kilocode/web-shared/lib/drizzle';
import { escapeLikePattern } from '@/lib/sql-like';

/** Most group member options one search answer may return. */
export const ORG_GROUP_MEMBER_SEARCH_MAX_LIMIT = 50;

/** The narrow member shape the group picker renders. */
export type OrganizationGroupMemberOption = {
  id: string;
  name: string;
  email: string;
};

export type OrganizationGroupMemberSearchResult = {
  members: OrganizationGroupMemberOption[];
  hasMore: boolean;
};

type SearchOrganizationGroupMembersParams = {
  organizationId: string;
  query: string;
  limit?: number;
};

function clampLimit(limit: number | undefined): number {
  const requested = limit === undefined ? ORG_GROUP_MEMBER_SEARCH_MAX_LIMIT : Math.trunc(limit);
  return Math.min(Math.max(requested, 1), ORG_GROUP_MEMBER_SEARCH_MAX_LIMIT);
}

/**
 * Active non-bot members of an organization matching a name or email substring,
 * ordered by name and capped at {@link ORG_GROUP_MEMBER_SEARCH_MAX_LIMIT}. The
 * query's LIKE wildcards are escaped so a query matches literal text; one extra
 * row is fetched only to report whether another page exists.
 */
export async function searchOrganizationGroupMembers(
  paramsOrOrganizationId: SearchOrganizationGroupMembersParams | string,
  query?: string,
  limit?: number
): Promise<OrganizationGroupMemberSearchResult> {
  const params =
    typeof paramsOrOrganizationId === 'string'
      ? { organizationId: paramsOrOrganizationId, query: query ?? '', limit }
      : paramsOrOrganizationId;
  const boundedLimit = clampLimit(params.limit);
  const trimmedQuery = params.query.trim();
  const pattern = `%${escapeLikePattern(trimmedQuery)}%`;
  const rows = await readDb
    .select({
      id: kilocode_users.id,
      name: kilocode_users.google_user_name,
      email: kilocode_users.google_user_email,
    })
    .from(organization_memberships)
    .innerJoin(kilocode_users, eq(kilocode_users.id, organization_memberships.kilo_user_id))
    .where(
      and(
        eq(organization_memberships.organization_id, params.organizationId),
        eq(kilocode_users.is_bot, false),
        trimmedQuery.length === 0
          ? undefined
          : or(
              ilike(kilocode_users.google_user_name, pattern),
              ilike(kilocode_users.google_user_email, pattern)
            )
      )
    )
    .orderBy(asc(kilocode_users.google_user_name), asc(kilocode_users.id))
    .limit(boundedLimit + 1);

  return {
    members: rows.slice(0, boundedLimit),
    hasMore: rows.length > boundedLimit,
  };
}
