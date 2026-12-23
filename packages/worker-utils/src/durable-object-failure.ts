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

export const DURABLE_OBJECT_INTERNAL_ERROR_PREFIX = 'internal error; reference = ';

const INTERNAL_ERROR_MESSAGE = 'internal error';

const ACCOUNT_OVERLOADED_MESSAGE =
  'Your account is generating too much load on Durable Objects. Please back off and try again later.';

const OVERLOADED_PREFIX = 'Durable Object is overloaded.';

export const DURABLE_OBJECT_CODE_UPDATED_PREFIX =
  'Durable Object reset because its code was updated';

const CODE_UPDATED_ALT_PREFIX = "The Durable Object's code has been updated";

const STORAGE_STARTUP_RESET_PREFIX = 'Internal error while starting up Durable Object storage';

export const DURABLE_OBJECT_STORAGE_STARTUP_RESET =
  'Internal error while starting up Durable Object storage caused object to be reset';

export const DURABLE_OBJECT_STORAGE_INTERNAL_RESET =
  'Internal error in Durable Object storage caused object to be reset';

const STORAGE_READ_RESET =
  'Internal error in Durable Object storage read caused object to be reset';

const STORAGE_WRITE_RESET =
  'Internal error in Durable Object storage write caused object to be reset';

const STORAGE_DELETE_ALL_RESET =
  'Internal error in Durable Object storage deleteAll() caused object to be reset';

const STORAGE_TIMEOUT_RESET =
  'Durable Object storage operation exceeded timeout which caused object to be reset';

const CPU_LIMIT_RESET = 'Durable Object exceeded its CPU time limit and was reset.';

const MEMORY_LIMIT_RESET = "Durable Object's isolate exceeded its memory limit and was reset.";

const STORAGE_CACHE_MEMORY_RESET =
  "Durable Object's isolate exceeded its memory limit due to overflowing the storage cache. " +
  'This could be due to writing too many values to storage without stopping to wait for writes to complete, ' +
  'or due to reading too many values in a single operation (e.g. a large list()). ' +
  'All objects in the isolate were reset.';

const CONCURRENCY_TIMEOUT_RESET =
  'A call to blockConcurrencyWhile() in a Durable Object waited for too long. ' +
  'The call was canceled and the Durable Object was reset.';

const RPC_METHOD_MISSING_PREFIX = 'The RPC receiver does not implement the method ';

const BROKEN_PLATFORM_MESSAGE = /^(?:(?:The )?Durable Object (?:is )?)?broken(?:[.:]|$)/;

/**
 * Bounded platform-failure reasons shared by callers that report diagnostics.
 * The overload detail kinds preserve the exact platform text families without
 * retaining the text itself.
 */
export type DurableObjectFailureKind =
  | 'deadline_exceeded'
  | 'internal_error'
  | 'overloaded'
  | 'overloaded_queued_requests'
  | 'overloaded_queued_bytes'
  | 'overloaded_queue_timeout'
  | 'overloaded_object_rate'
  | 'overloaded_account_rate'
  | 'connection_lost'
  | 'reset'
  | 'broken'
  | 'retryable';

/**
 * Detailed platform-message families shared by retry classification, telemetry
 * and replay confirmation. Callers choose their own policy without matching
 * platform text again.
 */
export type DurableObjectPlatformFailureKind =
  | 'overloaded'
  | 'overloaded_queued_requests'
  | 'overloaded_queued_bytes'
  | 'overloaded_queue_timeout'
  | 'overloaded_object_rate'
  | 'overloaded_account_rate'
  | 'code_updated_reset'
  | 'storage_startup_reset'
  | 'storage_internal_reset'
  | 'storage_read_reset'
  | 'storage_write_reset'
  | 'storage_delete_all_reset'
  | 'storage_timeout_reset'
  | 'cpu_limit_reset'
  | 'memory_limit_reset'
  | 'concurrency_timeout_reset'
  | 'connection_lost'
  | 'internal_error'
  | 'rpc_method_missing'
  | 'broken';

export type DurableObjectPlatformFailureReference = 'none' | 'valid' | 'invalid';

export type DurableObjectPlatformFailureClassification = {
  kind: DurableObjectPlatformFailureKind;
  reference: DurableObjectPlatformFailureReference;
};

type OverloadDetailKind =
  | 'overloaded_queued_requests'
  | 'overloaded_queued_bytes'
  | 'overloaded_queue_timeout'
  | 'overloaded_object_rate'
  | 'overloaded_account_rate';

const OVERLOAD_DETAIL_KINDS: ReadonlyMap<string, OverloadDetailKind> = new Map([
  ['Durable Object is overloaded. Too many requests queued.', 'overloaded_queued_requests'],
  ['Durable Object is overloaded. Too much data queued.', 'overloaded_queued_bytes'],
  ['Durable Object is overloaded. Requests queued for too long.', 'overloaded_queue_timeout'],
  [
    'Durable Object is overloaded. Too many requests for the same object within a 10 second window.',
    'overloaded_object_rate',
  ],
  [ACCOUNT_OVERLOADED_MESSAGE, 'overloaded_account_rate'],
]);

