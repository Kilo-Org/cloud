import { isBlockedAccount, type AccountBlockFields } from '@kilocode/app-shared/auth';
import {
  canonicalizeEmailDomain,
  emailDomainSpellings,
  stripIdnaIgnoredCodePoints,
} from '../../uts-contracts/src/email-address';
import type { WorkerDb } from '@kilocode/db/client';
import {
  blacklisted_domains,
  credit_transactions,
  kilocode_users,
  organization_memberships,
  organization_seats_purchases,
  organization_sso_domains,
  organization_user_limits,
  organization_user_usage,
  organizations,
  type Organization,
  type OrganizationUserLimitType,
} from '@kilocode/db/schema';
import type { OrganizationRole } from '@kilocode/db/schema-types';
import { organizationRootIdSql } from '@kilocode/db/organization-entitlement';
import {
  ORGANIZATION_TRIAL_DURATION_DAYS,
  PAID_ORGANIZATION_SEAT_SUBSCRIPTION_STATUSES,
} from '@kilocode/organization-entitlement';
import { and, eq, inArray, isNotNull, isNull, notInArray, sql, type SQL } from 'drizzle-orm';
import { alias, type AnyPgColumn, type PgSelect } from 'drizzle-orm/pg-core';
import {
  activeOrganizationJoinCondition,
  directOrganizationMembershipCondition,
  liveOrganizationCondition,
  organizationMembershipJoinCondition,
  parentOrganizationJoinCondition,
  parentOrganizationMembershipJoinCondition,
  parentOrganizationMembershipsTable,
  parentOrganizationsTable,
} from './organization-membership';

// Account access rules shared by the Next.js gateway and Workers that authenticate Kilo users.

type AccountDb = Pick<WorkerDb, 'select'>;

export { isBlockedAccount };
export type { AccountBlockFields };

export {
  BOT_AVATAR_PLACEHOLDER,
  buildBotUserInsertValues,
  ensureBotOrgMembership,
  findOrCreateBotUser,
  generateBotUserSafetyIdentifiers,
  normalizeEmail,
  PEPPER_WHITESPACE_ESCAPES,
  provisionBotUserForOrg,
  selectBotUserById,
} from './bot-user-provisioning';
export type {
  BotUserIdentity,
  BotUserInsertHooks,
  BotUserRow,
  EnsureBotOrgMembershipOptions,
  FindOrCreateBotUserOptions,
  ProvisionedBotUser,
  ProvisionBotUserForOrgOptions,
} from './bot-user-provisioning';

// A token-bound organization is signed; the request header is mutable. Legacy and personal
// tokens select their organization context with the header.
export function requestOrganizationId(
  tokenOrganizationId: string | undefined,
  headerOrganizationId: string | null | undefined
): string | undefined {
  return tokenOrganizationId ?? headerOrganizationId ?? undefined;
}

// A membership resolves only for a live organization: the join excludes a soft-deleted
// organization, so the caller sees no role (and therefore no membership).
export async function findOrganizationMemberRole(
  db: AccountDb,
  organizationId: string,
  userId: string
): Promise<OrganizationRole | null> {
  const [membership] = await db
    .select({ role: organization_memberships.role })
    .from(organization_memberships)
    .innerJoin(
      organizations,
      activeOrganizationJoinCondition(organization_memberships.organization_id)
    )
    .where(directOrganizationMembershipCondition({ organizationId, kiloUserId: userId }))
    .limit(1);
  return membership?.role ?? null;
}

export async function isOrganizationMember(
  db: AccountDb,
  organizationId: string,
  userId: string
): Promise<boolean> {
  return (await findOrganizationMemberRole(db, organizationId, userId)) !== null;
}

export function accountBalanceMicrodollars(account: {
  total_microdollars_acquired: number;
  microdollars_used: number;
}): number {
  return account.total_microdollars_acquired - account.microdollars_used;
}

/**
 * The organization a bouncer report identifies as the payer, with the totals bouncer judges: the
 * root of the organization family (the parent when the organization has one, else the organization
 * itself), the sums over that root together with its child organizations, and the root facts that
 * tell an established paying organization from a trial. Organizations nest one level deep, so a child
 * is never itself a root of another family.
 */
