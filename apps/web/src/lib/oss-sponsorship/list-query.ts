import { db, sql } from '@kilocode/web-shared/lib/drizzle';
import {
  organizations,
  cloud_agent_code_reviews,
  kiloclaw_instances,
  platform_integrations,
  agent_configs,
} from '@kilocode/db/schema';
import { asc, eq, isNull, and, or, ilike, inArray, max, desc, type SQL } from 'drizzle-orm';
import { organizationWorkflowGitHubConnectionSql } from '@kilocode/db';
import { PLATFORM } from '@/lib/integrations/core/constants';
import { platformIntegrationHealthSql } from '@/lib/integrations/core/health';
import type { OssTier } from '@/lib/oss-sponsorship/constants';
import { escapeLikePattern } from '@/lib/sql-like';

export const OSS_SPONSORSHIP_SORT_FIELDS = [
  'organizationName',
  'email',
  'hasKiloAccount',
  'hasGitHubIntegration',
  'hasCodeReviewsEnabled',
  'isOnboardingComplete',
  'hasCompletedCodeReview',
  'hasKiloClawInstance',
  'lastCodeReviewDate',
  'tier',
  'monthlyCreditsUsd',
  'createdAt',
] as const;

export type OssSponsorshipSortField = (typeof OSS_SPONSORSHIP_SORT_FIELDS)[number];

export type OssSponsorshipSortDirection = 'asc' | 'desc';

export type OssSponsorshipListFilters = {
  search?: string;
  tier?: OssTier;
  hasKiloAccount?: 'yes' | 'no';
  hasGitHubIntegration?: 'yes' | 'no';
  hasCodeReviewsEnabled?: 'yes' | 'no';
  isOnboardingComplete?: 'yes' | 'no';
  sortField?: OssSponsorshipSortField;
  sortDirection?: OssSponsorshipSortDirection;
};

export type OssSponsorshipKeysetCursor = {
  sortKey: string;
  createdAt: string;
  id: string;
};

type OssSponsorshipQueryParts = {
  where: SQL;
  sortField: OssSponsorshipSortField;
  sortDirection: OssSponsorshipSortDirection;
  sortExpression: SQL;
  ownerEmailSql: SQL<string | null>;
  ownerUserIdSql: SQL<string | null>;
  hasKiloAccountSql: SQL<boolean>;
};

type OssSponsorshipBaseRow = {
  id: string;
  name: string;
  settings: typeof organizations.$inferSelect.settings;
  total_microdollars_acquired: number;
  microdollars_used: number;
  created_at: string;
  owner_email: string | null;
  owner_user_id: string | null;
  has_kilo_account: boolean;
};

export type OssSponsorshipItem = {
  email: string | null;
  hasKiloAccount: boolean;
  kiloUserId: string | null;
  organizationId: string;
  organizationName: string;
  githubUrl: string | null;
  tier: number | null;
  monthlyCreditsUsd: number | null;
  lastResetAt: string | null;
  currentBalanceUsd: number;
  createdAt: string;
  hasGitHubIntegration: boolean;
  hasCodeReviewsEnabled: boolean;
  isOnboardingComplete: boolean;
  hasCompletedCodeReview: boolean;
  lastCodeReviewDate: string | null;
  hasKiloClawInstance: boolean;
};

export type OssSponsorshipKeysetPage = {
  items: OssSponsorshipItem[];
  nextCursor: OssSponsorshipKeysetCursor | null;
  hasMore: boolean;
};

const OSS_SPONSORSHIP_SORT_PG_TYPES: Record<
  OssSponsorshipSortField,
  'text' | 'integer' | 'numeric' | 'timestamptz'
> = {
  organizationName: 'text',
  email: 'text',
  hasKiloAccount: 'integer',
  hasGitHubIntegration: 'integer',
  hasCodeReviewsEnabled: 'integer',
  isOnboardingComplete: 'integer',
  hasCompletedCodeReview: 'integer',
  hasKiloClawInstance: 'integer',
  lastCodeReviewDate: 'timestamptz',
  tier: 'numeric',
  monthlyCreditsUsd: 'numeric',
  createdAt: 'timestamptz',
};

