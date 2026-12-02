import 'server-only';
import { and, asc, eq, gt, lte } from 'drizzle-orm';

import { maintenance_windows } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { baseProcedure, createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';

/**
 * Public, read-only maintenance state. The active window is one that has
 * started and has not ended; cancelled and completed windows never appear.
 */
export const maintenanceRouter = createTRPCRouter({
  active: baseProcedure.query(async () => {
    const nowIso = new Date().toISOString();
    return db
      .select({
        id: maintenance_windows.id,
        title: maintenance_windows.title,
        body: maintenance_windows.body,
        affected_services: maintenance_windows.affected_services,
        starts_at: maintenance_windows.starts_at,
        ends_at: maintenance_windows.ends_at,
      })
      .from(maintenance_windows)
      .where(
        and(
          eq(maintenance_windows.status, 'scheduled'),
          lte(maintenance_windows.starts_at, nowIso),
          gt(maintenance_windows.ends_at, nowIso)
        )
      )
      .orderBy(asc(maintenance_windows.starts_at));
  }),
});
