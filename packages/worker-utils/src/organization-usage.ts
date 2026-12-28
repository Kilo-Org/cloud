import { toMicrodollars } from './microdollars';
import type { WorkerDb } from '@kilocode/db/client';
import type {
  MicrodollarUsage,
  Organization,
  OrganizationUserLimitType,
} from '@kilocode/db/schema';
import type { OrganizationSettings } from '@kilocode/db/schema-types';
import {
  kilocode_users,
  organization_user_usage,
  organizations,
  organization_memberships,
} from '@kilocode/db/schema';
import { sql, type SQL, type SQLChunk } from 'drizzle-orm';
import {
  directOrganizationMembershipCondition,
  liveOrganizationCondition,
} from './organization-membership';

export type OrganizationTransaction = Parameters<Parameters<WorkerDb['transaction']>[0]>[0];

export type OrganizationUsageMutationResult = {
  crossedMinimumBalance: boolean;
  recipients: string[];
  minimumBalanceMicrodollars: number | null;
  autoTopUpOrganization?: Pick<
    Organization,
    'id' | 'auto_top_up_enabled' | 'total_microdollars_acquired' | 'microdollars_used'
  >;
};

/**
 * A result for a call that recorded no balance effect. Each call returns its own
 * object, so a caller that appends to `recipients` cannot change what a later
 * call receives.
 */
export function emptyOrganizationUsageResult(): OrganizationUsageMutationResult {
  return {
    crossedMinimumBalance: false,
    recipients: [],
    minimumBalanceMicrodollars: null,
  };
}

/**
 * Combines the results of several debits for one organization: a crossing alert is never lost by
 * a later non-crossing debit, and the latest auto-top-up snapshot wins.
 */
export function mergeOrganizationUsage(
  previous: OrganizationUsageMutationResult,
  next: OrganizationUsageMutationResult
): OrganizationUsageMutationResult {
  const crossing = previous.crossedMinimumBalance ? previous : next;
  const autoTopUpOrganization = next.autoTopUpOrganization ?? previous.autoTopUpOrganization;
  return {
    crossedMinimumBalance: previous.crossedMinimumBalance || next.crossedMinimumBalance,
    recipients: crossing.recipients,
    minimumBalanceMicrodollars: crossing.minimumBalanceMicrodollars,
    ...(autoTopUpOrganization ? { autoTopUpOrganization } : {}),
  };
}

export type OrganizationUsageMutationInput = Pick<
  MicrodollarUsage,
  'kilo_user_id' | 'organization_id' | 'cost' | 'created_at'
>;

export type OrganizationUsageMutationTarget = OrganizationUsageMutationInput & {
  organization_id: string;
};

export type OrganizationBalanceRow = {
  total_microdollars_acquired: bigint | number;
  previous_microdollars_used: bigint | number;
  new_microdollars_used: bigint | number;
  settings: OrganizationSettings | null;
  auto_top_up_enabled: boolean;
};

type SqlChunkPart = SQL | string | number;

/**
 * Joins prebuilt SQL fragments with per-call values. Reusing static fragments
 * keeps the hot usage path from allocating a `StringChunk` per literal segment
 * on every charge; raw primitives are compiled as bind parameters just like
 * `sql` template interpolations.
 */
function composeSql(parts: SqlChunkPart[]): SQL {
  return sql.join(parts as SQLChunk[]);
}

const alwaysApplyPredicate = sql`true`;

// Resolved on first use rather than at module load so importing this module
// does not invoke every dependency during module evaluation.
let liveOrganizationSql: SQL | undefined;
function organizationLiveCondition(): SQL {
  return (liveOrganizationSql ??= liveOrganizationCondition(organizations));
}

const memberUsageStart = sql`member_usage AS (
  INSERT INTO ${organization_user_usage} (
    organization_id,
    kilo_user_id,
    usage_date,
    limit_type,
    microdollar_usage,
    created_at,
    updated_at
  )
  SELECT
    `;
const memberUsageComma = sql`,
    `;
const memberUsagePeriodFields = sql`,
    period.usage_date,
    period.limit_type,
    `;
