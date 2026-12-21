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

const INTERNAL_ERROR_PREFIX = 'internal error; reference = ';
const OVERLOADED_PREFIX = 'Durable Object is overloaded.';
const ACCOUNT_OVERLOAD_MESSAGE =
  'Your account is generating too much load on Durable Objects. Please back off and try again later.';
const ACCOUNT_OVERLOAD_PREFIX = 'Your account is generating too much load on Durable Objects.';

const BROKEN_PLATFORM_MESSAGE = /^(?:(?:The )?Durable Object (?:is )?)?broken(?:[.:]|$)/;

const TRANSIENT_R2_ERROR_CODE = 10001;
const R2_ERROR_CODE_SUFFIX = /\((\d{3,6})\)$/;

/**
 * Canonical failure families: both the transient predicate and the telemetry
 * reason label are derived from this table. `accepts` is exactly the set of
 * platform inputs a retry can clear; `classifies` preserves the existing
 * log/wire label families, which are sometimes slightly broader when the
 * caller already knows the failure is transient (for example a flagged
 * platform error carrying a shortened overload or storage prefix).
 */
type TransientFailureRule = {
  readonly reason: TransientDurableObjectFailureReason;
  readonly accepts: (error: Record<string, unknown>, message: string | undefined) => boolean;
  readonly classifies: (error: Record<string, unknown>, message: string | undefined) => boolean;
};

type ResetFailureFamily = {
  readonly accepts: readonly string[];
  readonly classifies: readonly string[];
};

const RESET_FAILURE_FAMILIES: readonly ResetFailureFamily[] = [
  {
    accepts: ['Durable Object reset because its code was updated'],
    classifies: ['Durable Object reset because its code was updated'],
  },
  {
    accepts: ['Internal error while starting up Durable Object storage caused object to be reset'],
    classifies: [
      'Internal error while starting up Durable Object storage caused object to be reset',
    ],
  },
  {
    accepts: [
      'Internal error in Durable Object storage caused object to be reset',
      'Internal error in Durable Object storage read caused object to be reset',
      'Internal error in Durable Object storage write caused object to be reset',
      'Internal error in Durable Object storage deleteAll() caused object to be reset',
    ],
    classifies: ['Internal error in Durable Object storage'],
  },
  {
    accepts: ['Durable Object storage operation exceeded timeout which caused object to be reset'],
    classifies: [
      'Durable Object storage operation exceeded timeout which caused object to be reset',
    ],
  },
  {
    accepts: ['Durable Object exceeded its CPU time limit and was reset.'],
    classifies: ['Durable Object exceeded its CPU time limit and was reset.'],
  },
  {
    accepts: ["Durable Object's isolate exceeded its memory limit and was reset."],
    classifies: ["Durable Object's isolate exceeded its memory limit"],
  },
  {
    accepts: [
      'A call to blockConcurrencyWhile() in a Durable Object waited for too long. The call was canceled and the Durable Object was reset.',
    ],
    classifies: ['A call to blockConcurrencyWhile() in a Durable Object waited for too long.'],
  },
  {
    accepts: ["The Durable Object's code has been updated"],
    classifies: ["The Durable Object's code has been updated"],
  },
];

function startsWithAny(message: string | undefined, prefixes: readonly string[]): boolean {
  return message !== undefined && prefixes.some(prefix => message.startsWith(prefix));
}

const TRANSIENT_FAILURE_RULES: readonly TransientFailureRule[] = [
  {
    reason: 'do_internal_error',
    accepts: (_error, message) =>
      message !== undefined && message.startsWith(INTERNAL_ERROR_PREFIX),
    classifies: (_error, message) =>
      message !== undefined && message.startsWith(INTERNAL_ERROR_PREFIX),
  },
  {
    reason: 'do_overloaded',
    accepts: (error, message) =>
      error.overloaded === true ||
      (message !== undefined &&
        (message.startsWith(OVERLOADED_PREFIX) || message.startsWith(ACCOUNT_OVERLOAD_MESSAGE))),
    classifies: (error, message) =>
      error.overloaded === true ||
      (message !== undefined &&
        (message.startsWith(OVERLOADED_PREFIX) || message.startsWith(ACCOUNT_OVERLOAD_PREFIX))),
  },
  {
    reason: 'do_connection_lost',
    accepts: (_error, message) =>
      message !== undefined && message.startsWith(NETWORK_CONNECTION_LOST_MESSAGE),
    classifies: (_error, message) => message === NETWORK_CONNECTION_LOST_MESSAGE,
  },
  {
    reason: 'do_reset',
    accepts: (_error, message) =>
      RESET_FAILURE_FAMILIES.some(family => startsWithAny(message, family.accepts)),
    classifies: (_error, message) =>
      RESET_FAILURE_FAMILIES.some(family => startsWithAny(message, family.classifies)),
  },
  {
    reason: 'do_retryable',
    accepts: (error, message) =>
      error.retryable === true || (message !== undefined && BROKEN_PLATFORM_MESSAGE.test(message)),
    classifies: (error, message) =>
      error.retryable === true || (message !== undefined && BROKEN_PLATFORM_MESSAGE.test(message)),
  },
];

export type TransientDurableObjectFailureReason =
  | 'do_overloaded'
  | 'do_internal_error'
  | 'do_connection_lost'
  | 'do_reset'
  | 'do_retryable';

/**
 * Canonical category for a transient Durable Object / platform failure, or
 * `null` when `error` is not transient. The transient predicate and the
 * telemetry label both read this single classification.
 */
export function classifyTransientDurableObjectFailure(
  error: unknown
): TransientDurableObjectFailureReason | null {
  if (error === null || typeof error !== 'object') return null;
  const record = error as Record<string, unknown>;
  const message = typeof record.message === 'string' ? record.message : undefined;
  if (!TRANSIENT_FAILURE_RULES.some(rule => rule.accepts(record, message))) return null;
  const rule = TRANSIENT_FAILURE_RULES.find(candidate => candidate.classifies(record, message));
  return rule?.reason ?? 'do_retryable';
}

/**
 * True when `error` is a Durable Object / platform failure that a retry can
 * clear, false for everything else (including an operation that rejected).
 */
export function isTransientDurableObjectFailure(error: unknown): boolean {
  return classifyTransientDurableObjectFailure(error) !== null;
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
