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

const OVERLOADED_PREFIX = 'Durable Object is overloaded.';
const ACCOUNT_OVERLOAD_MESSAGE =
  'Your account is generating too much load on Durable Objects. Please back off and try again later.';

const BROKEN_PLATFORM_MESSAGE = /^(?:(?:The )?Durable Object (?:is )?)?broken(?:[.:]|$)/;

const TRANSIENT_R2_ERROR_CODE = 10001;
const R2_ERROR_CODE_SUFFIX = /\((\d{3,6})\)$/;

/**
 * Stable failure classes for Durable Object platform failures. Overload
 * subcategories are kept distinct for diagnostics; every other transient class
 * answers the same "come back later" contract.
 */
export type DurableObjectFailureKind =
  | 'queued_requests'
  | 'queued_bytes'
  | 'queue_timeout'
  | 'object_rate'
  | 'account_rate'
  | 'overloaded'
  | 'internal_error'
  | 'connection_lost'
  | 'reset'
  | 'retryable';

type PlatformFailureRule = {
  readonly kind: DurableObjectFailureKind;
  readonly match: string | RegExp;
  readonly exact?: boolean;
};

/**
 * The single platform-message table. Every service classifies Durable Object
 * failures from this list so a new platform wording or reset family is added
 * once instead of drifting between services.
 */
const PLATFORM_FAILURE_RULES: readonly PlatformFailureRule[] = [
  {
    kind: 'queued_requests',
    match: 'Durable Object is overloaded. Too many requests queued.',
    exact: true,
  },
  {
    kind: 'queued_bytes',
    match: 'Durable Object is overloaded. Too much data queued.',
    exact: true,
  },
  {
    kind: 'queue_timeout',
    match: 'Durable Object is overloaded. Requests queued for too long.',
    exact: true,
  },
  {
    kind: 'object_rate',
    match:
      'Durable Object is overloaded. Too many requests for the same object within a 10 second window.',
    exact: true,
  },
  { kind: 'account_rate', match: ACCOUNT_OVERLOAD_MESSAGE, exact: true },
  { kind: 'overloaded', match: OVERLOADED_PREFIX },
  { kind: 'overloaded', match: ACCOUNT_OVERLOAD_MESSAGE },
  { kind: 'internal_error', match: 'internal error; reference = ' },
  { kind: 'connection_lost', match: NETWORK_CONNECTION_LOST_MESSAGE, exact: true },
  { kind: 'retryable', match: NETWORK_CONNECTION_LOST_MESSAGE },
  { kind: 'reset', match: 'Durable Object reset because its code was updated' },
  { kind: 'reset', match: "The Durable Object's code has been updated" },
  { kind: 'reset', match: "Durable Object's isolate exceeded its memory limit" },
  {
    kind: 'reset',
    match: 'Internal error while starting up Durable Object storage caused object to be reset',
  },
  { kind: 'reset', match: 'Internal error in Durable Object storage' },
  {
    kind: 'reset',
    match: 'Durable Object storage operation exceeded timeout which caused object to be reset',
  },
  { kind: 'reset', match: 'Durable Object exceeded its CPU time limit and was reset.' },
  {
    kind: 'reset',
    match: 'A call to blockConcurrencyWhile() in a Durable Object waited for too long.',
  },
  { kind: 'retryable', match: BROKEN_PLATFORM_MESSAGE },
];

function matchesPlatformRule(message: string, rule: PlatformFailureRule): boolean {
  if (typeof rule.match !== 'string') return rule.match.test(message);
  return rule.exact ? message === rule.match : message.startsWith(rule.match);
}

const OVERLOAD_FAILURE_KINDS: ReadonlySet<DurableObjectFailureKind> = new Set([
  'queued_requests',
  'queued_bytes',
  'queue_timeout',
  'object_rate',
  'account_rate',
  'overloaded',
]);

/**
 * Classify a Durable Object platform failure, or `undefined` when `error` is
 * not a transient platform failure (for example an application error or a
 * non-error value). Never returns or mutates the original platform text.
 */
export function classifyDurableObjectFailure(error: unknown): DurableObjectFailureKind | undefined {
  if (error === null || typeof error !== 'object') return undefined;
  // Cloudflare marks an infrastructure overload with `overloaded` rather than
  // `retryable` (an overload must not be retried immediately), and it may drop
  // either flag when the exception crosses an RPC boundary. The overload flag
  // takes precedence over non-overload message families (for example resets),
  // while overload message rules still select their specific subcategory.
  const overloaded = 'overloaded' in error && error.overloaded === true;
  if ('message' in error && typeof error.message === 'string') {
    const message = error.message;
    const rule = PLATFORM_FAILURE_RULES.find(candidate => matchesPlatformRule(message, candidate));
    if (rule && (!overloaded || OVERLOAD_FAILURE_KINDS.has(rule.kind))) return rule.kind;
  }
  if (overloaded) return 'overloaded';
  if ('retryable' in error && error.retryable === true) return 'retryable';
  return undefined;
}

/** True when `error` is a Durable Object infrastructure or queue overload. */
export function isOverloadedDurableObjectFailure(error: unknown): boolean {
  const kind = classifyDurableObjectFailure(error);
  return kind !== undefined && OVERLOAD_FAILURE_KINDS.has(kind);
}

/**
 * True when `error` is a Durable Object / platform failure that a retry can
 * clear, false for everything else (including an operation that rejected).
 */
export function isTransientDurableObjectFailure(error: unknown): boolean {
  return classifyDurableObjectFailure(error) !== undefined;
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
