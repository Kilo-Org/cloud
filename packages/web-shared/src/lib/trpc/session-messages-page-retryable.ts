import { isServiceFetchTimeoutError } from '@kilocode/web-shared/lib/service-fetch-timeout';

export const SESSION_MESSAGES_PAGE_PROCEDURE = 'cliSessionsV2.getSessionMessagesPage';

/**
 * The name the web session-ingest client gives a worker 503 on its UTS arm.
 * Matched by name because Next.js can evaluate the route and the
 * instrumentation bundle separately, so each copy of the client module has its
 * own class identity.
 */
export const SESSION_INGEST_UNAVAILABLE_ERROR_NAME = 'SessionIngestUnavailableError';

export function isSessionMessagesPageTimeout(error: unknown): boolean {
  return (
    error instanceof Error &&
    error.name === 'TRPCError' &&
    'code' in error &&
    error.code === 'SERVICE_UNAVAILABLE' &&
    isServiceFetchTimeoutError(error.cause)
  );
}

/**
 * A worker 503 the session messages page read relays unchanged. The worker
 * answers `temporarily_unavailable` with a retry window while a cold UTS key
 * set loads, so the app retries and the route counts the occurrence in one
 * structured line instead of opening a defect issue. Every other failure on the
 * procedure, including an unexpected worker answer, keeps its own report.
 */
export function isSessionMessagesPageUnavailable(error: unknown): boolean {
  return (
    error instanceof Error &&
    error.name === 'TRPCError' &&
    'code' in error &&
    error.code === 'SERVICE_UNAVAILABLE' &&
    error.cause instanceof Error &&
    error.cause.name === SESSION_INGEST_UNAVAILABLE_ERROR_NAME
  );
}