export type OrganizationPayerFamily = {
  payerRootOrganizationId: string;
  /** `created_at` of the root organization. */
  payerRootCreatedAt: string;
  /** `free_trial_end_at` of the root organization, null when it has no trial end. */
  payerRootFreeTrialEndAt: string | null;
  /** Lexicographically first SSO domain of the live root organization, null when it has none. */
  payerRootSsoDomain: string | null;
  /** Sum of `microdollars_used` over the root and its children. */
  payerMicrodollarsUsed: number;
  /** Sum of `total_microdollars_acquired` over the root and its children. */
  payerTotalMicrodollarsAcquired: number;
  /**
   * Whether the family is an established paying organization: the root has left its trial (a paid
   * seat ends the trial), and the family has paid for credits or seats or proved its domain with
   * SSO. Bouncer uses it to tell a sub-organization sharing its parent's card apart from card
   * sharing.
   */
  payerTrustedOrganization: boolean;
};

// One row per organization holding its family root and the family's totals. It is correlated on the
// outer `organizations` row, so a caller reads the family in the same statement as its own row.
const organizationFamily = sql`(
  select
    root.id as root_organization_id,
    root.created_at as root_created_at,
    root.free_trial_end_at as root_free_trial_end_at,
    (
      select min(sso.domain)
      from ${organization_sso_domains} sso
      where sso.organization_id = root.id
        and root.deleted_at is null
    ) as root_sso_domain,
    coalesce(sum(member.microdollars_used), 0) as microdollars_used,
    coalesce(sum(member.total_microdollars_acquired), 0) as total_microdollars_acquired
  from organizations root
  join organizations member
    on member.id = root.id or member.parent_organization_id = root.id
  where root.id = ${organizationRootIdSql()}
  group by root.id
) as organization_family`;

// The root and its children, for paid evidence the trust predicate reads only when it must.
const organizationFamilyMemberIds = sql`(
  select family_member.id
  from ${organizations} family_member
  where family_member.id = organization_family.root_organization_id
    or family_member.parent_organization_id = organization_family.root_organization_id
)`;

const paidOrganizationSeatStatuses = sql.join(
  PAID_ORGANIZATION_SEAT_SUBSCRIPTION_STATUSES.map(status => sql`${status}`),
  sql`, `
);

// A seat row is payment evidence only when Stripe charged it: failed, incomplete, disputed and
// 100%-discount rows carry no amount, and only the paid statuses mean the subscription is live.
const organizationFamilyHasPaidSeat = sql`exists (
  select 1
  from ${organization_seats_purchases} seat
  where seat.organization_id in ${organizationFamilyMemberIds}
    and seat.amount_usd > 0
    and seat.subscription_status in (${paidOrganizationSeatStatuses})
)`;

const organizationFamilyHasPaidCredits = sql`exists (
  select 1
  from ${credit_transactions} paid
  where paid.organization_id in ${organizationFamilyMemberIds}
    and paid.organization_id is not null
    and paid.is_free = false
    and paid.amount_microdollars > 0
)`;

// `getOrganizationTrialEndDate` reads an unset trial end as the creation time plus the standard
// trial length.
const organizationFamilyTrialEnded = sql`coalesce(
  organization_family.root_free_trial_end_at,
  organization_family.root_created_at + ${ORGANIZATION_TRIAL_DURATION_DAYS} * interval '1 day'
) <= now()`;

const organizationPayerFamily = {
  payerRootOrganizationId: sql<string>`organization_family.root_organization_id`,
  payerRootCreatedAt: sql<string>`organization_family.root_created_at`,
  payerRootFreeTrialEndAt: sql<string | null>`organization_family.root_free_trial_end_at`,
  payerRootSsoDomain: sql<string | null>`organization_family.root_sso_domain`,
  payerMicrodollarsUsed: sql<number>`organization_family.microdollars_used`.mapWith(Number),
  payerTotalMicrodollarsAcquired:
    sql<number>`organization_family.total_microdollars_acquired`.mapWith(Number),
  // Ordered so the hot path reads only what decides: a trial root needs the paid-seat bypass alone,
  // a past-trial SSO root needs no paid evidence, and only a past-trial non-SSO root checks both.
  payerTrustedOrganization: sql<boolean>`(
    case
      when ${organizationFamilyTrialEnded} then
        case
          when organization_family.root_sso_domain is not null then true
          else ${organizationFamilyHasPaidSeat} or ${organizationFamilyHasPaidCredits}
        end
      else ${organizationFamilyHasPaidSeat}
    end
  )`,
};

