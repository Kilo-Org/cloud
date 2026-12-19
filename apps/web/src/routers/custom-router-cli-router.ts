import { canManageOrganizationBilling } from '@kilocode/app-shared/organizations';
import {
  ClientEvalCaseRequestSchema,
  ClientEvalCaseResponseSchema,
  ClientEvalPlanRequestSchema,
  ClientEvalPlanResponseSchema,
  ClientEvalResultResponseSchema,
  ClientEvalResultUploadSchema,
  CustomRouterDecideRequestSchema,
  CustomRouterDecideResponseSchema,
  type CustomRouterAdminCaller,
  type CustomRouterErrorCode,
} from '@kilocode/auto-routing-contracts';
import {
  customRouterCliDecide,
  customRouterCliEvalCase,
  customRouterCliEvalPlan,
  customRouterCliEvalResult,
  type CustomRouterCliFailure,
  type CustomRouterCliResult,
} from '@kilocode/web-shared/lib/ai-gateway/auto-routing-admin-client';
import { baseProcedure, createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import { RetryAfterError } from '@kilocode/web-shared/lib/trpc/transport';
import {
  assertOrganizationSso,
  assertSignedOrganizationScope,
  ensureOrganizationAccess,
} from '@kilocode/web-shared/routers/organizations/utils';
import { TRPCError } from '@trpc/server';
import * as z from 'zod';

const organizationIdInput = z.uuid().toLowerCase().optional();

const DecideInput = CustomRouterDecideRequestSchema.extend({
  organizationId: organizationIdInput,
});
const EvalPlanInput = ClientEvalPlanRequestSchema.extend({
  organizationId: organizationIdInput,
});
const EvalCaseInput = ClientEvalCaseRequestSchema.extend({
  organizationId: organizationIdInput,
});
const EvalResultInput = ClientEvalResultUploadSchema.extend({
  organizationId: organizationIdInput,
});

/**
 * Resolves the organization context for this call. The credential's signed tenant decides first;
 * membership and live SSO policy decide next, and organization evals require a router editor role.
 */
async function resolveCallerOrganization(
  ctx: Parameters<typeof ensureOrganizationAccess>[0],
  organizationId: string | undefined,
  requireEditor: boolean
): Promise<string | null> {
  assertSignedOrganizationScope(ctx, organizationId);
  if (organizationId === undefined) return null;
  const role = await ensureOrganizationAccess(ctx, organizationId);
  await assertOrganizationSso(ctx, organizationId);
  if (requireEditor && !canManageOrganizationBilling(role)) {
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'Only organization owners, admins, and billing managers can run custom router evals',
    });
  }
  return organizationId;
}

const stableErrorMessages: Readonly<Record<CustomRouterErrorCode, string>> = {
  unauthorized: 'Authentication required',
  forbidden: 'You do not have access to this custom router',
  router_not_found: 'Custom router not found',
  invalid_request: 'Invalid custom router request',
  insufficient_balance: 'Insufficient balance for this custom router request',
  quota_exceeded: 'Custom router eval quota exceeded',
  custom_router_unavailable: 'Custom router is unavailable',
  stale_engine_identity: 'Custom router evaluation identity is stale',
  internal_error: 'Custom router service is unavailable',
};

function retryCause(retryAfterSeconds: number | undefined): { cause?: RetryAfterError } {
  return retryAfterSeconds === undefined ? {} : { cause: new RetryAfterError(retryAfterSeconds) };
}

