import { stsBrokerProof, type Env } from './env';
import {
  isSecretUnavailableReason,
  SecretUnavailableError,
  workerSecretsFor,
  type SecretsExecutionContext,
} from '@kilocode/secrets-client';
import {
  readBoundedBody as readSharedBoundedBody,
  withTimeoutSignal,
} from '@kilocode/worker-utils';
import {
  INTERNAL_READ_PROXY_CREDENTIAL_PREFIX_PATTERN,
  INTERNAL_READ_PROXY_JWT_PREFIX,
  INTERNAL_READ_PROXY_POSTGRES_URL_PREFIX_SOURCE,
  INTERNAL_READ_PROXY_PROVIDER_KEY_PATTERNS,
  INTERNAL_READ_PROXY_REDACTION_PLACEHOLDERS,
  INTERNAL_READ_PROXY_REQUEST_PREVIEW_MAX_CHARS,
  INTERNAL_READ_PROXY_SENTRY_DSN_PATTERN_SOURCE,
  INTERNAL_READ_PROXY_TOKEN_PREFIX,
  INTERNAL_READ_PROXY_UPSTREAM_CREDENTIAL_PATTERNS,
  INTERNAL_READ_PROXY_UPSTREAM_CREDENTIAL_PREFIXES,
  type InternalReadProxySecretName,
  type InternalReadProxyServiceError,
} from '@kilocode/sts-contracts';
import { BOT_KEY_PREFIX, PAT_PREFIX } from '@kilocode/verify';
import { z } from 'zod';
import { currentTraceContext, withTraceRequestInit } from './trace';