function buildOssSponsorshipQueryParts(
  filters: OssSponsorshipListFilters
): OssSponsorshipQueryParts {
  const search = filters.search;
  const tier = filters.tier;
  const sortField = filters.sortField ?? 'createdAt';
  const sortDirection = filters.sortDirection ?? 'desc';

  const ownerInvitationEmailSql = sql<string | null>`(
    SELECT oi.email
    FROM organization_invitations oi
    WHERE oi.organization_id = ${organizations.id}
      AND oi.role = 'owner'
      AND oi.email <> ''
    ORDER BY oi.created_at ASC, oi.id ASC
    LIMIT 1
  )`;
  const ownerMembershipEmailSql = sql<string | null>`(
    SELECT ku.google_user_email
    FROM organization_memberships om
    JOIN kilocode_users ku ON ku.id = om.kilo_user_id
    WHERE om.organization_id = ${organizations.id}
      AND om.role = 'owner'
      AND om.kilo_user_id <> ''
    ORDER BY om.created_at ASC, om.id ASC
    LIMIT 1
  )`;
  const ownerMembershipUserIdSql = sql<string | null>`(
    SELECT om.kilo_user_id
    FROM organization_memberships om
    WHERE om.organization_id = ${organizations.id}
      AND om.role = 'owner'
      AND om.kilo_user_id <> ''
    ORDER BY om.created_at ASC, om.id ASC
    LIMIT 1
  )`;
  const invitationUserIdSql = sql<string | null>`(
    SELECT ku.id
    FROM kilocode_users ku
    WHERE ku.google_user_email = ${ownerInvitationEmailSql}
    ORDER BY ku.id ASC
    LIMIT 1
  )`;
  const ownerEmailSql = sql<
    string | null
  >`COALESCE(${ownerInvitationEmailSql}, ${ownerMembershipEmailSql})`;
  const ownerUserIdSql = sql<string | null>`CASE
    WHEN ${ownerInvitationEmailSql} IS NOT NULL THEN ${invitationUserIdSql}
    ELSE ${ownerMembershipUserIdSql}
  END`;
  const hasKiloAccountSql = sql<boolean>`CASE
    WHEN ${ownerInvitationEmailSql} IS NOT NULL THEN EXISTS (
      SELECT 1
      FROM kilocode_users ku
      WHERE ku.google_user_email = ${ownerInvitationEmailSql}
    )
    ELSE ${ownerMembershipUserIdSql} IS NOT NULL
  END`;
  const hasGitHubIntegrationSql = sql<boolean>`EXISTS (
    SELECT 1
    FROM platform_integrations
    WHERE platform_integrations.owned_by_organization_id = ${organizations.id}
      AND platform_integrations.platform = 'github'
      AND ${organizationWorkflowGitHubConnectionSql()}
      AND ${platformIntegrationHealthSql()}
  )`;
  const hasCodeReviewsEnabledSql = sql<boolean>`EXISTS (
    SELECT 1
    FROM agent_configs ac
    WHERE ac.owned_by_organization_id = ${organizations.id}
      AND ac.agent_type = 'code_review'
      AND ac.platform = 'github'
      AND ac.is_enabled = true
  )`;
  const isOnboardingCompleteSql = sql<boolean>`(${hasGitHubIntegrationSql} AND ${hasCodeReviewsEnabledSql})`;
  const hasCompletedCodeReviewSql = sql<boolean>`EXISTS (
    SELECT 1
    FROM cloud_agent_code_reviews car
    WHERE car.owned_by_organization_id = ${organizations.id}
      AND car.status = 'completed'
  )`;
  const lastCodeReviewDateSql = sql<string | null>`(
    SELECT max(car.completed_at)
    FROM cloud_agent_code_reviews car
    WHERE car.owned_by_organization_id = ${organizations.id}
      AND car.status = 'completed'
  )`;
  const hasKiloClawInstanceSql = sql<boolean>`(
    ${ownerUserIdSql} IS NOT NULL
    AND EXISTS (
      SELECT 1
      FROM kiloclaw_instances ki
      WHERE ki.user_id = ${ownerUserIdSql}
        AND ki.destroyed_at IS NULL
    )
  )`;

  const conditions: SQL[] = [
    sql`${organizations.settings}->>'oss_sponsorship_tier' IS NOT NULL`,
    isNull(organizations.deleted_at),
  ];
  if (search) {
    const pattern = `%${escapeLikePattern(search)}%`;
    const searchCondition = or(
      ilike(organizations.name, pattern),
      sql`${organizations.id}::text ILIKE ${pattern}`,
      sql`EXISTS (SELECT 1 FROM organization_invitations oi WHERE oi.organization_id = ${organizations.id} AND oi.role = 'owner' AND oi.email ILIKE ${pattern})`,
      sql`EXISTS (SELECT 1 FROM organization_memberships om JOIN kilocode_users ku ON ku.id = om.kilo_user_id WHERE om.organization_id = ${organizations.id} AND om.role = 'owner' AND ku.google_user_email ILIKE ${pattern})`
    );
    if (searchCondition) {
      conditions.push(searchCondition);
    }
  }
  if (tier) {
    conditions.push(sql`${organizations.settings}->>'oss_sponsorship_tier' = ${String(tier)}`);
  }
  const addBooleanFilter = (value: 'yes' | 'no' | undefined, expression: SQL) => {
    if (!value) return;
    conditions.push(value === 'yes' ? sql`${expression}` : sql`NOT (${expression})`);
  };
  addBooleanFilter(filters.hasKiloAccount, hasKiloAccountSql);
  addBooleanFilter(filters.hasGitHubIntegration, hasGitHubIntegrationSql);
  addBooleanFilter(filters.hasCodeReviewsEnabled, hasCodeReviewsEnabledSql);
  addBooleanFilter(filters.isOnboardingComplete, isOnboardingCompleteSql);

  const sortExpressionByField: Record<OssSponsorshipSortField, SQL> = {
    organizationName: sql`${organizations.name}`,
    email: sql`COALESCE(${ownerEmailSql}, '')`,
    hasKiloAccount: sql`CASE WHEN ${hasKiloAccountSql} THEN 1 ELSE 0 END`,
    hasGitHubIntegration: sql`CASE WHEN ${hasGitHubIntegrationSql} THEN 1 ELSE 0 END`,
    hasCodeReviewsEnabled: sql`CASE WHEN ${hasCodeReviewsEnabledSql} THEN 1 ELSE 0 END`,
    isOnboardingComplete: sql`CASE WHEN ${isOnboardingCompleteSql} THEN 1 ELSE 0 END`,
    hasCompletedCodeReview: sql`CASE WHEN ${hasCompletedCodeReviewSql} THEN 1 ELSE 0 END`,
    hasKiloClawInstance: sql`CASE WHEN ${hasKiloClawInstanceSql} THEN 1 ELSE 0 END`,
    lastCodeReviewDate: sql`COALESCE(${lastCodeReviewDateSql}, to_timestamp(0))`,
    tier: sql`COALESCE((${organizations.settings}->>'oss_sponsorship_tier')::numeric, 0)`,
    monthlyCreditsUsd: sql`COALESCE((${organizations.settings}->>'oss_monthly_credit_amount_microdollars')::numeric, 0)`,
    createdAt: sql`${organizations.created_at}`,
  };

  return {
    where: and(...conditions) as SQL,
    sortField,
    sortDirection,
    sortExpression: sortExpressionByField[sortField],
    ownerEmailSql,
    ownerUserIdSql,
    hasKiloAccountSql,
  };
}

