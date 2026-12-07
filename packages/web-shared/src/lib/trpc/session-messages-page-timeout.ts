import { isServiceFetchTimeoutError } from '@kilocode/web-shared/lib/service-fetch-timeout';

export const SESSION_MESSAGES_PAGE_PROCEDURE = 'cliSessionsV2.getSessionMessagesPage';

export function isSessionMessagesPageTimeout(error: unknown): boolean {
  return (
    error instanceof Error &&
    error.name === 'TRPCError' &&
    'code' in error &&
    error.code === 'SERVICE_UNAVAILABLE' &&
    isServiceFetchTimeoutError(error.cause)
  );
}