function escapeRegExpLiteral(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Read-only upstream credentials the STS policy grants this Worker. */
export type { InternalReadProxySecretName };

/**
 * Resolves one upstream credential from the STS bundle. `null` means the Worker holds no usable
 * value (no binding, ungranted, unpublished, or empty): the route answers `not_configured`.
 * Transport and policy failures throw, so the caller answers `unavailable` instead.
 */
async function readProxySecret(
  env: Env,
  name: InternalReadProxySecretName,
  ctx?: SecretsExecutionContext
): Promise<string | null> {
  if (env.STS === undefined) return null;
  try {
    const secrets = workerSecretsFor(env.STS, { brokerProof: stsBrokerProof(env) });
    const value = await secrets.get(name, ctx);
    return value === '' ? null : value;
  } catch (error) {
    if (
      error instanceof SecretUnavailableError &&
      (error.reason === 'missing' || error.reason === 'not_granted')
    ) {
      return null;
    }
    throw error;
  }
}

/**
 * Provisioned DO RPC HMAC keys; either field is absent while that key is not yet provisioned.
 * `invalid` names keys that ARE present but malformed: callers must fail closed
 * (`unavailable`), never treat them as simply unprovisioned.
 */
export type DoRpcHmacSecrets = {
  current?: string;
  previous?: string;
  invalid?: readonly string[];
};

// 32+ UTF-8 bytes (matching the STS 32-char floor), counted in bytes not UTF-16 units, and
// never all-whitespace: provisioning generates long random values.
const DoRpcHmacKeySchema = z.string().refine(value => {
  const bytes = utf8ByteLength(value);
  return bytes >= 32 && bytes <= 512 && value.trim().length > 0;
}, 'do rpc hmac key must be 32-512 utf-8 bytes');

type DoRpcHmacKeyRead = { kind: 'valid'; value: string } | { kind: 'absent' } | { kind: 'invalid' };

function classifyDoRpcHmacKey(name: string, value: string | null | undefined): DoRpcHmacKeyRead {
  if (value === null || value === undefined || value === '') return { kind: 'absent' };
  const parsed = DoRpcHmacKeySchema.safeParse(value);
  if (parsed.success) return { kind: 'valid', value: parsed.data };
  console.error(
    JSON.stringify({ event: 'irp.do_rpc.key_malformed', secret: name, reason: 'schema' })
  );
  return { kind: 'invalid' };
}

/**
 * Reads the optional DO RPC HMAC keys. When direct Worker secret `env.IRP_DO_RPC_HMAC_KEY` is
 * valid (the production source synced via Infisical Secret Sync), returns synchronously from
 * `env` and skips the STS bundle completely (so rotation must provision `_PREVIOUS` via the
 * direct/Infisical path while a direct current is set). Otherwise falls back to the STS bundle
 * for absent keys. Present-but-malformed values are reported in `invalid` so callers fail closed.
 */
export async function readDoRpcHmacSecrets(
  env: Env,
  ctx?: SecretsExecutionContext
): Promise<DoRpcHmacSecrets> {
  const directCurrent = classifyDoRpcHmacKey('IRP_DO_RPC_HMAC_KEY', env.IRP_DO_RPC_HMAC_KEY);
  const directPrevious = classifyDoRpcHmacKey(
    'IRP_DO_RPC_HMAC_KEY_PREVIOUS',
    env.IRP_DO_RPC_HMAC_KEY_PREVIOUS
  );
  // Direct Worker secrets are the production source of truth (synced via Infisical Secret Sync):
  // when `IRP_DO_RPC_HMAC_KEY` is present in `env`, return synchronously without calling the STS
  // bundle for an absent optional `_PREVIOUS` key (which otherwise triggers `do_rpc_keys_read_timeout`
  // on cold cron revocation sweeps).
  if (directCurrent.kind === 'valid') {
    const invalid = directPrevious.kind === 'invalid' ? ['IRP_DO_RPC_HMAC_KEY_PREVIOUS'] : [];
    return {
      current: directCurrent.value,
      ...(directPrevious.kind === 'valid' ? { previous: directPrevious.value } : {}),
      ...(invalid.length === 0 ? {} : { invalid }),
    };
  }
  const needed: InternalReadProxySecretName[] = [
    ...(directCurrent.kind === 'absent' ? (['IRP_DO_RPC_HMAC_KEY'] as const) : []),
    ...(directPrevious.kind === 'absent' ? (['IRP_DO_RPC_HMAC_KEY_PREVIOUS'] as const) : []),
  ];
  let bundled: Readonly<Partial<Record<string, string>>> = {};
  if (needed.length > 0 && env.STS !== undefined) {
    try {
      const secrets = workerSecretsFor(env.STS, { brokerProof: stsBrokerProof(env) });
      bundled = (await secrets.getMany(needed, ctx)).values;
    } catch (error) {
      if (directPrevious.kind !== 'valid') throw error;
      console.warn(
        JSON.stringify({
          event: 'irp.do_rpc.bundle_skipped',
          reason: error instanceof Error ? error.name : 'Error',
        })
      );
    }
  }
  const bundledCurrent =
    directCurrent.kind === 'absent'
      ? classifyDoRpcHmacKey('IRP_DO_RPC_HMAC_KEY', bundled.IRP_DO_RPC_HMAC_KEY)
      : directCurrent;
  const bundledPrevious =
    directPrevious.kind === 'absent'
      ? classifyDoRpcHmacKey('IRP_DO_RPC_HMAC_KEY_PREVIOUS', bundled.IRP_DO_RPC_HMAC_KEY_PREVIOUS)
      : directPrevious;
  const current = bundledCurrent.kind === 'valid' ? bundledCurrent.value : undefined;
  const previous = bundledPrevious.kind === 'valid' ? bundledPrevious.value : undefined;
  const invalid = [
    ...(bundledCurrent.kind === 'invalid' ? ['IRP_DO_RPC_HMAC_KEY'] : []),
    ...(bundledPrevious.kind === 'invalid' ? ['IRP_DO_RPC_HMAC_KEY_PREVIOUS'] : []),
  ];
  return {
    ...(current === undefined ? {} : { current }),
    ...(previous === undefined ? {} : { previous }),
    ...(invalid.length === 0 ? {} : { invalid }),
  };
}

/** The retryable refusal every upstream-backed route answers when a credential read fails. */
export const UPSTREAM_UNAVAILABLE: InternalReadProxyServiceError = {
  status: 'unavailable',
  retryAfterSeconds: 10,
};

/** Structured, bounded attribution for a failed STS secret-bundle read (no secret values). */
function logSecretBundleReadFailed(
  names: readonly InternalReadProxySecretName[],
  error: unknown
): void {
  const record: Record<string, unknown> = {
    event: 'irp.secret_bundle.read_failed',
    secrets: [...names],
    error: error instanceof Error ? error.name : 'Error',
  };
  if (error instanceof SecretUnavailableError) {
    record.reason = isSecretUnavailableReason(error.reason) ? error.reason : 'unknown';
    record.code = typeof error.code === 'string' ? error.code : 'unknown';
    record.retryable = error.retryable === true;
    if (typeof error.retryAfterSeconds === 'number' && Number.isFinite(error.retryAfterSeconds)) {
      record.retryAfterSeconds = error.retryAfterSeconds;
    }
  }
  console.error(JSON.stringify(record));
}

/**
 * Resolves one required upstream credential: the value when present, `not_configured` when the
 * Worker holds no usable value, and `UPSTREAM_UNAVAILABLE` when the bundle read fails.
 */
export async function readRequiredProxySecret(
  env: Env,
  name: InternalReadProxySecretName,
  ctx?: SecretsExecutionContext
): Promise<{ ok: true; value: string } | { ok: false; refusal: InternalReadProxyServiceError }> {
  let value: string | null;
  try {
    value = await readProxySecret(env, name, ctx);
  } catch (error) {
    logSecretBundleReadFailed([name], error);
    return { ok: false, refusal: UPSTREAM_UNAVAILABLE };
  }
  return value === null
    ? { ok: false, refusal: { status: 'not_configured' } }
    : { ok: true, value };
}

export type RequiredProxySecretResult =
  | { ok: true; value: string }
  | { ok: false; refusal: InternalReadProxyServiceError };

/**
 * Resolves several required upstream credentials from ONE bundle version via `getMany`, in the
 * requested order, with the same classification as {@link readRequiredProxySecret}: a present
 * non-empty value is `ok`; missing, ungranted, and empty values are `not_configured`; a failed
 * bundle read makes every result `UPSTREAM_UNAVAILABLE`.
 */
export async function readRequiredProxySecrets(
  env: Env,
  names: readonly InternalReadProxySecretName[],
  ctx?: SecretsExecutionContext
): Promise<RequiredProxySecretResult[]> {
  if (env.STS === undefined) {
    return names.map((): RequiredProxySecretResult => ({
      ok: false,
      refusal: { status: 'not_configured' },
    }));
  }
  let values: Readonly<Partial<Record<string, string>>>;
  try {
    const secrets = workerSecretsFor(env.STS, { brokerProof: stsBrokerProof(env) });
    values = (await secrets.getMany(names, ctx)).values;
  } catch (error) {
    logSecretBundleReadFailed(names, error);
    return names.map((): RequiredProxySecretResult => ({
      ok: false,
      refusal: UPSTREAM_UNAVAILABLE,
    }));
  }
  return names.map((name): RequiredProxySecretResult => {
    const value = values[name];
    return value === undefined || value === ''
      ? { ok: false, refusal: { status: 'not_configured' } }
      : { ok: true, value };
  });
}

export type BoundedRead =
  | { ok: true; bytes: Uint8Array }
  | { ok: false; kind: 'too_large' | 'timeout' | 'failed' };

/**
 * Reads a request or response body with a hard byte cap and an absolute deadline (epoch ms),
 * cancelling the stream as soon as either is crossed so an oversized or slow-dripped body never
 * buffers past the cap or holds the isolate past the deadline.
 */
export async function readBoundedBody(
  message: Request | Response,
  maxBytes: number,
  deadlineMs: number,
  signal?: AbortSignal
): Promise<BoundedRead> {
  if (signal?.aborted) {
    void message.body?.cancel().catch(() => undefined);
    return { ok: false, kind: 'timeout' };
  }
  const contentLength = message.headers.get('content-length');
  if (contentLength !== null && Number(contentLength) > maxBytes) {
    void message.body?.cancel().catch(() => undefined);
    return { ok: false, kind: 'too_large' };
  }
  if (message.body === null) return { ok: true, bytes: new Uint8Array() };
  const remainingMs = deadlineMs - Date.now();
  if (remainingMs <= 0) {
    void message.body.cancel().catch(() => undefined);
    return { ok: false, kind: 'timeout' };
  }
  const read = await readSharedBoundedBody(message.body, maxBytes, {
    deadlineMs: remainingMs,
    signal,
  });
  if (read.ok) return read;
  const kind =
    read.reason === 'timeout' || read.reason === 'aborted'
      ? 'timeout'
      : read.reason === 'too_large'
        ? 'too_large'
        : 'failed';
  return { ok: false, kind };
}

const RESPONSE_READ_FAILURES = {
  too_large: 'response_too_large',
  timeout: 'timeout',
  failed: 'unavailable',
} as const;

/** Reads an upstream response body within `maxBytes` before the absolute `deadlineMs`. */
export async function readBoundedResponse(
  res: Response,
  maxBytes: number,
  deadlineMs: number,
  signal?: AbortSignal
): Promise<
  | { ok: true; bytes: Uint8Array }
  | { ok: false; kind: 'response_too_large' | 'timeout' | 'unavailable' }
> {
  const read = await readBoundedBody(res, maxBytes, deadlineMs, signal);
  return read.ok ? read : { ok: false, kind: RESPONSE_READ_FAILURES[read.kind] };
}

export type FetchBoundedUpstreamOptions = {
  fetchImpl: typeof fetch;
  url: string | URL;
  init: Omit<RequestInit, 'signal'>;
  signal: AbortSignal;
  maxBytes: number;
  deadlineMs: number;
  retryAfterFallbackHeader?: string;
};

export type BoundedUpstreamResult =
  | { ok: true; bytes: Uint8Array }
  | { ok: false; error: InternalReadProxyServiceError };

/**
 * Performs one bounded upstream request: manual redirects, status mapping, body cancellation,
 * byte-capped body read, and timeout classification when the caller's signal has aborted.
 */
export async function fetchBoundedUpstream(
  options: FetchBoundedUpstreamOptions
): Promise<BoundedUpstreamResult> {
  const { fetchImpl, url, init, signal, maxBytes, deadlineMs, retryAfterFallbackHeader } = options;
  // Call unbound: workerd's global fetch throws "Illegal invocation" when `this` is another object.
  let response: Response;
  try {
    response = await fetchImpl(
      url,
      withTraceRequestInit({ ...init, redirect: 'manual', signal }, currentTraceContext())
    );
  } catch {
    return { ok: false, error: signal.aborted ? { status: 'timeout' } : UPSTREAM_UNAVAILABLE };
  }
  if (!response.ok) {
    void response.body?.cancel().catch(() => undefined);
    const fallback =
      retryAfterFallbackHeader === undefined
        ? undefined
        : response.headers.get(retryAfterFallbackHeader);
    return {
      ok: false,
      error: mapUpstreamStatus(response.status, response.headers.get('Retry-After'), fallback),
    };
  }
  const read = await readBoundedResponse(response, maxBytes, deadlineMs);
  if (!read.ok) {
    return {
      ok: false,
      error:
        signal.aborted || read.kind === 'timeout'
          ? { status: 'timeout' }
          : read.kind === 'unavailable'
            ? UPSTREAM_UNAVAILABLE
            : { status: read.kind },
    };
  }
  return { ok: true, bytes: read.bytes };
}

const upstreamDecoder = new TextDecoder();

/** Runs a bounded upstream request and parses/decodes its JSON body into a contract payload. */
export async function fetchBoundedJson<Payload>(
  options: FetchBoundedUpstreamOptions,
  decode: (value: unknown) => Payload | null
): Promise<{ ok: true; data: Payload } | { ok: false; error: InternalReadProxyServiceError }> {
  const result = await fetchBoundedUpstream(options);
  if (!result.ok) return result;
  let value: unknown;
  try {
    value = JSON.parse(upstreamDecoder.decode(result.bytes));
  } catch {
    return { ok: false, error: UPSTREAM_UNAVAILABLE };
  }
  const data = decode(value);
  return data === null ? { ok: false, error: UPSTREAM_UNAVAILABLE } : { ok: true, data };
}

/** Clamps a route timeout to the hard deadline and runs `run` with a timeout-abortable signal. */
export async function fetchBoundedUpstreamWithTimeout<Result>(options: {
  timeoutMs: number;
  hardDeadlineMs: number;
  timeoutValue: () => Result;
  run: (context: {
    signal: AbortSignal;
    deadlineMs: number;
    startedAtMs: number;
  }) => Promise<Result>;
}): Promise<Result> {
  const startedAtMs = Date.now();
  const timeoutMs = Math.min(options.timeoutMs, options.hardDeadlineMs - startedAtMs - 1);
  if (timeoutMs <= 0) return options.timeoutValue();
  return await withTimeoutSignal(timeoutMs, signal =>
    options.run({ signal, deadlineMs: startedAtMs + timeoutMs, startedAtMs })
  );
}

const SECRET = INTERNAL_READ_PROXY_REDACTION_PLACEHOLDERS.secret;
const IP = INTERNAL_READ_PROXY_REDACTION_PLACEHOLDERS.ip;

type TierGuardContext = {
  firstColon: number;
  hasSecondColon: boolean;
  hasQuotes: boolean;
  hasSecretHint: () => boolean;
};
type PatternTier =
  | {
      prefiltered?: boolean;
      guard: (text: string, context: TierGuardContext) => boolean;
      pattern: RegExp;
      replacement: string;
    }
  | {
      prefiltered?: boolean;
      guard: (text: string, context: TierGuardContext) => boolean;
      redact: (text: string) => string;
    };
export const SECRET_HINT_RE =
  /token|secret|pass|key|auth|cookie|credential|session|jwt|connection|database|dsn|bearer|(?<![A-Za-z0-9])pat(?![A-Za-z0-9])/i;
/** Whole-line Cookie/Set-Cookie header matcher shared by the redactor and Sentry projections. */
export const COOKIE_HEADER_RE = /\b(?:cookie|set-cookie)[ \t]*[:=][^\r\n]*/gi;
// Canonical credential-prefix matcher shared by query guards and audit scrubbers.
export function hasCredentialPrefix(text: string): boolean {
  return INTERNAL_READ_PROXY_CREDENTIAL_PREFIX_PATTERN.test(text);
}

// Hard-secret terms shared by key detection, metric-suffix exemption, and mode-suffix exemption.
// Base terms match separator-optional compounds (`apikey_total`, `sessionid_count`); bounded
// terms require a separator/acronym boundary. Metric/mode exemptions also recognize bare
// `connection`/`database` compounds after key detection has already found a secret term.
const HARD_SECRET_BASE_SOURCE =
  'secret|password|passwd|passphrase|credential|cookie|jwt|dsn|connection[_.-]?string|database[_.-]?url|session[_.-]?id|(?:api|access|private|session|encryption|master|service|signing|hmac)[_.-]?key|auth[_.-]?header';
const HARD_SECRET_METRIC_MODE_BASE_SOURCE = `${HARD_SECRET_BASE_SOURCE}|connection|database`;
const HARD_SECRET_BOUNDED_SOURCE = 'auth|key|bearer|pat';
const HARD_SECRET_SOURCE = `(?:${HARD_SECRET_METRIC_MODE_BASE_SOURCE}|authorization|(?:^|[_.-])(?:${HARD_SECRET_BOUNDED_SOURCE})(?:$|[_.-]))`;
/** Key-aware credential test shared by the telemetry scrubbers (object keys, parsed or not). */
const SENSITIVE_FIELD_KEY_RE = new RegExp(
  `(?:token|${HARD_SECRET_BASE_SOURCE}|authorization|(?:^|[_.-])(?:bearer|pat)(?:$|[_.-]))`,
  'i'
);
const SESSION_FIELD_KEY_RE = /(?:^|[_.-])session(?:$|[_.-])/i;
// Hard-secret segments that keep a count/total metric redacted.
const HARD_SECRET_METRIC_SEGMENT_RE = new RegExp(HARD_SECRET_SOURCE);
// Mode suffixes are settings, not credentials, unless a hard-secret segment is present. Like
// `authorization_mode` and `token_mode`, these stay visible.
const HARD_SECRET_MODE_SEGMENT_RE = new RegExp(
  `(?:${HARD_SECRET_METRIC_MODE_BASE_SOURCE}|(?:^|[_.-])(?:${HARD_SECRET_BOUNDED_SOURCE})(?:$|[_.-]))`
);
// LLM usage columns (`inputTokens`, `usage.total_tokens`) are measurements, not credentials.
const USAGE_MEASURE_RE =
  /^(?:usage[_.]?)?(?:(?:total_?)?(?:(?:input|output|prompt|completion|total|cached?|reasoning|(?:cache_?(?:read|write|hit|creation)|(?:un)?cached)(?:_?(?:input|output))?)|usage)[_-]?tokens)$/i;
// Preserves camelCase/PascalCase session fields (`userSession`, `appSession`, `sessionValue`)
// while leaving unrelated plain text like `xsession` untouched.
const CAMEL_CASE_SESSION_FIELD_KEY_RE = /(?:[a-z]Session|session[A-Z]|^Session[A-Z])/;
export function isSensitiveFieldKey(key: string, options?: { includeSession?: boolean }): boolean {
  if (
    !SENSITIVE_FIELD_KEY_RE.test(key) &&
    !(
      options?.includeSession === true &&
      (SESSION_FIELD_KEY_RE.test(key) || CAMEL_CASE_SESSION_FIELD_KEY_RE.test(key))
    )
  )
    return false;
  // Count/total metrics (`token_count`, `secret_total` is still secret-bearing) stay visible:
  // a trailing count segment with no harder secret segment is a measurement, not a credential.
  // Split camelCase/PascalCase into separator-delimited segments so camelCase suffixes and
  // hard-secret segments classify the same way as snake_case/dotted keys.
  const lower = key.toLowerCase();
  const segmented = key
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .toLowerCase();
  if (
    /(?:^|[_.-])(?:count|total|sum|avg|number)$/.test(segmented) &&
    !HARD_SECRET_METRIC_SEGMENT_RE.test(segmented)
  )
    return false;
  if (USAGE_MEASURE_RE.test(key)) return false;
  if (/(?:^|[_-])mode$/.test(lower) && !HARD_SECRET_MODE_SEGMENT_RE.test(segmented)) return false;
  return true;
}

// Separate outer-to-inner quote-level passes (`"key":` -> `\"key\":` -> `\\\"key\\\":` -> `'key':`
// -> `\'key\':` -> bare `key:`) so an inner key ending an innocent string (`{"error":"invalid
// \"token\":","password":"hunter2"}`) cannot consume an outer closing quote and desynchronize later
// fields. Every pass filters candidate keys through `isSensitiveFieldKey`.
const DOUBLE_QUOTED_FIELD_KEY_RE = /(?<!\\)"([A-Za-z0-9_.-]+)"\s*:\s*/g;
const ESCAPED_DOUBLE_QUOTED_FIELD_KEY_RE = /(?<!\\)\\"([A-Za-z0-9_.-]+)\\"\s*:\s*/g;
const DOUBLE_ESCAPED_DOUBLE_QUOTED_FIELD_KEY_RE = /(?<!\\)\\{3}"([A-Za-z0-9_.-]+)\\{3}"\s*:\s*/g;
const SINGLE_QUOTED_FIELD_KEY_RE = /(?<!\\)'([A-Za-z0-9_.-]+)'\s*:\s*/g;
const ESCAPED_SINGLE_QUOTED_FIELD_KEY_RE = /(?<!\\)\\'([A-Za-z0-9_.-]+)\\'\s*:\s*/g;
const BARE_FIELD_KEY_RE = /(?<![A-Za-z0-9_.-])([A-Za-z0-9_.-]+)\s*:\s*/g;
const KEY_VALUE_EQUALS_RE = /(?:([?&#])([A-Za-z0-9_.-]+)=|(^|[,:;\s"'(){}[\]])([A-Za-z0-9_.-]+)=)/g;
const EQUALS_EXTRA_KEY_RE = /(?:key|signature|code)$/i;
const QUERY_UNQUOTED_VALUE_RE = /[^&\s#'"]*/y;
const CLOSING_QUOTE_LOOKAHEAD_MAX = 256;
const INTER_FIELD_DELIMITERS_RE = /^[ \t,;}\]){[(]+$/;
const TRAILING_KEY_ASSIGN_RE = /(?:^|[\s,;}\]){[(])([A-Za-z0-9_.-]+)[ \t]*[=:][ \t]*$/;
const STANDALONE_AUTH_SCHEME_RE = /(?:Bearer|Basic)[^\S\r\n]+(?:[A-Za-z0-9._~+/=-]+|\[secret\])/iy;
const AUTH_SCHEME_PREFIX_RE = /(Bearer|Basic)(?:[^\S\r\n]*\r?\n[^\S\r\n]*|[^\S\r\n]+)/iy;
const STANDALONE_PLACEHOLDER_RE = /\[(?:secret|email|ip)\]/iy;

export type QuoteParityTracker = {
  cursor: number;
  doubleQuoteOdd: boolean;
  singleQuoteOdd: boolean;
  escapedDoubleQuoteOdd: boolean;
  escapedSingleQuoteOdd: boolean;
  doubleEscapedDoubleQuoteOdd: boolean;
};

export function createQuoteParityTracker(): QuoteParityTracker {
  return {
    cursor: 0,
    doubleQuoteOdd: false,
    singleQuoteOdd: false,
    escapedDoubleQuoteOdd: false,
    escapedSingleQuoteOdd: false,
    doubleEscapedDoubleQuoteOdd: false,
  };
}

function advanceQuoteParity(text: string, tracker: QuoteParityTracker, target: number): void {
  let i = tracker.cursor;
  while (i < target) {
    const ch = text[i];
    if (ch === '\n' || ch === '\r') {
      tracker.doubleQuoteOdd = false;
      tracker.singleQuoteOdd = false;
      tracker.escapedDoubleQuoteOdd = false;
      tracker.escapedSingleQuoteOdd = false;
      tracker.doubleEscapedDoubleQuoteOdd = false;
      i += 1;
      continue;
    }
    if (ch === '\\') {
      let bs = 1;
      while (i + bs < target && text[i + bs] === '\\') bs += 1;
      const next = text[i + bs];
      if (i + bs < target && (next === '"' || next === "'")) {
        if (bs % 4 === 1) {
          if (next === '"') tracker.escapedDoubleQuoteOdd = !tracker.escapedDoubleQuoteOdd;
          else tracker.escapedSingleQuoteOdd = !tracker.escapedSingleQuoteOdd;
        } else if (next === '"' && bs % 8 === 3) {
          tracker.doubleEscapedDoubleQuoteOdd = !tracker.doubleEscapedDoubleQuoteOdd;
        } else if (bs % 2 === 0) {
          if (next === '"') tracker.doubleQuoteOdd = !tracker.doubleQuoteOdd;
          else tracker.singleQuoteOdd = !tracker.singleQuoteOdd;
        }
        i += bs + 1;
        continue;
      }
      i += bs;
      continue;
    }
    if (ch === '"') tracker.doubleQuoteOdd = !tracker.doubleQuoteOdd;
    else if (ch === "'") {
      // Ignore word-internal apostrophes (`Can't`, `don't`, `user's`) and plural possessives
      // (`users' `) when no single-quoted string is currently open, so prose apostrophes do not
      // invert single-quote parity for subsequent single-quoted secrets on the same line.
      const prev = i > 0 ? text.charCodeAt(i - 1) : 0;
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
      const prevAlnum =
        (prev >= 48 && prev <= 57) || (prev >= 65 && prev <= 90) || (prev >= 97 && prev <= 122);
      const nextAlpha = (next >= 65 && next <= 90) || (next >= 97 && next <= 122);
      const prevPrev = i > 1 ? text.charCodeAt(i - 2) : 0;
      const prevPrevAlpha =
        (prevPrev >= 65 && prevPrev <= 90) || (prevPrev >= 97 && prevPrev <= 122);
      const nextWordChar =
        (next >= 48 && next <= 57) ||
        (next >= 65 && next <= 90) ||
        (next >= 97 && next <= 122) ||
        next === 95;
      const isPluralPossessive =
        !tracker.singleQuoteOdd && (prev === 115 || prev === 83) && prevPrevAlpha && !nextWordChar;
      if (!(prevAlnum && nextAlpha) && !isPluralPossessive) {
        tracker.singleQuoteOdd = !tracker.singleQuoteOdd;
      }
    }
    i += 1;
  }
  tracker.cursor = target;
}

function findMatchingQuoteOnLine(
  text: string,
  from: number,
  quote: '"' | "'",
  escapeDepth: 0 | 1 | 3
): { kind: 'found'; index: number } | { kind: 'eol' } | { kind: 'capped' } {
  const limit = Math.min(text.length, from + CLOSING_QUOTE_LOOKAHEAD_MAX);
  let i = from;
  while (i < limit) {
    const ch = text[i];
    if (ch === '\r' || ch === '\n') return { kind: 'eol' };
    if (ch === '\\') {
      let bs = 1;
      while (i + bs < limit && text[i + bs] === '\\') bs += 1;
      if (i + bs < limit && text[i + bs] === quote) {
        if (escapeDepth === 0 && bs % 2 === 0) return { kind: 'found', index: i + bs };
        if (escapeDepth === 1 && bs % 4 === 1) return { kind: 'found', index: i };
        if (escapeDepth === 3 && bs % 8 === 3) return { kind: 'found', index: i };
        i += bs + 1;
        continue;
      }
      i += bs;
      continue;
    }
    if (escapeDepth === 0 && ch === quote) {
      return { kind: 'found', index: i };
    }
    i += 1;
  }
  return limit < text.length ? { kind: 'capped' } : { kind: 'eol' };
}

/**
 * Returns true when a quote at `valueStart` after a key delimiter closes an enclosing string
 * literal (`{"error":"invalid token:","password":"…"}`, `note="bad token:" password="…"`) rather
 * than opening a quoted value for this key.
 */
export function isClosingDelimiterQuote(
  text: string,
  tracker: QuoteParityTracker,
  matchIndex: number,
  valueStart: number
): boolean {
  const ch = text[valueStart];
  let quote: '"' | "'" | undefined;
  let escapeDepth: 0 | 1 | 3 = 0;
  let afterQuote = valueStart + 1;
  if (ch === '"' || ch === "'") {
    quote = ch;
  } else if (
    ch === '\\' &&
    text[valueStart + 1] === '\\' &&
    text[valueStart + 2] === '\\' &&
    text[valueStart + 3] === '"'
  ) {
    quote = '"';
    escapeDepth = 3;
    afterQuote = valueStart + 4;
  } else if (ch === '\\' && (text[valueStart + 1] === '"' || text[valueStart + 1] === "'")) {
    quote = text[valueStart + 1] === '"' ? '"' : "'";
    escapeDepth = 1;
    afterQuote = valueStart + 2;
  } else {
    return false;
  }

  const immediateNext = text[afterQuote];
  let ws = afterQuote;
  while (ws < text.length && (text[ws] === ' ' || text[ws] === '\t')) ws += 1;
  const afterWs = text[ws];
  const followedByBoundary =
    immediateNext === ' ' ||
    immediateNext === '\t' ||
    afterWs === undefined ||
    afterWs === '\r' ||
    afterWs === '\n' ||
    afterWs === ',' ||
    afterWs === ';' ||
    afterWs === '}' ||
    afterWs === ']' ||
    afterWs === ')';

  if (!followedByBoundary) return false;

  advanceQuoteParity(text, tracker, matchIndex);
  const oddParity =
    escapeDepth === 3
      ? tracker.doubleEscapedDoubleQuoteOdd
      : escapeDepth === 1
        ? quote === '"'
          ? tracker.escapedDoubleQuoteOdd
          : tracker.escapedSingleQuoteOdd
        : quote === '"'
          ? tracker.doubleQuoteOdd
          : tracker.singleQuoteOdd;
  if (!oddParity) return false;

  if (afterWs === undefined || afterWs === '\r' || afterWs === '\n') return true;

  const structuralAfterQuote =
    afterWs === ',' || afterWs === ';' || afterWs === '}' || afterWs === ']' || afterWs === ')';

  // If another matching quote closes on the same line, treat `valueStart` as a closing delimiter
  // only when the gap between the two quotes is structural punctuation or a trailing `key=`/`key:`
  // assignment that opens a subsequent quoted value (not a quoted secret like `password: " hunter2"`
  // or base64 `password: " aGVsbG8="` after an unmatched quote).
  const quoteLen = escapeDepth === 3 ? 4 : escapeDepth === 1 ? 2 : 1;
  // Full follow-up sensitive key check covering `isSensitiveFieldKey`, `EQUALS_EXTRA_KEY_RE`
  // (`key`, `signature`, `code`), and Sentry's `session` key, while rejecting base64 values that
  // happen to contain a short substring (`jwt`, `dsn`, `pat`) without a segment/camelCase boundary.
  const isFollowupSensitiveKey = (key: string): boolean => {
    if (
      EQUALS_EXTRA_KEY_RE.test(key) ||
      /(?:^|[_.-])session(?:$|[_.-])/i.test(key) ||
      /(?:^|[_.-])(?:session|Session)(?=[A-Z0-9])/.test(key) ||
      /(?:^|[_.-])SESSION(?=[A-Z][a-z]|[0-9])/.test(key) ||
      /[a-z0-9](?:Session|SESSION)(?:$|[A-Z0-9_.-])/.test(key)
    ) {
      return true;
    }
    if (!isSensitiveFieldKey(key)) return false;
    // If matched only via a short 3-letter token (`jwt`/`dsn`/`pat`), require a word, acronym, digit, or camelCase boundary.
    if (/(?:jwt|dsn|pat)/i.test(key)) {
      const hasBoundedShort =
        /(?:^|[_.-])(?:jwt|dsn|pat)(?:$|[_.-])/i.test(key) ||
        /(?:^|[_.-])(?:jwt|dsn|pat|Jwt|Dsn|Pat)(?=[A-Z0-9])/.test(key) ||
        /(?:^|[_.-])(?:JWT|DSN|PAT)(?=[A-Z][a-z]|[0-9])/.test(key) ||
        /[a-z0-9](?:Jwt|Dsn|Pat|JWT|DSN|PAT)(?:$|[A-Z0-9_.-])/.test(key);
      if (!hasBoundedShort && !isSensitiveFieldKey(key.replace(/(?:jwt|dsn|pat)/gi, 'x'))) {
        return false;
      }
    }
    return true;
  };
  // Disjoint separator (`[ \t,;}\])]+` plus optional opening-delimiter suffix) cannot match inside
  // the value class (`[^\s,;}\])]`), guaranteeing linear-time matching with zero backtracking
  // while supporting opening delimiters both inside values (`path=/api/users/{id}`, `tags=[prod]`,
  // `err=Error(401)`) and before follow-up keys (`[{note="..."}, {password="..."}]`).
  const INTERMEDIATE_FIELD_START_RE =
    /^[ \t]*(?:[,;}\]){[(][ \t]*)*[A-Za-z0-9_.-]+(?:[ \t]*=[^=\s,;}\])]|[ \t]*:[ \t]*[^\s,;}\])])/;
  const STRUCTURED_TRAILING_KEY_RE =
    /^[ \t]*(?:[,;}\]){[(][ \t]*)*(?:[A-Za-z0-9_.-]+(?:[ \t]*=[^=\s,;}\])][^\s,;}\])]*|[ \t]*:[ \t]*[^\s,;}\])]+)[ \t,;}\])]+(?:[{[(][ \t,;}\]){[(]*)?)*([A-Za-z0-9_.-]+)[ \t]*[=:][ \t]*$/;
  const hasNextQuoteAfterSensitiveKey = (start: number): boolean => {
    // Match the exact first closing quote that `scanQuotedValue` would consume (no 4096 cap, no
    // apostrophe skipping) so `isClosingDelimiterQuote` stays 1:1 with `scanQuotedValue`.
    let i = start;
    while (i < text.length) {
      const c = text[i];
      if (c === '\\') {
        let bs = 0;
        while (i + bs < text.length && text[i + bs] === '\\') bs += 1;
        const after = text[i + bs];
        if (after === quote) {
          const matchesDepth =
            (escapeDepth === 0 && bs % 2 === 0) ||
            (escapeDepth === 1 && bs % 4 === 1) ||
            (escapeDepth === 3 && bs % 8 === 3);
          if (matchesDepth) {
            const prefix = text.slice(Math.max(start, i - 64), i);
            const m = /(?:^|[\s,;}\]){[(])([A-Za-z0-9_.-]+)[ \t]*[=:][ \t]*$/.exec(prefix);
            return m !== null && isFollowupSensitiveKey(m[1] ?? '') && i + bs + 1 < text.length;
          }
          i += bs + 1;
          continue;
        }
        i += bs;
        continue;
      }
      if (c === quote && escapeDepth === 0) {
        const prefix = text.slice(Math.max(start, i - 64), i);
        const m = /(?:^|[\s,;}\]){[(])([A-Za-z0-9_.-]+)[ \t]*[=:][ \t]*$/.exec(prefix);
        return m !== null && isFollowupSensitiveKey(m[1] ?? '') && i + 1 < text.length;
      }
      i += 1;
    }
    return false;
  };

  const nextQuote = findMatchingQuoteOnLine(text, afterQuote, quote, escapeDepth);
  if (nextQuote.kind === 'eol') {
    let lineEnd = afterQuote;
    while (lineEnd < text.length && text[lineEnd] !== '\n' && text[lineEnd] !== '\r') {
      lineEnd += 1;
    }
    const restOfLine = text.slice(afterQuote, lineEnd);
    return (
      INTER_FIELD_DELIMITERS_RE.test(restOfLine) ||
      (INTERMEDIATE_FIELD_START_RE.test(restOfLine) && hasNextQuoteAfterSensitiveKey(afterQuote))
    );
  }
  if (nextQuote.kind === 'capped') {
    const head = text.slice(afterQuote, afterQuote + 64);
    return (
      (INTERMEDIATE_FIELD_START_RE.test(head) && hasNextQuoteAfterSensitiveKey(afterQuote)) ||
      (structuralAfterQuote &&
        /^[ \t]*(?:[,;}\])][ \t]*)+(?:[A-Za-z0-9_.-]+[ \t]*:|[[{])/.test(head))
    );
  }
  const between = text.slice(afterQuote, nextQuote.index);
  if (INTER_FIELD_DELIMITERS_RE.test(between)) return true;
  if (!TRAILING_KEY_ASSIGN_RE.test(between)) return false;
  // Treat `valueStart` as closing a prior field before a subsequent `key="value"` assignment only
  // when `between` consists exclusively of structured delimiters/key=value fields ending in a
  // sensitive key (preventing `" key="` from being swallowed and destroying the next credential)
  // and `nextQuote` has content following it.
  const trailingKeyMatch = STRUCTURED_TRAILING_KEY_RE.exec(between);
  return (
    trailingKeyMatch !== null &&
    isFollowupSensitiveKey(trailingKeyMatch[1] ?? '') &&
    nextQuote.index + quoteLen < text.length
  );
}