export function buildOssSponsorshipKeysetCondition(params: {
  sortField: OssSponsorshipSortField;
  sortDirection: OssSponsorshipSortDirection;
  sortExpression: SQL;
  cursor: OssSponsorshipKeysetCursor;
}): SQL {
  const { sortField, sortDirection, sortExpression, cursor } = params;
  const createdAtCursor = sql`${cursor.createdAt}::timestamptz`;

  if (sortField === 'createdAt') {
    if (sortDirection === 'desc') {
      return sql`(${organizations.created_at}, ${organizations.id}) < (${createdAtCursor}, ${cursor.id})`;
    }
    return sql`(
      ${organizations.created_at} > ${createdAtCursor}
      OR (${organizations.created_at} = ${createdAtCursor} AND ${organizations.id} < ${cursor.id})
    )`;
  }

  const pgType = OSS_SPONSORSHIP_SORT_PG_TYPES[sortField];
  const sortKeyCursor = sql`${cursor.sortKey}::${sql.raw(pgType)}`;
  const primaryComparison = sortDirection === 'asc' ? sql`>` : sql`<`;
  return sql`(
    ${sortExpression} ${primaryComparison} ${sortKeyCursor}
    OR (
      ${sortExpression} = ${sortKeyCursor}
      AND (
        ${organizations.created_at} < ${createdAtCursor}
        OR (${organizations.created_at} = ${createdAtCursor} AND ${organizations.id} < ${cursor.id})
      )
    )
  )`;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const INTEGER_PATTERN = /^-?\d+$/;
const NUMERIC_PATTERN = /^-?\d+(?:\.\d+)?$/;
const TIMESTAMPTZ_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,6}))?)?(?:Z|([+-])(\d{2})(?::?(\d{2}))?)?)?$/;