function customRouterCliError(error: CustomRouterCliFailure): TRPCError {
  const cause = retryCause(error.retryAfterSeconds);
  switch (error.code) {
    case 'unauthorized':
      return new TRPCError({ code: 'UNAUTHORIZED', message: stableErrorMessages.unauthorized });
    case 'forbidden':
      return new TRPCError({ code: 'FORBIDDEN', message: stableErrorMessages.forbidden });
    case 'router_not_found':
      return new TRPCError({ code: 'NOT_FOUND', message: stableErrorMessages.router_not_found });
    case 'invalid_request':
      return new TRPCError({ code: 'BAD_REQUEST', message: stableErrorMessages.invalid_request });
    case 'insufficient_balance':
      return new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: stableErrorMessages.insufficient_balance,
      });
    case 'quota_exceeded':
      return new TRPCError({
        code: 'TOO_MANY_REQUESTS',
        message: stableErrorMessages.quota_exceeded,
        ...cause,
      });
    case 'custom_router_unavailable':
      return new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: stableErrorMessages.custom_router_unavailable,
      });
    case 'stale_engine_identity':
      return new TRPCError({
        code: 'CONFLICT',
        message: stableErrorMessages.stale_engine_identity,
      });
    case 'internal_error':
      return new TRPCError({
        code:
          error.retryAfterSeconds === undefined ? 'INTERNAL_SERVER_ERROR' : 'SERVICE_UNAVAILABLE',
        message: stableErrorMessages.internal_error,
        ...cause,
      });
  }

  if (error.status === 401) {
    return new TRPCError({ code: 'UNAUTHORIZED', message: 'Authentication required' });
  }
  if (error.status === 402) {
    return new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: stableErrorMessages.insufficient_balance,
    });
  }
  if (error.status === 403) {
    return new TRPCError({ code: 'FORBIDDEN', message: 'Access denied' });
  }
  if (error.status === 404) {
    return new TRPCError({ code: 'NOT_FOUND', message: stableErrorMessages.router_not_found });
  }
  if (error.status === 400) {
    return new TRPCError({ code: 'BAD_REQUEST', message: stableErrorMessages.invalid_request });
  }
  if (error.status === 409) {
    return new TRPCError({
      code: 'CONFLICT',
      message: stableErrorMessages.stale_engine_identity,
    });
  }
  if (error.status === 422) {
    return new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: stableErrorMessages.custom_router_unavailable,
    });
  }
  if (error.status === 429) {
    return new TRPCError({
      code: 'TOO_MANY_REQUESTS',
      message: stableErrorMessages.quota_exceeded,
      ...cause,
    });
  }
  if (error.status === 503) {
    return new TRPCError({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Custom router service is temporarily unavailable',
      ...cause,
    });
  }
  if (error.status === 504) {
    return new TRPCError({ code: 'TIMEOUT', message: 'Custom router service timed out' });
  }
  return new TRPCError({
    code: 'INTERNAL_SERVER_ERROR',
    message: 'Custom router service failed',
  });
}

function unwrap<T>(result: CustomRouterCliResult<T>): T {
  if (!result.ok) throw customRouterCliError(result.error);
  return result.body;
}

function callerOf(
  ctx: { user: { id: string } },
  organizationId: string | null
): CustomRouterAdminCaller {
  return { userId: ctx.user.id, organizationId };
}

export const customRouterCliRouter = createTRPCRouter({
  decide: baseProcedure
    .input(DecideInput)
    .output(CustomRouterDecideResponseSchema)
    .mutation(async ({ ctx, input }) => {
      const { organizationId, ...request } = input;
      const callerOrganizationId = await resolveCallerOrganization(ctx, organizationId, false);
      return unwrap(await customRouterCliDecide(callerOf(ctx, callerOrganizationId), request));
    }),

  evalPlan: baseProcedure
    .input(EvalPlanInput)
    .output(ClientEvalPlanResponseSchema)
    .query(async ({ ctx, input }) => {
      const { organizationId, ...request } = input;
      const callerOrganizationId = await resolveCallerOrganization(ctx, organizationId, true);
      return unwrap(await customRouterCliEvalPlan(callerOf(ctx, callerOrganizationId), request));
    }),

  evalCase: baseProcedure
    .input(EvalCaseInput)
    .output(ClientEvalCaseResponseSchema)
    .query(async ({ ctx, input }) => {
      const { organizationId, ...request } = input;
      const callerOrganizationId = await resolveCallerOrganization(ctx, organizationId, true);
      return unwrap(await customRouterCliEvalCase(callerOf(ctx, callerOrganizationId), request));
    }),

  evalResult: baseProcedure
    .input(EvalResultInput)
    .output(ClientEvalResultResponseSchema)
    .mutation(async ({ ctx, input }) => {
      const { organizationId, ...upload } = input;
      const callerOrganizationId = await resolveCallerOrganization(ctx, organizationId, true);
      return unwrap(await customRouterCliEvalResult(callerOf(ctx, callerOrganizationId), upload));
    }),
});
