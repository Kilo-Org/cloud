/* oxlint-disable max-lines, anti-slop/no-runtime-typeof, anti-slop/no-unknown-returns,
 * anti-slop/no-known-value-widening -- Sentry event/breadcrumb payloads are
 * external, arbitrarily shaped, and must never throw on a malformed shape; a
 * zod schema for the full Sentry Event/Breadcrumb type would risk silently
 * dropping fields this walker isn't meant to know about. The scrubbers must
 * therefore accept and return opaque values. The event walker and its app-set
 * identifier policy also share one total pipeline. */
/**
 * Pure total Sentry event and breadcrumb scrubbers.
 *
 * Every function wraps its body so an unexpected payload shape returns the
 * input unchanged rather than throwing. A throwing `beforeSend` or
 * `beforeBreadcrumb` drops the event silently, which would hide crashes.
 */

import { scrubRequest } from '@/lib/telemetry/sentry-scrub-request';
import { redactSharePaths, scrubUrl } from '@/lib/telemetry/sentry-url-policy';

/**
 * The URL form telemetry carries: {@link scrubUrl}, with a long opaque run
 * replaced by `[redacted]` and an app-set word-chain identifier
 * (`session.list`, `/api/auth/native/token`) kept readable.
 */
export function redactUrlText(url: unknown): string {
  return redactString(scrubUrl(url), true);
}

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

/** One run of 20+ consecutive base64url characters (A-Z a-z 0-9 - _). */
const TOKEN_RUN_PATTERN = /[A-Za-z0-9_-]{20,}/g;

/** A leading `Bearer ` value names the whole string a credential. */
const LEADING_BEARER_PATTERN = /^Bearer\s+/i;

/** An embedded `Bearer <token>` run, at any case. */
const BEARER_TOKEN_PATTERN = /\bBearer\s+\S+/gi;

/**
 * A chain of words: `agent-message-render`, tRPC's `getSessionMessagesPage`,
 * React's `MessageErrorBoundary`, or `INTERNAL_SERVER_ERROR`.
 */
const IDENTIFIER_RUN_PATTERN =
  /^(?:[a-z]+(?:[-_][a-z]+)+|[A-Za-z][a-z]+(?:[A-Z][a-z]+)+|[A-Z]+(?:_[A-Z]+)+)$/;

/**
 * The exact event paths whose own value is a contractually app-set identifier
 * rather than payload data: the `error.subsystem`, `error.operation`,
 * `trpc.procedure`, `trpc.code`, `auth.cause` and `auth.branch` tags the app
 * writes (code names such as `refresh_token_absent` or
 * `cliSessionsV2.getSessionMessagesPage`), the two `credits.store-error-*` tags
 * that carry a store SDK failure's slugged name and code
 * (`purchase-verification-finish-failed`), the `turbo_module.method` tag the
 * Sentry SDK writes, and the React `componentStack` the render boundary
 * attaches as a direct `extra` field. Each entry is `<section>.<field>` for one
 * of the maps {@link scrubEvent} walks.
 *
 * The exemption is keyed on the full path, never on a bare property name: a
 * `componentStack` or `error.subsystem` nested inside another object is payload
 * data, and a word-chain secret there (`my-super-secret-prod-token`) must be
 * redacted like anywhere else. The shape alone is not proof a run is safe.
 * `auth.route` stays out: its value is a request path, not a code name.
 */
const IDENTIFIER_PATHS = new Set([
  'extra.componentStack',
  'tags.error.subsystem',
  'tags.error.operation',
  'tags.trpc.procedure',
  'tags.trpc.code',
  'tags.auth.cause',
  'tags.auth.branch',
  'tags.credits.store-error-name',
  'tags.credits.store-error-code',
  'tags.turbo_module.method',
]);

/** The tag fields whose values are declared app-set identifiers. */
const IDENTIFIER_TAG_FIELDS: readonly string[] = [...IDENTIFIER_PATHS]
  .filter(path => path.startsWith('tags.'))
  .map(path => path.slice('tags.'.length));

/** True when a value reached through `path` is an app-set identifier field. */
function isIdentifierPath(path: readonly (string | number)[]): boolean {
  const [section, field] = path;
  return (
    path.length === 2 &&
    typeof section === 'string' &&
    typeof field === 'string' &&
    IDENTIFIER_PATHS.has(`${section}.${field}`)
  );
}

