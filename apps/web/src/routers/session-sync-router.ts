import 'server-only';

import {
  baseProcedure,
  createTRPCRouter,
  type TRPCContext,
} from '@kilocode/web-shared/lib/trpc/init';
import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import { SESSION_SYNC_GRANTS_EXCHANGE_SCOPE } from '@kilocode/uts-contracts';
import { extractBearerToken } from '@kilocode/worker-utils/extract-bearer-token';
import { presentedUtsScope } from '@kilocode/web-shared/lib/user/kilo-api-bearer-family';
import {
  assertSignedOrganizationScope,
  ensureOrganizationAccess,
} from '@kilocode/web-shared/routers/organizations/utils';
import { ServiceFetchTimeoutError } from '@/lib/bounded-service-fetch';
import {
  SessionSyncError,
  applySessionBatch,
  batchRequestSchema,
  deleteSession,
  getSessionEntities,
  getSessionState,
  pageCursorIssue,
  pageQueryShape,
  registerRequestSchema,
  registerSession,
  sessionIDSchema,
  setSessionStatus,
  statusRequestSchema,
  type SessionSyncCaller,
} from '@/lib/session-sync/session-sync-client';

const CONFLICT_CODES: ReadonlySet<string> = new Set([
  'source_conflict',
  'epoch_conflict',
  'producer_fenced',
  'session_type_conflict',
  'batch_conflict',
  'batch_superseded',
  'position_conflict',
  'blob_missing',
  'revision_changed',
  'upload_in_progress',
]);

function upstreamTrpcCode(status: number | undefined, code: string | undefined): TRPCError['code'] {
  if (status === 401) return 'UNAUTHORIZED';
  if (status === 403) return 'FORBIDDEN';
  if (status === 404) return 'NOT_FOUND';
  if (code === 'invalid_grant' || code === 'invalid_credential' || code === 'unauthenticated') {
    return 'UNAUTHORIZED';
  }
  if (
    code === 'creator_mismatch' ||
    code === 'organization_access_denied' ||
    code === 'organization_session_sync_disabled' ||
    code === 'sso_required' ||
    code === 'account_blocked' ||
    code === 'unsupported_credential' ||
    code === 'transcript_read_only'
  ) {
    return 'FORBIDDEN';
  }
  if (code === 'not_found' || code === 'session_not_found' || code === 'blob_not_found') {
    return 'NOT_FOUND';
  }
  if (status === 409 || (code !== undefined && CONFLICT_CODES.has(code))) return 'CONFLICT';
  if (status === 410 || code === 'session_deleted') return 'PRECONDITION_FAILED';
  if (status === 408 || code === 'upload_timeout' || code === 'request_timeout') return 'TIMEOUT';
  if (status === 429 || code === 'rate_limited') return 'TOO_MANY_REQUESTS';
  if (
    status === 413 ||
    code === 'request_too_large' ||
    code === 'json_budget_exceeded' ||
    code === 'storage_budget_exceeded' ||
    code === 'tenant_budget_exceeded'
  ) {
    return 'PAYLOAD_TOO_LARGE';
  }
  if (
    status === 503 ||
    status === 504 ||
    code === 'tenant_unavailable' ||
    code === 'service_overloaded' ||
    code === 'organization_session_sync_policy_unavailable' ||
    code === 'auth_unavailable'
  ) {
    return 'SERVICE_UNAVAILABLE';
  }
  if (
    status === 400 ||
    status === 411 ||
    code === 'invalid_request' ||
    code === 'length_required' ||
    code === 'blob_hash_mismatch'
  ) {
    return 'BAD_REQUEST';
  }
  if (status !== undefined && status >= 500) return 'BAD_GATEWAY';
  if (status !== undefined && status >= 400) return 'BAD_REQUEST';
  return 'BAD_GATEWAY';
}

function sessionSyncTrpcError(error: unknown): TRPCError {
  if (error instanceof TRPCError) return error;
  if (error instanceof SessionSyncError) {
    switch (error.kind) {
      case 'unconfigured':
        return new TRPCError({
          code: 'PRECONDITION_FAILED',
          message: 'Session sync is not configured',
        });
      case 'transport':
        return new TRPCError({
          code: 'SERVICE_UNAVAILABLE',
          message: error.message,
          cause: error,
        });
      case 'bad_gateway':
        return new TRPCError({
          code: 'BAD_GATEWAY',
          message: error.message,
          cause: error,
        });
      case 'invalid_input':
        return new TRPCError({
          code: 'BAD_REQUEST',
          message: error.message,
          cause: error,
        });
      case 'upstream':
        return new TRPCError({
          code: upstreamTrpcCode(error.status, error.upstreamCode),
          message: error.message,
          cause: error,
        });
    }
  }
  if (error instanceof ServiceFetchTimeoutError) {
    return new TRPCError({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Session sync is unavailable',
      cause: error,
    });
  }
  if (error instanceof SyntaxError) {
    return new TRPCError({
      code: 'BAD_GATEWAY',
      message: 'Invalid response from Session Sync',
      cause: error,
    });
  }
  throw error;
}

