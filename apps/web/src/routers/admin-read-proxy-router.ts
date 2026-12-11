import {
  InternalReadProxyKnownServiceSchema,
  InternalReadProxyR2AllowedBucketsSchema,
  InternalReadProxyServiceSchema,
  InternalReadProxyTokenIdSchema,
  requireInternalReadProxyR2BucketBinding,
} from '@kilocode/sts-contracts';
import { internal_read_proxy_revocations, kilocode_users } from '@kilocode/db/schema';
import { recordAdminAction } from '@kilocode/web-shared/lib/admin/admin-action-audit';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import { TRPCError } from '@trpc/server';
import { eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  InternalReadProxyClientError,
  InternalReadProxyStepUpRequiredError,
  listInternalReadProxyTokens,
  mintInternalReadProxyToken,
  revokeInternalReadProxyToken,
} from '@/lib/internal-read-proxy/client';
import { drainPendingReadProxyRevocations } from '@/lib/internal-read-proxy/revocation-outbox';
import { internalReadProxyProcedure, superadminProcedure } from '@/lib/trpc/admin-procedures';

const TtlDaysSchema = z.union([z.literal(1), z.literal(7), z.literal(30)]);

function toTrpcError(error: unknown): never {
  if (error instanceof InternalReadProxyStepUpRequiredError) {
    throw new TRPCError({ code: 'FORBIDDEN', message: 'uts_step_up_required' });
  }
  if (error instanceof InternalReadProxyClientError) {
    if (error.status === 403) {
      throw new TRPCError({ code: 'FORBIDDEN', message: error.code });
    }
    if (error.status === 409) {
      throw new TRPCError({ code: 'CONFLICT', message: error.code });
    }
    if (error.status === 400) {
      throw new TRPCError({ code: 'BAD_REQUEST', message: error.code });
    }
    throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: error.code });
  }
  throw error;
}

