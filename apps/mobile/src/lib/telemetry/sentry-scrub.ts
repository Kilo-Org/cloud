/**
 * Pure total Sentry event and breadcrumb scrubbers.
 *
 * Every function wraps its body so an unexpected payload shape returns the
 * input unchanged rather than throwing. A throwing `beforeSend` or
 * `beforeBreadcrumb` drops the event silently, which would hide crashes.
 */

/* oxlint-disable anti-slop/no-runtime-typeof, anti-slop/no-unknown-returns,
 * anti-slop/no-known-value-widening -- Sentry event/breadcrumb payloads are
 * external, arbitrarily shaped, and must never throw on a malformed shape; a
 * zod schema for the full Sentry Event/Breadcrumb type would risk silently
 * dropping fields this walker isn't meant to know about. The scrubbers must
 * therefore accept and return opaque values. */

import {
  redactNamedText,
  redactTrpcProcedureText,
  redactUrlText,
  scrubBreadcrumbData,
  scrubSpanData,
} from '@/lib/telemetry/sentry-scrub-attributes';
import {
  redactBoundedString,
  redactString,
  redactTokens,
  redactValue,
} from '@/lib/telemetry/sentry-redact';
import { scrubRequest } from '@/lib/telemetry/sentry-scrub-request';

export { redactNamedText, redactTrpcProcedureText, redactUrlText, scrubSpanData };

/** A `scheme://host[:port]` origin. */
const URL_ORIGIN_PATTERN = /\b[a-z][\da-z+.-]*:\/\/[^\s/]+/giu;

/** An absolute path of two or more segments, optionally with `:line:col`. */
const ABSOLUTE_PATH_PATTERN = /(?:[A-Za-z]:)?(?:\/[\w.@+-]+){2,}(?::\d+){0,2}\/?/gu;

/**
 * A `host:port` run: an IPv4 literal, `localhost`, or the Java-style
 * `/host:port` form a JVM connect failure prints.
 *
 * A bare `word:digits` run is deliberately not a host:port. It is also how a
 * source position reads (`Bar.java:12`) and how a clock reads (`12:30`), and
 * folding either into `<host>` erases the one value that separates two native
 * defects, so their fallback fingerprints merge — the merge this policy exists
 * to prevent. Only a token that can only be an address is normalized, so a bare
 * dotted name (`example.com:443`) is left alone rather than mistaken for a
 * `file.ext:line`.
 *
 * The leading group consumes the character before the run (or matches the start
 * of the string), so the engine only begins a host scan at a token boundary and
 * never inside a word run. The old unanchored `\/?(?:[\w-]+\.)*[\w-]+:\d` form
 * restarted a full host scan at every character of a long word run, which is
 * quadratic: a 32k-character exception message spent seconds on the JS thread
 * inside `beforeSend`. Each host alternative is one character class with no
 * nested quantifier, and the leading character is kept by the replacement
 * (`$1`).
 */
const HOST_PORT_PATTERN = /(^|[^\w.-])(?:\/[\w.-]+|localhost|(?:\d{1,3}\.){3}\d{1,3}):\d{1,5}\b/gu;

/** A `?query` run: a `?` followed by non-space key/value text. */
const QUERY_FRAGMENT_PATTERN = /\?[^\s]+/gu;

/**
 * Remove the values that identify the machine or the build rather than the
 * defect: a URL's scheme and host, an absolute build/worktree path, a
 * `host:port` pair, and a query string. Used only to build a fingerprint
 * fallback, never as the message the issue shows: the goal is that two events
 * of one defect produce one group key even though their paths and ports differ.
 */
function stripVolatileValues(message: string): string {
  return message
    .replace(URL_ORIGIN_PATTERN, '<host>')
    .replace(ABSOLUTE_PATH_PATTERN, '<path>')
    .replace(HOST_PORT_PATTERN, '$1<host>')
    .replace(QUERY_FRAGMENT_PATTERN, '');
}