async function runSessionSync<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw sessionSyncTrpcError(error);
  }
}

/**
 * A UTS bearer the Web app already verified is forwarded directly only when it names Session
 * Sync's exchange scope; every other caller reaches Session Sync through a fresh sync grant.
 */
function admittedUtsBearer(ctx: TRPCContext): string | undefined {
  if (ctx.userBearerFamily !== 'uts') return undefined;
  const authorization = ctx.headersList?.get('authorization');
  if (authorization === null || authorization === undefined) return undefined;
  const token = extractBearerToken(authorization);
  if (!token) return undefined;
  return presentedUtsScope(token) === SESSION_SYNC_GRANTS_EXCHANGE_SCOPE ? token : undefined;
}

async function resolveCaller(
  ctx: TRPCContext,
  organizationId: string | undefined
): Promise<SessionSyncCaller> {
  assertSignedOrganizationScope(ctx, organizationId);
  let canonicalOrganizationId: string | undefined;
  if (organizationId !== undefined) {
    await ensureOrganizationAccess(ctx, organizationId);
    canonicalOrganizationId = organizationId.toLowerCase();
  }
  const bearer = admittedUtsBearer(ctx);
  return {
    user: { id: ctx.user.id, api_token_pepper: ctx.user.api_token_pepper },
    ...(canonicalOrganizationId === undefined ? {} : { organizationId: canonicalOrganizationId }),
    ...(bearer === undefined ? {} : { admittedUtsBearer: bearer }),
  };
}

const sessionTargetShape = {
  sessionID: sessionIDSchema,
  organizationId: z.uuid().optional(),
} as const;

const sessionTargetSchema = z.strictObject(sessionTargetShape);

const registerInputSchema = z.strictObject({
  ...sessionTargetShape,
  request: registerRequestSchema,
});

const applyBatchInputSchema = z.strictObject({
  ...sessionTargetShape,
  batch: batchRequestSchema,
});

const setStatusInputSchema = z.strictObject({
  ...sessionTargetShape,
  request: statusRequestSchema,
});

const getEntitiesInputSchema = z
  .strictObject({
    ...sessionTargetShape,
    ...pageQueryShape,
  })
  .superRefine((input, ctx) => {
    const issue = pageCursorIssue(input.cursor);
    if (issue !== undefined) ctx.addIssue({ code: 'custom', message: issue, path: ['cursor'] });
  });

export const sessionSyncRouter = createTRPCRouter({
  getState: baseProcedure.input(sessionTargetSchema).query(({ ctx, input, signal }) =>
    runSessionSync(async () => {
      const caller = await resolveCaller(ctx, input.organizationId);
      return getSessionState(caller, input.sessionID, { signal });
    })
  ),

  register: baseProcedure.input(registerInputSchema).mutation(({ ctx, input, signal }) =>
    runSessionSync(async () => {
      const caller = await resolveCaller(ctx, input.organizationId);
      return registerSession(caller, input.sessionID, input.request, { signal });
    })
  ),

  delete: baseProcedure.input(sessionTargetSchema).mutation(({ ctx, input, signal }) =>
    runSessionSync(async () => {
      const caller = await resolveCaller(ctx, input.organizationId);
      return deleteSession(caller, input.sessionID, { signal });
    })
  ),

  applyBatch: baseProcedure.input(applyBatchInputSchema).mutation(({ ctx, input, signal }) =>
    runSessionSync(async () => {
      const caller = await resolveCaller(ctx, input.organizationId);
      return applySessionBatch(caller, input.sessionID, input.batch, { signal });
    })
  ),

  setStatus: baseProcedure.input(setStatusInputSchema).mutation(({ ctx, input, signal }) =>
    runSessionSync(async () => {
      const caller = await resolveCaller(ctx, input.organizationId);
      return setSessionStatus(caller, input.sessionID, input.request, { signal });
    })
  ),

  getEntities: baseProcedure.input(getEntitiesInputSchema).query(({ ctx, input, signal }) =>
    runSessionSync(async () => {
      const caller = await resolveCaller(ctx, input.organizationId);
      return getSessionEntities(
        caller,
        input.sessionID,
        {
          ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
          ...(input.limit === undefined ? {} : { limit: input.limit }),
          ...(input.revision === undefined ? {} : { revision: input.revision }),
        },
        { signal }
      );
    })
  ),
});