/**
 * The payer bouncer reports for an organization, from one query: the root of its family with the
 * family's totals. The inference path reads the same fields inside its balance-row statement; this
 * is for the charge and credit-event callers that are off that path.
 */
export async function findOrganizationPayerFamily(
  db: AccountDb,
  organizationId: string
): Promise<OrganizationPayerFamily | null> {
  const [row] = await db
    .select(organizationPayerFamily)
    .from(organizations)
    .innerJoinLateral(organizationFamily, sql`true`)
    .where(and(eq(organizations.id, organizationId), isNull(organizations.deleted_at)))
    .limit(1);
  return row ?? null;
}

const monthlyUserLimits = alias(organization_user_limits, 'monthly_organization_user_limits');
const monthlyUserUsage = alias(organization_user_usage, 'monthly_organization_user_usage');

const MEMBER_BALANCE_INELIGIBLE_ROLES: readonly OrganizationRole[] = ['billing_manager'];

/**
 * Whether a direct membership role spends within the member allowance. Billing managers manage
 * organization credits but cannot spend them, so they read the organization ledger balance.
 * Membership joins must already exclude inactive and soft-deleted service accounts.
 */
export function isMemberBalanceEligibleRole(role: OrganizationRole | null | undefined): boolean {
  return role != null && !MEMBER_BALANCE_INELIGIBLE_ROLES.includes(role);
}

/** The membership role half of the member-balance eligibility predicate, for SQL readers. */
export function memberBalanceEligibilityCondition(role: AnyPgColumn): SQL {
  return and(isNotNull(role), notInArray(role, [...MEMBER_BALANCE_INELIGIBLE_ROLES])) ?? sql`false`;
}

type AllowanceLimitTable = {
  organization_id: AnyPgColumn;
  kilo_user_id: AnyPgColumn;
  limit_type: AnyPgColumn;
};
type AllowanceUsageTable = {
  organization_id: AnyPgColumn;
  kilo_user_id: AnyPgColumn;
  limit_type: AnyPgColumn;
  usage_date: AnyPgColumn;
};

const currentUtcTimestamp = sql`now() AT TIME ZONE 'UTC'`;
const currentUtcUsageDate = sql`(${currentUtcTimestamp})::date`;
const currentUtcMonthStart = sql`date_trunc('month', ${currentUtcTimestamp})::date`;

/** Joins the caller's daily allowance limit for the row's organization. */
export function dailyAllowanceLimitJoinCondition(limit: AllowanceLimitTable, userId: string): SQL {
  return (
    and(
      eq(limit.organization_id, organizations.id),
      eq(limit.kilo_user_id, userId),
      eq(limit.limit_type, 'daily')
    ) ?? sql`false`
  );
}

/** Joins the caller's daily allowance usage for the current UTC date. */
export function dailyAllowanceUsageJoinCondition(usage: AllowanceUsageTable, userId: string): SQL {
  return (
    and(
      eq(usage.organization_id, organizations.id),
      eq(usage.kilo_user_id, userId),
      eq(usage.limit_type, 'daily'),
      eq(usage.usage_date, currentUtcUsageDate)
    ) ?? sql`false`
  );
}

/** Joins the caller's monthly allowance limit for the row's organization. */
export function monthlyAllowanceLimitJoinCondition(
  limit: AllowanceLimitTable,
  userId: string
): SQL {
  return (
    and(
      eq(limit.organization_id, organizations.id),
      eq(limit.kilo_user_id, userId),
      eq(limit.limit_type, 'monthly')
    ) ?? sql`false`
  );
}

/** Joins the caller's monthly allowance usage for the current UTC month. */
export function monthlyAllowanceUsageJoinCondition(
  usage: AllowanceUsageTable,
  userId: string
): SQL {
  return (
    and(
      eq(usage.organization_id, organizations.id),
      eq(usage.kilo_user_id, userId),
      eq(usage.limit_type, 'monthly'),
      eq(usage.usage_date, currentUtcMonthStart)
    ) ?? sql`false`
  );
}