/**
 * The context key the network reporter stores parsed tRPC error metadata under
 * (see `network-errors.ts`). The value is app-attached, so {@link scrubEvent}
 * keeps only its allow-listed fields ({@link scrubPayloadField}) and
 * token-scrubs every string it keeps. It must not be the synthesized
 * exception's class name: `extraErrorDataIntegration` writes a thrown error's
 * own properties under `contexts[error.name]`, so a payload under `NetworkError`
 * is replaced with `{}` before `beforeSend` ever runs.
 */
export const NETWORK_BODY_CONTEXT = 'network.body';

/** Context names whose value is app-attached payload and must be allow-listed. */
const PAYLOAD_CONTEXT_NAMES: ReadonlySet<string> = new Set([NETWORK_BODY_CONTEXT]);

/** The app-attached `network` context (see `network-errors.ts`). */
const NETWORK_CONTEXT = 'network';

/**
 * The `network` context fields whose value is an app-set code name: the
 * endpoint path, the HTTP method, the outcome class, the tRPC procedure, and
 * the tRPC code. `statusText` is free text, so it is not listed here.
 */
const NETWORK_IDENTIFIER_FIELDS: Readonly<Record<string, true>> = {
  url: true,
  method: true,
  outcome: true,
  procedure: true,
  trpcCode: true,
};

/**
 * Scrub one `network` context field: `url` through {@link redactUrlText}, and
 * any other string through {@link redactString}, with the identifier form for
 * the fields listed in {@link NETWORK_IDENTIFIER_FIELDS}.
 */
function scrubNetworkField(key: string, item: string): string {
  if (key === 'url') {
    return redactUrlText(item);
  }
  return redactString(item, NETWORK_IDENTIFIER_FIELDS[key] === true);
}

/**
 * Scrub the app-attached `network` context: each string field through
 * {@link scrubNetworkField}, and any other value through the general walker.
 */
function scrubNetworkContext(value: unknown): unknown {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return redactValue(value, new WeakMap(), []);
  }
  const network = value as Record<string, unknown>;
  const result: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(network)) {
    result[key] =
      typeof item === 'string'
        ? scrubNetworkField(key, item)
        : redactValue(item, new WeakMap(), []);
  }
  return result;
}

/**
 * The scrubbed form of one payload-context field, or `undefined` when the field
 * is not allow-listed. The payload is parsed tRPC metadata (see
 * `network-errors.ts`): `code` and `path` are strings, `httpStatus` and
 * `formErrorCount` numbers, `invalidFields` the input paths a validation
 * failure named, and everything else a response body offers is untrusted text
 * the event does not need, so it is dropped rather than scrubbed.
 *
 * `code` and the comma-separated `invalidFields` are identifier-shaped like the
 * `trpc.code` tag ({@link IDENTIFIER_PATHS}), so their word chains stay
 * readable; a long opaque run or a scheme-prefixed value is redacted either
 * way. `path` goes through {@link redactTrpcProcedureText}: only a strict
 * dotted tRPC procedure list keeps word-chain identifiers, while a URL, path,
 * or word-shaped credential is redacted. The paths are capped where they are
 * read, so no further bound is applied here.
 */
function scrubPayloadField(field: string, value: unknown): unknown {
  switch (field) {
    case 'code':
    case 'invalidFields': {
      return typeof value === 'string' ? redactString(value, true) : undefined;
    }
    case 'path': {
      return typeof value === 'string' ? redactTrpcProcedureText(value) : undefined;
    }
    case 'httpStatus':
    case 'formErrorCount': {
      return typeof value === 'number' ? value : undefined;
    }
    default: {
      return undefined;
    }
  }
}

/**
 * Keep only the allow-listed payload fields ({@link scrubPayloadField}) and
 * token-redact every string that survives. A non-object value yields `{}`, so a
 * malformed payload becomes empty instead of forwarding.
 */
function scrubPayload(value: unknown): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return result;
  }
  for (const [field, item] of Object.entries(value)) {
    const scrubbed = scrubPayloadField(field, item);
    if (scrubbed !== undefined) {
      result[field] = scrubbed;
    }
  }
  return result;
}

function stringField(value: Record<string, unknown>, key: string): string | undefined {
  const field = value[key];
  return typeof field === 'string' ? field : undefined;
}

