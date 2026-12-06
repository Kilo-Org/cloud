import { TRPCError } from '@trpc/server';
import { logger } from './logger.js';
import { captureCloudAgentException, shouldCaptureCloudAgentException } from './sentry.js';
import type { TRPCContext } from './types.js';

type TrpcFailureContext = Pick<TRPCContext, 'userId' | 'validatedSessionAccess'>;

/**
 * Reports one failed tRPC call. `shouldCaptureCloudAgentException` owns the
 * severity: a refusal the client caused is logged at warn with its code and no
 * stack, and the same decision keeps it out of Sentry. Only a reportable server
 * fault is logged at error with its stack.
 */
export function reportTrpcFailure(
  error: Error,
  path: string | undefined,
  ctx?: TrpcFailureContext
): void {
  logger.setTags({ path });

  if (!shouldCaptureCloudAgentException(error)) {
    const refused: { code?: string; error: string } = { error: error.message };
    if (error instanceof TRPCError) refused.code = error.code;
    logger.withFields(refused).warn('tRPC request refused');
    return;
  }

  const access = ctx?.validatedSessionAccess;
  captureCloudAgentException(error, {
    operation: path ?? 'trpc',
    userId: ctx?.userId,
    ...(access && {
      sessionId: access.cloudAgentSessionId,
      orgId: access.organizationId ?? '(personal)',
    }),
  });
  logger.withFields({ error: error.message, stack: error.stack }).error('tRPC error');
}
