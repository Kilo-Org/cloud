import { z } from 'zod';
import { TRPCError } from '@trpc/server';
import { analysisCreditAdmissionResultSchema } from '@kilocode/worker-utils/cloud-agent-next-client';
import { SECURITY_AGENT_PLATFORM } from '@kilocode/worker-utils/security-auto-analysis-policy';
import { authorizeBotSession, botGrantDenied } from '../../bot-work-grant.js';
import { validateBalanceOnly } from '../../balance-validation.js';
import { protectedProcedure } from '../auth.js';
import { getPgDb } from '../../db/pg.js';
import { assertHostedTenant, effectiveHostedTenant } from '../../hosted-tenant.js';
import {
  canonicalOrganizationUuidSchema,
  sameOrganizationId,
} from '../../shared/organization-id.js';
import { assertOrganizationMembership } from './organization-membership.js';

export { analysisCreditAdmissionResultSchema };

/**
 * Reads the credit admission that `initiateFromKilocodeSessionV2` will apply.
 *
 * A caller that performs paid work before it starts a session applies the same
 * admission rule first, so the payer decision is read once up front and again
 * by the mutation. This query is read-only - no session, no Durable Object, no
 * inference - and delegates to the same `validateBalanceOnly` the mutation
 * uses, so the payer rules, the minimum balance and the balance endpoint
 * selection stay in one place.
 *
 * Only a payer verdict is reported as such: 402 is insufficient credits. Every
 * other failure of the balance read, including an upstream refusal for an
 * organization the caller is not authorized for, is `unavailable`, so the
 * caller applies its existing retry classification rather than settling a
 * finding on a verdict this read cannot distinguish. The shared balance read
 * keeps one meaning for those failures because its other callers also gate
 * spending on it.
 */
export const getAnalysisCreditAdmission = protectedProcedure
  .input(z.object({ organizationId: canonicalOrganizationUuidSchema.optional() }).strict())
  .output(analysisCreditAdmissionResultSchema)
  .query(async ({ input, ctx }) => {
    const grant = ctx.botWorkGrant;
    if (grant) {
      if (
        grant.platform !== SECURITY_AGENT_PLATFORM ||
        !grant.launch ||
        !sameOrganizationId(input.organizationId, grant.binding.organizationId)
      )
        throw botGrantDenied();
      try {
        await authorizeBotSession({
          env: ctx.env,
          ctx: ctx.executionCtx,
          binding: grant.binding,
          phase: 'credit',
          sessionId: grant.launch.sessionId,
        });
        return { outcome: 'admitted' as const };
      } catch (error) {
        if (error instanceof TRPCError && error.code === 'PAYMENT_REQUIRED') {
          return { outcome: 'insufficient_credits' as const, message: error.message };
        }
        if (error instanceof TRPCError && error.code === 'SERVICE_UNAVAILABLE') {
          return { outcome: 'unavailable' as const, message: error.message };
        }
        throw error;
      }
    }
    assertHostedTenant(effectiveHostedTenant(ctx), input.organizationId);
    if (input.organizationId !== undefined) {
      await assertOrganizationMembership(getPgDb(ctx.env), ctx.userId, input.organizationId);
    }
    const balance = await validateBalanceOnly(
      ctx.authToken,
      input.organizationId,
      ctx.env,
      ctx.executionCtx
    );
    if (balance.success) {
      return { outcome: 'admitted' as const };
    }
    return balance.status === 402
      ? { outcome: 'insufficient_credits' as const, message: balance.message }
      : { outcome: 'unavailable' as const, message: balance.message };
  });