export function skipConsumedSpanParity(
  text: string,
  tracker: QuoteParityTracker,
  matchIndex: number,
  valueEnd: number
): void {
  advanceQuoteParity(text, tracker, matchIndex);
  for (let i = matchIndex; i < valueEnd; i += 1) {
    if (text[i] === '\n' || text[i] === '\r') {
      tracker.doubleQuoteOdd = false;
      tracker.singleQuoteOdd = false;
      tracker.escapedDoubleQuoteOdd = false;
      tracker.escapedSingleQuoteOdd = false;
      tracker.doubleEscapedDoubleQuoteOdd = false;
      break;
    }
  }
  tracker.cursor = valueEnd;
}

function scanClosingBracketRun(text: string, index: number): { delimiter: boolean; next: number } {
  let next = index + 1;
  while (next < text.length) {
    const ch = text[next];
    if (ch === ']' || ch === ' ' || ch === '\t') next += 1;
    else break;
  }
  const after = text[next];
  return {
    delimiter:
      after === undefined ||
      after === '\r' ||
      after === '\n' ||
      after === ',' ||
      after === ';' ||
      after === '}' ||
      after === ')',
    next,
  };
}

function isRawFieldDelimiter(text: string, index: number): boolean {
  const ch = text[index];
  if (
    ch === undefined ||
    ch === '\r' ||
    ch === '\n' ||
    ch === ',' ||
    ch === ';' ||
    ch === '}' ||
    ch === ')'
  ) {
    return true;
  }
  if (ch === ']') {
    // Treat a closing-bracket run as structural only when nothing non-delimiter follows it on the
    // same line, keeping tails such as `[part1]]part2` and `[prefix]mid]secret-tail` whole.
    return scanClosingBracketRun(text, index).delimiter;
  }
  return false;
}

