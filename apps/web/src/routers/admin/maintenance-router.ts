import { TRPCError } from '@trpc/server';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import * as z from 'zod';

import { db } from '@kilocode/web-shared/lib/drizzle';
import { maintenance_window_notifications, maintenance_windows } from '@kilocode/db/schema';
import { MaintenanceWindowAudience } from '@kilocode/db/schema-types';
import {
  inputFieldTarget,
  recordAdminAction,
} from '@kilocode/web-shared/lib/admin/admin-action-audit';
import { adminProcedure, createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import { invalidateActiveMaintenanceWindowsCache } from '@/routers/maintenance-router';

export const MaintenanceWindowInput = z
  .object({
    title: z.string().trim().min(1).max(200),
    body: z.string().trim().max(5_000).default(''),
    affected_services: z.array(z.string().trim().min(1).max(100)).min(1).max(20),
    starts_at: z.string().datetime(),
    ends_at: z.string().datetime(),
    notice_lead_hours: z.number().int().min(0).max(336).default(72),
    audience: MaintenanceWindowAudience.default('all'),
  })
  .refine(input => new Date(input.ends_at).getTime() > new Date(input.starts_at).getTime(), {
    message: 'ends_at must be after starts_at',
    path: ['ends_at'],
  });

export const adminMaintenanceRouter = createTRPCRouter({
  list: adminProcedure.query(async () => {
    const windows = await db
      .select()
      .from(maintenance_windows)
      .orderBy(desc(maintenance_windows.created_at))
      .limit(200);

    const windowIds = windows.map(window => window.id);
    const noticeCounts =
      windowIds.length > 0
        ? await db
            .select({
              window_id: maintenance_window_notifications.window_id,
              count: sql<number>`COUNT(*) FILTER (WHERE ${maintenance_window_notifications.sent_at} IS NOT NULL)::int`,
            })
            .from(maintenance_window_notifications)
            .where(
              and(
                inArray(maintenance_window_notifications.window_id, windowIds),
                eq(maintenance_window_notifications.kind, 'notice')
              )
            )
            .groupBy(maintenance_window_notifications.window_id)
        : [];
    const noticedByWindow = new Map(noticeCounts.map(row => [row.window_id, row.count]));

    return windows.map(window => ({
      ...window,
      noticed_recipients: noticedByWindow.get(window.id) ?? 0,
    }));
  }),

  create: adminProcedure
    .meta({ adminAudit: { kind: 'handler', actions: ['maintenance.create'] } })
    .input(MaintenanceWindowInput)
    .mutation(async ({ input, ctx }) => {
      const affectedServices = [...new Set(input.affected_services)];

      const [window] = await db
        .insert(maintenance_windows)
        .values({
          title: input.title,
          body: input.body,
          affected_services: affectedServices,
          starts_at: input.starts_at,
          ends_at: input.ends_at,
          notice_lead_hours: input.notice_lead_hours,
          audience: input.audience,
          status: 'scheduled',
          created_by: ctx.user.id,
        })
        .returning();

      invalidateActiveMaintenanceWindowsCache();

      await recordAdminAction(ctx, {
        action: 'maintenance.create',
        target: { type: 'other', id: window.id },
        message: `Created maintenance window: ${window.title}`,
        metadata: {
          startsAt: window.starts_at,
          endsAt: window.ends_at,
          audience: window.audience,
          noticeLeadHours: window.notice_lead_hours,
        },
      });

      return window;
    }),

  cancel: adminProcedure
    .meta({
      adminAudit: {
        kind: 'declarative',
        action: 'maintenance.cancel',
        target: inputFieldTarget('other', 'id'),
      },
    })
    .input(z.object({ id: z.string().uuid() }))
    .mutation(async ({ input }) => {
      const [updated] = await db
        .update(maintenance_windows)
        .set({ status: 'cancelled', cancelled_at: sql`now()` })
        .where(
          and(eq(maintenance_windows.id, input.id), eq(maintenance_windows.status, 'scheduled'))
        )
        .returning({ id: maintenance_windows.id });

      if (updated) {
        invalidateActiveMaintenanceWindowsCache();
        return { cancelled: true as const, status: 'cancelled' as const };
      }

      const [existing] = await db
        .select({ status: maintenance_windows.status })
        .from(maintenance_windows)
        .where(eq(maintenance_windows.id, input.id))
        .limit(1);
      if (!existing) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Maintenance window not found' });
      }
      return { cancelled: false as const, status: existing.status };
    }),
});