/** The first `exception.values` entry, or undefined when there is none. */
function firstExceptionValue(event: Record<string, unknown>): Record<string, unknown> | undefined {
  const exception = event.exception;
  if (exception == null || typeof exception !== 'object') {
    return undefined;
  }
  const values = (exception as Record<string, unknown>).values;
  if (!Array.isArray(values) || values.length === 0) {
    return undefined;
  }
  const [first] = values;
  return first != null && typeof first === 'object'
    ? (first as Record<string, unknown>)
    : undefined;
}

/** True when the event already carries an app-set fingerprint. */
function hasFingerprint(event: Record<string, unknown>): boolean {
  const fingerprint = event.fingerprint;
  return Array.isArray(fingerprint) && fingerprint.length > 0;
}

/**
 * The longest exception message a Sentry fingerprint reads.
 *
 * `beforeSend` runs on the JS thread, and an exception message is unbounded (a
 * server error body can be megabytes). A fingerprint only needs enough of the
 * message to name the defect, so the volatile-value patterns are applied to
 * this prefix rather than to the whole message; that bounds the work
 * regardless of the patterns' cost and keeps `beforeSend` off the critical
 * path.
 */
export const FINGERPRINT_MESSAGE_LIMIT = 512;

/**
 * How many characters past {@link FINGERPRINT_MESSAGE_LIMIT} a fingerprint part
 * is read so a token-shaped run or a redaction placeholder that crosses the
 * cutoff is still recognized and replaced rather than truncated into a leak.
 */
const FINGERPRINT_REDACTION_LOOKAHEAD = 64;

/**
 * Redact one fingerprint string part from a bounded prefix. The lookahead lets
 * the token patterns recognize a run that starts before the limit and extends
 * past it; the result is then capped back to the limit.
 */
function redactFingerprintPart(part: string): string {
  return redactBoundedString(part, FINGERPRINT_MESSAGE_LIMIT, FINGERPRINT_REDACTION_LOOKAHEAD);
}

/**
 * The redacted, length-bounded message form a Sentry fingerprint uses: volatile
 * values (host, path, port, query) removed and long opaque runs replaced,
 * keeping the surrounding words readable. {@link fallbackFingerprint} and the
 * app-error reporter both build from it, so both paths group on the same text.
 */
export function fingerprintMessage(message: string): string {
  const scrubbed = stripVolatileValues(message.slice(0, FINGERPRINT_MESSAGE_LIMIT));
  return redactString(scrubbed, false).slice(0, FINGERPRINT_MESSAGE_LIMIT);
}

/** Fallback fingerprint part for a throw that carries no name or message. */
const UNKNOWN_FINGERPRINT_PART = 'unknown';

/**
 * The name and message parts of an app-set fingerprint, redacted and
 * length-bounded. {@link scrubEvent} keeps an app-set fingerprint as it is, so
 * every render boundary must build its parts here and never from the raw error.
 *
 * React hands `componentDidCatch` the raw thrown value, which is not
 * necessarily an `Error`: a non-Error throw groups under one stable signature.
 */
export function errorFingerprintParts(error: unknown): [name: string, message: string] {
  if (!(error instanceof Error)) {
    return [UNKNOWN_FINGERPRINT_PART, UNKNOWN_FINGERPRINT_PART];
  }
  return [
    redactString(error.name.slice(0, FINGERPRINT_MESSAGE_LIMIT), true) || UNKNOWN_FINGERPRINT_PART,
    fingerprintMessage(error.message) || UNKNOWN_FINGERPRINT_PART,
  ];
}

/**
 * The fallback fingerprint for an event that sets none: the exception class
 * plus its message with the volatile values removed and token-shaped runs
 * redacted. Sentry's default groups by the stack, whose absolute build path
 * differs per worktree, so one defect became one issue per worktree; this keeps
 * it one, while the class and message still separate different defects.
 */