function isStandaloneTokenAt(text: string, pattern: RegExp, start: number): boolean {
  pattern.lastIndex = start;
  const match = pattern.exec(text);
  if (match === null) return false;
  let end = start + match[0].length;
  while (end < text.length && (text[end] === ' ' || text[end] === '\t')) end += 1;
  return isRawFieldDelimiter(text, end);
}

function scanQuotedValue(text: string, start: number, quote: string): number {
  for (let i = start + 1; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '\\') {
      i += 1;
    } else if (ch === quote) {
      return i + 1;
    }
  }
  return text.length;
}

function scanEscapedQuotedValue(text: string, start: number, quote: '"' | "'" = '"'): number {
  let i = start + 2;
  while (i < text.length) {
    if (text[i] === '\\') {
      let bs = 1;
      while (i + bs < text.length && text[i + bs] === '\\') bs += 1;
      if (text[i + bs] === quote) {
        if (bs % 4 === 1) return i + bs + 1;
        if (bs % 2 === 0) return i + bs;
        i += bs + 1;
        continue;
      }
      i += bs;
      continue;
    }
    i += 1;
  }
  return text.length;
}

function scanDoubleEscapedQuotedValue(text: string, start: number): number {
  let i = start + 4;
  while (i < text.length) {
    if (text[i] === '\\') {
      let bs = 1;
      while (i + bs < text.length && text[i + bs] === '\\') bs += 1;
      if (text[i + bs] === '"') {
        if (bs % 8 === 3) return i + bs + 1;
        if (bs % 8 === 7) {
          i += bs + 1;
          continue;
        }
        return i;
      }
      i += bs;
      continue;
    }
    if (text[i] === '"') return i;
    i += 1;
  }
  return text.length;
}

