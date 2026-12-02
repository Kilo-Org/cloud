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

/**
 * SQL that is true for an organization flagged as a sales demo, from its
 * `settings` jsonb column or alias, and false when the flag is absent or the
 * settings are NULL. It does not look at `deleted_at`: a deleted demo
 * organization keeps its last synthetic usage rows.
 */
export function isSalesDemoSettings(settings: SQL): SQL<boolean> {
  return sql<boolean>`COALESCE(${settings}->>'is_sales_demo' = 'true', false)`;
}
