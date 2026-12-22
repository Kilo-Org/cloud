/**
 * Platform failures a retry can clear.
 *
 * A Durable Object hop fails for two very different reasons: the object, its
 * storage or the platform carrying the request was momentarily busy, or the
 * operation itself rejected. The caller's answer differs — the first is
 * "try again", the second is a defect or a refusal — so the classification
 * lives here instead of being re-derived from message text at every call site.
 *
 * Cloudflare marks its own transient failures with `retryable: true` and its
 * infrastructure overloads with `overloaded: true` when the flag survives the
 * RPC boundary; the text checks below cover the same families for the cases
 * where it does not (cross-colo RPC drops the flags).
 * Both are platform text, never application text, so an application error is
 * never retryable by accident.
 */

const NETWORK_CONNECTION_LOST_MESSAGE = 'Network connection lost.';

const ACCOUNT_OVERLOADED_MESSAGE =
  'Your account is generating too much load on Durable Objects. Please back off and try again later.';

const INTERNAL_ERROR_PREFIX = 'internal error; reference = ';

const RESET_PLATFORM_PREFIXES: readonly string[] = [
  "Durable Object's isolate exceeded its memory limit and was reset.",
  'Internal error while starting up Durable Object storage caused object to be reset',
  'Internal error in Durable Object storage caused object to be reset',
  'Internal error in Durable Object storage read caused object to be reset',
  'Internal error in Durable Object storage write caused object to be reset',
  'Internal error in Durable Object storage deleteAll() caused object to be reset',
  'Durable Object storage operation exceeded timeout which caused object to be reset',
  'Durable Object exceeded its CPU time limit and was reset.',
  'A call to blockConcurrencyWhile() in a Durable Object waited for too long. The call was canceled and the Durable Object was reset.',
  'Durable Object reset because its code was updated',
  "The Durable Object's code has been updated",
];

const TRANSIENT_PLATFORM_MESSAGES: readonly string[] = [
  ACCOUNT_OVERLOADED_MESSAGE,
  INTERNAL_ERROR_PREFIX,
  ...RESET_PLATFORM_PREFIXES,
  NETWORK_CONNECTION_LOST_MESSAGE,
];

const OVERLOADED_PREFIX = 'Durable Object is overloaded.';

const BROKEN_PLATFORM_MESSAGE = /^(?:(?:The )?Durable Object (?:is )?)?broken(?:[.:]|$)/;

const TRANSIENT_R2_ERROR_CODE = 10001;
const R2_ERROR_CODE_SUFFIX = /\((\d{3,6})\)$/;

/**
 * The detailed family of a transient Durable Object failure. `deadline_exceeded`
 * is the call scope's own timeout rather than a platform message; `retryable`
 * covers platform failures that are retryable but not one of the named families.
 */
export type DurableObjectFailureKind =
  | 'deadline_exceeded'
  | 'overloaded'
  | 'internal_reference'
  | 'connection_lost'
  | 'reset'
  | 'retryable';

/**
 * Classify a transient Durable Object / platform failure into its detailed
 * family, or null when the error is not a transient platform failure. Callers
 * that surface telemetry map the returned kind to their own public labels so
 * the classification table has one source of truth.
 */
export function classifyDurableObjectFailure(error: unknown): DurableObjectFailureKind | null {
  if (isDurableObjectRetryDeadline(error)) return 'deadline_exceeded';
  if (error === null || typeof error !== 'object') return null;
  const message = 'message' in error && typeof error.message === 'string' ? error.message : '';
  if (message.startsWith(INTERNAL_ERROR_PREFIX)) return 'internal_reference';
  if (isDurableObjectOverloaded(error)) return 'overloaded';
  if (isNetworkConnectionLost(error)) return 'connection_lost';
  if (RESET_PLATFORM_PREFIXES.some(prefix => message.startsWith(prefix))) return 'reset';
  return isTransientDurableObjectFailure(error) ? 'retryable' : null;
}

