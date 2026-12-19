import { ORGANIZATION_BILLING_ROLES } from '@kilocode/app-shared/organizations';
import {
  ClientEvalCaseRequestSchema,
  ClientEvalCaseResponseSchema,
  ClientEvalPlanRequestSchema,
  ClientEvalPlanResponseSchema,
  ClientEvalResultResponseSchema,
  ClientEvalResultUploadSchema,
  CustomRouterDecideRequestSchema,
  CustomRouterDecideResponseSchema,
} from '@kilocode/auto-routing-contracts';
import { baseProcedure, createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import { RetryAfterError } from '@kilocode/web-shared/lib/trpc/transport';
import {
  assertSignedOrganizationScope,
  ensureOrganizationAccess,
} from '@kilocode/web-shared/routers/organizations/utils';
import { TRPCError } from '@trpc/server';
import * as z from 'zod';
import {
  AutoRoutingCliError,
  decideCustomRouterCli,
  getCustomRouterCliEvalCase,
  planCustomRouterCliEval,
  uploadCustomRouterCliEvalResult,
} from '@/lib/auto-routing-cli-client';

const CliScopeInput = z.object({
  organizationId: z.uuid().toLowerCase().optional(),
});

const DecideInput = CustomRouterDecideRequestSchema.extend(CliScopeInput.shape);
const EvalPlanInput = ClientEvalPlanRequestSchema.extend(CliScopeInput.shape);
const EvalCaseInput = ClientEvalCaseRequestSchema.extend(CliScopeInput.shape);
const EvalResultInput = ClientEvalResultUploadSchema.extend(CliScopeInput.shape);

async function requireScope(
  ctx: Parameters<typeof ensureOrganizationAccess>[0],
  organizationId: string | undefined,
  roles?: Parameters<typeof ensureOrganizationAccess>[2]
): Promise<void> {
  assertSignedOrganizationScope(ctx, organizationId);
  if (organizationId === undefined) return;
  await ensureOrganizationAccess(ctx, organizationId, roles);
}

function toTRPCError(error: unknown): TRPCError {
  if (!(error instanceof AutoRoutingCliError)) {
    return new TRPCError({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Unexpected auto-routing client failure',
    });
  }
  const retry =
    error.retryAfterSeconds === undefined
      ? {}
      : { cause: new RetryAfterError(error.retryAfterSeconds) };

  if (error.failure === 'timeout') {
    return new TRPCError({ code: 'TIMEOUT', message: error.message });
  }
  if (error.failure === 'unavailable') {
    return new TRPCError({ code: 'SERVICE_UNAVAILABLE', message: error.message });
  }
  if (error.failure === 'invalid_response') {
    return new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: error.message });
  }

  switch (error.workerCode) {
    case 'unauthorized':
      return new TRPCError({ code: 'UNAUTHORIZED', message: error.message });
    case 'forbidden':
      return new TRPCError({ code: 'FORBIDDEN', message: error.message });
    case 'router_not_found':
      return new TRPCError({ code: 'NOT_FOUND', message: error.message });
    case 'invalid_request':
      return new TRPCError({ code: 'BAD_REQUEST', message: error.message });
    case 'insufficient_balance':
    case 'custom_router_unavailable':
      return new TRPCError({ code: 'PRECONDITION_FAILED', message: error.message });
    case 'quota_exceeded':
      return new TRPCError({ code: 'TOO_MANY_REQUESTS', message: error.message, ...retry });
    case 'stale_engine_identity':
      return new TRPCError({ code: 'CONFLICT', message: error.message });
    case 'internal_error':
      return new TRPCError({
        code: error.status === 503 ? 'SERVICE_UNAVAILABLE' : 'INTERNAL_SERVER_ERROR',
        message: error.message,
        ...retry,
      });
    case undefined:
      break;
  }

  switch (error.status) {
    case 401:
      return new TRPCError({ code: 'UNAUTHORIZED', message: error.message });
    case 403:
      return new TRPCError({ code: 'FORBIDDEN', message: error.message });
    case 404:
      return new TRPCError({ code: 'NOT_FOUND', message: error.message });
    case 400:
    case 422:
      return new TRPCError({ code: 'BAD_REQUEST', message: error.message });
    case 402:
      return new TRPCError({ code: 'PRECONDITION_FAILED', message: error.message });
    case 409:
      return new TRPCError({ code: 'CONFLICT', message: error.message });
    case 429:
      return new TRPCError({ code: 'TOO_MANY_REQUESTS', message: error.message, ...retry });
    case 503:
      return new TRPCError({ code: 'SERVICE_UNAVAILABLE', message: error.message, ...retry });
    case 502:
    case 504:
      return new TRPCError({ code: 'TIMEOUT', message: error.message });
    default:
      return new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: error.message, ...retry });
  }
}

async function proxy<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw toTRPCError(error);
  }
}

export const customRouterCliRouter = createTRPCRouter({
  decide: baseProcedure
    .input(DecideInput)
    .output(CustomRouterDecideResponseSchema)
    .mutation(async ({ ctx, input }) => {
      const { organizationId, ...request } = input;
      await requireScope(ctx, organizationId);
      return proxy(() => decideCustomRouterCli(request, { user: ctx.user, organizationId }));
    }),

  evalPlan: baseProcedure
    .input(EvalPlanInput)
    .output(ClientEvalPlanResponseSchema)
    .mutation(async ({ ctx, input }) => {
      const { organizationId, ...request } = input;
      await requireScope(ctx, organizationId, ORGANIZATION_BILLING_ROLES);
      return proxy(() => planCustomRouterCliEval(request, { user: ctx.user, organizationId }));
    }),

  evalCase: baseProcedure
    .input(EvalCaseInput)
    .output(ClientEvalCaseResponseSchema)
    .mutation(async ({ ctx, input }) => {
      const { organizationId, ...request } = input;
      await requireScope(ctx, organizationId, ORGANIZATION_BILLING_ROLES);
      return proxy(() => getCustomRouterCliEvalCase(request, { user: ctx.user, organizationId }));
    }),

  evalResult: baseProcedure
    .input(EvalResultInput)
    .output(ClientEvalResultResponseSchema)
    .mutation(async ({ ctx, input }) => {
      const { organizationId, ...request } = input;
      await requireScope(ctx, organizationId, ORGANIZATION_BILLING_ROLES);
      return proxy(() =>
        uploadCustomRouterCliEvalResult(request, { user: ctx.user, organizationId })
      );
    }),
});