/**
 * Redact every token-shaped run inside one string, keeping the rest of the
 * string so a diagnostic that embeds a long identifier stays readable.
 *
 * A run is 20+ consecutive base64url characters. At an identifier path a run
 * that is a chain of words is a name, not a credential: without that, the app's
 * `agent-message-render` tags, tRPC procedure names, and React's
 * `MessageErrorBoundary` component names are delivered as `[redacted]`, and
 * they are the only copy of the diagnostic the app sends. A random token or a
 * JWT is not a word chain, so it is redacted at an identifier path too.
 * Everywhere else a run is redacted on shape alone. A `Bearer ` prefix names
 * the whole value a credential, so it redacts whole. A share-link credential
 * ({@link redactSharePaths}) is redacted at every path.
 */
function redactString(value: string, keepIdentifiers: boolean): string {
  if (LEADING_BEARER_PATTERN.test(value)) {
    return '[redacted]';
  }
  return redactSharePaths(value)
    .replace(BEARER_TOKEN_PATTERN, '[redacted]')
    .replace(TOKEN_RUN_PATTERN, run =>
      keepIdentifiers && IDENTIFIER_RUN_PATTERN.test(run) ? run : '[redacted]'
    );
}

/**
 * Redact token-shaped runs at any depth in a value tree, returning a scrubbed
 * copy. `path` is the key (or array index) route from the walked map's root, and
 * decides the exemption for a string: only an exact
 * {@link IDENTIFIER_PATHS} route keeps word-chain runs. `seen` maps each
 * visited object to its scrubbed copy, so a repeated or aliased reference
 * resolves to that copy rather than the original (returning the original would
 * leak its unredacted values) and a cycle is bounded.
 */
function redactValue(
  value: unknown,
  seen: WeakMap<object, unknown>,
  path: readonly (string | number)[]
): unknown {
  if (typeof value === 'string') {
    return redactString(value, isIdentifierPath(path));
  }
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (seen.has(value)) {
    return seen.get(value);
  }
  if (Array.isArray(value)) {
    const result: unknown[] = [];
    seen.set(value, result);
    for (let index = 0; index < value.length; index += 1) {
      result.push(redactValue(value[index], seen, [...path, index]));
    }
    return result;
  }
  const result: Record<string, unknown> = {};
  seen.set(value, result);
  for (const [key, item] of Object.entries(value)) {
    result[key] = redactValue(item, seen, [...path, key]);
  }
  return result;
}

/** Redact every token-shaped value at any depth in a key-value map. */
function redactTokens(
  map: Record<string, unknown> | undefined | null,
  section: string
): Record<string, unknown> | undefined {
  return map == null
    ? undefined
    : (redactValue(map, new WeakMap(), [section]) as Record<string, unknown>);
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
const PAYLOAD_CONTEXT_NAMES: readonly string[] = [NETWORK_BODY_CONTEXT];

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
  return key === 'url'
    ? redactUrlText(item)
    : redactString(item, NETWORK_IDENTIFIER_FIELDS[key] === true);
}

/**
 * Scrub the app-attached `network` context: each string field through
 * {@link scrubNetworkField}, and any other value through the general walker.
 */
function scrubNetworkContext(value: unknown): unknown {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return redactValue(value, new WeakMap(), []);
  }
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      key,
      typeof item === 'string'
        ? scrubNetworkField(key, item)
        : redactValue(item, new WeakMap(), []),
    ])
  );
}

/**
 * The scrubbed form of one payload-context field, or `undefined` when the field
 * is not allow-listed. The payload is parsed tRPC metadata (see
 * `network-errors.ts`): `code` and `path` are strings, `httpStatus` and
 * `formErrorCount` numbers, `invalidFields` the input paths a validation
 * failure named, and everything else a response body offers is untrusted text
 * the event does not need, so it is dropped rather than scrubbed.
 *
 * `code`, `path` and the comma-separated `invalidFields` are identifier-shaped
 * like the `trpc.code` and `trpc.procedure` tags ({@link IDENTIFIER_PATHS}), so
 * their word chains stay readable; a token-shaped or `Bearer ` value is redacted
 * either way. The paths are capped where they are read, so no further bound is
 * applied here.
 */
function scrubPayloadField(field: string, value: unknown): unknown {
  if (field === 'code' || field === 'invalidFields' || field === 'path') {
    return typeof value === 'string' ? redactString(value, true) : undefined;
  }
  if (field === 'httpStatus' || field === 'formErrorCount') {
    return typeof value === 'number' ? value : undefined;
  }
  return undefined;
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
  const exception = event.exception as Record<string, unknown> | undefined;
  const values = exception?.values;
  const [first] = Array.isArray(values) ? values : [];
  return first != null && typeof first === 'object'
    ? (first as Record<string, unknown>)
    : undefined;
}