export const adminReadProxyRouter = createTRPCRouter({
  listTokens: internalReadProxyProcedure
    // Omitting `service` lists the caller's tokens across every service, disabled ones included,
    // so a token minted before a service was disabled stays visible and revocable.
    .input(z.object({ service: InternalReadProxyKnownServiceSchema.optional() }).optional())
    .query(async ({ input }) => {
      try {
        const result = await listInternalReadProxyTokens(
          input?.service === undefined ? {} : { service: input.service }
        );
        if (result.status !== 'listed') {
          throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: result.status });
        }
        return { tokens: result.tokens };
      } catch (error) {
        if (error instanceof TRPCError) throw error;
        toTrpcError(error);
      }
    }),

  mintToken: internalReadProxyProcedure
    .meta({ adminAudit: { kind: 'handler', actions: ['internal_read_proxy.token.minted'] } })
    .input(
      z
        .object({
          service: InternalReadProxyServiceSchema.default('db'),
          name: z.string().trim().min(1).max(80),
          ttlDays: TtlDaysSchema.default(7),
          allowedBuckets: InternalReadProxyR2AllowedBucketsSchema.optional(),
        })
        .superRefine(requireInternalReadProxyR2BucketBinding)
    )
    .mutation(async ({ ctx, input }) => {
      const actorId = ctx.user.id;
      const liveUser = await db.query.kilocode_users.findFirst({
        where: eq(kilocode_users.id, actorId),
        columns: {
          internal_read_proxy_generation: true,
        },
      });
      if (!liveUser) {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'user_not_found' });
      }
      let minted;
      try {
        minted = await mintInternalReadProxyToken({
          service: input.service,
          name: input.name,
          ttlDays: input.ttlDays,
          ...(input.allowedBuckets === undefined ? {} : { allowedBuckets: input.allowedBuckets }),
          permissionGeneration: liveUser.internal_read_proxy_generation,
        });
      } catch (error) {
        toTrpcError(error);
      }

      if (minted.status === 'limit_reached') {
        throw new TRPCError({
          code: 'CONFLICT',
          message: `Maximum active tokens reached (${minted.maxActive}). Revoke an existing token first.`,
        });
      }
      if (minted.status === 'forbidden') {
        throw new TRPCError({ code: 'FORBIDDEN', message: minted.reason });
      }
      if (minted.status !== 'minted') {
        throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: minted.status });
      }

      const { allowedBuckets } = minted.summary;
      await recordAdminAction(ctx, {
        action: 'internal_read_proxy.token.minted',
        target: { type: 'other', id: minted.summary.tokenId },
        message: 'Minted an internal read-proxy token',
        metadata: {
          service: minted.summary.service,
          ...(allowedBuckets === undefined ? {} : { allowedBuckets }),
          lastFour: minted.summary.lastFour,
          ttlDays: input.ttlDays,
          permissionGeneration: liveUser.internal_read_proxy_generation,
        },
      });

      return {
        token: minted.token,
        summary: minted.summary,
      };
    }),

  revokeToken: internalReadProxyProcedure
    .meta({ adminAudit: { kind: 'handler', actions: ['internal_read_proxy.token.revoked'] } })
    .input(
      z.object({
        tokenId: InternalReadProxyTokenIdSchema,
        // Names the ledger holding the token; omitted, the proxy searches every service.
        service: InternalReadProxyKnownServiceSchema.optional(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      let revoked;
      try {
        revoked = await revokeInternalReadProxyToken(
          input.service === undefined
            ? { tokenId: input.tokenId }
            : { tokenId: input.tokenId, service: input.service }
        );
      } catch (error) {
        toTrpcError(error);
      }
      if (revoked.status === 'not_found') {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'token_not_found' });
      }
      if (revoked.status !== 'revoked') {
        throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: revoked.status });
      }

      await recordAdminAction(ctx, {
        action: 'internal_read_proxy.token.revoked',
        target: { type: 'other', id: input.tokenId },
        message: 'Revoked an internal read-proxy token',
        metadata: { revokedCount: revoked.revokedCount },
      });

      return { revoked: true, revokedCount: revoked.revokedCount };
    }),

  revokeAllForUser: superadminProcedure
    .meta({ adminAudit: { kind: 'handler', actions: ['internal_read_proxy.subject.revoked'] } })
    .input(
      z.object({
        // Must stay <= 200 (stepUpOperationSchema targetId bound) so step-up proofs always bind targetUserId.
        targetUserId: z.string().min(1).max(200),
        reason: z
          .enum(['admin_demoted', 'permission_revoked', 'account_blocked', 'account_deleted'])
          .default('permission_revoked'),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const updated = await db.transaction(async tx => {
        const rows = await tx
          .update(kilocode_users)
          .set({
            internal_read_proxy_generation: sql`${kilocode_users.internal_read_proxy_generation} + 1`,
          })
          .where(eq(kilocode_users.id, input.targetUserId))
          .returning({ generation: kilocode_users.internal_read_proxy_generation });
        const row = rows[0];
        if (!row) return null;
        const [inserted] = await tx
          .insert(internal_read_proxy_revocations)
          .values({
            user_id: input.targetUserId,
            target_generation: row.generation,
            reason: input.reason,
          })
          .returning({ id: internal_read_proxy_revocations.id });
        return { generation: row.generation, operationId: inserted?.id ?? null };
      });
      if (!updated) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'user_not_found' });
      }
      const drain = await drainPendingReadProxyRevocations(20, {
        ...(updated.operationId !== null ? { targetOperationId: updated.operationId } : {}),
        deadlineMs: Date.now() + 8_000,
      }).catch(() => ({
        attempted: 0,
        delivered: 0,
        failed: 0,
        deliveredOperationIds: [] as string[],
      }));
      const deliveredThisRow =
        updated.operationId !== null && drain.deliveredOperationIds.includes(updated.operationId);
      await recordAdminAction(ctx, {
        action: 'internal_read_proxy.subject.revoked',
        target: { type: 'user', id: input.targetUserId },
        message: 'Emergency-revoked all internal read-proxy tokens for user',
        metadata: {
          targetGeneration: updated.generation,
          operationId: updated.operationId,
          reason: input.reason,
          delivered: deliveredThisRow,
          batchDelivered: drain.delivered,
        },
      });
      return {
        targetGeneration: updated.generation,
        delivered: deliveredThisRow,
      };
    }),
});
