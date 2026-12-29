import { formatError as formatSharedError } from '@kilocode/worker-utils';

const D1_OVERLOAD_FRAGMENTS = [
  'D1 DB is overloaded',
  'Too many requests queued',
  'Too many resources consumed within a 10 second window',
  'Requests queued for too long',
  // Cloudflare's bracketed code, not a bare `code: 7429`: a bound parameter can hold the
  // latter, and an overload verdict must come from driver diagnostics alone.
  '[code: 7429]',
];

/** Drizzle's query wrapper prefixes every failed statement; its `cause` holds the driver error. */
const DRIZZLE_WRAPPER_PREFIX = 'Failed query:';

/** A fixed category, never the matched text: raw driver input is not echoed into a log. */
const D1_OVERLOAD_EVIDENCE = 'd1_overloaded';
const D1_OVERLOAD_CODE_EVIDENCE = 'd1_code_7429';

/** The error and its wrapped causes, outermost first (bounded against cycles). */
function errorChain(error: unknown): unknown[] {
  const chain: unknown[] = [];
  let current = error;
  for (let depth = 0; depth < 5 && current !== undefined && current !== null; depth += 1) {
    chain.push(current);
    current = typeof current === 'object' && 'cause' in current ? current.cause : null;
  }
  return chain;
}

function messageOf(item: unknown): string | null {
  return item instanceof Error ? item.message : typeof item === 'string' ? item : null;
}

/**
 * The overload evidence in a D1 error chain, or null for an ordinary failure.
 *
 * Drizzle hides the driver error in `cause`, and its own wrapper message repeats the SQL and
 * the bound parameters. A value such as `[code: 7429]` in a bound parameter is data, not a
 * driver diagnostic, so wrapper frames are skipped and only the driver's exact overload
 * signals count.
 */
export function d1OverloadEvidence(error: unknown): string | null {
  for (const item of errorChain(error)) {
    if (typeof item === 'object' && item !== null && 'code' in item && item.code === 7429)
      return D1_OVERLOAD_CODE_EVIDENCE;
    const message = messageOf(item);
    if (message === null || message.includes(DRIZZLE_WRAPPER_PREFIX)) continue;
    if (D1_OVERLOAD_FRAGMENTS.some(value => message.includes(value))) return D1_OVERLOAD_EVIDENCE;
  }
  return null;
}

export function isD1OverloadError(error: unknown): boolean {
  return d1OverloadEvidence(error) !== null;
}

/** Closed vocabulary for the generic 500 log; anything else is `UnknownError`. */
const ERROR_CLASS_ALLOWLIST = new Set([
  'Error',
  'EvalError',
  'RangeError',
  'ReferenceError',
  'SyntaxError',
  'TypeError',
  'URIError',
  'AggregateError',
  'DrizzleQueryError',
]);

/**
 * The allowlisted class name of an error, or `UnknownError`. The name comes from the
 * prototype's constructor, not an overwritable `name` property, so arbitrary error names
 * cannot shape the structured log vocabulary.
 */
export function errorClass(error: unknown): string {
  if (!(error instanceof Error)) return 'UnknownError';
  const proto = Object.getPrototypeOf(error) as { constructor?: unknown } | null;
  const ctor = proto?.constructor;
  const name =
    typeof ctor === 'function' && 'name' in ctor && typeof ctor.name === 'string'
      ? ctor.name
      : null;
  return typeof name === 'string' && ERROR_CLASS_ALLOWLIST.has(name) ? name : 'UnknownError';
}

/** A strict driver code token from a non-wrapper frame: `D1_ERROR`, `SQLITE_CONSTRAINT`, … */
const DRIVER_CODE_PATTERN = /\b(D1_[A-Z0-9_]+|SQLITE_[A-Z0-9_]+)\b/;

/**
 * The allowlisted D1/SQLite code of an error's cause chain, or null. Only driver diagnostics
 * are read: a statement body, a bound parameter or an arbitrary upstream body is never logged.
 */
export function d1DriverCode(error: unknown): string | null {
  for (const item of errorChain(error)) {
    const message = messageOf(item);
    if (message === null || message.includes(DRIZZLE_WRAPPER_PREFIX)) continue;
    const match = DRIVER_CODE_PATTERN.exec(message);
    if (match?.[1] !== undefined) return match[1];
  }
  return null;
}

/**
 * `formatError` for this Worker's logs and stored reasons. A failed Drizzle query repeats its SQL
 * and bound parameters in the message and the stack, so such a chain answers only its allowlisted
 * driver code.
 */
export function formatError(error: unknown): { error: string; stack?: string } {
  const isQueryFailure = errorChain(error).some(
    item => messageOf(item)?.includes(DRIZZLE_WRAPPER_PREFIX) === true
  );
  if (!isQueryFailure) return formatSharedError(error);
  const code = d1OverloadEvidence(error) ?? d1DriverCode(error);
  return { error: code === null ? 'Database query failed' : `Database query failed (${code})` };
}