/**
 * True when `error` is a Durable Object / platform failure that a retry can
 * clear, false for everything else (including an operation that rejected).
 */
export function isTransientDurableObjectFailure(error: unknown): boolean {
  if (error === null || typeof error !== 'object') return false;
  if ('retryable' in error && error.retryable === true) return true;
  // Cloudflare marks an infrastructure overload with `overloaded` rather than
  // `retryable` (an overload must not be retried immediately), and it may drop
  // either flag when the exception crosses an RPC boundary. The caller's answer
  // is still "come back later", so it belongs here; the immediate retry loop
  // requires `retryable` and excludes `overloaded`.
  if ('overloaded' in error && error.overloaded === true) return true;
  if (!('message' in error) || typeof error.message !== 'string') return false;
  const message = error.message;
  return (
    message.startsWith(OVERLOADED_PREFIX) ||
    BROKEN_PLATFORM_MESSAGE.test(message) ||
    TRANSIENT_PLATFORM_MESSAGES.some(candidate => message.startsWith(candidate))
  );
}

/**
 * True only when `error` is a Durable Object overload: the platform's
 * `overloaded` flag (when it survives the RPC boundary) or the documented
 * overload texts. Transient resets and dropped connections are intentionally
 * excluded so callers can distinguish backpressure from other failures.
 */
export function isDurableObjectOverloaded(error: unknown): boolean {
  if (error === null || typeof error !== 'object') return false;
  if ('overloaded' in error && error.overloaded === true) return true;
  if (!('message' in error) || typeof error.message !== 'string') return false;
  return (
    error.message.startsWith(OVERLOADED_PREFIX) || error.message === ACCOUNT_OVERLOADED_MESSAGE
  );
}

/**
 * True when `error` is an R2 binding failure that a retry can clear. The
 * Workers binding reports R2's transient internal error as code 10001, either
 * as the `code` property or as a parenthesised suffix on the message, and may
 * set `retryable` when it crosses an RPC boundary. Application errors carry no
 * R2 code, so they are never retryable by accident.
 */
export function isTransientR2Failure(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 5; depth += 1) {
    if (current === null || typeof current !== 'object') return false;
    if ('retryable' in current && current.retryable === true) return true;
    const code = 'code' in current ? current.code : undefined;
    if (code === TRANSIENT_R2_ERROR_CODE || code === String(TRANSIENT_R2_ERROR_CODE)) return true;
    if ('message' in current && typeof current.message === 'string') {
      const suffix = R2_ERROR_CODE_SUFFIX.exec(current.message.trimEnd());
      if (suffix?.[1] === String(TRANSIENT_R2_ERROR_CODE)) return true;
    }
    if (!('cause' in current)) return false;
    current = current.cause;
  }
  return false;
}

/**
 * True only for the runtime's connection-lost transport error. Cloudflare
 * raises this exact text when a client stream or a Durable Object connection
 * closes mid-request, so the message itself proves the connection closed;
 * application code never raises it. Matches the exact platform text only,
 * not other transient failures or application errors.
 */
export function isNetworkConnectionLost(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'message' in error &&
    error.message === NETWORK_CONNECTION_LOST_MESSAGE
  );
}

/**
 * True when `error` is the call scope's own deadline (`withCallScope`
 * aborts with a `TimeoutError`), i.e. the hop did not answer in time. Absent
 * an answer the operation is unknown, not failed, so callers answer it the
 * same way they answer a transient platform failure.
 */
export function isDurableObjectRetryDeadline(error: unknown): boolean {
  // Matched by name rather than `instanceof Error`: the call scope aborts with
  // a `DOMException`, whose prototype chain a runtime is not required to root
  // in `Error`. Only the scope raises this exact name for a hop deadline.
  return (
    typeof error === 'object' && error !== null && 'name' in error && error.name === 'TimeoutError'
  );
}