const memberUsageFromValues = sql`,
    NOW(),
    NOW()
  FROM (
    VALUES
      (`;
const memberUsageAfterDailyType = sql`, (`;
const memberUsageAfterDailyDate = sql`::timestamptz AT TIME ZONE 'UTC')::date, false),
      (
        `;
const memberUsageAfterMonthlyType = sql`,
        date_trunc('month', `;
const memberUsageAfterMonthlyDate = sql`::timestamptz AT TIME ZONE 'UTC')::date,
        true
      )
  ) AS period(limit_type, usage_date, bot_only)
  WHERE EXISTS (
    SELECT 1
    FROM ${organization_memberships}
    WHERE `;
const memberUsageAfterMembership = sql`
  )
    AND EXISTS (
      SELECT 1
      FROM ${organizations}
      WHERE ${organizations.id} = `;
const memberUsageBeforeOrganizationLive = sql`
        AND `;
const memberUsageAfterOrganizationLive = sql`
    )
    AND (
      NOT period.bot_only
      OR EXISTS (
        SELECT 1
        FROM ${kilocode_users}
        WHERE ${kilocode_users.id} = `;
const memberUsageAfterUserId = sql`
          AND ${kilocode_users.is_bot} = true
      )
    )
    AND (`;
const memberUsageBeforeCostIncrement = sql`)
  ORDER BY period.limit_type, period.usage_date
  ON CONFLICT (organization_id, kilo_user_id, limit_type, usage_date)
  DO UPDATE SET
    microdollar_usage = ${organization_user_usage.microdollar_usage} + `;
const memberUsageEnd = sql`,
    updated_at = NOW()
  RETURNING 1
)`;

/**
 * Builds the `member_usage` CTE that upserts the member's daily/monthly usage
 * rows ahead of the organization balance update. Callers can gate it with an
 * extra predicate (for example, only when a Kilo Pass debit was inserted).
 */
export function organizationUsageMemberCte(
  usage: OrganizationUsageMutationTarget,
  applyPredicate: SQL = alwaysApplyPredicate
): SQL {
  const { cost, kilo_user_id, organization_id, created_at } = usage;
  const dailyLimitType: OrganizationUserLimitType = 'daily';
  const monthlyLimitType: OrganizationUserLimitType = 'monthly';
  return composeSql([
    memberUsageStart,
    organization_id,
    memberUsageComma,
    kilo_user_id,
    memberUsagePeriodFields,
    cost,
    memberUsageFromValues,
    dailyLimitType,
    memberUsageAfterDailyType,
    created_at,
    memberUsageAfterDailyDate,
    monthlyLimitType,
    memberUsageAfterMonthlyType,
    created_at,
    memberUsageAfterMonthlyDate,
    directOrganizationMembershipCondition({
      organizationId: organization_id,
      kiloUserId: kilo_user_id,
    }),
    memberUsageAfterMembership,
    organization_id,
    memberUsageBeforeOrganizationLive,
    organizationLiveCondition(),
    memberUsageAfterOrganizationLive,
    kilo_user_id,
    memberUsageAfterUserId,
    applyPredicate,
    memberUsageBeforeCostIncrement,
    cost,
    memberUsageEnd,
  ]);
}

const balanceUpdateStart = sql`updated_organization AS (
  UPDATE ${organizations}
  SET
    microdollars_used = ${organizations.microdollars_used} + `;
const balanceUpdateAfterUsed = sql`,
    microdollars_balance = ${organizations.microdollars_balance} - `;
const balanceUpdateWhere = sql`,
    updated_at = NOW()
  WHERE ${organizations.id} = `;
const balanceUpdateApplyPredicate = sql`
    AND (SELECT count(*) FROM member_usage) >= 0
    AND (`;
const balanceUpdateReturning = sql`)
  RETURNING
    ${organizations.total_microdollars_acquired} AS total_microdollars_acquired,
    ${organizations.microdollars_used} - `;
const balanceUpdateEnd = sql` AS previous_microdollars_used,
    ${organizations.microdollars_used} AS new_microdollars_used,
    ${organizations.settings} AS settings,
    ${organizations.auto_top_up_enabled} AS auto_top_up_enabled
)`;

