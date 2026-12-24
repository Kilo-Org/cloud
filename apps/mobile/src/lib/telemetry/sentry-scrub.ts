/* oxlint-disable max-lines -- one total event and breadcrumb scrubber: field allow-lists, token redaction, and fingerprint policy share one event walk */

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

/**
 * A quoted query or fragment value: it is recognized only immediately after
 * the `=` that introduces the value, and stops at structural delimiters and
 * whitespace rather than pairing with a later quote.
 */
const FRAGMENT_QUOTED_VALUE = String.raw`"(?:\\.|[^"\\\s{}[\](),:<>&;])*"|'(?:\\.|[^'\\\s{}[\](),:<>&;])*'`;

/**
 * One query or fragment parameter: a `key=`-prefixed quoted value consumed
 * whole, or a run of unquoted non-delimiter characters. The unquoted run
 * excludes `&` so each parameter's quoting is evaluated at its own start.
 */
const FRAGMENT_PARAMETER = String.raw`(?:[\w.-]+=(?:${FRAGMENT_QUOTED_VALUE})|[^\s"'<>{}()[\],\\&]+)`;

/** A query or fragment body: one or more `&`-separated parameters. */
const FRAGMENT_BODY = String.raw`(?:${FRAGMENT_PARAMETER}(?:&${FRAGMENT_PARAMETER})*)`;

/**
 * A `?query` run. The run stops at a structural delimiter so a URL inside a
 * structured message keeps its closing quote and following fields, while a
 * quoted value immediately after `=` is consumed whole.
 */
const QUERY_FRAGMENT_PATTERN = new RegExp(String.raw`\?${FRAGMENT_BODY}`, 'gu');

/**
 * A `#fragment` attached to a URL or path token: the token before `#` carries
 * a `/`, so `C#`, `user#name`, and `color=#ff0000` are not treated as URL
 * fragments. The fragment stops at a structural delimiter so a URL inside a
 * structured message keeps its closing quote and following fields, while a
 * quoted value immediately after `=` is consumed whole.
 */
const URL_FRAGMENT_PATTERN = new RegExp(
  String.raw`([^\s#"<>{}]*\/[^\s#"<>{}]*)#${FRAGMENT_BODY}`,
  'gu'
);

/**
 * A `#fragment` that begins the string or follows a quoted, bracketed, or
 * punctuated separator. `C#`, `user#name`, `foo-bar#baz`, and `color=#ff0000`
 * are not treated as fragments; `=` is handled by
 * {@link FRAGMENT_ASSIGNMENT_PATTERN} only when the fragment is `#key=value`.
 */
const STANDALONE_FRAGMENT_PATTERN = new RegExp(
  String.raw`(^|[\s"'()[\]{}<>,:;\x60])#${FRAGMENT_BODY}`,
  'gu'
);

/**
 * A fragment-shaped `#key=value` run anywhere in a token, including a slashless
 * one or one that follows punctuation such as `=`. A quoted value is accepted
 * only immediately after the assignment `=`, and an empty value is removed up
 * to the next structural delimiter.
 */
const FRAGMENT_ASSIGNMENT_PATTERN = new RegExp(
  String.raw`#[\w.-]+=(?:(?:${FRAGMENT_QUOTED_VALUE})|[^\s"'<>{}()[\],\\&]*)(?:&${FRAGMENT_PARAMETER})*`,
  'gu'
);

/**
 * Remove URL queries, fragments, and origins from a message. Queries and
 * fragments go before origins: an origin-only URL still carries a `/` in its
 * scheme, and removing a query first also drops an empty query left in front
 * of a fragment (`/a?#secret`), so both normalize to the same base.
 */
function stripUrlParts(message: string): string {
  return message
    .replace(QUERY_FRAGMENT_PATTERN, '')
    .replace(URL_FRAGMENT_PATTERN, '$1')
    .replace(STANDALONE_FRAGMENT_PATTERN, '$1')
    .replace(FRAGMENT_ASSIGNMENT_PATTERN, '')
    .replace(URL_ORIGIN_PATTERN, '<host>');
}

/**
 * Remove the values that identify the machine or the build rather than the
 * defect: a URL's scheme and host, an absolute build/worktree path, a
 * `host:port` pair, a query string, and a URL fragment. Used only to build a
 * fingerprint fallback, never as the message the issue shows: the goal is
 * that two events of one defect produce one group key even though their paths
 * and ports differ.
 */