function fallbackFingerprint(event: Record<string, unknown>): string[] | undefined {
  const exception = firstExceptionValue(event);
  if (exception === undefined) {
    return undefined;
  }
  const message = stringField(exception, 'value') ?? stringField(event, 'message');
  if (message === undefined || message.length === 0) {
    return undefined;
  }
  return [
    redactFingerprintPart(stringField(exception, 'type') ?? 'Error'),
    fingerprintMessage(message),
  ];
}

/** Scrub exception messages in one pass. */
function scrubExceptions(exception: Record<string, unknown>): void {
  const values = exception.values;
  if (!Array.isArray(values)) {
    return;
  }
  for (const value of values) {
    if (value != null && typeof value === 'object') {
      const entry = value as Record<string, unknown>;
      if (typeof entry.value === 'string') {
        entry.value = redactString(entry.value, false);
      }
    }
  }
}

/** The trace context fields that correlate spans and must survive scrubbing. */
const TRACE_CORRELATION_FIELDS: ReadonlySet<string> = new Set([
  'trace_id',
  'span_id',
  'parent_span_id',
]);

/**
 * Rebuild a response context from its safe fields alone: a scrubbed URL, a
 * numeric status code, and a numeric body size. Headers, cookies, bodies, and
 * every other field are dropped.
 */
function scrubResponseContext(value: unknown): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return result;
  }
  const response = value as Record<string, unknown>;
  if ('url' in response) {
    result.url = redactUrlText(response.url);
  }
  if (typeof response.status_code === 'number') {
    result.status_code = response.status_code;
  }
  if (typeof response.body_size === 'number') {
    result.body_size = response.body_size;
  }
  return result;
}

/**
 * Scrub a trace context: keep the correlation identifiers, scrub the
 * description as a named text, scrub `data` as an attribute map, and walk every
 * other field through {@link redactValue}.
 */
function scrubTraceContext(value: unknown): unknown {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return redactValue(value, new WeakMap(), ['contexts', 'trace']);
  }
  const trace = value as Record<string, unknown>;
  const result: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(trace)) {
    if (TRACE_CORRELATION_FIELDS.has(key)) {
      result[key] = item;
    } else if (key === 'data') {
      result[key] =
        item !== null && typeof item === 'object' && !Array.isArray(item)
          ? scrubSpanData(item as Record<string, unknown>)
          : redactValue(item, new WeakMap(), ['trace', key]);
    } else if (typeof item === 'string') {
      result[key] = redactNamedText(item);
    } else {
      result[key] = redactValue(item, new WeakMap(), ['trace', key]);
    }
  }
  return result;
}

/** Redact a caller-supplied fingerprint in place, bounding each part. */
function scrubFingerprint(fingerprint: unknown[]): void {
  for (let index = 0; index < fingerprint.length; index += 1) {
    const part = fingerprint[index];
    fingerprint[index] =
      typeof part === 'string'
        ? redactFingerprintPart(part)
        : redactValue(part, new WeakMap(), ['fingerprint', index]);
  }
}

/**
 * Scrub a Sentry event before it is sent.
 *
 * - Reduces `request.url`, `contexts.response.url`, and `contexts.network.url`
 *   with {@link redactUrlText}.
 * - Rebuilds `request` from its method, URL, and allowlisted string headers
 *   alone ({@link scrubRequest}).
 * - Deletes `user.email`, `user.username`, and `user.ip_address`.
 * - Rebuilds `contexts.response` from its safe fields alone, scrubs
 *   `contexts.trace` while keeping its correlation identifiers, rebuilds the
 *   app's metadata context ({@link NETWORK_BODY_CONTEXT}) from its allow-listed
 *   fields alone, and uses {@link scrubNetworkContext} for `contexts.network`.
 *   Every other context entry is token-redacted through {@link redactValue}.
 * - Redacts token-shaped runs (20+ base64url chars, or any `Bearer ` value) at
 *   any depth in `event.extra` and `event.tags`.
 * - Scrubs `event.transaction` as named text.
 * - Redacts caller-supplied `event.fingerprint` entries, bounding each string
 *   part, while keeping app-set word-chain identifiers readable.
 * - Redacts exception messages and `event.message`.
 * - Gives an event with no fingerprint the fallback {@link fallbackFingerprint},
 *   so a volatile build path, host, or port inside the message or the stack
 *   cannot split one defect into many issues.
 */
