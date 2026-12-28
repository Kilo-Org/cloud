import 'server-only';
import { and, asc, eq, or, sql, type SQLWrapper } from 'drizzle-orm';
import { kilocode_users, organization_memberships } from '@kilocode/db/schema';
import { readDb } from '@kilocode/web-shared/lib/drizzle';
import { escapeLikePattern } from '@/lib/sql-like';
import { COMBINING_MARKS } from './organization-group-member-search-combining-marks';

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

const DIACRITIC_MARKS = new Set(Array.from(COMBINING_MARKS));

function stripDiacritics(value: string): string {
  let stripped = '';
  for (const character of value) {
    if (!DIACRITIC_MARKS.has(character)) {
      stripped += character;
    }
  }
  return stripped;
}

/**
 * JavaScript lowercases a word-final Greek sigma to `ς` while PostgreSQL's
 * `lower()` always maps it to `σ`, so both sides map `ς` to `σ` after folding
 * case. Without this, `ΓΙΩΡΓΟΣ` and `γιωργος` would fold differently.
 */
export function foldForSearch(value: string): string {
  return stripDiacritics(value.normalize('NFKD')).toLowerCase().replaceAll('ς', 'σ');
}

/** The PostgreSQL fold matching `foldForSearch`: NFKD, strip marks, fold case and sigma. */
function foldedText(column: SQLWrapper) {
  const withoutMarks = sql`translate(normalize(${column}, NFKD), ${COMBINING_MARKS}, '')`;
  return sql`translate(lower(${withoutMarks}), 'ς', 'σ')`;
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