function scanContainerValue(
  text: string,
  start: number,
  escapeDepth: 0 | 1 | 3,
  quote: '"' | "'" = '"'
): number {
  const closers: string[] = [];
  let i = start;
  while (i < text.length) {
    const ch = text[i];
    if (escapeDepth === 3 && ch === '\\') {
      let bs = 1;
      while (i + bs < text.length && text[i + bs] === '\\') bs += 1;
      if (text[i + bs] === '"') {
        if (bs === 3) {
          i = scanDoubleEscapedQuotedValue(text, i);
          continue;
        }
        return i;
      }
      i += bs;
      continue;
    }
    if (escapeDepth === 3 && ch === '"') return i;
    if (escapeDepth === 1 && ch === '\\' && text[i + 1] === quote) {
      i = scanEscapedQuotedValue(text, i, quote);
      continue;
    }
    if (escapeDepth === 1 && ch === quote) return i;
    if (escapeDepth === 0 && (ch === '"' || ch === "'")) {
      i = scanQuotedValue(text, i, ch);
      continue;
    }
    if (ch === '{') {
      closers.push('}');
    } else if (ch === '[') {
      closers.push(']');
    } else if (ch === closers[closers.length - 1]) {
      closers.pop();
      if (closers.length === 0) return i + 1;
    }
    i += 1;
  }
  return text.length;
}

function scanUnquotedScalarEnd(
  text: string,
  start: number,
  escapeDepth: 0 | 1 | 3 = 0,
  quote: '"' | "'" = '"'
): number {
  let i = start;
  while (i < text.length) {
    if (text[i] === ']') {
      const run = scanClosingBracketRun(text, i);
      if (run.delimiter) break;
      i = run.next;
      continue;
    }
    if (isRawFieldDelimiter(text, i)) break;
    if (escapeDepth > 0 && text[i] === quote) {
      let bs = 0;
      for (let j = i - 1; j >= start && text[j] === '\\'; j -= 1) bs += 1;
      if (bs % 2 === 0) break;
      if (escapeDepth === 3 && bs % 4 === 1) {
        i -= bs;
        break;
      }
    }
    i += 1;
  }
  return i;
}

function scanMaybeQuotedValue(
  text: string,
  start: number,
  escapeDepth: 0 | 1 | 3,
  quote: '"' | "'" = '"'
): { valueEnd: number; openedQuote: boolean } {
  const ch = text[start];
  if (
    ch === '\\' &&
    text[start + 1] === '\\' &&
    text[start + 2] === '\\' &&
    text[start + 3] === '"'
  ) {
    return { valueEnd: scanDoubleEscapedQuotedValue(text, start), openedQuote: true };
  }
  if (ch === '\\' && (text[start + 1] === '"' || text[start + 1] === "'")) {
    return {
      valueEnd: scanEscapedQuotedValue(text, start, text[start + 1] === '"' ? '"' : "'"),
      openedQuote: true,
    };
  }
  if (ch === '"' || ch === "'") {
    return { valueEnd: scanQuotedValue(text, start, ch), openedQuote: true };
  }
  if (ch === '{' || ch === '[') {
    let valueEnd = scanContainerValue(text, start, escapeDepth, quote);
    let ws = valueEnd;
    while (ws < text.length && (text[ws] === ' ' || text[ws] === '\t')) ws += 1;
    if (!isRawFieldDelimiter(text, ws)) {
      valueEnd = scanUnquotedScalarEnd(text, valueEnd, escapeDepth, quote);
    }
    return { valueEnd, openedQuote: false };
  }
  return { valueEnd: scanUnquotedScalarEnd(text, start, escapeDepth, quote), openedQuote: false };
}

function redactQuotedKeyPass(
  text: string,
  keyRegex: RegExp,
  quotePrefix: string,
  escapeDepth: 0 | 1 | 3
): string {
  keyRegex.lastIndex = 0;
  const parity = createQuoteParityTracker();
  let out = '';
  let cursor = 0;
  let match: RegExpExecArray | null;
  while ((match = keyRegex.exec(text)) !== null) {
    const key = match[1];
    if (key === undefined || !isSensitiveFieldKey(key)) continue;
    const valueStart = match.index + match[0].length;
    if (valueStart >= text.length) continue;

    if (isClosingDelimiterQuote(text, parity, match.index, valueStart)) {
      keyRegex.lastIndex = valueStart;
      continue;
    }

    const quote: '"' | "'" = quotePrefix.endsWith('"') ? '"' : "'";
    const { valueEnd, openedQuote } = scanMaybeQuotedValue(text, valueStart, escapeDepth, quote);
    if (valueEnd === valueStart) {
      keyRegex.lastIndex = valueStart;
      continue;
    }

    out +=
      text.slice(cursor, match.index) +
      `${quotePrefix}${key}${quotePrefix}:${quotePrefix}${SECRET}${quotePrefix}`;
    if (openedQuote) {
      skipConsumedSpanParity(text, parity, match.index, valueEnd);
    }
    cursor = valueEnd;
    keyRegex.lastIndex = valueEnd;
  }
  return cursor === 0 ? text : out + text.slice(cursor);
}

function redactQuotedJsonSecretFields(text: string): string {
  let out = text;
  if (out.indexOf('"') !== -1) {
    out = redactQuotedKeyPass(out, DOUBLE_QUOTED_FIELD_KEY_RE, '"', 0);
  }
  if (out.indexOf('\\"') !== -1) {
    out = redactQuotedKeyPass(out, ESCAPED_DOUBLE_QUOTED_FIELD_KEY_RE, '\\"', 1);
  }
  if (out.indexOf('\\\\\\"') !== -1) {
    out = redactQuotedKeyPass(out, DOUBLE_ESCAPED_DOUBLE_QUOTED_FIELD_KEY_RE, '\\\\\\"', 3);
  }
  if (out.indexOf("'") !== -1) {
    out = redactQuotedKeyPass(out, SINGLE_QUOTED_FIELD_KEY_RE, "'", 0);
  }
  if (out.indexOf("\\'") !== -1) {
    out = redactQuotedKeyPass(out, ESCAPED_SINGLE_QUOTED_FIELD_KEY_RE, "\\'", 1);
  }
  return out;
}

function redactBareSecretFields(text: string): string {
  BARE_FIELD_KEY_RE.lastIndex = 0;
  const parity = createQuoteParityTracker();
  let out = '';
  let cursor = 0;
  let match: RegExpExecArray | null;
  while ((match = BARE_FIELD_KEY_RE.exec(text)) !== null) {
    const key = match[1];
    if (key === undefined || !isSensitiveFieldKey(key)) continue;
    const valueStart = match.index + match[0].length;
    if (valueStart >= text.length) continue;

    if (isClosingDelimiterQuote(text, parity, match.index, valueStart)) {
      BARE_FIELD_KEY_RE.lastIndex = valueStart;
      continue;
    }

    // Preserve dedicated `Bearer` / `Basic` handling when the value is a single standard token
    // or `[secret]`; otherwise preserve the scheme and redact the whole multi-word scalar.
    if (isStandaloneTokenAt(text, STANDALONE_AUTH_SCHEME_RE, valueStart)) {
      BARE_FIELD_KEY_RE.lastIndex = valueStart;
      continue;
    }
    AUTH_SCHEME_PREFIX_RE.lastIndex = valueStart;
    const schemeMatch = AUTH_SCHEME_PREFIX_RE.exec(text);
    if (schemeMatch !== null) {
      const schemeEnd = valueStart + schemeMatch[0].length;
      if (
        schemeEnd < text.length &&
        !isClosingDelimiterQuote(text, parity, match.index, schemeEnd)
      ) {
        const { valueEnd, openedQuote } = scanMaybeQuotedValue(text, schemeEnd, 0);
        if (valueEnd > schemeEnd) {
          out += text.slice(cursor, valueStart) + schemeMatch[1] + ' ' + SECRET;
          if (openedQuote) {
            skipConsumedSpanParity(text, parity, match.index, valueEnd);
          }
          cursor = valueEnd;
          BARE_FIELD_KEY_RE.lastIndex = valueEnd;
          continue;
        }
      }
    }
    if (isStandaloneTokenAt(text, STANDALONE_PLACEHOLDER_RE, valueStart)) {
      BARE_FIELD_KEY_RE.lastIndex = valueStart;
      continue;
    }

    const { valueEnd, openedQuote } = scanMaybeQuotedValue(text, valueStart, 0);

    if (valueEnd === valueStart) {
      BARE_FIELD_KEY_RE.lastIndex = valueStart;
      continue;
    }

    out += text.slice(cursor, match.index) + key + ':' + SECRET;
    if (openedQuote) {
      skipConsumedSpanParity(text, parity, match.index, valueEnd);
    }
    cursor = valueEnd;
    BARE_FIELD_KEY_RE.lastIndex = valueEnd;
  }
  return cursor === 0 ? text : out + text.slice(cursor);
}

function scanEqualsUnquotedEnd(
  text: string,
  start: number,
  parity: QuoteParityTracker,
  keyStart: number
): number {
  advanceQuoteParity(text, parity, keyStart);
  let i = start;
  while (i < text.length) {
    if (text[i] === ']') {
      const run = scanClosingBracketRun(text, i);
      if (run.delimiter) break;
      i = run.next;
      continue;
    }
    if (isRawFieldDelimiter(text, i)) break;
    const ch = text[i];
    if (ch === '&' || ch === '#') break;
    if (ch === '"' && parity.doubleQuoteOdd) {
      let bs = 0;
      for (let j = i - 1; j >= start && text[j] === '\\'; j -= 1) bs += 1;
      if (bs % 2 === 0) break;
    }
    if (ch === "'" && parity.singleQuoteOdd) {
      let bs = 0;
      for (let j = i - 1; j >= start && text[j] === '\\'; j -= 1) bs += 1;
      if (bs % 2 === 0) break;
    }
    if (ch === '\\' && text[i + 1] === '"' && parity.escapedDoubleQuoteOdd) {
      let bs = 0;
      for (let j = i; j >= start && text[j] === '\\'; j -= 1) bs += 1;
      if (bs % 4 === 1) break;
    }
    i += 1;
  }
  return i;
}