/** True when the event already carries an app-set fingerprint. */
function hasFingerprint(event: Record<string, unknown>): boolean {
  return Array.isArray(event.fingerprint) && event.fingerprint.length > 0;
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
 * The redacted, length-bounded message form a Sentry fingerprint uses: volatile
 * values (host, path, port, query) removed and long opaque runs replaced,
 * keeping the surrounding words readable. {@link fallbackFingerprint} and the
 * app-error reporter both build from it, so both paths group on the same text.
 */
export function fingerprintMessage(message: string): string {
  return redactString(stripVolatileValues(message.slice(0, FINGERPRINT_MESSAGE_LIMIT)), false);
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
  return [stringField(exception, 'type') ?? 'Error', fingerprintMessage(message)];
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

/**
 * The exact app-set fingerprint parts that keep their word-chain runs readable.
 * A fingerprint can also carry an error's own name or message from a render
 * boundary, so word-chain shape alone does not prove a run is an app identifier.
 * Only these known literals and values the same event declares at its identifier
 * paths ({@link appSetIdentifierValues}) keep word chains; every other part is
 * reduced on shape alone while its URL query/fragment and credential-prefixed
 * values are still removed.
 */
const FINGERPRINT_IDENTIFIERS = new Set([
  'ERR_IMAGE_MANIPULATOR_IMAGE_LOADING_FAILED',
  'ERR_IMAGE_MANIPULATOR_IMAGE_WRITE_FAILED',
  'active-sessions-refresh-storm',
  'agent-attachments-delete-cache-file',
  'agent-attachments-strip-image-metadata',
  'agent-message-render',
  'android-picker-recovery-failure',
  'cli-command-unavailable',
  'cliSessionsV2.getSessionMessagesPage',
  'code-reviews-refusal',
  'create-purchase-connector',
  'credit-catalog-query',
  'draft-read-shape-mismatch',
  'draft-read-size-limit',
  'draft-write-unsupported-value',
  'encrypted-kv-missing-sqlcipher',
  'kilo-pass-product-query',
  'login-draft-retirement',
  'outbox-read-shape-mismatch',
  'outbox-write-unsupported-row',
  'pending-review-invalid-items',
  'pick-agent-documents',
  'purchase-verification-finish-failed',
  'refresh_token_absent',
  'secure-store-failure',
  'security-agent-finding-detail',
  'session-history-page',
  'session-titles-hydrate-failure',
  'share-intent-provider-error',
  'transcription-models-fetch',
]);

/**
 * The app-set identifier values the event itself carries at its declared
 * identifier paths, such as the failing tRPC procedure tag the network reporter
 * writes. A fingerprint part that is exactly one of these values names an
 * entity the event already reports, so its word chains can stay readable without
 * trusting the part's shape.
 */
function appSetIdentifierValues(event: Record<string, unknown>): ReadonlySet<string> {
  const values = new Set<string>();
  const tags = event.tags;
  if (tags != null && typeof tags === 'object' && !Array.isArray(tags)) {
    const tagMap = tags as Record<string, unknown>;
    for (const field of IDENTIFIER_TAG_FIELDS) {
      const value = tagMap[field];
      if (typeof value === 'string' && value.length > 0) {
        values.add(value);
      }
    }
  }
  const contexts = event.contexts;
  if (contexts != null && typeof contexts === 'object' && !Array.isArray(contexts)) {
    const network = (contexts as Record<string, unknown>)[NETWORK_CONTEXT];
    if (network != null && typeof network === 'object' && !Array.isArray(network)) {
      const networkMap = network as Record<string, unknown>;
      for (const field of Object.keys(NETWORK_IDENTIFIER_FIELDS)) {
        const value = networkMap[field];
        if (typeof value === 'string' && value.length > 0) {
          values.add(value);
        }
      }
    }
  }
  return values;
}

/**
 * Scrub one caller-supplied fingerprint part. Every branch reads at most the
 * {@link FINGERPRINT_MESSAGE_LIMIT} prefix, so a single-token error message
 * cannot make `beforeSend` run the URL and token patterns over megabytes. A
 * whitespace-free value keeps its word chains only when it is a known app-set
 * identifier: a listed literal ({@link FINGERPRINT_IDENTIFIERS}) or a value the
 * event declares at an identifier path ({@link appSetIdentifierValues}). A
 * longer run of text is reduced like a fallback fingerprint message.
 */
function scrubFingerprintPart(part: string, appIdentifiers: ReadonlySet<string>): string {
  const bounded = part.slice(0, FINGERPRINT_MESSAGE_LIMIT);
  if (/\s/.test(bounded)) {
    return fingerprintMessage(bounded);
  }
  const scrubbed = scrubUrl(bounded);
  const keepIdentifiers =
    FINGERPRINT_IDENTIFIERS.has(bounded) ||
    FINGERPRINT_IDENTIFIERS.has(scrubbed) ||
    appIdentifiers.has(bounded) ||
    appIdentifiers.has(scrubbed);
  return redactString(scrubbed, keepIdentifiers);
}

/** Scrub every part of a caller-supplied fingerprint array. */
function scrubFingerprint(event: Record<string, unknown>): void {
  if (!Array.isArray(event.fingerprint)) {
    return;
  }
  const appIdentifiers = appSetIdentifierValues(event);
  const seen = new WeakMap<object, unknown>();
  event.fingerprint = event.fingerprint.map(part =>
    typeof part === 'string'
      ? scrubFingerprintPart(part, appIdentifiers)
      : redactValue(part, seen, ['fingerprint'])
  );
}

/** Scrub every key of `event.contexts` that has no declared policy of its own. */
function scrubContexts(ctx: Record<string, unknown>): void {
  const response = ctx.response;
  if (response != null && typeof response === 'object' && !Array.isArray(response)) {
    const resp = response as Record<string, unknown>;
    for (const [key, item] of Object.entries(resp)) {
      resp[key] =
        key === 'url'
          ? scrubUrl(item)
          : redactValue(item, new WeakMap(), ['contexts', 'response', key]);
    }
  } else if (response !== undefined) {
    ctx.response = redactValue(response, new WeakMap(), ['contexts', 'response']);
  }
  for (const name of PAYLOAD_CONTEXT_NAMES) {
    if (name in ctx) {
      ctx[name] = scrubPayload(ctx[name]);
    }
  }
  if (NETWORK_CONTEXT in ctx) {
    ctx[NETWORK_CONTEXT] = scrubNetworkContext(ctx[NETWORK_CONTEXT]);
  }
  for (const [name, value] of Object.entries(ctx)) {
    const declared =
      name === 'response' ||
      name === 'trace' ||
      name === NETWORK_CONTEXT ||
      PAYLOAD_CONTEXT_NAMES.includes(name);
    if (!declared) {
      ctx[name] = redactValue(value, new WeakMap(), ['contexts', name]);
    }
  }
}

/**
 * Scrub a Sentry event before it is sent.
 *
 * - Reduces request URL, contexts.response URL, and contexts.network URL with
 *   {@link scrubUrl}.
 * - Rebuilds `request` from its method, URL, and allowlisted string headers
 *   alone ({@link scrubRequest}).
 * - Deletes `user.email`, `user.username`, and `user.ip_address`.
 * - Rebuilds the app's payload context ({@link NETWORK_BODY_CONTEXT}) from its
 *   allow-listed fields alone and token-redacts every string it keeps, so
 *   response-body text outside that list never leaves the device.
 * - Redacts token-shaped runs (20+ base64url chars, or any `Bearer ` value) at
 *   any depth in `event.extra`, `event.tags`, and exception-name contexts.
 *   The `network` context uses {@link scrubNetworkContext}, with app-set
 *   identifiers preserved through {@link NETWORK_IDENTIFIER_FIELDS}.
 * - Redacts exception messages and `event.message`.
 * - Redacts caller-supplied fingerprint parts to a bounded prefix, keeping word
 *   chains only for known app-set identifiers (the listed labels in
 *   {@link FINGERPRINT_IDENTIFIERS} and values the event declares at its
 *   identifier paths).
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

    if (e.contexts != null && typeof e.contexts === 'object') {
      scrubContexts(e.contexts as Record<string, unknown>);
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
    // The fallback is already built from the bounded, redacted message, so only
    // a caller-supplied array needs the fingerprint scrub below.
    if (hasFingerprint(e)) {
      scrubFingerprint(e);
    } else {
      const fallback = fallbackFingerprint(e);
      if (fallback !== undefined) {
        e.fingerprint = fallback;
      }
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
 * - Reduces `breadcrumb.data.url` with {@link scrubUrl}, and redacts share-link
 *   credentials in the message and every other string `data` field.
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
      b.message = redactSharePaths(b.message);
    }
    if (b.data != null && typeof b.data === 'object') {
      const data = b.data as Record<string, unknown>;
      for (const [key, value] of Object.entries(data)) {
        if (key === 'url') {
          data.url = scrubUrl(value);
        } else if (typeof value === 'string') {
          data[key] = redactSharePaths(value);
        }
      }
    }

    return breadcrumb;
  } catch {
    // A failed scrub drops the breadcrumb rather than attaching it unscrubbed.
    return null;
  }
}
