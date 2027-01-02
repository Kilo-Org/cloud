import { errorClass, type ErrorClass } from './error-class';

/**
 * A fixed label for why a PostgreSQL operation failed. It is safe to log: it is
 * derived from a driver code or one of a few fixed driver messages, never from a
 * query message, so no SQL, parameter or identifier can reach it.
 */
export type DbFailureReason =
  | 'connection_lost'
  | 'connection_timeout'
  | 'cannot_connect'
  | 'connection_limit'
  | 'server_shutdown'
  | 'statement_timeout'
  | 'lock_timeout'
  | 'deadlock'
  | 'serialization'
  | 'driver_error'
  | 'unknown';

export type DbFailure = {
  errorClass: ErrorClass;
  sqlState: string | null;
  reason: DbFailureReason;
};

/**
 * The fixed operation labels reported with a failed database operation. One
 * label per call site, so a burst is attributable without logging SQL or IDs.
 */
export type DbOperation =
  | 'session_retirement_read'
  | 'relay_retirement_fence'
  | 'relay_lineage_read'
  | 'session_access_read'
  | 'personal_diff_provenance_read'
  | 'kilo_user_pepper_read'
  | 'metadata_projection_write'
  | 'partial_metadata_flush_write'
  | 'workspace_checkout_write';

/** PostgreSQL SQLSTATE class 08: connection exception. Every code in it retries. */
const CONNECTION_STATES = new Set(['08000', '08001', '08003', '08004', '08006', '08007', '08P01']);

/**
 * A code a proxy in front of PostgreSQL returns for a failure of its own.
 * Cloudflare Hyperdrive uses 58000, the class PostgreSQL reserves for errors
 * external to itself, for every failure of its own that has no PostgreSQL code,
 * and it passes origin errors through unchanged. PostgreSQL raises the same code
 * for its own operating-system faults, so the code does not blame the proxy by
 * itself: the burst recorded here carried 58000 with no class-58 error in the
 * server log, and that absence is what places it in the connection layer.
 */
const PROXY_FAILURE_STATES = new Set(['58000']);

const SERVER_SHUTDOWN_STATES = new Set(['57P01', '57P02']);

/**
 * Socket and DNS errno codes. A terminated backend socket reports one of these
 * instead of a SQLSTATE.
 */
const CONNECTION_ERRNOS = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ECONNABORTED',
  'EPIPE',
  'ETIMEDOUT',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENETDOWN',
  'ENOTFOUND',
  'EAI_AGAIN',
]);

/**
 * Fixed driver messages that carry no request data. `pg` reports a dropped
 * socket as a message only, and `pg-pool` reports its own connect timeout this
 * way. The comparison is exact, so a wrapped query message never matches.
 */
const CONNECTION_LOST_MESSAGES = new Set([
  'Connection terminated unexpectedly',
  'Network connection lost.',
  'socket hang up',
  'Client has encountered a connection error and is not queryable',
]);

const CONNECTION_TIMEOUT_MESSAGES = new Set([
  'timeout exceeded when trying to connect',
  'Connection terminated due to connection timeout',
]);

/** `pg` reports a socket read failure as `read <ERRNO>` when the error carries no code. */
const SOCKET_READ_FAILURE = /^read ([A-Z_]+)$/;

const SQLSTATE_PATTERN = /^[0-9A-Z]{5}$/;

/**
 * The reason for a recognized socket or DNS errno, shared by the coded path and
 * the `read <ERRNO>` message path so the two never disagree.
 */
function errnoReason(code: string): DbFailureReason | null {
  if (!CONNECTION_ERRNOS.has(code)) return null;
  if (code === 'ECONNREFUSED' || code === 'ENOTFOUND' || code === 'EAI_AGAIN') {
    return 'cannot_connect';
  }
  return code === 'ETIMEDOUT' ? 'connection_timeout' : 'connection_lost';
}

