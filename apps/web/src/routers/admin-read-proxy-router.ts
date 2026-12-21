import {
  INTERNAL_READ_PROXY_DEFAULT_TTL_DAYS,
  InternalReadProxyKnownServiceSchema,
  InternalReadProxyR2AllowedBucketsSchema,
  InternalReadProxyServiceSchema,
  InternalReadProxyTokenIdSchema,
  InternalReadProxyTokenNameSchema,
  InternalReadProxyTtlDaysSchema,
  requireInternalReadProxyR2BucketBinding,
} from '@kilocode/sts-contracts';
import { recordAdminAction } from '@kilocode/web-shared/lib/admin/admin-action-audit';
import { UTS_STEP_UP_REQUIRED_MESSAGE } from '@kilocode/web-shared/lib/admin/admin-step-up-messages';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import { revokeInternalReadProxyForSubjects } from '@kilocode/web-shared/lib/uts-bff/web-authority-outbox';
import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import {
  InternalReadProxyClientError,
  InternalReadProxyStepUpRequiredError,
  listInternalReadProxyTokens,
  mintInternalReadProxyToken,
  revokeInternalReadProxyToken,
} from '@/lib/internal-read-proxy/client';
import { deliverReadProxyRevocationRow } from '@/lib/internal-read-proxy/revocation-outbox';
import { internalReadProxyProcedure, superadminProcedure } from '@/lib/trpc/admin-procedures';

function toTrpcError(error: unknown, operation: 'list' | 'mint' | 'revoke'): never {
  if (error instanceof InternalReadProxyStepUpRequiredError) {
    throw new TRPCError({ code: 'FORBIDDEN', message: UTS_STEP_UP_REQUIRED_MESSAGE });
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
    if (error.status >= 500) {
      let message = 'internal-read-proxy is temporarily unavailable; retrying is safe.';
      if (error.reason === 'not_configured') {
        message = 'internal-read-proxy is not configured.';
      } else if (operation === 'mint') {
        message =
          error.reason === 'upstream'
            ? 'internal-read-proxy did not confirm whether the token was minted. Refresh the token list and revoke any unclaimed token before retrying.'
            : 'Could not authenticate the mint request; no token was minted. Retrying is safe.';
      }
      throw new TRPCError({ code: 'SERVICE_UNAVAILABLE', message, cause: error });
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
    .query(async ({ ctx, input }) => {
      try {
        const result = await listInternalReadProxyTokens(
          ctx,
          input?.service === undefined ? {} : { service: input.service }
        );
        if (result.status !== 'listed') {
          throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: result.status });
        }
        return { tokens: result.tokens };
      } catch (error) {
        if (error instanceof TRPCError) throw error;
        toTrpcError(error, 'list');
      }
    }),

  mintToken: internalReadProxyProcedure
    .meta({ adminAudit: { kind: 'handler', actions: ['internal_read_proxy.token.minted'] } })
    .input(
      z
        .object({
          service: InternalReadProxyServiceSchema.default('db'),
          name: InternalReadProxyTokenNameSchema,
          ttlDays: InternalReadProxyTtlDaysSchema.default(INTERNAL_READ_PROXY_DEFAULT_TTL_DAYS),
          allowedBuckets: InternalReadProxyR2AllowedBucketsSchema.optional(),
        })
        .superRefine(requireInternalReadProxyR2BucketBinding)
    )
    .mutation(async ({ ctx, input }) => {
      let minted;
      try {
        minted = await mintInternalReadProxyToken(ctx, {
          service: input.service,
          name: input.name,
          ttlDays: input.ttlDays,
          ...(input.allowedBuckets === undefined ? {} : { allowedBuckets: input.allowedBuckets }),
          permissionGeneration: ctx.user.internal_read_proxy_generation,
        });
      } catch (error) {
        toTrpcError(error, 'mint');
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
          permissionGeneration: ctx.user.internal_read_proxy_generation,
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
          ctx,
          input.service === undefined
            ? { tokenId: input.tokenId }
            : { tokenId: input.tokenId, service: input.service }
        );
      } catch (error) {
        toTrpcError(error, 'revoke');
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
      const rows = await db.transaction(async tx =>
        revokeInternalReadProxyForSubjects(tx, [input.targetUserId], input.reason, {
          unconditional: true,
        })
      );
      const updated = rows[0];
      if (!updated) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'user_not_found' });
      }
      const outcome = await deliverReadProxyRevocationRow(
        {
          id: updated.operationId,
          user_id: updated.userId,
          target_generation: updated.generation,
          reason: input.reason,
        },
        { deadlineMs: Date.now() + 8_000 }
      ).catch((): 'failed' => 'failed');
      const deliveredThisRow = outcome === 'delivered';
      await recordAdminAction(ctx, {
        action: 'internal_read_proxy.subject.revoked',
        target: { type: 'user', id: input.targetUserId },
        message: 'Emergency-revoked all internal read-proxy tokens for user',
        metadata: {
          targetGeneration: updated.generation,
          operationId: updated.operationId,
          reason: input.reason,
          delivered: deliveredThisRow,
        },
      });
      return {
        targetGeneration: updated.generation,
        delivered: deliveredThisRow,
      };
    }),
});