function redactKeyValueEquals(text: string): string {
  KEY_VALUE_EQUALS_RE.lastIndex = 0;
  const parity = createQuoteParityTracker();
  let out = '';
  let cursor = 0;
  let match: RegExpExecArray | null;
  while ((match = KEY_VALUE_EQUALS_RE.exec(text)) !== null) {
    const isQueryParam = match[1] !== undefined;
    const sep = match[1] ?? match[3] ?? '';
    const key = match[2] ?? match[4];
    if (key === undefined || !(isSensitiveFieldKey(key) || EQUALS_EXTRA_KEY_RE.test(key))) continue;
    const prefix = sep + key + '=';
    const keyStart = match.index + sep.length;
    const valueStart = match.index + match[0].length;

    if (valueStart < text.length && isClosingDelimiterQuote(text, parity, keyStart, valueStart)) {
      KEY_VALUE_EQUALS_RE.lastIndex = valueStart;
      continue;
    }
    if (isStandaloneTokenAt(text, STANDALONE_PLACEHOLDER_RE, valueStart)) {
      KEY_VALUE_EQUALS_RE.lastIndex = valueStart;
      continue;
    }

    let valueEnd = valueStart;
    let openedQuote = false;
    const ch = text[valueStart];
    if (
      ch === '\\' &&
      text[valueStart + 1] === '\\' &&
      text[valueStart + 2] === '\\' &&
      text[valueStart + 3] === '"'
    ) {
      valueEnd = scanDoubleEscapedQuotedValue(text, valueStart);
      openedQuote = true;
    } else if (ch === '\\' && (text[valueStart + 1] === '"' || text[valueStart + 1] === "'")) {
      valueEnd = scanEscapedQuotedValue(text, valueStart, text[valueStart + 1] === '"' ? '"' : "'");
      openedQuote = true;
    } else if (ch === '"' || ch === "'") {
      valueEnd = scanQuotedValue(text, valueStart, ch);
      openedQuote = true;
    } else if (isQueryParam) {
      QUERY_UNQUOTED_VALUE_RE.lastIndex = valueStart;
      const scalar = QUERY_UNQUOTED_VALUE_RE.exec(text);
      if (scalar !== null) valueEnd = valueStart + scalar[0].length;
    } else {
      valueEnd = scanEqualsUnquotedEnd(text, valueStart, parity, keyStart);
    }

    out += text.slice(cursor, match.index) + prefix + SECRET;
    if (openedQuote) {
      skipConsumedSpanParity(text, parity, keyStart, valueEnd);
    }
    cursor = valueEnd;
    KEY_VALUE_EQUALS_RE.lastIndex = valueEnd;
  }
  return cursor === 0 ? text : out + text.slice(cursor);
}

const IRP_TOKEN_PREFIX_LITERAL = escapeRegExpLiteral(INTERNAL_READ_PROXY_TOKEN_PREFIX);
const UTS_TOKEN_PREFIX_PATTERN = `(?:${escapeRegExpLiteral(PAT_PREFIX)}|${escapeRegExpLiteral(BOT_KEY_PREFIX)})`;
const UPSTREAM_CREDENTIAL_PREFIX_RE = new RegExp(
  INTERNAL_READ_PROXY_UPSTREAM_CREDENTIAL_PREFIXES.join('|'),
  'i'
);
const IRP_TOKEN_PREFIX_GUARD_RE = new RegExp(IRP_TOKEN_PREFIX_LITERAL, 'i');
const UTS_TOKEN_PREFIX_GUARD_RE = new RegExp(UTS_TOKEN_PREFIX_PATTERN, 'i');
const JWT_PREFIX_LITERAL = escapeRegExpLiteral(INTERNAL_READ_PROXY_JWT_PREFIX);
const OPENAI_KEY = INTERNAL_READ_PROXY_PROVIDER_KEY_PATTERNS.openai;
const GITHUB_CLASSIC_KEY = INTERNAL_READ_PROXY_PROVIDER_KEY_PATTERNS.githubClassic;
const GITHUB_FINE_GRAINED_KEY = INTERNAL_READ_PROXY_PROVIDER_KEY_PATTERNS.githubFineGrained;
const OPENAI_KEY_PATTERN = new RegExp(OPENAI_KEY.source, 'g');
const GITHUB_KEY_PATTERN = new RegExp(
  `${GITHUB_CLASSIC_KEY.source}|${GITHUB_FINE_GRAINED_KEY.source}`,
  'g'
);
const CREDENTIAL_URL_PATTERN = new RegExp(
  `(?:${INTERNAL_READ_PROXY_POSTGRES_URL_PREFIX_SOURCE})[^\\s'"]+|${INTERNAL_READ_PROXY_SENTRY_DSN_PATTERN_SOURCE}`,
  'gi'
);
const JWT_RUN_RE = new RegExp(`${JWT_PREFIX_LITERAL}[A-Za-z0-9_.-]+`, 'g');
// Sound superset of every non-colon-only redaction tier and URL userinfo redaction. Derived from
// the imported contract prefixes so mocked test prefixes stay covered.
const CREDENTIAL_PREFILTER_RE = new RegExp(
  [
    JWT_PREFIX_LITERAL,
    IRP_TOKEN_PREFIX_LITERAL,
    UTS_TOKEN_PREFIX_PATTERN,
    ...INTERNAL_READ_PROXY_UPSTREAM_CREDENTIAL_PREFIXES,
    escapeRegExpLiteral(OPENAI_KEY.prefix),
    escapeRegExpLiteral(GITHUB_CLASSIC_KEY.prefix),
    escapeRegExpLiteral(GITHUB_FINE_GRAINED_KEY.prefix),
    'cookie',
    'authorization',
    '(?:bearer|basic)\\s',
    '://',
    '=',
    '\\d\\.\\d',
  ].join('|'),
  'i'
);

