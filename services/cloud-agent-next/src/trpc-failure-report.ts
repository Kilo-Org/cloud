import { TRPCError } from '@trpc/server';
import { getHTTPStatusCodeFromError } from '@trpc/server/http';
import { logger } from './logger.js';
import { captureCloudAgentException } from './sentry.js';
import type { TRPCContext } from './types.js';

type TrpcFailureContext = Pick<TRPCContext, 'userId' | 'validatedSessionAccess'>;

/** A tRPC error the client caused: its HTTP status is below 500. */
function isClientRefusal(error: unknown): error is TRPCError {
  return error instanceof TRPCError && getHTTPStatusCodeFromError(error) < 500;
}

/**
 * Reports one failed tRPC call. A client refusal is logged once at warn with
 * its code and no stack, and is not sent to Sentry. Every other failure keeps
 * the base behaviour: `captureCloudAgentException` decides Sentry capture, and
 * the record stays at error with its stack and bounded failure attributes.
 */
export function reportTrpcFailure(
  error: Error,
  path: string | undefined,
  ctx?: TrpcFailureContext
): void {
  logger.setTags({ path });

  if (isClientRefusal(error)) {
    logger.withFields({ code: error.code, error: error.message }).warn('tRPC request refused');
    return;
  }

  const access = ctx?.validatedSessionAccess;
  const scope = access && {
    sessionId: access.cloudAgentSessionId,
    orgId: access.organizationId ?? '(personal)',
  };
  captureCloudAgentException(error, {
    operation: path ?? 'trpc',
    userId: ctx?.userId,
    ...scope,
  });

  const errorCode = error instanceof TRPCError ? error.code : 'INTERNAL_SERVER_ERROR';
  const statusCode = error instanceof TRPCError ? getHTTPStatusCodeFromError(error) : 500;
  logger
    .withFields({
      error: error.message,
      stack: error.stack,
      errorCode,
      statusCode,
      ...(ctx?.userId === undefined ? {} : { userId: ctx.userId }),
      ...scope,
    })
    .error('tRPC error');
}
