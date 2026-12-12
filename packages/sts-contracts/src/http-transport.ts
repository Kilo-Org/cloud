import { RetryAfterSchema } from './ci-route';

/**
 * The HTTP machinery the STS clients outside the Cloudflare account share:
 * `@kilocode/secrets-client` reads its bundle and `@kilocode/service-token-client` mints its
 * tokens through it.
 */

/**
 * Why an STS read failed. `timeout` and `upstream_unavailable` may clear on a retry: a deadline,
 * an upstream 5xx or `Retry-After`, an expired attestation, a provisional identity refusal, or a
 * transport failure. `malformed_response` is an answer that breaks the contract, `denied` is a
 * policy refusal a retry cannot change, and `configuration` is a local setup or request fact a
 * retry cannot change.
 */
export type StsFailureCode =
  | 'timeout'
  | 'upstream_unavailable'
  | 'malformed_response'
  | 'denied'
  | 'configuration';

/**
 * A failure below an STS read, classified. It is the `cause` of the error the client raises, so a
 * caller can read the HTTP status and retry delay without parsing an error message. Neither the
 * message nor the fields carry a token or a secret value.
 */
export class StsTransportError extends Error {
  readonly code: StsFailureCode;
  readonly status: number | undefined;
  /** The answer's `Retry-After`, in seconds, when it named a valid one. */
  readonly retryAfterSeconds: number | undefined;

  constructor(
    code: StsFailureCode,
    message: string,
    detail: { status?: number; retryAfterSeconds?: number; cause?: unknown } = {}
  ) {
    super(message, detail.cause === undefined ? undefined : { cause: detail.cause });
    this.name = 'StsTransportError';
    this.code = code;
    this.status = detail.status;
    this.retryAfterSeconds = detail.retryAfterSeconds;
  }
}

/**
 * Raised by a transport when STS refused the identity and the refusal is not settled: the source
 * that issues identities did not confirm in time whether it dropped the refused token, or it did
 * and the retry with a fresh identity then failed (deadline, identity fetch, or transport). The
 * explicit refusal must not degrade into an ordinary outage: the client stops serving what the
 * rejected identity fetched, answers a retryable failure, and asks again after one backoff with
 * whatever identity the source answers.
 */
export class PendingIdentityDenialError extends Error {
  /** STS's retry delay from the retry's `unavailable` answer, when it named one. */
  readonly retryAfterSeconds: number | undefined;

  constructor(retryAfterSeconds?: number) {
    super('STS refused the identity and its source has not settled a replacement');
    this.name = 'PendingIdentityDenialError';
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

/**
 * Returns the caller's identity token for one attempt. `invalidate`, when the source caches tokens
 * it did not obtain itself (the shared Vercel cache), hears of every token STS refused: it drops
 * one it took from that cache, or notes that another request already replaced it, and says
 * whether the attempt may ask once more for a different one.
 */
export type IdentityTokenSource = {
  (): string | Promise<string>;
  invalidate?: (token: string) => Promise<boolean>;
};

/**
 * What the identity source said about a refused token before the attempt's deadline: it dropped
 * it (`dropped`), it keeps it or failed to answer (`refused`), or it had not answered when the
 * deadline came (`timed_out`), so it may still drop it.
 */
export type IdentityInvalidation = 'dropped' | 'refused' | 'timed_out';

/**
 * The identity token, or a `timeout` rejection once `deadline` passes first. `purpose` names the
 * read in that rejection, for example `a mint`.
 */
export async function identityWithin(
  identity: IdentityTokenSource,
  deadline: number,
  purpose: string
): Promise<string> {
  const late = Promise.withResolvers<never>();
  const handle = setTimeout(
    () =>
      late.reject(
        new StsTransportError(
          'timeout',
          `the STS identity token was not ready in time for ${purpose}`
        )
      ),
    Math.max(0, deadline - Date.now())
  );
  try {
    return await Promise.race([Promise.resolve().then(() => identity()), late.promise]);
  } finally {
    clearTimeout(handle);
  }
}

/**
 * Lets the identity source drop a refused token, but never past the attempt's deadline: STS has
 * already refused, so a source that hangs must not delay the refusal or a second try. A source
 * without `invalidate`, one that answers `false`, and one that throws all keep the token. The
 * abandoned promise keeps its rejection sink, so it cannot surface as unhandled.
 */
export async function invalidateWithin(
  identity: IdentityTokenSource,
  token: string,
  deadline: number
): Promise<IdentityInvalidation> {
  const invalidate = identity.invalidate;
  if (invalidate === undefined) return 'refused';
  const late = Promise.withResolvers<IdentityInvalidation>();
  const handle = setTimeout(() => late.resolve('timed_out'), Math.max(0, deadline - Date.now()));
  try {
    const answered = Promise.resolve()
      .then(() => invalidate.call(identity, token))
      .then(
        (dropped): IdentityInvalidation => (dropped ? 'dropped' : 'refused'),
        (): IdentityInvalidation => 'refused'
      );
    return await Promise.race([answered, late.promise]);
  } finally {
    clearTimeout(handle);
  }
}

/**
 * The request's own deadline ends the fetch rather than the upstream answering. Anything else a
 * fetch rejects with, such as a refused connection, is an upstream failure a retry may clear.
 */
export function isDeadlineAbort(cause: unknown): boolean {
  if (typeof cause !== 'object' || cause === null || !('name' in cause)) return false;
  return cause.name === 'TimeoutError' || cause.name === 'AbortError';
}

/**
 * `Retry-After` in seconds, when it is a positive integer of at most an hour (the bound STS's own
 * `retryAfterSeconds` has); an HTTP date or an out-of-range value is left to the backoff.
 */
function retryAfterSecondsHeader(header: string | null): number | undefined {
  if (header === null) return undefined;
  const parsed = RetryAfterSchema.safeParse(Number(header));
  return parsed.success ? parsed.data : undefined;
}

/** A 5xx or 429 answer is an upstream failure; every other unusable answer breaks the contract. */
export function classifyHttpFailure(response: Response, message: string): StsTransportError {
  if (response.status >= 500 || response.status === 429) {
    return new StsTransportError('upstream_unavailable', message, {
      status: response.status,
      retryAfterSeconds: retryAfterSecondsHeader(response.headers.get('Retry-After')),
    });
  }
  return new StsTransportError('malformed_response', message, { status: response.status });
}

/**
 * A body that the request deadline aborts is a timeout; a body interrupted in transit is an
 * upstream failure a retry may clear; a body that arrived but is not JSON breaks the contract,
 * classified by its status. The request signal stays attached to the response, so the body read
 * ends with the attempt. `answer` names the body in the error, for example `bundle`.
 */
export function bodyReadError(
  response: Response,
  cause: unknown,
  answer: string
): StsTransportError {
  if (isDeadlineAbort(cause)) {
    return new StsTransportError(
      'timeout',
      `the STS ${answer} answer did not arrive before the deadline`,
      { status: response.status, cause }
    );
  }
  if (!(cause instanceof SyntaxError)) {
    return new StsTransportError(
      'upstream_unavailable',
      `the STS ${answer} answer failed in transit`,
      {
        status: response.status,
        retryAfterSeconds: retryAfterSecondsHeader(response.headers.get('Retry-After')),
        cause,
      }
    );
  }
  return classifyHttpFailure(response, `STS answered a ${answer} without a JSON body`);
}