export function scrubEvent<T>(event: T): T | null {
  try {
    if (event == null || typeof event !== 'object') {
      return event;
    }

    const e = event as Record<string, unknown>;

    if (e.request != null && typeof e.request === 'object') {
      e.request = scrubRequest(e.request as Record<string, unknown>);
    }

    if (typeof e.transaction === 'string') {
      e.transaction = redactNamedText(e.transaction);
    }

    if (e.contexts != null && typeof e.contexts === 'object') {
      const ctx = e.contexts as Record<string, unknown>;
      for (const [name, value] of Object.entries(ctx)) {
        if (name === 'response') {
          ctx[name] = scrubResponseContext(value);
        } else if (name === 'trace') {
          ctx[name] = scrubTraceContext(value);
        } else if (PAYLOAD_CONTEXT_NAMES.has(name)) {
          ctx[name] = scrubPayload(value);
        } else if (name === NETWORK_CONTEXT) {
          ctx[name] = scrubNetworkContext(value);
        } else {
          ctx[name] = redactValue(value, new WeakMap(), ['contexts', name]);
        }
      }
    }

    if (e.user != null && typeof e.user === 'object') {
      const user = e.user as Record<string, unknown>;
      delete user.email;
      delete user.username;
      delete user.ip_address;
    }

    if ('extra' in e) {
      e.extra = redactTokens(e.extra as Record<string, unknown> | undefined, 'extra');
    }
    if ('tags' in e) {
      e.tags = redactTokens(e.tags as Record<string, unknown> | undefined, 'tags');
    }

    // Fingerprint fallback. Only fills a gap: an app-set fingerprint is kept.
    // It reads the unredacted message; the redaction below would not change
    // its result, but the fingerprint is the one copy that must stay stable.
    // The fallback constructs already-redacted, bounded parts, so it is not
    // scrubbed again; only a caller-supplied fingerprint goes through
    // scrubFingerprint.
    let builtFallback = false;
    if (!hasFingerprint(e)) {
      const fallback = fallbackFingerprint(e);
      if (fallback !== undefined) {
        e.fingerprint = fallback;
        builtFallback = true;
      }
    }
    if (!builtFallback && Array.isArray(e.fingerprint)) {
      scrubFingerprint(e.fingerprint);
    }

    // The exception messages and event.message carry the same text the issue
    // view shows, so both go through the same redaction as the fingerprint.
    if (e.exception != null && typeof e.exception === 'object') {
      scrubExceptions(e.exception as Record<string, unknown>);
    }
    if (typeof e.message === 'string') {
      e.message = redactString(e.message, false);
    }

    return event;
  } catch {
    // A failed scrub drops the event rather than sending it unscrubbed. It does
    // not throw: a throw from a beforeSend hook makes the SDK capture an
    // internal error event that skips these hooks.
    return null;
  }
}

/**
 * Scrub a Sentry breadcrumb before it is attached.
 *
 * - Returns `null` for `console` breadcrumbs (they carry prompt/response text).
 * - Scrubs `breadcrumb.data` recursively: URL fields through
 *   {@link redactUrlText}, query/fragment/header attributes dropped, other
 *   strings token-redacted, and nested objects and arrays through
 *   {@link redactValue}.
 * - Redacts tokens, share-link credentials and embedded queries in the message.
 * - Leaves navigation and fetch breadcrumbs otherwise intact.
 */
export function scrubBreadcrumb<T>(breadcrumb: T): T | null {
  try {
    if (breadcrumb == null || typeof breadcrumb !== 'object') {
      return breadcrumb;
    }

    const b = breadcrumb as Record<string, unknown>;

    if (b.category === 'console') {
      return null;
    }

    if (typeof b.message === 'string') {
      b.message = redactString(b.message, false);
    }
    if (b.data != null && typeof b.data === 'object') {
      b.data = scrubBreadcrumbData(b.data as Record<string, unknown>);
    }

    return breadcrumb;
  } catch {
    // A failed scrub drops the breadcrumb rather than attaching it unscrubbed.
    return null;
  }
}
