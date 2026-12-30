/** Token and credential redaction for the text and value trees in telemetry. */

/* oxlint-disable anti-slop/no-runtime-typeof, anti-slop/no-unknown-returns,
 * anti-slop/no-known-value-widening -- telemetry payloads are external and
 * arbitrarily shaped, so the walker accepts and returns opaque values and must
 * never throw on a malformed one. */

import { redactSharePaths, stripEmbeddedQueries } from '@/lib/telemetry/sentry-url-policy';

/**
 * The bound parameters Drizzle appends to a failed statement
 * (`Failed query: …\nparams: …`). They run to the end of the message, because a
 * parameter can hold any text, line breaks included.
 */
const SQL_PARAMS_PATTERN = /(^|\n)params:[\s\S]*$/u;

/** A credential after its scheme name, anywhere in a text. */
const BEARER_PATTERN = /\bBearer\s+[\w.~+/=-]{8,}/giu;

/** One run of 20+ consecutive base64url characters (A-Z a-z 0-9 - _). */
const TOKEN_RUN_PATTERN = /[A-Za-z0-9_-]{20,}/g;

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
 * Everywhere else a run is redacted on shape alone. A `Bearer ` prefix names
 * the whole value a credential, so it redacts whole, and one inside a longer
 * text redacts its credential. A share-link credential
 * ({@link redactSharePaths}) and the bound parameters of a failed SQL statement
 * are removed at every path, and so are the query and userinfo of an embedded
 * URL, except in a component stack ({@link redactComponentStack}).
 */
export function redactString(value: string, keepIdentifiers: boolean): string {
  return redactRuns(value, { keepIdentifiers, keepQueries: false });
}

/** One token-run character or one auth-value character. */
const TOKEN_RUN_CHAR_PATTERN = /^[A-Za-z0-9_-]$/;
const BEARER_CREDENTIAL_CHAR_PATTERN = /^[\w.~+/=-]$/;

/** A trailing auth-scheme value that reaches the end of a bounded prefix. */
const TRAILING_BEARER_PATTERN = /\bBearer\s+([\w.~+/=-]*)$/iu;

/** True when `rest` starts with enough allowed characters to complete a run. */
function completesRun(rest: string, needed: number, charPattern: RegExp): boolean {
  if (needed <= 0) {
    return true;
  }
  if (rest.length < needed) {
    return false;
  }
  for (let index = 0; index < needed; index += 1) {
    if (!charPattern.test(rest.charAt(index))) {
      return false;
    }
  }
  return true;
}

/**
 * Redact a token run or auth-scheme value cut by the bounded window's end. Such
 * a partial run is too short for the full-string patterns to match, but an
 * earlier replacement can shorten the prefix and pull it into the output.
 */
function redactCrossingTail(text: string, rest: string): string {
  const trailingAuth = TRAILING_BEARER_PATTERN.exec(text);
  if (trailingAuth !== null) {
    const credentials = trailingAuth[1] ?? '';
    if (
      credentials.length < 8 &&
      completesRun(rest, 8 - credentials.length, BEARER_CREDENTIAL_CHAR_PATTERN)
    ) {
      const scheme = trailingAuth[0].slice(0, trailingAuth[0].length - credentials.length);
      return `${text.slice(0, trailingAuth.index)}${scheme}[redacted]`;
    }
  }
  let start = text.length;
  while (start > 0 && TOKEN_RUN_CHAR_PATTERN.test(text.charAt(start - 1))) {
    start -= 1;
  }
  const visible = text.length - start;
  if (visible > 0 && visible < 20 && completesRun(rest, 20 - visible, TOKEN_RUN_CHAR_PATTERN)) {
    return `${text.slice(0, start)}[redacted]`;
  }
  return text;
}

/**
 * Redact a bounded prefix of `value`, reading a short lookahead past the limit
 * so a token run or auth-scheme value crossing the boundary is redacted rather
 * than exposed when earlier replacements shorten the prefix. The result is
 * capped back to `limit`.
 */
export function redactBoundedString(value: string, limit: number, lookahead: number): string {
  const end = limit + lookahead;
  const bounded = redactCrossingTail(value.slice(0, end), value.slice(end, end + 20));
  return redactString(bounded, true).slice(0, limit);
}

/** A component stack, which needs the bundle position that follows a URL's query. */
function redactComponentStack(value: string): string {
  return redactRuns(value, { keepIdentifiers: true, keepQueries: true });
}

function redactRuns(
  value: string,
  { keepIdentifiers, keepQueries }: { keepIdentifiers: boolean; keepQueries: boolean }
): string {
  if (value.startsWith('Bearer ')) {
    return '[redacted]';
  }
  const text = value
    .replace(SQL_PARAMS_PATTERN, '$1params: [redacted]')
    .replace(BEARER_PATTERN, 'Bearer [redacted]');
  return redactSharePaths(keepQueries ? text : stripEmbeddedQueries(text)).replace(
    TOKEN_RUN_PATTERN,
    run => (keepIdentifiers && isIdentifierRun(run) ? run : '[redacted]')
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
export function redactValue(
  value: unknown,
  seen: WeakMap<object, unknown>,
  path: readonly (string | number)[]
): unknown {
  if (typeof value === 'string') {
    return isIdentifierPath(path) && path[1] === 'componentStack'
      ? redactComponentStack(value)
      : redactString(value, isIdentifierPath(path));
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
export function redactTokens(
  map: Record<string, unknown> | undefined | null,
  section: string
): Record<string, unknown> | undefined {
  if (map == null) {
    return undefined;
  }
  return redactValue(map, new WeakMap(), [section]) as Record<string, unknown>;
}
