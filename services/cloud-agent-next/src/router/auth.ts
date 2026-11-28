import { initTRPC, TRPCError } from '@trpc/server';
import {
  internalCallerAdmission,
  observeInternalCallerAdmission,
} from '../internal-caller-auth.js';
import type { TRPCContext } from '../types.js';
import { projectTrpcErrorData } from '../trpc-error.js';
import { validateScopedWorkerPreparation } from '../cloud-agent-authority.js';
import { assertCloudAgentManagementRequest } from '../cloud-agent-child-management.js';

export const t = initTRPC.context<TRPCContext>().create({
  errorFormatter({ shape, error }) {
    return {
      ...shape,
      data: projectTrpcErrorData(shape.data, shape.message, error.cause),
    };
  },
});

export const router = t.router;
export const publicProcedure = t.procedure.use(opts => {
  if (opts.ctx.cloudAgentAuthority) {
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'Cloud Agent authority only permits preparation',
    });
  }
  return opts.next();
});

// Auth middleware - validates customer token
export const protectedProcedure = t.procedure.use(opts => {
  if (opts.ctx.cloudAgentAuthority) {
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'Cloud Agent authority only permits preparation',
    });
  }
  if (!opts.ctx.userId || !opts.ctx.authToken) {
    throw new TRPCError({
      code: 'UNAUTHORIZED',
      message: 'Authentication required',
    });
  }

  return opts.next({
    ctx: opts.ctx,
  });
});

/**
 * Protected procedure that additionally accepts a Cloud Agent parent authority
 * for a management path. The authority is validated against the raw input, the
 * current canonical parent authorization, and the target child's lineage before
 * the handler runs.
 */
export const cloudAgentManagedProcedure = t.procedure.use(
  async ({ ctx, next, path, getRawInput }) => {
    if (ctx.cloudAgentAuthority) {
      await assertCloudAgentManagementRequest({
        env: ctx.env,
        authority: ctx.cloudAgentAuthority,
        userId: ctx.userId,
        authToken: ctx.authToken,
        path,
        rawInput: await getRawInput(),
      });
    } else if (!ctx.userId || !ctx.authToken) {
      throw new TRPCError({
        code: 'UNAUTHORIZED',
        message: 'Authentication required',
      });
    }
    return next({ ctx });
  }
);

export const cloudAgentAuthorityProcedure = t.procedure.use(
  async ({ ctx, next, path, getRawInput }) => {
    if (!ctx.cloudAgentAuthority) {
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: 'Cloud Agent authority required',
      });
    }
    await assertCloudAgentManagementRequest({
      env: ctx.env,
      authority: ctx.cloudAgentAuthority,
      userId: ctx.userId,
      authToken: ctx.authToken,
      path,
      rawInput: await getRawInput(),
    });
    return next({ ctx });
  }
);

// Internal caller credential + customer token middleware (for prepareSession/updateSession)
export const internalApiProtectedProcedure = t.procedure.use(
  async ({ ctx, next, path, getRawInput }) => {
    const admission =
      ctx.internalCaller ?? (await internalCallerAdmission(ctx.env, ctx.request, ctx.executionCtx));
    if (admission.kind === 'misconfigured') {
      throw new TRPCError({
        code: 'INTERNAL_SERVER_ERROR',
        message: 'Internal API secret not configured',
      });
    }
    if (admission.kind === 'unauthorized') {
      throw new TRPCError({
        code: 'UNAUTHORIZED',
        message: 'Invalid or missing internal API key',
      });
    }
    if (!ctx.userId || !ctx.authToken) {
      throw new TRPCError({
        code: 'UNAUTHORIZED',
        message: 'Invalid customer token',
      });
    }

    if (ctx.cloudAgentAuthority) {
      try {
        if (path !== 'prepareSession' || ctx.cloudAgentAuthority.ownerId !== ctx.userId)
          throw new Error();
        validateScopedWorkerPreparation(ctx.cloudAgentAuthority, await getRawInput());
      } catch {
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'Cloud Agent preparation exceeds its authority',
        });
      }
    }

    observeInternalCallerAdmission(path, admission);
    return next({ ctx });
  }
);