export type OrganizationMemberBalanceRow = Pick<
  Organization,
  | 'total_microdollars_acquired'
  | 'microdollars_used'
  | 'settings'
  | 'require_seats'
  | 'plan'
  | 'auto_top_up_enabled'
  | 'next_credit_expiration_at'
  | 'created_at'
> &
  OrganizationPayerFamily & {
    microdollar_limit: number | null;
    microdollar_usage: number | null;
    monthly_microdollar_limit?: number | null;
    monthly_microdollar_usage?: number | null;
    is_bot?: boolean;
  };

/**
 * The fields a balance display reads: the organization's own ledger totals, its next credit
 * expiry, the seat rule, the caller's bot status, and the caller's daily/monthly allowance
 * facts. It carries no payer-family or organization configuration fields.
 */
export type OrganizationMemberDisplayBalanceRow = Pick<
  Organization,
  | 'total_microdollars_acquired'
  | 'microdollars_used'
  | 'require_seats'
  | 'next_credit_expiration_at'
> & {
  microdollar_limit: number | null;
  microdollar_usage: number | null;
  monthly_microdollar_limit: number | null;
  monthly_microdollar_usage: number | null;
  is_bot: boolean;
};

const memberDisplayBalanceSelection = {
  microdollar_limit: organization_user_limits.microdollar_limit,
  microdollar_usage: organization_user_usage.microdollar_usage,
  monthly_microdollar_limit: monthlyUserLimits.microdollar_limit,
  monthly_microdollar_usage: monthlyUserUsage.microdollar_usage,
  is_bot: kilocode_users.is_bot,
  total_microdollars_acquired: organizations.total_microdollars_acquired,
  microdollars_used: organizations.microdollars_used,
  require_seats: organizations.require_seats,
  next_credit_expiration_at: organizations.next_credit_expiration_at,
};

// One member-balance eligibility chain shared by the full and display readers. Billing managers
// manage credits but cannot spend them, so they have no member balance; a service account counts
// only while active and not deleted. Only the full reader joins the payer family lateral before
// passing the query here.
function withMemberBalanceEligibility<TQuery extends PgSelect>(
  query: TQuery,
  organizationId: string,
  userId: string
) {
  return query
    .innerJoin(
      organization_memberships,
      eq(organization_memberships.organization_id, organizations.id)
    )
    .innerJoin(kilocode_users, eq(kilocode_users.id, organization_memberships.kilo_user_id))
    .leftJoin(
      organization_user_limits,
      dailyAllowanceLimitJoinCondition(organization_user_limits, userId)
    )
    .leftJoin(
      organization_user_usage,
      dailyAllowanceUsageJoinCondition(organization_user_usage, userId)
    )
    .leftJoin(monthlyUserLimits, monthlyAllowanceLimitJoinCondition(monthlyUserLimits, userId))
    .leftJoin(monthlyUserUsage, monthlyAllowanceUsageJoinCondition(monthlyUserUsage, userId))
    .where(
      and(
        directOrganizationMembershipCondition({ organizationId, kiloUserId: userId }),
        isNull(organizations.deleted_at),
        memberBalanceEligibilityCondition(organization_memberships.role)
      )
    )
    .limit(1);
}

export async function findOrganizationMemberBalanceRow(
  db: AccountDb,
  organizationId: string,
  userId: string,
  _limitType: OrganizationUserLimitType = 'daily'
): Promise<OrganizationMemberBalanceRow | null> {
  const [row] = await withMemberBalanceEligibility(
    db
      .select({
        ...memberDisplayBalanceSelection,
        settings: organizations.settings,
        plan: organizations.plan,
        auto_top_up_enabled: organizations.auto_top_up_enabled,
        created_at: organizations.created_at,
        ...organizationPayerFamily,
      })
      .from(organizations)
      .innerJoinLateral(organizationFamily, sql`true`)
      .$dynamic(),
    organizationId,
    userId
  );
  return row ?? null;
}

