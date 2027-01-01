import { inArray, sql } from 'drizzle-orm';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { isSalesDemoSettings } from '@kilocode/web-shared/lib/organizations/sales-demo-settings';
import {
  compute_usage_charge,
  credit_transactions,
  exa_monthly_usage,
  exa_usage_log,
  microdollar_usage,
  organization_invitations,
  organization_memberships,
  organization_user_limits,
  organization_user_usage,
  organizations,
  sales_demo_spend_ledger,
} from '@kilocode/db/schema';
import { deleteUsageRows } from '@kilocode/db/microdollar-usage-v2';

export async function deleteAllSalesDemoOrgs(): Promise<void> {
  const rows = await db
    .select({ id: organizations.id })
    .from(organizations)
    .where(isSalesDemoSettings(sql`${organizations.settings}`));
  const ids = rows.map(row => row.id);
  if (ids.length === 0) return;
  await db.delete(credit_transactions).where(inArray(credit_transactions.organization_id, ids));
  await deleteUsageRows(db, inArray(microdollar_usage.organization_id, ids));
  await db
    .delete(organization_user_usage)
    .where(inArray(organization_user_usage.organization_id, ids));
  await db
    .delete(organization_user_limits)
    .where(inArray(organization_user_limits.organization_id, ids));
  await db.delete(exa_usage_log).where(inArray(exa_usage_log.organization_id, ids));
  await db.delete(exa_monthly_usage).where(inArray(exa_monthly_usage.organization_id, ids));
  await db.delete(compute_usage_charge).where(inArray(compute_usage_charge.organization_id, ids));
  await db
    .delete(organization_invitations)
    .where(inArray(organization_invitations.organization_id, ids));
  await db
    .delete(organization_memberships)
    .where(inArray(organization_memberships.organization_id, ids));
  await db
    .delete(sales_demo_spend_ledger)
    .where(inArray(sales_demo_spend_ledger.organization_id, ids));
  await db.delete(organizations).where(inArray(organizations.id, ids));
}
