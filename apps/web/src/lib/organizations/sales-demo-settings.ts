import { sql, type SQL } from 'drizzle-orm';

export const SALES_DEMO_REMAINING_MICRODOLLARS = 25_030_000;

export function demoOrganizationSettings(now: Date) {
  return {
    enable_usage_limits: true,
    code_indexing_enabled: true,
    suppress_trial_messaging: true,
    recommendations_digest_enabled: true,
    is_sales_demo: true,
    sales_demo_last_reset_at: now.toISOString(),
  };
}

export {
  defaultOrganizationOrderBy,
  isSalesDemoSettings,
} from '@kilocode/web-shared/lib/organizations/sales-demo-settings';
export { isSalesDemoOrganizationSettings } from './sales-demo-sort';

/**
 * Matches the retained legacy partial unique index predicate
 * `(settings->>'is_sales_demo')::boolean = true` without casting the text, so
 * malformed legacy values cannot abort the query on any PostgreSQL version.
 * The accepted tokens are the truthy inputs PostgreSQL's boolean parser accepts.
 */
export function isLegacyTruthySalesDemoSettings(settings: SQL): SQL<boolean> {
  return sql<boolean>`COALESCE(lower(btrim(${settings}->>'is_sales_demo', chr(9) || chr(10) || chr(11) || chr(12) || chr(13) || chr(32))) IN ('true', 't', 'tr', 'tru', 'yes', 'ye', 'y', 'on', '1'), false)`;
}