function isValidTimestamptz(value: string): boolean {
  const match = TIMESTAMPTZ_PATTERN.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = match[4] === undefined ? 0 : Number(match[4]);
  const minute = match[5] === undefined ? 0 : Number(match[5]);
  const second = match[6] === undefined ? 0 : Number(match[6]);
  const tzHour = match[9] === undefined ? 0 : Number(match[9]);
  const tzMinute = match[10] === undefined ? 0 : Number(match[10]);
  if (
    year < 1 ||
    month < 1 ||
    month > 12 ||
    hour > 23 ||
    minute > 59 ||
    second > 59 ||
    tzHour > 15 ||
    tzMinute > 59
  ) {
    return false;
  }
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return day >= 1 && day <= daysInMonth;
}

function isValidInteger(value: string): boolean {
  if (!INTEGER_PATTERN.test(value)) return false;
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= -2147483648 && parsed <= 2147483647;
}

function isValidSortKey(sortField: OssSponsorshipSortField, value: string): boolean {
  switch (OSS_SPONSORSHIP_SORT_PG_TYPES[sortField]) {
    case 'text':
      return true;
    case 'integer':
      return isValidInteger(value);
    case 'numeric':
      return NUMERIC_PATTERN.test(value);
    case 'timestamptz':
      return isValidTimestamptz(value);
  }
}

export function isValidOssSponsorshipKeysetCursor(
  cursor: OssSponsorshipKeysetCursor,
  sortField: OssSponsorshipSortField
): boolean {
  return (
    UUID_PATTERN.test(cursor.id) &&
    isValidTimestamptz(cursor.createdAt) &&
    isValidSortKey(sortField, cursor.sortKey)
  );
}

export function encodeOssSponsorshipKeysetCursor(cursor: OssSponsorshipKeysetCursor): string {
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url');
}

export function decodeOssSponsorshipKeysetCursor(
  encoded: string
): OssSponsorshipKeysetCursor | null {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
    if (typeof parsed !== 'object' || parsed === null) return null;
    const record = parsed as Record<string, unknown>;
    if (
      typeof record.sortKey !== 'string' ||
      typeof record.createdAt !== 'string' ||
      typeof record.id !== 'string'
    ) {
      return null;
    }
    return { sortKey: record.sortKey, createdAt: record.createdAt, id: record.id };
  } catch {
    return null;
  }
}

