import { sql, type SQL, type SQLWrapper } from 'drizzle-orm';

import {
  billingOrganization,
  billingOrganizationJoin,
} from '@kilocode/db/organization-entitlement';
import type { MaintenanceWindowAudience } from '@kilocode/db/schema-types';

export const MILLISECONDS_PER_HOUR = 60 * 60 * 1000;

export type MaintenanceWindowTimingFields = {
  starts_at: Date | string;
  ends_at: Date | string;
  notice_lead_hours: number;
};

export type MaintenanceWindowTimingColumns = {
  starts_at: SQLWrapper;
  ends_at: SQLWrapper;
  notice_lead_hours: SQLWrapper;
};

/**
 * Audience rule shared by the web banner/query and the extension/CLI
 * notification generator: an 'all' window is for every signed-in user, while
 * an 'enterprise' window is only for members of an enterprise-plan org.
 */
export function isMaintenanceWindowVisibleToPlans(
  audience: MaintenanceWindowAudience,
  organizationPlans: readonly string[]
): boolean {
  return audience === 'all' || organizationPlans.includes('enterprise');
}

/**
 * Whether a maintenance window is active at the given instant. It opens at the
 * lead-time boundary (inclusive) and closes at ends_at (exclusive).
 */
export function isMaintenanceWindowActiveAt(
  window: MaintenanceWindowTimingFields,
  nowMs: number
): boolean {
  const startsAtMs = new Date(window.starts_at).getTime();
  const endsAtMs = new Date(window.ends_at).getTime();
  return startsAtMs <= nowMs + window.notice_lead_hours * MILLISECONDS_PER_HOUR && endsAtMs > nowMs;
}

function timestamptz(value: Date | string): SQL {
  return sql`${typeof value === 'string' ? value : value.toISOString()}::timestamptz`;
}

/** SQL form of the inclusive lead-time opening boundary. */
export function maintenanceWindowLeadTimeOpenSql(
  window: MaintenanceWindowTimingColumns,
  now: Date | string
): SQL {
  return sql`${window.starts_at} <= ${timestamptz(now)} + (${window.notice_lead_hours} * interval '1 hour')`;
}

/** SQL form of the exclusive end boundary. */
export function maintenanceWindowNotEndedSql(
  window: MaintenanceWindowTimingColumns,
  now: Date | string
): SQL {
  return sql`${window.ends_at} > ${timestamptz(now)}`;
}

/** SQL form of the full active-window rule shared by all maintenance queries. */
export function maintenanceWindowActiveSql(
  window: MaintenanceWindowTimingColumns,
  now: Date | string
): SQL {
  return sql`${maintenanceWindowLeadTimeOpenSql(window, now)} AND ${maintenanceWindowNotEndedSql(window, now)}`;
}

export type MaintenanceWindowAudienceSql = {
  join: SQL;
  predicate: SQL;
};

/**
 * SQL form of the audience rule. Enterprise eligibility follows the live
 * billing organization (the membership organization itself or its live
 * parent), matching userHasEnterpriseOrganization and the notification plans.
 */
export function maintenanceWindowAudienceSql(
  audience: MaintenanceWindowAudience
): MaintenanceWindowAudienceSql {
  if (audience !== 'enterprise') {
    return { join: sql``, predicate: sql`true` };
  }
  const joinCondition = billingOrganizationJoin() ?? sql`false`;
  return {
    join: sql`LEFT JOIN organizations billing_organization ON ${joinCondition}`,
    predicate: sql`${billingOrganization.plan} = 'enterprise'`,
  };
}
