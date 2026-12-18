import { adminProcedure, createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { kilocode_users } from '@kilocode/db/schema';
import { unblockBulkBlockedUsers } from '@/lib/abuse/bulkBlock';
import {
  recordAdminActions,
  userActionTarget,
} from '@kilocode/web-shared/lib/admin/admin-action-audit';
import { sql, count, isNotNull, desc, eq } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import * as z from 'zod';

const BulkBlockRowSchema = z.object({
  blocked_reason: z.string().trim().min(1),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  blocked_by_kilo_user_id: z.string().min(1).nullable(),
});

export const adminBulkBlockRouter = createTRPCRouter({
  recentBlocks: adminProcedure.query(async () => {
    const blockedByUser = alias(kilocode_users, 'blocked_by_user');
    const blockedDate = sql<string>`DATE(COALESCE(${kilocode_users.blocked_at}, ${kilocode_users.updated_at}))`;

    const recentBlocks = db
      .select({
        blocked_reason: kilocode_users.blocked_reason,
        date: blockedDate.as('date'),
        blocked_by_kilo_user_id: kilocode_users.blocked_by_kilo_user_id,
        blocked_count: count().as('blocked_count'),
      })
      .from(kilocode_users)
      .where(isNotNull(kilocode_users.blocked_reason))
      .groupBy(kilocode_users.blocked_reason, blockedDate, kilocode_users.blocked_by_kilo_user_id)
      .orderBy(desc(blockedDate))
      .limit(200)
      .as('recent_blocks');

    const rows = await db
      .select({
        blocked_reason: recentBlocks.blocked_reason,
        date: recentBlocks.date,
        blocked_by_kilo_user_id: recentBlocks.blocked_by_kilo_user_id,
        blocked_by_email: blockedByUser.google_user_email,
        blocked_count: sql<number>`${recentBlocks.blocked_count}`.mapWith(Number),
      })
      .from(recentBlocks)
      .leftJoin(blockedByUser, eq(recentBlocks.blocked_by_kilo_user_id, blockedByUser.id))
      .orderBy(desc(recentBlocks.date));

    return rows.map(r => ({
      blocked_reason: r.blocked_reason ?? '',
      date: r.date,
      blocked_by_kilo_user_id: r.blocked_by_kilo_user_id,
      blocked_by_email: r.blocked_by_email,
      blocked_count: r.blocked_count,
    }));
  }),

  unblockRecentBlock: adminProcedure
    .meta({ adminAudit: { kind: 'handler', actions: ['user.unblock'] } })
    .input(BulkBlockRowSchema)
    .mutation(async ({ input, ctx }) => {
      const { updatedCount, unblockedUserIds } = await unblockBulkBlockedUsers(
        input.blocked_reason,
        input.date,
        input.blocked_by_kilo_user_id
      );

      // Unblocking clears the block attribution columns, so record one audit row
      // per user with the block group that was lifted, or one summary row when
      // the group matched nobody.
      const metadata = {
        bulk: true,
        previousBlockedReason: input.blocked_reason,
        previousBlockedDate: input.date,
        previousBlockedByKiloUserId: input.blocked_by_kilo_user_id,
      };
      await recordAdminActions(
        ctx,
        unblockedUserIds.length > 0
          ? unblockedUserIds.map(userId => ({
              action: 'user.unblock' as const,
              target: userActionTarget(userId),
              message: 'Unblocked user via bulk unblock',
              metadata,
            }))
          : [
              {
                action: 'user.unblock' as const,
                target: null,
                message: 'Unblocked users via bulk unblock: no users affected',
                metadata,
              },
            ]
      );

      return { updatedCount };
    }),
});