async function enrichOssSponsorshipRows(
  ossOrgs: readonly OssSponsorshipBaseRow[]
): Promise<OssSponsorshipItem[]> {
  if (ossOrgs.length === 0) return [];

  const orgIds = ossOrgs.map(org => org.id);
  const kiloclawUserIds = [
    ...new Set(
      ossOrgs
        .map(org => org.owner_user_id)
        .filter((id): id is string => typeof id === 'string' && id.length > 0)
    ),
  ];

  const [workflowIntegrations, codeReviewConfigs, latestReviews, kiloclawRows] = await Promise.all([
    db
      .selectDistinct({
        organization_id: platform_integrations.owned_by_organization_id,
      })
      .from(platform_integrations)
      .where(
        and(
          inArray(platform_integrations.owned_by_organization_id, orgIds),
          eq(platform_integrations.platform, PLATFORM.GITHUB),
          organizationWorkflowGitHubConnectionSql(),
          platformIntegrationHealthSql()
        )
      ),
    db
      .select({
        organization_id: agent_configs.owned_by_organization_id,
        is_enabled: agent_configs.is_enabled,
      })
      .from(agent_configs)
      .where(
        and(
          inArray(agent_configs.owned_by_organization_id, orgIds),
          eq(agent_configs.agent_type, 'code_review'),
          eq(agent_configs.platform, 'github')
        )
      ),
    db
      .select({
        organization_id: cloud_agent_code_reviews.owned_by_organization_id,
        last_completed_at: max(cloud_agent_code_reviews.completed_at),
      })
      .from(cloud_agent_code_reviews)
      .where(
        and(
          inArray(cloud_agent_code_reviews.owned_by_organization_id, orgIds),
          eq(cloud_agent_code_reviews.status, 'completed')
        )
      )
      .groupBy(cloud_agent_code_reviews.owned_by_organization_id),
    kiloclawUserIds.length > 0
      ? db
          .selectDistinct({ user_id: kiloclaw_instances.user_id })
          .from(kiloclaw_instances)
          .where(
            and(
              inArray(kiloclaw_instances.user_id, kiloclawUserIds),
              isNull(kiloclaw_instances.destroyed_at)
            )
          )
      : Promise.resolve([]),
  ]);

  const latestReviewByOrg = new Map<string, string | null>();
  for (const review of latestReviews) {
    if (review.organization_id) {
      latestReviewByOrg.set(review.organization_id, review.last_completed_at ?? null);
    }
  }
  const usersWithKiloClawInstance = new Set(
    kiloclawRows.map(row => row.user_id).filter((id): id is string => !!id)
  );
  const hasGitHubIntegrationOrgs = new Set(
    workflowIntegrations.map(row => row.organization_id).filter((id): id is string => !!id)
  );
  const hasCodeReviewsEnabledOrgs = new Set(
    codeReviewConfigs
      .filter(row => row.organization_id && row.is_enabled === true)
      .map(row => row.organization_id as string)
  );

  return ossOrgs.map(org => {
    const email = org.owner_email ?? null;
    const hasKiloAccount = Boolean(org.has_kilo_account);
    const kiloUserId = org.owner_user_id ?? null;
    const monthlyCredits = org.settings.oss_monthly_credit_amount_microdollars;
    const hasGitHubIntegration = hasGitHubIntegrationOrgs.has(org.id);
    const hasCodeReviewsEnabled = hasCodeReviewsEnabledOrgs.has(org.id);
    const isOnboardingComplete = hasGitHubIntegration && hasCodeReviewsEnabled;
    const hasCompletedCodeReview = latestReviewByOrg.has(org.id);
    const lastCodeReviewDate = latestReviewByOrg.get(org.id) ?? null;
    const hasKiloClawInstance = kiloUserId ? usersWithKiloClawInstance.has(kiloUserId) : false;

    return {
      email,
      hasKiloAccount,
      kiloUserId,
      organizationId: org.id,
      organizationName: org.name,
      githubUrl: org.settings.oss_github_url ?? null,
      tier: org.settings.oss_sponsorship_tier ?? null,
      monthlyCreditsUsd: monthlyCredits ? monthlyCredits / 1_000_000 : null,
      lastResetAt: org.settings.oss_credits_last_reset_at ?? null,
      currentBalanceUsd: (org.total_microdollars_acquired - org.microdollars_used) / 1_000_000,
      createdAt: org.created_at,
      hasGitHubIntegration,
      hasCodeReviewsEnabled,
      isOnboardingComplete,
      hasCompletedCodeReview,
      lastCodeReviewDate,
      hasKiloClawInstance,
    };
  });
}