/**
 * The display-balance counterpart of `findOrganizationMemberBalanceRow`: same member
 * eligibility in one statement, without the payer-family lateral or organization
 * configuration fields a display never reads.
 */
export async function findOrganizationMemberDisplayBalanceRow(
  db: AccountDb,
  organizationId: string,
  userId: string
): Promise<OrganizationMemberDisplayBalanceRow | null> {
  const [row] = await withMemberBalanceEligibility(
    db.select(memberDisplayBalanceSelection).from(organizations).$dynamic(),
    organizationId,
    userId
  );
  return row ?? null;
}

export type OrganizationMemberDisplayBalanceWithAccess = {
  /** The caller reaches the live organization directly or through a permitted parent role. */
  hasAccess: boolean;
  /**
   * The member-balance row when the caller holds an active direct membership that may spend
   * organization credits, or `null` for a billing manager or an inherited-only parent member.
   */
  displayBalanceRow: OrganizationMemberDisplayBalanceRow | null;
};

/**
 * Reads effective organization access together with the profile display-balance row in ONE
 * replica statement. Reuses the shared organization-membership join predicates and the already
 * loaded `isBot`, so it needs neither a second membership query nor a `kilocode_users` join. The
 * monthly allowance joins are omitted for human members, whose balance ignores them.
 */
export async function findOrganizationMemberDisplayBalanceWithAccessRow(
  db: AccountDb,
  organizationId: string,
  userId: string,
  isBot: boolean
): Promise<OrganizationMemberDisplayBalanceWithAccess> {
  const select = {
    directRole: organization_memberships.role,
    inheritedRole: parentOrganizationMembershipsTable.role,
    microdollar_limit: organization_user_limits.microdollar_limit,
    microdollar_usage: organization_user_usage.microdollar_usage,
    monthly_microdollar_limit: isBot
      ? monthlyUserLimits.microdollar_limit
      : sql<number | null>`null`,
    monthly_microdollar_usage: isBot
      ? monthlyUserUsage.microdollar_usage
      : sql<number | null>`null`,
    total_microdollars_acquired: organizations.total_microdollars_acquired,
    microdollars_used: organizations.microdollars_used,
    require_seats: organizations.require_seats,
    next_credit_expiration_at: organizations.next_credit_expiration_at,
  };

  const base = db
    .select(select)
    .from(organizations)
    .leftJoin(
      organization_memberships,
      organizationMembershipJoinCondition({
        kiloUserId: userId,
        organizationIdColumn: organizations.id,
      })
    )
    .leftJoin(parentOrganizationsTable, parentOrganizationJoinCondition())
    .leftJoin(parentOrganizationMembershipsTable, parentOrganizationMembershipJoinCondition(userId))
    .leftJoin(
      organization_user_limits,
      dailyAllowanceLimitJoinCondition(organization_user_limits, userId)
    )
    .leftJoin(
      organization_user_usage,
      dailyAllowanceUsageJoinCondition(organization_user_usage, userId)
    )
    .$dynamic();

  const query = isBot
    ? base
        .leftJoin(monthlyUserLimits, monthlyAllowanceLimitJoinCondition(monthlyUserLimits, userId))
        .leftJoin(monthlyUserUsage, monthlyAllowanceUsageJoinCondition(monthlyUserUsage, userId))
    : base;

  const [row] = await query
    .where(and(eq(organizations.id, organizationId), liveOrganizationCondition(organizations)))
    .limit(1);
  if (!row) return { hasAccess: false, displayBalanceRow: null };

  const hasAccess = row.directRole !== null || row.inheritedRole !== null;
  if (!hasAccess) return { hasAccess: false, displayBalanceRow: null };

  const hasDisplayBalance = isMemberBalanceEligibleRole(row.directRole);
  if (!hasDisplayBalance) return { hasAccess: true, displayBalanceRow: null };

  return {
    hasAccess: true,
    displayBalanceRow: {
      microdollar_limit: row.microdollar_limit,
      microdollar_usage: row.microdollar_usage,
      monthly_microdollar_limit: row.monthly_microdollar_limit,
      monthly_microdollar_usage: row.monthly_microdollar_usage,
      is_bot: isBot,
      total_microdollars_acquired: row.total_microdollars_acquired,
      microdollars_used: row.microdollars_used,
      require_seats: row.require_seats,
      next_credit_expiration_at: row.next_credit_expiration_at,
    },
  };
}

