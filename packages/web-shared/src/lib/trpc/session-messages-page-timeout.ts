import { TRPCError } from '@trpc/server';
import { ServiceFetchTimeoutError } from '@kilocode/web-shared/lib/service-fetch-timeout';

export const SESSION_MESSAGES_PAGE_PROCEDURE = 'cliSessionsV2.getSessionMessagesPage';

export function isSessionMessagesPageTimeout(error: unknown): boolean {
  return (
    error instanceof TRPCError &&
    error.code === 'SERVICE_UNAVAILABLE' &&
    error.cause instanceof ServiceFetchTimeoutError
  );
}
