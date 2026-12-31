import { organizations } from '@kilocode/db/schema';
import { asc, desc, sql, type SQL } from 'drizzle-orm';

/**
 * SQL that is true for an organization flagged as a sales demo, from its
 * `settings` jsonb column or alias, and false when the flag is absent or the
 * settings are NULL. It does not look at `deleted_at`: a deleted demo
 * organization keeps its last synthetic usage rows.
 */
export function isSalesDemoSettings(settings: SQL): SQL<boolean> {
  return sql<boolean>`COALESCE(${settings}->'is_sales_demo' = 'true'::jsonb, false)`;
}

/**
 * Canonical default organization selection order: sales demos first, then the
 * oldest organization, with the id as a stable tie-breaker.
 */
export function defaultOrganizationOrderBy() {
  return [
    desc(isSalesDemoSettings(sql`${organizations.settings}`)),
    asc(organizations.created_at),
    asc(organizations.id),
  ] as const;
}
