import 'server-only';
import { and, asc, eq, gt, lte, sql } from 'drizzle-orm';

import { maintenance_windows } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { isMaintenanceWindowVisibleToPlans } from '@kilocode/web-shared/lib/maintenance/audience';
import { getUserOrganizationsWithSeats } from '@kilocode/web-shared/lib/organizations/organizations';
import { baseProcedure, createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';

/**
 * Maintenance windows whose lead time has opened and that have not ended.
 * Cancelled and completed windows never appear, and enterprise windows are
 * hidden from users outside an enterprise-plan organization.
 */
export const maintenanceRouter = createTRPCRouter({
  active: baseProcedure.query(async ({ ctx }) => {
    const nowIso = new Date().toISOString();
    const [windows, organizations] = await Promise.all([
      db
        .select({
          id: maintenance_windows.id,
          title: maintenance_windows.title,
          body: maintenance_windows.body,
          affected_services: maintenance_windows.affected_services,
          audience: maintenance_windows.audience,
          starts_at: maintenance_windows.starts_at,
          ends_at: maintenance_windows.ends_at,
        })
        .from(maintenance_windows)
        .where(
          and(
            eq(maintenance_windows.status, 'scheduled'),
            lte(
              maintenance_windows.starts_at,
              sql`${nowIso}::timestamptz + (${maintenance_windows.notice_lead_hours} * interval '1 hour')`
            ),
            gt(maintenance_windows.ends_at, nowIso)
          )
        )
        .orderBy(asc(maintenance_windows.starts_at)),
      getUserOrganizationsWithSeats(ctx.user.id),
    ]);

    const plans = organizations.map(organization => organization.plan);
    return windows.filter(window => isMaintenanceWindowVisibleToPlans(window.audience, plans));
  }),
});
