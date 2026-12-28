import { TRPCError } from '@trpc/server';

/**
 * The answer one interactive browser-session credential failure can carry when the
 * same request may succeed later: the browser authority could not be read, or the
 * issuer did not mint a token (a rate limit, an outage, a timeout, a network fault,
 * or its signing key unreadable).
 *
 * `SERVICE_UNAVAILABLE` is the retryable outcome the app already renders, and the
 * issuer's `Retry-After` is preserved for the caller. The class is not dropped from
 * the error tracker by itself: only the answers that prove the failure is temporary
 * are (see {@link isExpectedSessionIngestCredentialFailure}). A deterministic fault
 * (a misconfiguration, a rejected assertion, a refused authorization) keeps its own
 * error and still reports.
 *
 * Matching is by class `name` because Next.js can evaluate the instrumentation
 * bundle and a route bundle separately, so each copy of this module has its own
 * class identity.
 */
const SESSION_INGEST_CREDENTIAL_UNAVAILABLE_ERROR_NAME = 'SessionIngestCredentialUnavailableError';

export const SESSION_INGEST_CREDENTIAL_UNAVAILABLE_MESSAGE =
  'Session Ingest authorization is unavailable';

/**
 * The credential step that answered. Each step is a distinct condition, so a
 * report names the one that refused instead of the message they share.
 */
export type SessionIngestCredentialFailureStage =
  /** The deployment is not set up to serve interactive browser sessions. */
  | 'configuration'
  /** The request's browser authority could not be read at this moment. */
  | 'browser_authority'
  /** The issuer did not mint the token. */
  | 'mint'
  /** The minted token did not satisfy the expected claims. */
  | 'claims';

export class SessionIngestCredentialUnavailableError extends TRPCError {
  constructor(
    readonly stage: SessionIngestCredentialFailureStage,
    readonly reason: string,
    readonly retryAfterSeconds: number | null = null
  ) {
    super({
      code: 'SERVICE_UNAVAILABLE',
      message: SESSION_INGEST_CREDENTIAL_UNAVAILABLE_MESSAGE,
    });
    this.name = SESSION_INGEST_CREDENTIAL_UNAVAILABLE_ERROR_NAME;
  }
}

export function isSessionIngestCredentialUnavailableError(error: unknown): boolean {
  return error instanceof Error && error.name === SESSION_INGEST_CREDENTIAL_UNAVAILABLE_ERROR_NAME;
}

/**
 * The mint answers that prove the failure is temporary, so a retry is the expected
 * result and no defect issue is needed. A `429` is the issuer's own rate limiter: it
 * names the window in `Retry-After`, and the client already retries it.
 *
 * An issuer `503` is deliberately absent. The issuer answers `503 temporarily_unavailable`
 * both for an outage and for a deployment whose `kilo-web` client is not configured or
 * whose key set is invalid (`services/uts/src/bff/responses.ts`), and the client cannot
 * tell the two apart. Its `Retry-After` is still preserved for the caller, but the
 * failure keeps reporting so a deployment fault that blocks every delete stays visible.
 */
const EXPECTED_MINT_REASONS: ReadonlySet<string> = new Set(['rate_limited']);

/**
 * Whether this is a credential failure whose result a retry is known to fix, so the
 * server Sentry `beforeSend` drops it. An authority read that failed at this moment is
 * not covered: it can also come from a database fault, and nothing has shown it is
 * routine.
 */
export function isExpectedSessionIngestCredentialFailure(error: unknown): boolean {
  if (!isSessionIngestCredentialUnavailableError(error)) return false;
  const failure = error as SessionIngestCredentialUnavailableError;
  return failure.stage === 'mint' && EXPECTED_MINT_REASONS.has(failure.reason);
}

/** The `Retry-After` this answered with, when it named one. */
export function sessionIngestCredentialRetryAfterSeconds(error: unknown): number | null {
  if (!isSessionIngestCredentialUnavailableError(error)) return null;
  const value = (error as { retryAfterSeconds?: unknown }).retryAfterSeconds;
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null;
}