export type OrganizationMemberBalance = {
  balanceMicrodollars: number;
  // An organization top-up raises only the organization balance, so it clears the block only
  // while the member still has allowance left.
  limitedByUserAllowance: boolean;
};

// Seat-based organizations ignore member limits for human members, but enforce daily and monthly
// caps for bot users (service accounts). Otherwise a caller spends the smallest of any active
// remaining allowances and the organization balance; values can be negative.
export function organizationMemberBalance(
  row: Pick<
    OrganizationMemberBalanceRow,
    | 'microdollar_limit'
    | 'microdollar_usage'
    | 'require_seats'
    | 'total_microdollars_acquired'
    | 'microdollars_used'
  > & {
    monthly_microdollar_limit?: number | null;
    monthly_microdollar_usage?: number | null;
    is_bot?: boolean;
  }
): OrganizationMemberBalance {
  const organizationBalance = accountBalanceMicrodollars(row);
  if (row.require_seats && !row.is_bot) {
    return { balanceMicrodollars: organizationBalance, limitedByUserAllowance: false };
  }
  const activeAllowances: number[] = [];
  if (row.microdollar_limit != null) {
    activeAllowances.push(row.microdollar_limit - (row.microdollar_usage ?? 0));
  }
  if (row.is_bot && row.monthly_microdollar_limit != null) {
    activeAllowances.push(row.monthly_microdollar_limit - (row.monthly_microdollar_usage ?? 0));
  }
  if (activeAllowances.length === 0) {
    return { balanceMicrodollars: organizationBalance, limitedByUserAllowance: false };
  }
  const smallestAllowance = Math.min(...activeAllowances);
  return {
    balanceMicrodollars: Math.min(smallestAllowance, organizationBalance),
    limitedByUserAllowance: smallestAllowance <= 0,
  };
}

// Admission uses the observed balance, not a reservation. See packages/web-shared/AGENTS.md,
// “Admission and billing”, before changing the threshold or adding a synchronous check.
export function canSpendPaidUsage(balance: number): boolean {
  return balance > 0;
}

// Admins maintain the blocked email domains in the blacklisted_domains table. A blocked domain
// also blocks its subdomains.

// The longest DNS name. A longer suffix cannot be a blocked domain, so skipping it bounds the
// lookup for an arbitrarily long address without changing which addresses match.
const MAX_DOMAIN_LENGTH = 253;

// IDNA treats the full stop, ideographic full stop, fullwidth full stop, and halfwidth ideographic
// full stop as label separators.
const IDNA_LABEL_SEPARATORS = ['.', '。', '．', '｡'] as const;

function nextLabelSeparator(host: string, from: number): number {
  let next = -1;
  for (const separator of IDNA_LABEL_SEPARATORS) {
    const index = host.indexOf(separator, from);
    if (index !== -1 && (next === -1 || index < next)) next = index;
  }
  return next;
}

// Bounds a host to the last DNS-name-sized suffix at a label boundary before IDNA canonicalization,
// so an arbitrarily long address cannot make the URL parser process an unbounded string. IDNA-
// ignored code points are removed first, so a host padded with them keeps the labels that survive.
function boundedHost(email: string): { host: string; includeHost: boolean } {
  const normalizedEmail = email.toLowerCase();
  const at = normalizedEmail.lastIndexOf('@');
  const rawHost = normalizedEmail.slice(at + 1);
  const includeHost = at !== -1;
  if (rawHost.length === 0) return { host: '', includeHost: false };
  if (rawHost.length <= MAX_DOMAIN_LENGTH) return { host: rawHost, includeHost };

  const boundedSource = stripIdnaIgnoredCodePoints(rawHost).normalize('NFC');
  if (boundedSource.length <= MAX_DOMAIN_LENGTH) return { host: boundedSource, includeHost };
  const minStart = boundedSource.length - MAX_DOMAIN_LENGTH;
  const boundary = nextLabelSeparator(boundedSource, Math.max(0, minStart - 1));
  if (boundary === -1) return { host: '', includeHost: false };
  return { host: boundedSource.slice(boundary + 1), includeHost };
}

