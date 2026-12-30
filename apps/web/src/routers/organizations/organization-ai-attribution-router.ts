import 'server-only';
import { TRPCError } from '@trpc/server';
import { createTRPCRouter, baseProcedure } from '@kilocode/web-shared/lib/trpc/init';
import {
  OrganizationIdInputSchema,
  assertOrganizationSso,
  assertSignedOrganizationTarget,
  ensureMemberOrganizationAccess,
} from '@kilocode/web-shared/routers/organizations/utils';
import {
  ATTRIBUTION_ORGANIZATION_ROLES,
  AttributionsTrackRequestBody,
} from '@kilocode/worker-utils/ai-attribution-contracts';
import { AIAttributionServiceError, trackAIAttribution } from '@/lib/ai-attribution-service';

const TrackAttributionInputSchema = OrganizationIdInputSchema.extend(
  AttributionsTrackRequestBody.shape
);

type OrganizationAiAttributionContext = Parameters<typeof assertSignedOrganizationTarget>[0] &
  Parameters<typeof assertOrganizationSso>[0] & {
    user: { id: string };
  };

/**
 * The credential tenant, live membership, and live organization SSO policy decide before any
 * identity or attribution data is read or written. Membership is restricted to owner or member so
 * non-member staff, admin, and billing_manager roles never stand in for the worker's own org check.
 */
async function assertOrganizationAiAttributionAccess(
  ctx: OrganizationAiAttributionContext,
  organizationId: string
) {
  assertSignedOrganizationTarget(ctx, organizationId);
  const [membership, sso] = await Promise.allSettled([
    ensureMemberOrganizationAccess(ctx.user, organizationId, ATTRIBUTION_ORGANIZATION_ROLES),
    assertOrganizationSso(ctx, organizationId),
  ]);
  if (membership.status === 'rejected') throw membership.reason;
  if (sso.status === 'rejected') throw sso.reason;
  return membership.value;
}

/** Translates the Worker client's stable failure classes into tRPC codes without leaking details. */
function toTrackAttributionTrpcError(error: unknown): TRPCError {
  if (error instanceof TRPCError) return error;
  if (!(error instanceof AIAttributionServiceError)) {
    return new TRPCError({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Failed to track AI attribution',
      cause: error,
    });
  }
  const code =
    error.failure === 'bad_request'
      ? 'BAD_REQUEST'
      : error.failure === 'payload_too_large'
        ? 'PAYLOAD_TOO_LARGE'
        : error.failure === 'too_many_requests'
          ? 'TOO_MANY_REQUESTS'
          : 'INTERNAL_SERVER_ERROR';
  return new TRPCError({ code, message: error.message, cause: error });
}

export const organizationAiAttributionRouter = createTRPCRouter({
  whoami: baseProcedure.input(OrganizationIdInputSchema).query(async ({ ctx, input }) => {
    const organizationRole = await assertOrganizationAiAttributionAccess(ctx, input.organizationId);
    return {
      user_id: ctx.user.id,
      organization_id: input.organizationId,
      organization_role: organizationRole,
    };
  }),

  track: baseProcedure.input(TrackAttributionInputSchema).mutation(async ({ ctx, input }) => {
    const { organizationId, ...payload } = input;
    await assertOrganizationAiAttributionAccess(ctx, organizationId);
    try {
      return await trackAIAttribution({
        ...payload,
        user_id: ctx.user.id,
        organization_id: organizationId,
      });
    } catch (error) {
      throw toTrackAttributionTrpcError(error);
    }
  }),
});
