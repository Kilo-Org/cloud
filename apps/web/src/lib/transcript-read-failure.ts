import { isServiceFetchTimeoutError } from '@kilocode/web-shared/lib/service-fetch-timeout';
import { SESSION_INGEST_UNAVAILABLE_ERROR_NAME } from '@kilocode/web-shared/lib/trpc/session-messages-page-retryable';

/**
 * Our own terminal read outcomes. Their text names a source and a reason and
 * never carries an upstream body, so it is safe to show in the admin banner.
 */
const KNOWN_READ_FAILURES: Record<string, true> = {
  'Session Ingest history exceeded the admin read budget': true,
  'Session Ingest history disappeared mid-read': true,
  'Session Ingest history exceeds the admin read cap': true,
  'Cloud Agent session history exceeded the admin read budget': true,
  'Cloud Agent session history disappeared mid-read': true,
  'Cloud Agent session history exceeds the admin read cap': true,
  'Unreadable Cloud Agent session history page': true,
};

/** Only the worker's typed page outcomes are allowed past the message allowlist. */
const INGEST_HISTORY_FAILURE_KIND =
  /^Session Ingest history read failed: (retryable_failure|too_large|invalid_data)$/;

/**
 * The legacy client builds `${label} failed: ${status} ${statusText} - <body>`.
 * Keep only the endpoint and numeric status: `statusText` is upstream-controlled
 * too (and is empty on some responses), and the body must never be echoed.
 */
const LEGACY_HTTP_FAILURE = /^Session ingest (export|messages page) failed: (\d{3})(?:\s|$)/;

function cloudAgentFailureReason(code: string | undefined): string {
  switch (code) {
    case 'FORBIDDEN':
    case 'UNAUTHORIZED':
      return 'the Cloud Agent session read was denied';
    case 'NOT_FOUND':
      return 'the Cloud Agent session was not found';
    case 'SERVICE_UNAVAILABLE':
    case 'TIMEOUT':
    case 'TOO_MANY_REQUESTS':
    case 'INTERNAL_SERVER_ERROR':
      return 'the Cloud Agent session is temporarily unavailable';
    default:
      return 'the Cloud Agent session read failed';
  }
}

function trpcErrorCode(error: Error): string | undefined {
  if (error.name !== 'TRPCClientError') return undefined;
  const data: unknown = Reflect.get(error, 'data');
  if (typeof data !== 'object' || data === null || !('code' in data)) return undefined;
  return typeof data.code === 'string' ? data.code : undefined;
}

/**
 * A bounded, allowlisted reason for the admin error banner.
 *
 * Raw `Error.message` is never echoed: the Session Ingest client's legacy arm
 * appends the worker's response body to its error, so an upstream payload must
 * stay in the server log, not reach a tRPC response. The caller logs the full
 * error; this only names the source and the reason.
 */
export function describeTranscriptFailure(error: unknown): string {
  if (isServiceFetchTimeoutError(error)) return 'the transcript read timed out';
  if (error instanceof Error) {
    if (error.name === SESSION_INGEST_UNAVAILABLE_ERROR_NAME) {
      return 'Session Ingest is temporarily unavailable';
    }
    const kind = INGEST_HISTORY_FAILURE_KIND.exec(error.message);
    if (kind !== null) return `Session Ingest history read failed: ${kind[1]}`;
    const legacyHttp = LEGACY_HTTP_FAILURE.exec(error.message);
    if (legacyHttp !== null) {
      const [, endpoint, status] = legacyHttp;
      return `Session Ingest ${endpoint} failed: ${status}`;
    }
    if (Object.hasOwn(KNOWN_READ_FAILURES, error.message)) return error.message;
    if (error.name === 'TRPCClientError') return cloudAgentFailureReason(trpcErrorCode(error));
  }
  return 'the transcript source did not answer';
}
