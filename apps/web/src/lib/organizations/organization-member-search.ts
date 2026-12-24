import 'server-only';
import { and, asc, eq, ilike, isNull, ne, notLike, or, sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import { kilocode_users, organization_memberships, organizations } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { getDeliveredEmailAddress } from '@kilocode/web-shared/lib/email-address';
import {
  activeOrganizationJoinCondition,
  directOrganizationMembershipCondition,
} from '@kilocode/worker-utils/organization-membership';
import { escapeLikePattern } from '@/lib/sql-like';
import { validHttpsImageUrl } from '@/lib/user/profile-image-url';

export const ORGANIZATION_MEMBER_SEARCH_LIMIT = 10;

export const OrganizationMemberSearchQuerySchema = z.string().trim().min(2).max(100);

const EXACT_EMAIL_RE = /^[^\s@]+@[^\s@.]+(?:\.[^\s@.]+)+$/;

export const OrganizationMemberSearchEmailSchema = z
  .string()
  .trim()
  .min(3)
  .max(254)
  .transform(value => getDeliveredEmailAddress(value))
  .refine(value => EXACT_EMAIL_RE.test(value), { message: 'Invalid email address' });

/**
 * What a member search reveals about a person. Email, role, usage and
 * invitations never leave this module: the caller may be any member, or a
 * Pages deployment acting for one.
 */
export type OrganizationMemberMatch = {
  id: string;
  name: string;
  image_url: string | null;
};

export type OrganizationMemberLookup = { query: string } | { email: string } | { memberId: string };

/** Not blocked in either column, matching `isBlockedAccount`. */
const isUnblocked = and(isNull(kilocode_users.blocked_at), isNull(kilocode_users.blocked_reason));

const isActivePerson = and(eq(kilocode_users.is_bot, false), isUnblocked);

/**
 * Directory sync stores the email as the name when the directory has none, and
 * several sign-ins store an empty name. A name with an `@` (ASCII or full
 * width) is never matched or returned, so a query can never confirm an address.
 */
const hasSearchableName = and(
  ne(sql`btrim(${kilocode_users.google_user_name})`, ''),
  notLike(kilocode_users.google_user_name, '%@%'),
  notLike(kilocode_users.google_user_name, '%＠%')
);

/**
 * Case-insensitive prefix on any word of the name (start of string or after
 * space, dot, hyphen, or underscore). Emails are excluded by
 * `hasSearchableName`, so matching after `.`, `-`, or `_` only helps dotted or
 * hyphenated names/handles without exposing email addresses.
 */
function nameHasWordStartingWith(query: string): SQL | undefined {
  const prefix = escapeLikePattern(query);
  return or(
    ilike(kilocode_users.google_user_name, `${prefix}%`),
    ilike(kilocode_users.google_user_name, `% ${prefix}%`),
    ilike(kilocode_users.google_user_name, `%.${prefix}%`),
    ilike(kilocode_users.google_user_name, `%-${prefix}%`),
    ilike(kilocode_users.google_user_name, `%\\_${prefix}%`)
  );
}

/**
 * Whether `userId` may search `organizationId`: the account exists, is not
 * blocked, and holds its own membership row in a live organization.
 *
 * Deliberately stricter than `organizationMemberProcedure`: a Kilo admin, or an
 * owner of a parent organization, gets no search through elevation.
 */
export async function isDirectOrganizationMember(
  userId: string,
  organizationId: string
): Promise<boolean> {
  const [row] = await db
    .select({ id: organization_memberships.id })
    .from(organization_memberships)
    .innerJoin(kilocode_users, eq(kilocode_users.id, organization_memberships.kilo_user_id))
    .innerJoin(
      organizations,
      activeOrganizationJoinCondition(organization_memberships.organization_id)
    )
    .where(
      and(
        directOrganizationMembershipCondition({ organizationId, kiloUserId: userId }),
        isUnblocked
      )
    )
    .limit(1);
  return row !== undefined;
}

/**
 * Active direct members of `organizationId` matching `lookup`, at most
 * {@link ORGANIZATION_MEMBER_SEARCH_LIMIT}, or null when `searcherId` may not
 * search it. A `query` must already satisfy
 * {@link OrganizationMemberSearchQuerySchema}, and an `email` must already
 * satisfy {@link OrganizationMemberSearchEmailSchema} (exact case-insensitive
 * match within `organizationId`). A `memberId` lookup answers with that one
 * person or nobody, under the same filters as a search, so a person who never
 * shows up in a search can't be resolved either.
 */
export async function findOrganizationMembers(
  searcherId: string,
  organizationId: string,
  lookup: OrganizationMemberLookup
): Promise<OrganizationMemberMatch[] | null> {
  const matches =
    'query' in lookup
      ? nameHasWordStartingWith(lookup.query)
      : 'email' in lookup
        ? eq(
            sql`lower(${kilocode_users.google_user_email})`,
            getDeliveredEmailAddress(lookup.email)
          )
        : eq(kilocode_users.id, lookup.memberId);

  const [membership, rows] = await Promise.allSettled([
    isDirectOrganizationMember(searcherId, organizationId),
    db
      .select({
        id: kilocode_users.id,
        name: kilocode_users.google_user_name,
        image_url: kilocode_users.google_user_image_url,
      })
      .from(organization_memberships)
      .innerJoin(kilocode_users, eq(kilocode_users.id, organization_memberships.kilo_user_id))
      .where(
        and(
          eq(organization_memberships.organization_id, organizationId),
          isActivePerson,
          hasSearchableName,
          matches
        )
      )
      .orderBy(asc(kilocode_users.google_user_name), asc(kilocode_users.id))
      .limit(ORGANIZATION_MEMBER_SEARCH_LIMIT),
  ]);

  if (membership.status === 'rejected') throw membership.reason;
  if (!membership.value) return null;
  if (rows.status === 'rejected') throw rows.reason;

  return rows.value.map(row => ({ ...row, image_url: validHttpsImageUrl(row.image_url) }));
}
