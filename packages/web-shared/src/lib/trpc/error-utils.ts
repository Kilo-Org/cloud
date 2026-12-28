import type { TRPCError } from '@trpc/server';
import { captureException } from '@sentry/nextjs';

export function logTRPCError(
  error: TRPCError,
  hint?: Parameters<typeof captureException>[1]
): void {
  if (error.code === 'UNAUTHORIZED' || error.code === 'NOT_FOUND') {
    console.warn('tRPC Error occurred:', error);
    return;
  }

  console.error('tRPC Error occurred:', error);
  captureException(error, hint);
}