function causeOf(error: unknown): unknown {
  if (typeof error !== 'object' || error === null) return undefined;
  if ('cause' in error && typeof error.cause === 'object' && error.cause !== null) {
    return error.cause;
  }
  if ('originalError' in error) return error.originalError;
  return undefined;
}

/**
 * The first non-empty string `code` or `constraint` on the error or one of its
 * wrapped causes. Drizzle wraps the driver error, so the SQLSTATE and errno are
 * always one level down.
 */
export function driverField(error: unknown, field: 'code' | 'constraint'): string | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 5; depth += 1) {
    if (typeof current !== 'object' || current === null) return undefined;
    const value =
      field === 'code'
        ? 'code' in current
          ? current.code
          : undefined
        : 'constraint' in current
          ? current.constraint
          : undefined;
    if (typeof value === 'string' && value.length > 0) return value;
    current = causeOf(current);
  }
  return undefined;
}

/** Every non-empty driver `code` on the error and its wrapped causes, outermost first. */
function driverCodes(error: unknown): string[] {
  const codes: string[] = [];
  let current: unknown = error;
  for (let depth = 0; depth < 5; depth += 1) {
    if (typeof current !== 'object' || current === null) break;
    const code = 'code' in current && typeof current.code === 'string' ? current.code : undefined;
    if (code !== undefined && code.length > 0) codes.push(code);
    current = causeOf(current);
  }
  return codes;
}

/**
 * The first PostgreSQL SQLSTATE on the error or one of its wrapped causes. Node
 * socket and DNS errnos start with `E`, and no PostgreSQL SQLSTATE class does,
 * so an E-prefixed code is an errno and is skipped.
 */
export function sqlStateOf(error: unknown): string | null {
  for (const code of driverCodes(error)) {
    if (SQLSTATE_PATTERN.test(code) && !code.startsWith('E')) return code;
  }
  return null;
}

function connectionFailureReason(error: unknown): DbFailureReason | null {
  let current: unknown = error;
  for (let depth = 0; depth < 5; depth += 1) {
    if (typeof current !== 'object' || current === null) return null;
    const code = 'code' in current && typeof current.code === 'string' ? current.code : undefined;
    if (code !== undefined) {
      if (CONNECTION_STATES.has(code)) return 'connection_lost';
      if (SERVER_SHUTDOWN_STATES.has(code)) return 'server_shutdown';
      if (code === '57P03') return 'cannot_connect';
      if (code === '53300') return 'connection_limit';
      const errno = errnoReason(code);
      if (errno !== null) return errno;
    }
    const message =
      'message' in current && typeof current.message === 'string' ? current.message : '';
    if (CONNECTION_LOST_MESSAGES.has(message)) return 'connection_lost';
    if (CONNECTION_TIMEOUT_MESSAGES.has(message)) return 'connection_timeout';
    const readFailure = SOCKET_READ_FAILURE.exec(message);
    if (readFailure !== null) {
      const errno = errnoReason(readFailure[1]);
      if (errno !== null) return errno;
    }
    current = causeOf(current);
  }
  return null;
}

/**
 * Whether the failure is a connection fault rather than a query or data fault.
 */
export function isConnectionFailure(error: unknown): boolean {
  return connectionFailureReason(error) !== null;
}

/**
 * Whether a failed statement may be repeated on a fresh connection. A connect
 * timeout already spent the pool's whole connection budget, so a repeat doubles
 * the wait for a failure that may not clear; a connection fault that fails fast is
 * worth one repeat. A proxy failure code (see `PROXY_FAILURE_STATES`) is repeated
 * too, as a policy for an idempotent statement, not because its wait was short:
 * the proxy can fail after waiting for a connection, so the repeat can cost
 * another full wait. The caller decides that its operation is idempotent and that
 * the extra attempt is affordable; this answers only the transport question.
 */