const BASE_SELECT_FIELDS = {
  id: organizations.id,
  name: organizations.name,
  settings: organizations.settings,
  total_microdollars_acquired: organizations.total_microdollars_acquired,
  microdollars_used: organizations.microdollars_used,
  created_at: organizations.created_at,
};

export async function fetchOssSponsorshipListPage(params: {
  limit: number;
  offset: number;
  filters: OssSponsorshipListFilters;
}): Promise<{
  items: OssSponsorshipItem[];
  total: number;
  limit: number;
  offset: number;
}> {
  const { limit, offset, filters } = params;
  const parts = buildOssSponsorshipQueryParts(filters);
  const sortOrder =
    parts.sortDirection === 'asc' ? asc(parts.sortExpression) : desc(parts.sortExpression);

  const ossOrgs = await db
    .select({
      ...BASE_SELECT_FIELDS,
      owner_email: parts.ownerEmailSql,
      owner_user_id: parts.ownerUserIdSql,
      has_kilo_account: parts.hasKiloAccountSql,
      total_count: sql<number>`count(*) over()`,
    })
    .from(organizations)
    .where(parts.where)
    .orderBy(sortOrder, desc(organizations.created_at), desc(organizations.id))
    .limit(limit)
    .offset(offset);

  if (ossOrgs.length === 0) {
    let total = 0;
    if (offset > 0) {
      const [countRow] = await db
        .select({ total: sql<number>`count(*)` })
        .from(organizations)
        .where(parts.where);
      total = Number(countRow?.total ?? 0);
    }
    return { items: [], total, limit, offset };
  }

  const total = Number(ossOrgs[0].total_count);
  const items = await enrichOssSponsorshipRows(ossOrgs);
  return { items, total, limit, offset };
}

export async function fetchOssSponsorshipKeysetPage(params: {
  limit: number;
  cursor: OssSponsorshipKeysetCursor | null;
  filters: OssSponsorshipListFilters;
}): Promise<OssSponsorshipKeysetPage> {
  const { limit, cursor, filters } = params;
  const parts = buildOssSponsorshipQueryParts(filters);
  const where = cursor
    ? and(
        parts.where,
        buildOssSponsorshipKeysetCondition({
          sortField: parts.sortField,
          sortDirection: parts.sortDirection,
          sortExpression: parts.sortExpression,
          cursor,
        })
      )
    : parts.where;
  const sortOrder =
    parts.sortDirection === 'asc' ? asc(parts.sortExpression) : desc(parts.sortExpression);
  const orderBy =
    parts.sortField === 'createdAt'
      ? [sortOrder, desc(organizations.id)]
      : [sortOrder, desc(organizations.created_at), desc(organizations.id)];

  const rows = await db
    .select({
      ...BASE_SELECT_FIELDS,
      owner_email: parts.ownerEmailSql,
      owner_user_id: parts.ownerUserIdSql,
      has_kilo_account: parts.hasKiloAccountSql,
      sort_key: sql<string>`(${parts.sortExpression})::text`,
      created_at_text: sql<string>`${organizations.created_at}::text`,
    })
    .from(organizations)
    .where(where)
    .orderBy(...orderBy)
    .limit(limit + 1);

  const hasMore = rows.length > limit;
  const pageRows = hasMore ? rows.slice(0, limit) : rows;
  const items = await enrichOssSponsorshipRows(pageRows);
  const lastRow = pageRows.at(-1);
  const nextCursor =
    hasMore && lastRow
      ? { sortKey: lastRow.sort_key, createdAt: lastRow.created_at_text, id: lastRow.id }
      : null;

  return { items, nextCursor, hasMore };
}