type PlatformMessagePattern = {
  text: string;
  kind: DurableObjectPlatformFailureKind;
  match: 'exact' | 'prefix';
  transientPrefix: boolean;
};

// Platform text, never application text. Ordered so more specific families are
// not shadowed by a general prefix. `transientPrefix` preserves the retry
// classifier's startswith matching for platform prefixes such as the
// truncation-tolerant reset lines.
const PLATFORM_MESSAGE_PATTERNS: readonly PlatformMessagePattern[] = [
  {
    text: DURABLE_OBJECT_INTERNAL_ERROR_PREFIX,
    kind: 'internal_error',
    match: 'prefix',
    transientPrefix: true,
  },
  { text: INTERNAL_ERROR_MESSAGE, kind: 'internal_error', match: 'exact', transientPrefix: false },
  { text: OVERLOADED_PREFIX, kind: 'overloaded', match: 'prefix', transientPrefix: true },
  {
    text: ACCOUNT_OVERLOADED_MESSAGE,
    kind: 'overloaded_account_rate',
    match: 'exact',
    transientPrefix: true,
  },
  { text: CPU_LIMIT_RESET, kind: 'cpu_limit_reset', match: 'prefix', transientPrefix: true },
  { text: MEMORY_LIMIT_RESET, kind: 'memory_limit_reset', match: 'prefix', transientPrefix: true },
  {
    text: STORAGE_CACHE_MEMORY_RESET,
    kind: 'memory_limit_reset',
    match: 'prefix',
    transientPrefix: true,
  },
  {
    text: CONCURRENCY_TIMEOUT_RESET,
    kind: 'concurrency_timeout_reset',
    match: 'exact',
    transientPrefix: true,
  },
  {
    text: STORAGE_TIMEOUT_RESET,
    kind: 'storage_timeout_reset',
    match: 'prefix',
    transientPrefix: true,
  },
  {
    text: STORAGE_STARTUP_RESET_PREFIX,
    kind: 'storage_startup_reset',
    match: 'prefix',
    transientPrefix: true,
  },
  {
    text: STORAGE_READ_RESET,
    kind: 'storage_read_reset',
    match: 'prefix',
    transientPrefix: true,
  },
  {
    text: STORAGE_WRITE_RESET,
    kind: 'storage_write_reset',
    match: 'prefix',
    transientPrefix: true,
  },
  {
    text: STORAGE_DELETE_ALL_RESET,
    kind: 'storage_delete_all_reset',
    match: 'prefix',
    transientPrefix: true,
  },
  {
    text: DURABLE_OBJECT_STORAGE_INTERNAL_RESET,
    kind: 'storage_internal_reset',
    match: 'prefix',
    transientPrefix: true,
  },
  {
    text: DURABLE_OBJECT_CODE_UPDATED_PREFIX,
    kind: 'code_updated_reset',
    match: 'prefix',
    transientPrefix: true,
  },
  {
    text: CODE_UPDATED_ALT_PREFIX,
    kind: 'code_updated_reset',
    match: 'prefix',
    transientPrefix: true,
  },
  {
    text: RPC_METHOD_MISSING_PREFIX,
    kind: 'rpc_method_missing',
    match: 'prefix',
    transientPrefix: false,
  },
  {
    text: NETWORK_CONNECTION_LOST_MESSAGE,
    kind: 'connection_lost',
    match: 'exact',
    transientPrefix: true,
  },
];

const RESET_MESSAGE_PREFIXES: readonly string[] = [
  MEMORY_LIMIT_RESET,
  STORAGE_CACHE_MEMORY_RESET,
  DURABLE_OBJECT_STORAGE_STARTUP_RESET,
  DURABLE_OBJECT_STORAGE_INTERNAL_RESET,
  STORAGE_READ_RESET,
  STORAGE_WRITE_RESET,
  STORAGE_DELETE_ALL_RESET,
  STORAGE_TIMEOUT_RESET,
  CPU_LIMIT_RESET,
  CONCURRENCY_TIMEOUT_RESET,
  DURABLE_OBJECT_CODE_UPDATED_PREFIX,
  CODE_UPDATED_ALT_PREFIX,
];

const TRANSIENT_R2_ERROR_CODE = 10001;
const R2_ERROR_CODE_SUFFIX = /\((\d{3,6})\)$/;

function isValidReferenceToken(reference: string): boolean {
  return reference.length > 0 && !/\s/.test(reference);
}

function storageReferenceState(
  suffix: string,
  allowDotReference: boolean
): DurableObjectPlatformFailureReference {
  if (suffix === '' || suffix === '.') return 'none';
  const dotMarker = '.; reference = ';
  if (allowDotReference && suffix.startsWith(dotMarker)) {
    return isValidReferenceToken(suffix.slice(dotMarker.length)) ? 'valid' : 'invalid';
  }
  const marker = '; reference = ';
  if (suffix.startsWith(marker)) {
    return isValidReferenceToken(suffix.slice(marker.length)) ? 'valid' : 'invalid';
  }
  return 'invalid';
}

