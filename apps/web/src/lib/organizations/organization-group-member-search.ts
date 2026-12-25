import 'server-only';
import { and, asc, eq, or, sql, type SQLWrapper } from 'drizzle-orm';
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
  /** Zero-based offset of the first returned row, for the next page. */
  offset?: number | null;
};

function clampLimit(limit: number | undefined): number {
  const requested = limit === undefined ? ORG_GROUP_MEMBER_SEARCH_MAX_LIMIT : Math.trunc(limit);
  return Math.min(Math.max(requested, 1), ORG_GROUP_MEMBER_SEARCH_MAX_LIMIT);
}

function clampOffset(offset: number | null | undefined): number {
  if (offset === undefined || offset === null) {
    return 0;
  }
  return Math.max(Math.trunc(offset), 0);
}

/**
 * Every combining mark NFKD can leave behind, as one string for PostgreSQL's
 * `translate()` to delete. `translate` avoids a regex character range, whose
 * meaning depends on the database collation.
 */
function combiningMarks(): string {
  const ranges: readonly (readonly [number, number])[] = [
    [0x0300, 0x036f],
    [0x1ab0, 0x1aff],
    [0x1dc0, 0x1dff],
    [0x20d0, 0x20ff],
    [0xfe20, 0xfe2f],
  ];
  let marks = '';
  for (const [start, end] of ranges) {
    for (let code = start; code <= end; code += 1) {
      marks += String.fromCodePoint(code);
    }
  }
  return marks;
}

const COMBINING_MARKS = combiningMarks();

function foldForSearch(value: string): string {
  return value
    .normalize('NFKD')
    .replaceAll(/\p{Diacritic}/gu, '')
    .toLowerCase();
}

/** The PostgreSQL fold matching `foldForSearch`: NFKD, strip marks, fold case. */
function foldedText(column: SQLWrapper) {
  return sql`lower(translate(normalize(${column}, NFKD), ${COMBINING_MARKS}, ''))`;
}

/**
 * Active non-bot members of an organization matching a name or email substring,
 * ordered by name and capped at {@link ORG_GROUP_MEMBER_SEARCH_MAX_LIMIT}.
 * Matching folds case, diacritics and compatibility forms on both sides, so
 * `nunez` finds `Núñez`; the query's LIKE wildcards are escaped so a query
 * matches literal text. One extra row is fetched only to report whether
 * another page exists, and `offset` pages through the ordered matches.
 */
export async function searchOrganizationGroupMembers(
  paramsOrOrganizationId: SearchOrganizationGroupMembersParams | string,
  query?: string,
  limit?: number
): Promise<OrganizationGroupMemberSearchResult> {
  const params =
    typeof paramsOrOrganizationId === 'string'
      ? { organizationId: paramsOrOrganizationId, query: query ?? '', limit, offset: undefined }
      : paramsOrOrganizationId;
  const boundedLimit = clampLimit(params.limit);
  const boundedOffset = clampOffset(params.offset);
  const trimmedQuery = params.query.trim();
  const foldedQuery = foldForSearch(trimmedQuery);
  const foldedPattern = `%${escapeLikePattern(foldedQuery)}%`;
  const foldedName = foldedText(kilocode_users.google_user_name);
  const foldedEmail = foldedText(kilocode_users.google_user_email);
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
          : or(sql`${foldedName} LIKE ${foldedPattern}`, sql`${foldedEmail} LIKE ${foldedPattern}`)
      )
    )
    .orderBy(asc(kilocode_users.google_user_name), asc(kilocode_users.id))
    .limit(boundedLimit + 1)
    .offset(boundedOffset);

  return {
    members: rows.slice(0, boundedLimit),
    hasMore: rows.length > boundedLimit,
  };
}