/**
 * Builds the `updated_organization` CTE that applies the charge to the
 * organization balance. It reads the member_usage result so PostgreSQL completes
 * the usage upsert before locking the organization row.
 */
export function organizationUsageBalanceUpdateCte(
  usage: OrganizationUsageMutationTarget,
  applyPredicate: SQL = alwaysApplyPredicate
): SQL {
  const { cost, organization_id } = usage;
  return composeSql([
    balanceUpdateStart,
    cost,
    balanceUpdateAfterUsed,
    cost,
    balanceUpdateWhere,
    organization_id,
    balanceUpdateApplyPredicate,
    applyPredicate,
    balanceUpdateReturning,
    cost,
    balanceUpdateEnd,
  ]);
}

export function organizationUsageResultFromBalanceRow(
  usage: OrganizationUsageMutationTarget,
  row: OrganizationBalanceRow | undefined
): OrganizationUsageMutationResult {
  if (!row) return emptyOrganizationUsageResult();
  const orgData = {
    ...row,
    total_microdollars_acquired: Number(row.total_microdollars_acquired),
    previous_microdollars_used: Number(row.previous_microdollars_used),
    new_microdollars_used: Number(row.new_microdollars_used),
  };

  const currentBalance = orgData.total_microdollars_acquired - orgData.previous_microdollars_used;
  const newBalance = orgData.total_microdollars_acquired - orgData.new_microdollars_used;
  const minimumBalance = orgData.settings?.minimum_balance
    ? toMicrodollars(orgData.settings.minimum_balance)
    : null;
  const crossedMinimumBalance =
    minimumBalance != null && currentBalance >= minimumBalance && newBalance < minimumBalance;
  const recipients = crossedMinimumBalance
    ? (orgData.settings?.minimum_balance_alert_email ?? [])
    : [];

  return {
    crossedMinimumBalance,
    recipients,
    minimumBalanceMicrodollars: minimumBalance,
    ...(usage.cost > 0 && orgData.auto_top_up_enabled
      ? {
          autoTopUpOrganization: {
            id: usage.organization_id,
            auto_top_up_enabled: orgData.auto_top_up_enabled,
            total_microdollars_acquired: orgData.total_microdollars_acquired,
            microdollars_used: orgData.new_microdollars_used,
          },
        }
      : {}),
  };
}

/**
 * Charges the organization for one usage row and records the member's daily
 * usage against the organization's per-user limit.
 *
 * The balance update is authoritative for the charge. It runs for every usage
 * that names an organization, including a soft-deleted organization and a
 * caller who holds no membership row. The per-user daily row is derived from
 * that charge, so it accrues only for a direct membership in a live
 * organization — the same two conditions the read paths apply. The result
 * reports the balance effects only; it does not say whether the per-user row
 * was written.
 *
 * Both rows are hot under concurrent usage, so both writes run in one statement:
 * the transaction holds them for one round trip instead of two. The balance
 * update reads the per-user upsert's result, which makes PostgreSQL finish the
 * upsert before it locks the `organizations` row. That keeps the lock order
 * `organization_user_usage` then `organizations`.
 */
const mutationUsagePrefix = sql`WITH `;
const mutationUsageSeparator = sql`, `;
const mutationUsageSelect = sql`
    SELECT
      total_microdollars_acquired,
      previous_microdollars_used,
      new_microdollars_used,
      settings,
      auto_top_up_enabled
    FROM updated_organization
  `;

export async function mutateOrganizationUsage(
  tx: OrganizationTransaction,
  usage: OrganizationUsageMutationInput
): Promise<OrganizationUsageMutationResult> {
  if (!usage.organization_id) return emptyOrganizationUsageResult();
  const target = { ...usage, organization_id: usage.organization_id };

  const balanceResult = await tx.execute<OrganizationBalanceRow>(
    composeSql([
      mutationUsagePrefix,
      organizationUsageMemberCte(target),
      mutationUsageSeparator,
      organizationUsageBalanceUpdateCte(target),
      mutationUsageSelect,
    ])
  );

  return organizationUsageResultFromBalanceRow(target, balanceResult.rows[0]);
}
