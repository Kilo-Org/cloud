import 'server-only';
import { and, eq, isNull, sql } from 'drizzle-orm';
import {
  kilocode_users,
  organization_sso_domains,
  organizations,
  type User,
} from '@kilocode/db/schema';
import { normalizeSsoDomain } from '@kilocode/app-shared/organizations/sso-domain';
import type { SsoPolicyMisconfigurationReason } from '@kilocode/app-shared/organizations/sso-policy';
import { UTS_SSO_APP_POLICY_MISCONFIGURED_REASONS } from '@kilocode/uts-contracts';
import { isGmailDomain } from '@kilocode/web-shared/lib/auth/constants';
import {
  ASCII_SSO_DOMAIN,
  domainAuthorityFromClaims,
  type SsoAuthorityRow,
  type SsoDomainAuthority,
} from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import { getLowerDomainFromEmail } from '@kilocode/web-shared/lib/email-address';
import { db, type DrizzleConnection } from '@kilocode/web-shared/lib/drizzle';

/**
 * The wire's app-policy SSO reasons must stay exactly the app policy's own reason union: the
 * contracts package cannot import the app package, so this compile-time equality guards the
 * parity the wire schema repeats.
 */
type SsoReasonParity<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
export const utsSsoAppPolicyReasonsMatchApp = true as const satisfies SsoReasonParity<
  (typeof UTS_SSO_APP_POLICY_MISCONFIGURED_REASONS)[number],
  SsoPolicyMisconfigurationReason
>;

/** The one-row claim projection every fast-path SSO read aggregates, matched by `matchedDomain`. */
export const ssoClaimsJsonAgg = sql`jsonb_agg(jsonb_build_object(
        'id', ${organizations.id},
        'domain', ${organization_sso_domains.domain},
        'matchedDomain', lower(${organization_sso_domains.domain}),
        'parentOrganizationId', ${organizations.parent_organization_id},
        'workosOrganizationId', ${organizations.external_org_id}
      ))`;

/**
 * The domain authority the live claim rows decide, exactly as the single-domain resolver
 * decides the same rows. Undefined when the decision needs no authority (gmail, no domain)
 * or the SQL `lower()` match could differ from JS normalization (surrounding whitespace or
 * non-ASCII case mapping), so the caller falls back to the live resolver instead of trusting
 * this read.
 */
export function ssoAuthorityForUser(
  user: User | null,
  claims: readonly SsoAuthorityRow[] | null,
  sqlDomain: string | null
): SsoDomainAuthority | undefined {
  if (user === null) return undefined;
  const domain = getLowerDomainFromEmail(user.google_user_email);
  if (domain === null || isGmailDomain(domain)) return undefined;
  const normalized = normalizeSsoDomain(domain);
  if (normalized === null)
    return {
      status: 'misconfigured',
      domain: domain.trim().toLowerCase(),
      reason: 'invalid_domain',
    };
  // Verify PostgreSQL's own `lower(substring(...))` matched the exact JS-normalized ASCII
  // domain (catches Unicode characters such as U+212A Kelvin `K` that JS lowercases to ASCII
  // `k` while PostgreSQL C collation leaves unchanged).
  if (domain.trim() !== domain || !ASCII_SSO_DOMAIN.test(domain) || sqlDomain !== normalized)
    return undefined;
  return domainAuthorityFromClaims(
    normalized,
    (claims ?? []).filter(claim => claim.matchedDomain === normalized)
  );
}

export const userEmailDomain = sql<
  string | null
>`lower(substring(${kilocode_users.google_user_email} from '[^@]*$'))`;

/**
 * The join condition that keeps the SSO-claims lateral off rows that can never carry SSO
 * authority: no email at all, or a `gmail.com` domain (exempt from SSO by policy). With the
 * condition false the lateral subquery produces no row and its `jsonb_agg` scan never runs.
 */
export const ssoClaimsJoinCondition = sql`${kilocode_users.google_user_email} is not null and ${userEmailDomain} <> 'gmail.com'`;

/**
 * One aggregated row of live SSO claims per outer row (jsonb_agg over no GROUP BY always
 * yields one row), so the lateral join never multiplies the rows a caller counts. The claims
 * are matched on the joined user's email domain, and the same gmail/null guard runs inside
 * the subquery so the scan is skipped even if the planner flattens the lateral.
 */
export function ssoClaimsLateral(connection: DrizzleConnection = db) {
  return connection
    .select({
      claims: sql<SsoAuthorityRow[] | null>`${ssoClaimsJsonAgg}`.as('claims'),
    })
    .from(organization_sso_domains)
    .innerJoin(organizations, eq(organizations.id, organization_sso_domains.organization_id))
    .where(
      and(
        eq(organization_sso_domains.domain, userEmailDomain),
        isNull(organizations.deleted_at),
        sql`${kilocode_users.google_user_email} is not null`,
        sql`${userEmailDomain} <> 'gmail.com'`
      )
    )
    .as('sso_claims');
}

/**
 * The user row and its live SSO authority in one primary SELECT, for a caller that has just
 * confirmed the issuer session and must still make its pepper/block/SSO decision on fresh
 * primary state. Null when no such user exists. `ssoAuthority` is undefined exactly when
 * {@link ssoAuthorityForUser} cannot decide from this read, so the SSO decision falls back
 * to the live single-domain resolver.
 */
export async function findUserWithSsoAuthority(
  userId: string,
  connection: DrizzleConnection = db
): Promise<{ user: User; ssoAuthority?: SsoDomainAuthority } | null> {
  const ssoClaims = ssoClaimsLateral(connection);
  const [row] = await connection
    .select({
      user: kilocode_users,
      ssoClaims: ssoClaims.claims,
      ssoDomain: sql<string | null>`${userEmailDomain}`,
    })
    .from(kilocode_users)
    .leftJoinLateral(ssoClaims, ssoClaimsJoinCondition)
    .where(eq(kilocode_users.id, userId))
    .limit(1);
  if (row === undefined) return null;
  return {
    user: row.user,
    ssoAuthority: ssoAuthorityForUser(row.user, row.ssoClaims, row.ssoDomain),
  };
}