function stripVolatileValues(message: string): string {
  return stripUrlParts(message)
    .replace(ABSOLUTE_PATH_PATTERN, '<path>')
    .replace(HOST_PORT_PATTERN, '$1<host>');
}

/** The shortest base64url run that counts as a token. */
const TOKEN_RUN_MIN_LENGTH = 20;

/** One run of 20+ consecutive base64url characters (A-Z a-z 0-9 - _). */
const TOKEN_RUN_PATTERN = /[A-Za-z0-9_-]{20,}/g;

/** One character of a base64url token run. */
const TOKEN_RUN_CHAR_PATTERN = /[A-Za-z0-9_-]/;

/**
 * A `Bearer` credential run anywhere in a string. The credential keeps any
 * non-delimiter character (including `:` and `%`) so a short variant is not
 * left half-redacted, but stops at whitespace and structural delimiters
 * (quotes, commas, braces, brackets) so one match cannot span a later value or
 * header. A surrounding quote is kept around the replacement, including when
 * only the opening quote is present.
 */
const BEARER_CREDENTIAL_PATTERN =
  /\bBearer\s+(?:"([^\s"',{}[\]]+)"?|'([^\s"',{}[\]]+)'?|([^\s"',{}[\]]+))/giu;

/** A chain of lowercase words: `agent-message-render`, `render_part`. */
const LOWERCASE_WORD_CHAIN_PATTERN = /^[a-z]+(?:[-_][a-z]+)+$/;

/**
 * A camelCase or CapitalizedWords chain: tRPC's `getSessionMessagesPage`,
 * React's `MessageErrorBoundary`.
 */
const CAMEL_CASE_WORD_CHAIN_PATTERN = /^[A-Za-z][a-z]+(?:[A-Z][a-z]+)+$/;

/** A chain of uppercase words: tRPC's `INTERNAL_SERVER_ERROR` code. */
const UPPERCASE_WORD_CHAIN_PATTERN = /^[A-Z]+(?:_[A-Z]+)+$/;

/** True when a token-shaped run is a word chain, i.e. maybe a name. */
function isIdentifierRun(run: string): boolean {
  return (
    LOWERCASE_WORD_CHAIN_PATTERN.test(run) ||
    CAMEL_CASE_WORD_CHAIN_PATTERN.test(run) ||
    UPPERCASE_WORD_CHAIN_PATTERN.test(run)
  );
}

/**
 * True when one PascalCase identifier part splits into at least two words
 * (acronyms allowed, e.g. `MissingSQLCipherError`) with no single-letter piece
 * and at least one word of four or more letters. A random mixed-case token is
 * not shaped like words.
 */
function isPascalWordPart(part: string): boolean {
  if (!/^[A-Z][A-Za-z]*$/u.test(part)) {
    return false;
  }
  const words = part.match(/[A-Z]+(?=[A-Z][a-z])|[A-Z]?[a-z]+|[A-Z]+/gu);
  return (
    words?.join('') === part &&
    words.length >= 2 &&
    words.every(word => word.length >= 2) &&
    words.some(word => word.length >= 4)
  );
}

/** True when an identifier is made of word-shaped parts, not one opaque run. */
function isWordIdentifier(value: string): boolean {
  return isIdentifierRun(value) || value.split('_').every(part => isPascalWordPart(part));
}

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

/** True when a value reached through `path` is an app-set identifier field. */
function isIdentifierPath(path: readonly (string | number)[]): boolean {
  if (path.length !== 2) {
    return false;
  }
  const [section, field] = path;
  return (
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
 * Everywhere else a run is redacted on shape alone. A `Bearer` credential is
 * redacted whole, at the start or mid-string. A share-link credential
 * ({@link redactSharePaths}) is redacted at every path.
 */
function redactString(value: string, keepIdentifiers: boolean): string {
  const withoutCredentials = redactSharePaths(
    value.replace(
      BEARER_CREDENTIAL_PATTERN,
      (_match, doubleQuoted: string | undefined, singleQuoted: string | undefined) => {
        if (doubleQuoted !== undefined) {
          return '"[redacted]"';
        }
        return singleQuoted !== undefined ? "'[redacted]'" : '[redacted]';
      }
    )
  );
  return withoutCredentials.replace(TOKEN_RUN_PATTERN, run =>
    keepIdentifiers && isIdentifierRun(run) ? run : '[redacted]'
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
 * `code`, `path` and the comma-separated `invalidFields` are identifier-shaped
 * like the `trpc.code` and `trpc.procedure` tags ({@link IDENTIFIER_PATHS}), so
 * their word chains stay readable; a token-shaped or `Bearer` value is redacted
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
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return {};
  }
  const allowed = Object.entries(value).flatMap(([field, item]) => {
    const scrubbed = scrubPayloadField(field, item);
    return scrubbed === undefined ? [] : [[field, scrubbed]];
  });
  return Object.fromEntries(allowed);
}

function stringField(value: Record<string, unknown>, key: string): string | undefined {
  return typeof value[key] === 'string' ? (value[key] as string) : undefined;
}

/** The first `exception.values` entry, or undefined when there is none. */
function firstExceptionValue(event: Record<string, unknown>): Record<string, unknown> | undefined {
  const values = (event.exception as { values?: unknown } | null | undefined)?.values;
  const first = Array.isArray(values) ? values[0] : undefined;
  return first != null && typeof first === 'object'
    ? (first as Record<string, unknown>)
    : undefined;
}

/**
 * The longest exception message a Sentry fingerprint reads.
 *
 * `beforeSend` runs on the JS thread, and an exception message is unbounded (a
 * server error body can be megabytes). A fingerprint only needs enough of the
 * message to name the defect, so the volatile-value patterns run on a bounded
 * window beyond this limit and the scrubbed result keeps this length; that
 * bounds the work and keeps `beforeSend` off the critical path while a token
 * that starts at the boundary is still seen whole and redacted.
 */
export const FINGERPRINT_MESSAGE_LIMIT = 512;

/**
 * How much input a fingerprint scrubber reads. The extra half covers any run
 * that starts at the output limit, so a truncated token cannot leak as a
 * shorter prefix before the final length bound is applied.
 */
const FINGERPRINT_SCAN_WINDOW = FINGERPRINT_MESSAGE_LIMIT * 2;

/**
 * Bound input for a fingerprint scrubber without cutting a token run short:
 * drop a trailing run shorter than the token threshold, since its continuation
 * could complete a token. A longer trailing run is kept because the token pass
 * replaces it whole.
 */
function boundedFingerprintInput(value: string): string {
  if (value.length <= FINGERPRINT_SCAN_WINDOW) {
    return value;
  }
  let end = FINGERPRINT_SCAN_WINDOW;
  let runStart = end;
  while (runStart > 0 && TOKEN_RUN_CHAR_PATTERN.test(value.charAt(runStart - 1))) {
    runStart -= 1;
  }
  if (end - runStart < TOKEN_RUN_MIN_LENGTH) {
    end = runStart;
  }
  return value.slice(0, end);
}

/**
 * The redacted, length-bounded message form a Sentry fingerprint uses: volatile
 * values (host, path, port, query, fragment) removed and long opaque runs
 * replaced, keeping the surrounding words readable. {@link fallbackFingerprint}
 * and the app-error reporter both build from it, so both paths group on the
 * same text.
 */
export function fingerprintMessage(message: string): string {
  const input = boundedFingerprintInput(message);
  return redactString(stripVolatileValues(input), false).slice(0, FINGERPRINT_MESSAGE_LIMIT);
}

const UNKNOWN_FINGERPRINT_PART = 'unknown';

/** Read an Error field as text; a non-string or throwing getter yields empty. */
function errorStringField(error: Error, field: 'name' | 'message'): string {
  try {
    const value: unknown = error[field];
    return typeof value === 'string' ? value : '';
  } catch {
    return '';
  }
}

/**
 * The redacted fingerprint parts for a thrown value: its `name` and `message`,
 * or `'unknown'` for a non-Error throw, an empty part, or a message whose
 * volatile values strip to nothing. React error boundaries use this so raw
 * exception text (tokens, credentials, paths, URLs) never reaches
 * `event.fingerprint`.
 */
export function errorFingerprintParts(error: unknown): [string, string] {
  if (!(error instanceof Error)) {
    return [UNKNOWN_FINGERPRINT_PART, UNKNOWN_FINGERPRINT_PART];
  }
  const part = (value: string) => fingerprintMessage(value) || UNKNOWN_FINGERPRINT_PART;
  return [part(errorStringField(error, 'name')), part(errorStringField(error, 'message'))];
}

/**
 * App-set fingerprint identifiers that are constants or finite producer
 * enumerations in app code. Only these exact values are kept verbatim in
 * `event.fingerprint`; any other entry is scrubbed as free-form text, so a
 * word-chain run is not treated as safe just because its shape looks like a
 * name. Add a new constant identifier here when its fingerprint array is added;
 * producer-supplied parts are validated separately by
 * {@link isProducerFingerprintIdentifier}.
 */
const STATIC_FINGERPRINT_IDENTIFIERS = new Set([
  'active-sessions-refresh-storm',
  'agent-attachments-delete-cache-file',
  'agent-attachments-strip-image-metadata',
  'agent-message-render',
  'android-picker-recovery-failure',
  'cliSessionsV2.getSessionMessagesPage',
  'cli-command-unavailable',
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
  'CLIENT_CLOSED_REQUEST',
  'GATEWAY_TIMEOUT',
  'INTERNAL_SERVER_ERROR',
  'METHOD_NOT_SUPPORTED',
  'NOT_IMPLEMENTED',
  'PAYLOAD_TOO_LARGE',
  'PRECONDITION_REQUIRED',
  'SERVICE_UNAVAILABLE',
  'TOO_MANY_REQUESTS',
  'UNPROCESSABLE_CONTENT',
  'UNSUPPORTED_MEDIA_TYPE',
]);

/** A store SDK failure identity produced by `storeFailureToken`. */
const STORE_FAILURE_SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const STORE_FAILURE_SLUG_LIMIT = 48;

/** An Expo error code or class name bounded by `encoderCause`. */
const ENCODER_FAILURE_CODE_PATTERN = /^[A-Z][A-Za-z0-9_]{0,119}$/;

/** A tRPC procedure path. */
const PROCEDURE_IDENTIFIER_PATTERN = /^[A-Za-z][A-Za-z0-9_$]*(?:\.[A-Za-z][A-Za-z0-9_$]*)*$/;

/** A normalized endpoint path, with `[redacted]` runs from `redactUrlText`. */
const NETWORK_PATH_PATTERN = /^\/(?:[A-Za-z0-9._~!$&()*+,;=:@%-]|\/|\[redacted\])*$/u;

/** A thrown Error class name. */
const ERROR_CLASS_NAME_PATTERN = /^[A-Z][A-Za-z0-9_$]*$/;

const MAX_DYNAMIC_FINGERPRINT_PART_LENGTH = 120;

/** True when a long identifier is built from word-shaped parts, not one opaque run. */
function isLongWordIdentifier(value: string): boolean {
  return value.length < TOKEN_RUN_MIN_LENGTH || isWordIdentifier(value);
}

/**
 * True when a network endpoint path is a normalized route that needs no
 * redaction: no share-link credential, and no 20+ character run outside a word
 * chain. A share link in the path (`/s/<credential>`) or an opaque run such as
 * a JWT is rejected so the caller's fallback scrubbing handles it.
 */
function isProducerNetworkPath(entry: string): boolean {
  if (!NETWORK_PATH_PATTERN.test(entry) || redactSharePaths(entry) !== entry) {
    return false;
  }
  const runs = entry.match(TOKEN_RUN_PATTERN);
  return runs === null || runs.every(run => isWordIdentifier(run));
}

/**
 * True when a network procedure path is a dotted identifier whose long
 * segments are word-shaped. A dotted token or opaque segment is rejected so
 * the caller's fallback scrubbing handles it.
 */
function isProducerNetworkProcedure(entry: string): boolean {
  return (
    PROCEDURE_IDENTIFIER_PATTERN.test(entry) &&
    entry.split('.').every(segment => isLongWordIdentifier(segment))
  );
}

/**
 * True when an entry is a dynamic identifier at a known producer position:
 * the producer has already bounded it, and it is kept only in its fingerprint
 * family rather than by shape everywhere.
 */
function isProducerFingerprintIdentifier(
  entries: readonly unknown[],
  index: number,
  entry: string
): boolean {
  if (entry.length > FINGERPRINT_MESSAGE_LIMIT) {
    return false;
  }
  const [family, second, third, fourth, fifth] = entries;
  if (family === 'credit-catalog-query') {
    return (
      entries.length === 5 &&
      (second === 'store-unavailable' || second === 'store-timeout' || second === 'store-error') &&
      (third === 'app_store' || third === 'play') &&
      typeof fourth === 'string' &&
      typeof fifth === 'string' &&
      (index === 3 || index === 4) &&
      entry.length <= STORE_FAILURE_SLUG_LIMIT &&
      STORE_FAILURE_SLUG_PATTERN.test(entry)
    );
  }
  if (family === 'agent-attachments-strip-image-metadata') {
    return (
      entries.length === 4 &&
      typeof second === 'string' &&
      third === 'encoder' &&
      index === 3 &&
      ENCODER_FAILURE_CODE_PATTERN.test(entry) &&
      isLongWordIdentifier(entry)
    );
  }
  if (family === 'network-error') {
    if (
      entries.length !== 4 ||
      (second !== 'trpc' && second !== 'fetch') ||
      typeof fourth !== 'string' ||
      index !== 2
    ) {
      return false;
    }
    return entry.startsWith('/') ? isProducerNetworkPath(entry) : isProducerNetworkProcedure(entry);
  }
  if (family === 'app-error') {
    return (
      entries.length === 4 &&
      (second === 'query' || second === 'mutation') &&
      typeof fourth === 'string' &&
      index === 2 &&
      entry.length <= MAX_DYNAMIC_FINGERPRINT_PART_LENGTH &&
      ERROR_CLASS_NAME_PATTERN.test(entry) &&
      isLongWordIdentifier(entry)
    );
  }
  return false;
}

/**
 * Scrub one app-set fingerprint entry: keep an exact static identifier or a
 * validated producer identifier, and otherwise scrub the entry as free-form
 * text with URL parts removed, credentials and long token runs redacted, and
 * the result bounded.
 */
function scrubFingerprintEntry(entries: readonly unknown[], index: number, entry: string): string {
  if (
    STATIC_FINGERPRINT_IDENTIFIERS.has(entry) ||
    isProducerFingerprintIdentifier(entries, index, entry)
  ) {
    return entry;
  }
  return redactString(stripUrlParts(boundedFingerprintInput(entry)), false).slice(
    0,
    FINGERPRINT_MESSAGE_LIMIT
  );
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

/** Scrub exception messages and their attached contexts in one pass. */
function scrubExceptions(exception: Record<string, unknown>, contexts: unknown): void {
  const values = Array.isArray(exception.values) ? exception.values : [];
  const ctx =
    contexts != null && typeof contexts === 'object'
      ? (contexts as Record<string, unknown>)
      : undefined;
  for (const value of values) {
    if (value != null && typeof value === 'object') {
      const entry = value as Record<string, unknown>;
      const type = entry.type;
      if (ctx !== undefined && typeof type === 'string' && type.length > 0 && type in ctx) {
        ctx[type] = redactValue(ctx[type], new WeakMap(), []);
      }
      if (typeof entry.value === 'string') {
        entry.value = redactString(entry.value, false);
      }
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
 * - Redacts token-shaped runs (20+ base64url chars, or any `Bearer` value) at
 *   any depth in `event.extra`, `event.tags`, and exception-name contexts.
 *   The `network` context uses {@link scrubNetworkContext}, with app-set
 *   identifiers preserved through {@link NETWORK_IDENTIFIER_FIELDS}.
 * - Redacts exception messages and `event.message`.
 * - Scrubs every string entry in an app-set `event.fingerprint`, and gives an
 *   event with no fingerprint the fallback {@link fallbackFingerprint}, so a
 *   volatile build path, host, or port inside the message or the stack cannot
 *   split one defect into many issues.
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
      const ctx = e.contexts as Record<string, unknown>;
      if (ctx.response != null && typeof ctx.response === 'object') {
        const resp = ctx.response as Record<string, unknown>;
        if ('url' in resp) {
          resp.url = scrubUrl(resp.url);
        }
      }
      for (const name of PAYLOAD_CONTEXT_NAMES) {
        if (name in ctx) {
          ctx[name] = scrubPayload(ctx[name]);
        }
      }
      if (NETWORK_CONTEXT in ctx) {
        ctx[NETWORK_CONTEXT] = scrubNetworkContext(ctx[NETWORK_CONTEXT]);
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

    // Fingerprint fallback. An app-set fingerprint still gets its string
    // entries scrubbed; the fallback is built from the unredacted message, and
    // the redaction below would not change its result.
    const fingerprint = e.fingerprint;
    if (Array.isArray(fingerprint) && fingerprint.length > 0) {
      e.fingerprint = fingerprint.map((entry, index) =>
        typeof entry === 'string' ? scrubFingerprintEntry(fingerprint, index, entry) : entry
      );
    } else {
      const fallback = fallbackFingerprint(e);
      if (fallback !== undefined) {
        e.fingerprint = fallback;
      }
    }

    // The exception messages and event.message carry the same text the issue
    // view shows, so both go through the same redaction as the fingerprint.
    if (e.exception != null && typeof e.exception === 'object') {
      scrubExceptions(e.exception as Record<string, unknown>, e.contexts);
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