export function isRetryableTransportFailure(error: unknown): boolean {
  const reason = connectionFailureReason(error);
  if (reason !== null) return reason !== 'connection_timeout';
  const sqlState = sqlStateOf(error);
  return sqlState !== null && PROXY_FAILURE_STATES.has(sqlState);
}

/**
 * The redacted description of a failed database operation: a fixed error class,
 * the SQLSTATE and a fixed reason.
 */
export function describeDbFailure(error: unknown): DbFailure {
  return {
    errorClass: errorClass(error),
    sqlState: sqlStateOf(error),
    reason: reasonOf(error),
  };
}

function reasonOf(error: unknown): DbFailureReason {
  const connectionReason = connectionFailureReason(error);
  if (connectionReason !== null) return connectionReason;

  switch (sqlStateOf(error)) {
    case null:
      // No SQLSTATE: a non-connection socket errno, or no driver code at all.
      return 'unknown';
    case '57014':
      return 'statement_timeout';
    case '55P03':
      return 'lock_timeout';
    case '40P01':
      return 'deadlock';
    case '40001':
      return 'serialization';
    default:
      return 'driver_error';
  }
}

/**
 * The redacted fields for a failed database operation: a fixed operation label,
 * the error class, the SQLSTATE and a fixed reason. The message, SQL text, bound
 * parameters and stack stay out — Drizzle's wrapper quotes all of them. Callers
 * own the event name and any correlation fields.
 */
export function dbFailureFields(
  operation: DbOperation,
  error: unknown
): DbFailure & { operation: DbOperation } {
  return { operation, ...describeDbFailure(error) };
}

/**
 * Sentinel returned by `retryDbOperation`'s `failureOf` to rethrow the thrown
 * attempt error untouched, without classification, logging, or retry. A unique
 * symbol keeps thrown values such as `null` distinguishable from the sentinel.
 */
export const RETHROW_UNTOUCHED = Symbol('rethrow untouched');

/**
 * Runs one bounded retry loop around an idempotent database operation. Every
 * retryable transport failure before the attempt bound logs the redacted
 * `db_operation_retry` warning; the final failure is handed to the caller's
 * `onFinalFailure` so each call site keeps its own terminal logging, fallback,
 * or rethrow. `failureOf` maps a thrown attempt error to the failure to classify
 * and report, or returns `RETHROW_UNTOUCHED` to rethrow the thrown error
 * untouched.
 */
export async function retryDbOperation<T>(
  operation: DbOperation,
  options: {
    attempts: number;
    run: () => Promise<T>;
    failureOf?: (error: unknown) => unknown;
    onFinalFailure: (failure: unknown, attempt: number) => T;
  }
): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await options.run();
    } catch (error) {
      const failure = options.failureOf ? options.failureOf(error) : error;
      if (failure === RETHROW_UNTOUCHED) throw error;
      if (attempt < options.attempts && isRetryableTransportFailure(failure)) {
        console.warn({
          event: 'db_operation_retry',
          attempt,
          ...dbFailureFields(operation, failure),
        });
        continue;
      }
      return options.onFinalFailure(failure, attempt);
    }
  }
}

const reportedFailures = new WeakSet<object>();

/** Whether a caller already logged this failure, so a boundary does not repeat it. */
export function isDbFailureReported(error: unknown): boolean {
  return typeof error === 'object' && error !== null && reportedFailures.has(error);
}

/**
 * Logs one failed operation, unless a lower layer already reported this same
 * error. The error object is marked, so a request that rethrows a labeled
 * failure does not add a second line for it.
 */
export function reportDbFailureOnce(
  operation: DbOperation,
  error: unknown,
  extra: { attempt?: number } = {}
): void {
  if (isDbFailureReported(error)) return;
  console.error({
    event: 'db_operation_failed',
    ...(extra.attempt === undefined ? {} : { attempt: extra.attempt }),
    ...dbFailureFields(operation, error),
  });
  if (typeof error === 'object' && error !== null) reportedFailures.add(error);
}
