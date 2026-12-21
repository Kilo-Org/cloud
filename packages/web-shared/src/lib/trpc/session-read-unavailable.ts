import { TRPCError } from '@trpc/server';

/**
 * The error one Cloud Agent session read answers when a worker or transport
 * failure made the read unavailable and a retry may resolve it.
 *
 * `SERVICE_UNAVAILABLE` is the retryable outcome the app already renders, so
 * this is expected behaviour rather than a defect: the mapping counts each
 * failure in one structured line, and the server Sentry `beforeSend` drops this
 * class so the retry does not become an issue. Matching is by class `name`
 * because Next.js can evaluate the instrumentation bundle and a route bundle
 * separately, so each copy of this module has its own class identity.
 */
const SESSION_READ_UNAVAILABLE_ERROR_NAME = 'SessionReadUnavailableError';

export class SessionReadUnavailableError extends TRPCError {
  constructor(message: string, cause?: unknown) {
    super({ code: 'SERVICE_UNAVAILABLE', message, cause });
    this.name = SESSION_READ_UNAVAILABLE_ERROR_NAME;
  }
}

export function isSessionReadUnavailableError(error: unknown): boolean {
  return error instanceof Error && error.name === SESSION_READ_UNAVAILABLE_ERROR_NAME;
}