function platformMessageReference(
  pattern: PlatformMessagePattern,
  message: string
): DurableObjectPlatformFailureReference {
  if (pattern.kind === 'internal_error') {
    if (!message.startsWith(DURABLE_OBJECT_INTERNAL_ERROR_PREFIX)) return 'none';
    return isValidReferenceToken(message.slice(DURABLE_OBJECT_INTERNAL_ERROR_PREFIX.length))
      ? 'valid'
      : 'invalid';
  }
  switch (pattern.kind) {
    case 'storage_startup_reset':
      if (!message.startsWith(DURABLE_OBJECT_STORAGE_STARTUP_RESET)) return 'none';
      return storageReferenceState(
        message.slice(DURABLE_OBJECT_STORAGE_STARTUP_RESET.length),
        true
      );
    case 'storage_internal_reset':
      return storageReferenceState(
        message.slice(DURABLE_OBJECT_STORAGE_INTERNAL_RESET.length),
        true
      );
    case 'storage_read_reset':
      return storageReferenceState(message.slice(STORAGE_READ_RESET.length), true);
    case 'storage_write_reset':
      return storageReferenceState(message.slice(STORAGE_WRITE_RESET.length), false);
    case 'storage_delete_all_reset':
      return storageReferenceState(message.slice(STORAGE_DELETE_ALL_RESET.length), false);
    default:
      return 'none';
  }
}

/**
 * Classify a platform message into a detailed family. Callers apply their own
 * policy using the family and the bounded reference-token state.
 */
export function classifyDurableObjectPlatformMessage(
  message: string
): DurableObjectPlatformFailureClassification | undefined {
  const detailKind = OVERLOAD_DETAIL_KINDS.get(message);
  if (detailKind !== undefined) return { kind: detailKind, reference: 'none' };
  for (const pattern of PLATFORM_MESSAGE_PATTERNS) {
    const matches =
      pattern.match === 'exact' ? message === pattern.text : message.startsWith(pattern.text);
    if (!matches) continue;
    return { kind: pattern.kind, reference: platformMessageReference(pattern, message) };
  }
  if (BROKEN_PLATFORM_MESSAGE.test(message)) return { kind: 'broken', reference: 'none' };
  return undefined;
}

/**
 * Classify an error carrying a platform message into a detailed family, or
 * `undefined` for application errors and non-object values.
 */
export function classifyDurableObjectPlatformFailure(
  error: unknown
): DurableObjectPlatformFailureClassification | undefined {
  if (error === null || typeof error !== 'object') return undefined;
  if (!('message' in error) || typeof error.message !== 'string') return undefined;
  return classifyDurableObjectPlatformMessage(error.message);
}

function isTransientPlatformMessagePrefix(message: string): boolean {
  return PLATFORM_MESSAGE_PATTERNS.some(
    pattern => pattern.transientPrefix && message.startsWith(pattern.text)
  );
}

function isOverloadKind(kind: DurableObjectPlatformFailureKind): boolean {
  return (
    kind === 'overloaded' ||
    kind === 'overloaded_queued_requests' ||
    kind === 'overloaded_queued_bytes' ||
    kind === 'overloaded_queue_timeout' ||
    kind === 'overloaded_object_rate' ||
    kind === 'overloaded_account_rate'
  );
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
    isTransientPlatformMessagePrefix(message)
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
  const classification = classifyDurableObjectPlatformMessage(error.message);
  return classification !== undefined && isOverloadKind(classification.kind);
}

/**
 * Classify a Durable Object platform failure into a bounded reason, or
 * `undefined` when the error is not a recognized platform failure. Recognized
 * message families take precedence over the call-scope deadline and platform
 * flags where they disagree so a specific overload kind is never lost when the
 * RPC boundary preserves both.
 */
export function classifyDurableObjectFailure(error: unknown): DurableObjectFailureKind | undefined {
  if (error === null || typeof error !== 'object') return undefined;
  const message =
    'message' in error && typeof error.message === 'string' ? error.message : undefined;
  if (message !== undefined) {
    if (message.startsWith(DURABLE_OBJECT_INTERNAL_ERROR_PREFIX)) return 'internal_error';
    const detailKind = OVERLOAD_DETAIL_KINDS.get(message);
    if (detailKind !== undefined) return detailKind;
  }
  if (isDurableObjectRetryDeadline(error)) return 'deadline_exceeded';
  if ('overloaded' in error && error.overloaded === true) return 'overloaded';
  if (message !== undefined) {
    if (message.startsWith(OVERLOADED_PREFIX)) return 'overloaded';
    if (message === NETWORK_CONNECTION_LOST_MESSAGE) return 'connection_lost';
    if (RESET_MESSAGE_PREFIXES.some(candidate => message.startsWith(candidate))) {
      return 'reset';
    }
    if (BROKEN_PLATFORM_MESSAGE.test(message)) return 'broken';
  }
  if ('retryable' in error && error.retryable === true) return 'retryable';
  if (message !== undefined && isTransientPlatformMessagePrefix(message)) {
    return 'retryable';
  }
  return undefined;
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
