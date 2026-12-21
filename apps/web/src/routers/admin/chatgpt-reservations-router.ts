import { TRPCError } from '@trpc/server';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { blocked_openai_identities } from '@kilocode/db/schema';
import { inputFieldTarget } from '@kilocode/web-shared/lib/admin/admin-action-audit';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { adminProcedure, createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';

const reservationInput = z.strictObject({ reservationId: z.uuid() });

export const adminChatGptReservationsRouter = createTRPCRouter({
  lookup: adminProcedure
    .meta({
      adminAudit: {
        kind: 'exempt',
        reason: 'Mutation-typed read to keep reservation IDs out of request URLs',
      },
    })
    .input(reservationInput)
    .mutation(async ({ input }) => {
      const [reservation] = await db
        .select({
          reservationId: blocked_openai_identities.reservation_id,
          createdAt: blocked_openai_identities.created_at,
        })
        .from(blocked_openai_identities)
        .where(eq(blocked_openai_identities.reservation_id, input.reservationId));
      if (!reservation) return null;
      return { ...reservation, createdAt: new Date(reservation.createdAt).toISOString() };
    }),

  release: adminProcedure
    .meta({
      adminAudit: {
        kind: 'declarative',
        action: 'chatgpt.reservation.release',
        target: inputFieldTarget('other', 'reservationId'),
      },
    })
    .input(reservationInput)
    .mutation(async ({ input }) => {
      const [released] = await db
        .delete(blocked_openai_identities)
        .where(eq(blocked_openai_identities.reservation_id, input.reservationId))
        .returning({ reservationId: blocked_openai_identities.reservation_id });
      if (!released) {
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'This reservation is no longer active.',
        });
      }
      return released;
    }),
});