function hostSuffixes(host: string, includeHost: boolean): string[] {
  if (host.length === 0) return [];
  const minStart = Math.max(0, host.length - MAX_DOMAIN_LENGTH);
  const suffixes: string[] = [];
  if (includeHost && minStart === 0) suffixes.push(host);
  for (
    let dot = nextLabelSeparator(host, Math.max(0, minStart - 1));
    dot !== -1 && dot + 1 < host.length;
    dot = nextLabelSeparator(host, dot + 1)
  ) {
    const suffix = host.slice(dot + 1);
    if (suffix.length <= MAX_DOMAIN_LENGTH) suffixes.push(suffix);
  }
  return suffixes;
}

/**
 * The label-boundary suffixes of an address's host, longest first, canonicalized to ASCII
 * Punycode. An address without '@' only yields dotted suffixes, because the original matcher
 * needed '@' for an exact-domain match.
 */
export function emailDomainSuffixes(email: string): string[] {
  const { host, includeHost } = boundedHost(email);
  if (host.length === 0) return [];
  return hostSuffixes(canonicalizeEmailDomain(host), includeHost);
}

/**
 * The given domains that are blocked, in one primary-key lookup. Every requested domain also
 * looks up its equivalent U-label spelling, and returned rows are canonicalized, so legacy
 * rows written before domain canonicalization match the canonical suffixes callers compare.
 */
export async function findBlacklistedDomains(
  db: AccountDb,
  domains: readonly string[]
): Promise<Set<string>> {
  if (domains.length === 0) return new Set();
  const lookupDomains = new Set(domains);
  for (const domain of domains) {
    for (const spelling of emailDomainSpellings(domain)) lookupDomains.add(spelling);
  }
  const rows = await db
    .select({ domain: blacklisted_domains.domain })
    .from(blacklisted_domains)
    .where(inArray(blacklisted_domains.domain, [...lookupDomains]));
  return new Set(rows.map(row => canonicalizeEmailDomain(row.domain)));
}

// Access checks may lag an admin change by this long, as they did when every process cached
// the whole list for a minute.
export const EMAIL_DOMAIN_BLACKLIST_CACHE_TTL_MS = 60_000;
const EMAIL_DOMAIN_BLACKLIST_CACHE_LIMIT = 10_000;

/**
 * Caches blacklist answers in process, keyed by an address's longest suffix, which determines
 * all its other suffixes. Only answers are cached, never a pending lookup, because a Worker
 * cannot share one request's database I/O with another.
 */
export function createEmailDomainBlacklistCache({ now = () => Date.now() } = {}) {
  const cache = new Map<string, { expiresAt: number; blocked: boolean }>();

  return {
    async isBlacklisted(db: AccountDb, email: string): Promise<boolean> {
      const suffixes = emailDomainSuffixes(email);
      if (suffixes.length === 0) return false;
      const key = suffixes[0];
      const hit = cache.get(key);
      if (hit && hit.expiresAt > now()) return hit.blocked;

      // findBlacklistedDomains looks up every equivalent U-label spelling of each canonical
      // suffix, so one cached answer covers every spelling of the same host.
      const blocked = (await findBlacklistedDomains(db, suffixes)).size > 0;
      cache.delete(key);
      cache.set(key, { expiresAt: now() + EMAIL_DOMAIN_BLACKLIST_CACHE_TTL_MS, blocked });
      if (cache.size > EMAIL_DOMAIN_BLACKLIST_CACHE_LIMIT) {
        const oldest = cache.keys().next().value;
        if (oldest !== undefined) cache.delete(oldest);
      }
      return blocked;
    },
    clear(): void {
      cache.clear();
    },
  };
}

// Matches an address against an in-memory list, such as the signup TLD blocklist.
export function isEmailBlacklistedByDomain(
  email: string,
  blacklistedDomains: readonly string[] | undefined
): boolean {
  if (!blacklistedDomains?.length) return false;
  const index = new Set(
    blacklistedDomains.map(domain => canonicalizeEmailDomain(domain.toLowerCase()))
  );
  return emailDomainSuffixes(email).some(suffix => index.has(suffix));
}