const SENSITIVE_TIERS: ReadonlyArray<PatternTier> = [
  {
    prefiltered: true,
    guard: text => IRP_TOKEN_PREFIX_GUARD_RE.test(text) || UPSTREAM_CREDENTIAL_PREFIX_RE.test(text),
    pattern: new RegExp(
      `${IRP_TOKEN_PREFIX_LITERAL}[a-z0-9-]+_[A-Za-z0-9_-]+|${INTERNAL_READ_PROXY_UPSTREAM_CREDENTIAL_PATTERNS.join('|')}`,
      'gi'
    ),
    replacement: SECRET,
  },
  {
    prefiltered: true,
    // UTS PATs and org bot keys (`@kilocode/verify`): prefix + 43-char body + 6-char checksum.
    // The prefix alone is distinctive enough to match partial forms.
    guard: text => UTS_TOKEN_PREFIX_GUARD_RE.test(text),
    pattern: new RegExp(`${UTS_TOKEN_PREFIX_PATTERN}[A-Za-z0-9_-]+`, 'gi'),
    replacement: SECRET,
  },
  {
    prefiltered: true,
    guard: text => text.indexOf(OPENAI_KEY.prefix) !== -1,
    pattern: OPENAI_KEY_PATTERN,
    replacement: SECRET,
  },
  {
    // Quoted and escaped JSON credential fields (`"token":…`, `\"password\":…`, `'secret':…`),
    // unified with `SENSITIVE_FIELD_KEY_RE` across strings, primitives, and nested containers.
    // Runs before bare-key tiers so a bare key ending an innocent string cannot desynchronize a
    // subsequent JSON field.
    guard: (_text, context) =>
      context.firstColon !== -1 && context.hasQuotes && context.hasSecretHint(),
    redact: redactQuotedJsonSecretFields,
  },
  {
    prefiltered: true,
    // Whole-line Cookie/Set-Cookie headers: the bare tier below stops at the first `;`, which
    // would leave every subsequent cookie in the header readable.
    guard: text => /cookie/i.test(text),
    pattern: COOKIE_HEADER_RE,
    replacement: SECRET,
  },
  {
    prefiltered: true,
    // Whole-line Authorization headers whose value is not a Bearer/Basic scheme (those keep
    // their scheme via the dedicated tier below) and not a quoted string (handled by
    // `redactBareSecretFields` so multiline quoted values are scrubbed whole).
    guard: text => /authorization/i.test(text),
    // `(?![ \t])` makes the trailing whitespace run atomic so a long whitespace run before
    // Bearer/Basic is not rescanned by the lookahead on every backtrack.
    pattern:
      /\b((?:proxy-)?authorization[ \t]*:[ \t]*)(?![ \t])(?![ \t]*(?:(?:Bearer|Basic)\s|["']))[^\r\n]+/gi,
    replacement: `$1${SECRET}`,
  },
  {
    // Bare `key: …` credential fields, unified with `SENSITIVE_FIELD_KEY_RE`, consuming multi-word
    // unquoted scalars through structural delimiters or line boundaries while guarding closing quotes.
    guard: (_text, context) => context.firstColon !== -1 && context.hasSecretHint(),
    redact: redactBareSecretFields,
  },
  {
    prefiltered: true,
    guard: text =>
      text.indexOf(GITHUB_CLASSIC_KEY.prefix) !== -1 ||
      text.indexOf(GITHUB_FINE_GRAINED_KEY.prefix) !== -1,
    pattern: GITHUB_KEY_PATTERN,
    replacement: SECRET,
  },
  {
    prefiltered: true,
    guard: text => text.length >= 7 && /(?:bearer|basic)\s/i.test(text),
    pattern: /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi,
    replacement: `$1 ${SECRET}`,
  },
  {
    prefiltered: true,
    guard: text => text.indexOf('://') !== -1,
    // Connection strings and Sentry DSNs (`https://<public key>@<host>/<project id>`).
    pattern: CREDENTIAL_URL_PATTERN,
    replacement: SECRET,
  },
  {
    prefiltered: true,
    guard: text => text.indexOf('=') !== -1,
    redact: redactKeyValueEquals,
  },
  {
    prefiltered: true,
    guard: text => text.indexOf('.') !== -1 && /\d/.test(text),
    // No \b anchors: an address embedded against word characters (`x1.2.3.4y`) is still an
    // address. Digit/dot lookarounds keep longer dotted runs and version-like tails intact
    // unless the whole run is exactly an IPv4 (octet range checked in the replacer below via
    // the dedicated pass in `redactCredentials`).
    pattern: /(?<![\d.])(?:\d{1,3}\.){3}\d{1,3}(?![\d.])/g,
    replacement: IP,
  },
  {
    guard: (_text, context) => context.hasSecondColon,
    pattern:
      /(?<![0-9A-Za-z:.])(?:(?:[0-9a-f]{1,4}:){7}[0-9a-f]{1,4}|(?:[0-9a-f]{1,4}:){1,7}:|(?:[0-9a-f]{1,4}:){1,6}:(?:[0-9a-f]{1,4}(?::[0-9a-f]{1,4}){0,5})?|::(?:[0-9a-f]{1,4}:){0,6}[0-9a-f]{1,4}|(?:[0-9a-f]{1,4}:){3,6}(?:\d{1,3}\.){3}\d{1,3})(?![0-9A-Za-z:])/gi,
    replacement: IP,
  },
];

// Linear-time JWT redactor: scans each `eyJ…` run once (no backtracking on adversarial input,
// no payload-length cap, and catches identifier-prefixed embeddings like `jwt_eyJ…`) and redacts
// 3-segment `header.payload.signature` tokens while preserving dotted suffixes such as `.json`.
function redactJwts(text: string): string {
  return text.replace(JWT_RUN_RE, run => {
    if (!run.includes('.')) return run;
    let out = '';
    let pos = 0;
    while (pos < run.length) {
      if (run.startsWith(INTERNAL_READ_PROXY_JWT_PREFIX, pos)) {
        const firstDot = run.indexOf('.', pos);
        if (firstDot === -1) {
          out += run.slice(pos);
          break;
        }
        if (firstDot >= pos + INTERNAL_READ_PROXY_JWT_PREFIX.length + 1) {
          const secondDot = run.indexOf('.', firstDot + 1);
          if (secondDot === -1) {
            out += run.slice(pos);
            break;
          }
          if (secondDot >= firstDot + 2) {
            const thirdDot = run.indexOf('.', secondDot + 1);
            out += SECRET;
            if (thirdDot === -1) return out;
            out += '.';
            pos = thirdDot + 1;
            continue;
          }
        }
        out += run.slice(pos, firstDot + 1);
        pos = firstDot + 1;
        continue;
      }
      const nextEyj = run.indexOf(INTERNAL_READ_PROXY_JWT_PREFIX, pos + 1);
      if (nextEyj === -1) {
        out += run.slice(pos);
        break;
      }
      out += run.slice(pos, nextEyj);
      pos = nextEyj;
    }
    return out;
  });
}
function isSchemeChar(code: number, first: boolean): boolean {
  const alpha = (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
  if (first) return alpha;
  return alpha || (code >= 48 && code <= 57) || code === 43 || code === 45 || code === 46;
}

// Linear-time URL userinfo redactor (`scheme://user:pass@host` -> `scheme://[secret]@host`).
// Avoids catastrophic backtracking on long identifier runs without `://`, handles leading
// non-alpha punctuation (e.g. `-redis://`) by advancing to the first alpha in the scheme run,
// and redacts through the last `@` before the authority ends (handling `@`, `/`, `?`, `#` in
// raw error-string passwords when a `:` credential separator appears before the first `/`).
function redactUrlUserinfo(text: string): string {
  let sep = text.indexOf('://');
  if (sep === -1) return text;
  let out = '';
  let cursor = 0;
  // Furthest index already proven '@'-free inside an unbroken scan, keeping worst-case time O(n).
  let scannedNoAtUntil = 0;
  while (sep !== -1) {
    let schemeStart = sep;
    while (schemeStart > cursor && isSchemeChar(text.charCodeAt(schemeStart - 1), false)) {
      schemeStart -= 1;
    }
    while (schemeStart < sep && !isSchemeChar(text.charCodeAt(schemeStart), true)) {
      schemeStart += 1;
    }
    if (schemeStart < sep) {
      const afterSep = sep + 3;
      if (afterSep >= scannedNoAtUntil) {
        let lastAt = -1;
        let sawColonBeforeSlash = false;
        let sawSlash = false;
        let end = afterSep;
        for (let i = afterSep; i < text.length; i += 1) {
          end = i + 1;
          const ch = text[i];
          if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
            break;
          }
          if (ch === ':' && !sawSlash) {
            sawColonBeforeSlash = true;
          }
          if (ch === '@') {
            lastAt = i;
          } else if (
            (ch === '/' || ch === '?' || ch === '#' || ch === '"' || ch === "'") &&
            !sawColonBeforeSlash
          ) {
            break;
          } else if (ch === '/') {
            sawSlash = true;
          }
        }
        if (lastAt > afterSep) {
          out += text.slice(cursor, afterSep) + SECRET + '@';
          cursor = lastAt + 1;
          sep = text.indexOf('://', cursor);
          continue;
        }
        if (end > scannedNoAtUntil) {
          scannedNoAtUntil = end;
        }
      }
    }
    sep = text.indexOf('://', sep + 3);
  }
  return out + text.slice(cursor);
}
// RFC dot-atom atext specials plus the historical set, so valid local parts whose first or
// only characters are punctuation (`!#$%&'*+/=?^_`{|}~-`) are scanned instead of skipped.
const LOCAL_CHAR_RE = /^[\p{L}\p{N}\p{M}._%+\-!#$%&'*+/?^_`{|}~]$/u;
const MAX_EMAIL_LOCAL_PART_CHARS = 64;
const ASCII_LOCAL_CHAR = new Uint8Array(128);
for (let code = 0; code < ASCII_LOCAL_CHAR.length; code += 1) {
  ASCII_LOCAL_CHAR[code] = LOCAL_CHAR_RE.test(String.fromCharCode(code)) ? 1 : 0;
}
const DOMAIN_STICKY_RE = /[\p{L}\p{N}\p{M}-]+(?:\.[\p{L}\p{N}\p{M}-]+)*/uy;

const UNICODE_TLD_RE = /^(?:\p{L}\p{M}*){2,}$/u;
const UNICODE_TLD_LEADING_RE = /^((?:\p{L}\p{M}*){2,})/u;
const PUNYCODE_TLD_RE = /^xn--[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i;

function trimTrailingHyphens(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 45) end -= 1;
  return end === value.length ? value : value.slice(0, end);
}

/**
 * Returns the length of the valid email domain prefix in `domain`, or `null` when `domain` is not
 * an email domain (e.g. SHA-256 releases like `cloud-agent-wrapper@<hex>` or numeric SemVer
 * releases like `app@1.2.3`, `web@2.0.0-beta.1`, `app@1.2.3-rc1`). Accepts `localhost`, Unicode
 * letter+combining-mark TLDs (`.भारत`), ASCII IDN punycode TLDs (`xn--…`), and valid addresses
 * followed immediately by hyphen, dot, or digit suffixes (`person@example.com-note`,
 * `person@example.com-retry.2`, `person@example.com123`, `person@1.2.3-beta.example.com123`).
 */
function matchedEmailDomainLength(
  domain: string,
  encodedAt: boolean,
  exactDomainOnly: boolean
): number | null {
  if (encodedAt) return /\p{L}/u.test(domain) ? domain.length : null;
  if (domain.toLowerCase() === 'localhost') return domain.length;
  const rawLastDot = domain.lastIndexOf('.');
  if (rawLastDot > 0) {
    const rawTld = domain.slice(rawLastDot + 1);
    if (UNICODE_TLD_RE.test(rawTld) || PUNYCODE_TLD_RE.test(rawTld)) return domain.length;
  }
  if (exactDomainOnly) return null;
  const trimmed = trimTrailingHyphens(domain);
  if (trimmed.toLowerCase() === 'localhost') return trimmed.length;
  const lastDot = trimmed.lastIndexOf('.');
  if (lastDot <= 0) return null;
  const tld = trimmed.slice(lastDot + 1);
  if (UNICODE_TLD_RE.test(tld) || PUNYCODE_TLD_RE.test(tld)) return trimmed.length;
  let offset = 0;
  let best: number | null = null;
  while (offset < trimmed.length) {
    const dot = trimmed.indexOf('.', offset);
    if (dot === -1 || dot === 0) break;
    const nextDot = trimmed.indexOf('.', dot + 1);
    const labelEnd = nextDot === -1 ? trimmed.length : nextDot;
    const label = trimmed.slice(dot + 1, labelEnd);
    if (PUNYCODE_TLD_RE.test(label)) {
      best = labelEnd;
    } else {
      const leading = UNICODE_TLD_LEADING_RE.exec(label);
      if (leading !== null) best = dot + 1 + leading[1].length;
    }
    offset = labelEnd;
  }
  return best;
}

function findLocalStart(value: string, boundary: number, sepPos: number): number {
  let pos = sepPos;
  const floor = Math.max(boundary, sepPos - MAX_EMAIL_LOCAL_PART_CHARS);
  while (pos > floor) {
    const code = value.charCodeAt(pos - 1);
    if (code < 128) {
      if (ASCII_LOCAL_CHAR[code] === 0) break;
      pos -= 1;
      continue;
    }
    const step =
      code >= 0xdc00 &&
      code <= 0xdfff &&
      pos - 2 >= floor &&
      value.charCodeAt(pos - 2) >= 0xd800 &&
      value.charCodeAt(pos - 2) <= 0xdbff
        ? 2
        : 1;
    if (!LOCAL_CHAR_RE.test(value.slice(pos - step, pos))) break;
    pos -= step;
  }
  return pos;
}

/**
 * Redacts email-shaped substrings (real domains only, per `matchedEmailDomainLength`) to `[email]`.
 * Scans strictly left-to-right by separator (`@` / `%40`) in linear time with O(1) stack so
 * overlapping addresses (`user@host@example.com`, `bob@example.com-secret@evil.com`,
 * `alice%40example.com@host`) are scrubbed while SemVer and SHA release identifiers stay intact.
 */
export function redactEmailAddresses(
  value: string,
  options?: { exactDomainOnly?: boolean }
): string {
  const exactDomainOnly = options?.exactDomainOnly === true;
  let out = '';
  let cursor = 0;
  let boundary = 0;
  let scanFrom = 0;
  let nextAt = value.indexOf('@');
  let nextEnc = value.indexOf('%40');

  while (nextAt !== -1 || nextEnc !== -1) {
    if (nextAt !== -1 && nextAt < scanFrom) nextAt = value.indexOf('@', scanFrom);
    if (nextEnc !== -1 && nextEnc < scanFrom) nextEnc = value.indexOf('%40', scanFrom);
    if (nextAt === -1 && nextEnc === -1) break;
    const encodedAt = nextAt === -1 || (nextEnc !== -1 && nextEnc < nextAt);
    const sepPos = encodedAt ? nextEnc : nextAt;
    const sepLen = encodedAt ? 3 : 1;
    const domainStart = sepPos + sepLen;

    let localStart = findLocalStart(value, boundary, sepPos);
    // Quoted local part (`"user name"@host`, `"user@host"@host`): extend the span to the
    // opening quote (honoring `\"` escapes) when one closes exactly at the separator.
    if (sepPos > cursor && value[sepPos - 1] === '"') {
      // Cap the backward scan to 64 chars: a longer quoted local part is not a valid email
      // local part, and an uncapped rescan per `@` is quadratic on crafted quote runs. A quote
      // preceded by an odd number of backslashes is escaped and cannot open the local part.
      const quoteFloor = Math.max(cursor, sepPos - 1 - MAX_EMAIL_LOCAL_PART_CHARS);
      let quoteStart = -1;
      for (let i = sepPos - 2; i >= quoteFloor; i -= 1) {
        if (value[i] === '\n' || value[i] === '\r') break;
        if (value[i] === '"') {
          let backslashes = 0;
          for (let j = i - 1; j >= quoteFloor && value[j] === '\\'; j -= 1) backslashes += 1;
          if (backslashes % 2 === 0) {
            quoteStart = i;
            break;
          }
        }
      }
      if (quoteStart >= cursor && quoteStart < sepPos - 1) localStart = quoteStart;
    }
    if (localStart === sepPos) {
      scanFrom = domainStart;
      boundary = domainStart;
      continue;
    }

    DOMAIN_STICKY_RE.lastIndex = domainStart;
    const domainMatch = DOMAIN_STICKY_RE.exec(value);
    if (domainMatch === null) {
      scanFrom = domainStart;
      boundary = domainStart;
      continue;
    }

    const domain = domainMatch[0];
    const domainLength = matchedEmailDomainLength(domain, encodedAt, exactDomainOnly);
    if (domainLength !== null) {
      const end = domainStart + domainLength;
      out += value.slice(cursor, localStart) + INTERNAL_READ_PROXY_REDACTION_PLACEHOLDERS.email;
      // When a partial domain stopped right before a hyphen or dot delimiter (e.g.
      // `bob@example.com-secret@evil.com`), emit that delimiter and advance `boundary` past it
      // so an overlapping email in the suffix starts cleanly after the delimiter.
      const nextChar = domainLength < domain.length ? value.charCodeAt(end) : -1;
      if (nextChar === 45 || nextChar === 46) {
        out += value[end];
        cursor = end + 1;
        boundary = end + 1;
        scanFrom = end + 1;
      } else {
        cursor = end;
        boundary = end;
        scanFrom = end;
      }
    } else {
      scanFrom = domainStart;
      boundary = domainStart;
    }
  }
  return out + value.slice(cursor);
}

export function assignRedactedProperty(
  out: Record<string, unknown>,
  key: string,
  value: unknown,
  nextSuffix: Map<string, number>
): void {
  let targetKey = key;
  if (Object.prototype.hasOwnProperty.call(out, targetKey)) {
    let suffix = nextSuffix.get(key) ?? 2;
    while (Object.prototype.hasOwnProperty.call(out, `${key}#${suffix}`)) {
      suffix += 1;
    }
    targetKey = `${key}#${suffix}`;
    nextSuffix.set(key, suffix + 1);
  }
  if (targetKey === '__proto__') {
    Object.defineProperty(out, targetKey, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
    return;
  }
  out[targetKey] = value;
}

/**
 * Exact UTF-8 byte length of `text`, matching `new TextEncoder().encode(text).byteLength`
 * (lone surrogates encode as U+FFFD, 3 bytes), without allocating a `Uint8Array`.
 */
export function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

/** Replaces credentials, connection strings, DSNs, secret query values, and IP addresses. */
export function redactCredentials(text: string): string {
  let out = text.indexOf(INTERNAL_READ_PROXY_JWT_PREFIX) === -1 ? text : redactJwts(text);
  const firstColon = out.indexOf(':');
  const prefiltered = CREDENTIAL_PREFILTER_RE.test(out);
  // Every non-prefiltered tier requires a colon (`key: value`, quoted JSON fields, IPv6), so an
  // innocent string with neither a prefilter match nor a colon needs no tier scans.
  if (!prefiltered && firstColon === -1) return out;
  const hasSecondColon = firstColon !== -1 && out.indexOf(':', firstColon + 1) !== -1;
  let secretHint: boolean | undefined;
  const context: TierGuardContext = {
    firstColon,
    hasSecondColon,
    hasQuotes: out.indexOf('"') !== -1 || out.indexOf("'") !== -1,
    hasSecretHint: () => (secretHint ??= SECRET_HINT_RE.test(out)),
  };
  for (const tier of SENSITIVE_TIERS) {
    if (tier.prefiltered === true && !prefiltered) continue;
    if (!tier.guard(out, context)) continue;
    out = 'redact' in tier ? tier.redact(out) : out.replace(tier.pattern, tier.replacement);
  }
  return out.indexOf('://') !== -1 && out.indexOf('@') !== -1 ? redactUrlUserinfo(out) : out;
}

/** Replaces credentials, connection strings, DSNs, secret query values, emails, and IP addresses. */
export function redactSensitive(text: string): string {
  const credentials = redactCredentials(text);
  return credentials.indexOf('@') === -1 && credentials.indexOf('%40') === -1
    ? credentials
    : redactEmailAddresses(credentials);
}

const MAX_REDACT_DEPTH = 32;
const REDACT_MEMO_MAX_ENTRIES = 2048;
const REDACT_MEMO_MAX_TOTAL_CHARS = 512 * 1024;

/**
 * Wraps a redactor (defaulting to `redactSensitive`) with a bounded memo so repeated cell strings
 * in a large result are redacted once without letting the cache grow past its entry or character
 * budget.
 */
export function createMemoizedRedactor(
  redact: (text: string) => string = redactSensitive,
  maxEntries = REDACT_MEMO_MAX_ENTRIES,
  maxTotalChars = REDACT_MEMO_MAX_TOTAL_CHARS
): (text: string) => string {
  const entries = new Map<string, string>();
  let totalChars = 0;
  return text => {
    const hit = entries.get(text);
    if (hit !== undefined) return hit;
    const redacted = redact(text);
    const chars = text.length + redacted.length;
    if (entries.size < maxEntries && totalChars + chars <= maxTotalChars) {
      entries.set(text, redacted);
      totalChars += chars;
    }
    return redacted;
  };
}

/**
 * Applies `redactSensitive` to every string (keys included) of a parsed JSON value. Values nested
 * deeper than 32 levels are replaced rather than returned unredacted.
 */
export function redactSensitiveDeep(
  value: unknown,
  depth = 0,
  redact: (text: string) => string = redactSensitive
): unknown {
  if (typeof value === 'string') return redact(value);
  if (value === null || typeof value !== 'object') return value;
  if (depth >= MAX_REDACT_DEPTH) return INTERNAL_READ_PROXY_REDACTION_PLACEHOLDERS.truncated;
  if (Array.isArray(value)) return value.map(item => redactSensitiveDeep(item, depth + 1, redact));
  const out: Record<string, unknown> = {};
  const nextSuffix = new Map<string, number>();
  for (const [key, item] of Object.entries(value)) {
    assignRedactedProperty(
      out,
      redact(key),
      isSensitiveFieldKey(key) && item !== null && item !== undefined
        ? SECRET
        : redactSensitiveDeep(item, depth + 1, redact),
      nextSuffix
    );
  }
  return out;
}

// Verbatim (`@'…'`, `@"…"`) and obfuscated (`h'…'`) literals, then quoted strings, then numbers.
// A literal left open (a truncated or malformed request) runs to the end of the text.
const STRING_LITERAL_RE =
  /(?:(?:\b[hHeEbBxXuU]|@|\b[uU]&)'|(?<!\w)')(?:[^'\\]|\\[\s\S]|'')*(?:'|\\?$)|(?:\b[hH]|@)?"(?:[^"\\]|\\[\s\S])*(?:"|\\?$)/g;
const NUMBER_LITERAL_RE = /\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b/g;

/**
 * An audit-safe preview of a request (APL, SQL, a path): secrets redacted, single/double-quoted
 * string literals and numeric literals replaced with `?`, whitespace collapsed, and truncated to
 * `maxChars`. Dollar-quoted SQL literals (`$tag$...$tag$`) are not matched as a single literal by
 * `STRING_LITERAL_RE`: their contents remain subject to secret redaction, quoted-substring
 * matching, and numeric literal replacement.
 */
export function redactLiteralPreview(
  text: string,
  maxChars = INTERNAL_READ_PROXY_REQUEST_PREVIEW_MAX_CHARS
): string {
  // Bound the scan window while dropping any partial non-whitespace token straddling the cutoff,
  // then re-apply redaction on the collapsed preview so truncated fragments never leak.
  const windowLen = maxChars * 4;
  const bounded =
    text.length > windowLen ? text.slice(0, windowLen).replace(/[^\s'"]+$/, '') : text;
  const collapsed = redactSensitive(bounded.replace(STRING_LITERAL_RE, '?'))
    .replace(NUMBER_LITERAL_RE, '?')
    .replace(/\s+/g, ' ')
    .trim();
  return redactSensitive(collapsed).slice(0, maxChars);
}

const DEFAULT_RETRY_AFTER_SECONDS = 10;

const HTTP_DATE_RE =
  /^(?:(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d{2}:\d{2}:\d{2} GMT|(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), \d{2}-(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)-\d{2} \d{2}:\d{2}:\d{2} GMT|(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (?: \d|\d{2}) \d{2}:\d{2}:\d{2} \d{4})$/;

function retryAfterSeconds(header: string | null | undefined): number | undefined {
  if (header == null) return undefined;
  const trimmed = header.trim();
  // A delay too large for a number is still a delay: clamp it like any other large value.
  if (/^\d+$/.test(trimmed)) return Math.min(3600, Math.max(1, Number(trimmed)));
  if (!HTTP_DATE_RE.test(trimmed)) return undefined;
  const dateMs = Date.parse(trimmed.endsWith('GMT') ? trimmed : `${trimmed} GMT`);
  if (!Number.isFinite(dateMs)) return undefined;
  return Math.min(3600, Math.max(1, Math.ceil((dateMs - Date.now()) / 1000)));
}

/** Maps a non-2xx upstream status to the refusal the route answers. */
export function mapUpstreamStatus(
  status: number,
  retryAfterHeader?: string | null,
  fallbackRetryAfterHeader?: string | null
): InternalReadProxyServiceError {
  if (status === 401 || status === 403) {
    return {
      status: 'query_error',
      code: 'upstream_denied',
      message: 'upstream refused the read credential',
    };
  }
  if (status === 404) return { status: 'not_found' };
  if (status >= 400 && status < 500 && status !== 429) {
    return {
      status: 'query_error',
      code: `upstream_${status}`,
      message: 'upstream rejected the request',
    };
  }
  return {
    status: 'unavailable',
    retryAfterSeconds:
      retryAfterSeconds(retryAfterHeader) ??
      retryAfterSeconds(fallbackRetryAfterHeader) ??
      DEFAULT_RETRY_AFTER_SECONDS,
  };
}
