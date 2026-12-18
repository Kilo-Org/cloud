import { stsBrokerProof, type Env } from './env';
import {
  SecretUnavailableError,
  workerSecretsFor,
  type SecretsExecutionContext,
} from '@kilocode/secrets-client';
import { readBoundedBody as readSharedBoundedBody } from '@kilocode/worker-utils';
import {
  INTERNAL_READ_PROXY_REQUEST_PREVIEW_MAX_CHARS,
  type InternalReadProxyServiceError,
} from '@kilocode/sts-contracts';
import { z } from 'zod';

/** Read-only upstream credentials the STS policy grants this Worker. */
export type InternalReadProxySecretName =
  | 'IRP_AXIOM_QUERY_TOKEN'
  | 'IRP_AXIOM_AUDIT_READ_TOKEN'
  | 'IRP_SENTRY_READ_TOKEN'
  | 'IRP_POSTHOG_READ_TOKEN'
  | 'IRP_R2_ACCESS_KEY_ID'
  | 'IRP_R2_SECRET_ACCESS_KEY'
  | 'IRP_CF_AE_READ_TOKEN'
  | 'IRP_CF_BILLING_READ_TOKEN'
  | 'IRP_VERCEL_BILLING_TOKEN'
  | 'IRP_AWS_COST_ACCESS_KEY_ID'
  | 'IRP_AWS_COST_SECRET_ACCESS_KEY'
  | 'IRP_PYLON_READ_TOKEN'
  | 'IRP_DO_RPC_HMAC_KEY'
  | 'IRP_DO_RPC_HMAC_KEY_PREVIOUS';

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
  } catch {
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
  } catch {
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
  deadlineMs: number
): Promise<BoundedRead> {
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
  const read = await readSharedBoundedBody(message.body, maxBytes, { deadlineMs: remainingMs });
  if (read.ok) return read;
  const kind =
    read.reason === 'timeout' ? 'timeout' : read.reason === 'too_large' ? 'too_large' : 'failed';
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
  deadlineMs: number
): Promise<
  | { ok: true; bytes: Uint8Array }
  | { ok: false; kind: 'response_too_large' | 'timeout' | 'unavailable' }
> {
  const read = await readBoundedBody(res, maxBytes, deadlineMs);
  return read.ok ? read : { ok: false, kind: RESPONSE_READ_FAILURES[read.kind] };
}

const SECRET = '[secret]';
const IP = '[ip]';

type PatternTier =
  | { guard: (text: string) => boolean; pattern: RegExp; replacement: string }
  | { guard: (text: string) => boolean; scan: (text: string) => string };
const SECRET_HINT_RE = /token|secret|password|passwd|key|authorization|cookie|credential|session/i;
// Sensitive-key test applied to a maximal [A-Za-z0-9_.-]+ run (sliced once per run). The
// alternation contains no overlapping quantifiers, so testing a run is linear in its length.
const SENSITIVE_KEY_RE =
  /token|secret|password|passwd|api[_-]?key|access[_-]?key|private[_-]?key|client[_-]?secret|authorization|cookie|credential|session[_-]?id/i;

function isKeyCharCode(code: number): boolean {
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95 ||
    code === 46 ||
    code === 45
  );
}

function isWhitespaceCode(code: number): boolean {
  return (
    code === 32 ||
    (code >= 9 && code <= 13) ||
    code === 160 ||
    code === 5760 ||
    (code >= 8192 && code <= 8202) ||
    code === 8232 ||
    code === 8233 ||
    code === 8239 ||
    code === 8287 ||
    code === 12288 ||
    code === 65279
  );
}

function skipWhitespace(text: string, pos: number): number {
  let p = pos;
  while (p < text.length && isWhitespaceCode(text.charCodeAt(p))) p += 1;
  return p;
}

function isSensitiveKeyRun(text: string, start: number, end: number): boolean {
  return SENSITIVE_KEY_RE.test(text.slice(start, end));
}

/**
 * Finds the next unescaped `quote` at or after `from`, escaping being `\` + any char consumed
 * as a pair (matching `(?:[^"\\]|\\[\s\S])*`). Watermarked: a scan proves the first closing
 * quote (or its absence) for every start between its own start and that quote, since each
 * start follows a quote char and so backslash runs are entered fresh, keeping scans O(n).
 */
function makeClosingQuoteFinder(text: string, quote: string) {
  let scannedFrom = -1;
  let result = -1;
  let scannedToEnd = false;
  return (from: number): number => {
    if (scannedFrom !== -1 && from >= scannedFrom && (scannedToEnd || from <= result)) {
      return result;
    }
    let pos = from;
    while (pos < text.length) {
      const ch = text[pos];
      if (ch === '\\') {
        pos += 2;
        continue;
      }
      if (ch === quote) {
        scannedFrom = from;
        result = pos;
        scannedToEnd = false;
        return pos;
      }
      pos += 1;
    }
    scannedFrom = from;
    result = -1;
    scannedToEnd = true;
    return -1;
  };
}

/** Linear-time replacement for the quoted-JSON tier: `"key"\\s*:\\s*"value"` -> `"key":"[secret]"`. */
function redactQuotedJsonKeys(text: string): string {
  const findClosing = makeClosingQuoteFinder(text, '"');
  let out = '';
  let cursor = 0;
  let i = text.indexOf('"');
  while (i !== -1) {
    const runStart = i + 1;
    let runEnd = runStart;
    while (runEnd < text.length && isKeyCharCode(text.charCodeAt(runEnd))) runEnd += 1;
    if (runEnd > runStart && text[runEnd] === '"') {
      const colon = skipWhitespace(text, runEnd + 1);
      if (text[colon] === ':') {
        const valueQuote = skipWhitespace(text, colon + 1);
        if (text[valueQuote] === '"') {
          const close = findClosing(valueQuote + 1);
          if (close !== -1 && isSensitiveKeyRun(text, runStart, runEnd)) {
            out +=
              text.slice(cursor, i) + '"' + text.slice(runStart, runEnd) + '":"' + SECRET + '"';
            cursor = close + 1;
            i = text.indexOf('"', cursor);
            continue;
          }
        }
      }
    }
    i = text.indexOf('"', i + 1);
  }
  return out + text.slice(cursor);
}

/**
 * Finds the `\"` closing an escaped-JSON value: the first `\"` at a unit boundary (lazy
 * matching prefers the terminator over consuming `\"` as an escape pair), with the same
 * watermarking as `makeClosingQuoteFinder`. A bare `"` at a unit boundary fails the value.
 */
function makeClosingEscapedFinder(text: string) {
  let scannedFrom = -1;
  let result = -1;
  let scannedToEnd = false;
  return (from: number): number => {
    if (scannedFrom !== -1 && from >= scannedFrom && (scannedToEnd || from <= result)) {
      return result;
    }
    let pos = from;
    while (pos < text.length) {
      if (text.startsWith('\\"', pos)) {
        scannedFrom = from;
        result = pos;
        scannedToEnd = false;
        return pos;
      }
      const ch = text[pos];
      if (ch === '\\') {
        pos += 2;
        continue;
      }
      if (ch === '"') return -1;
      pos += 1;
    }
    scannedFrom = from;
    result = -1;
    scannedToEnd = true;
    return -1;
  };
}

/** Linear-time replacement for the escaped-JSON tier: `\\"key\\"\\s*:\\s*\\"value\\"` -> `\\"key\\":\\"[secret]\\"` . */
function redactEscapedJsonKeys(text: string): string {
  const findClosing = makeClosingEscapedFinder(text);
  let out = '';
  let cursor = 0;
  let i = text.indexOf('\\"');
  while (i !== -1) {
    const runStart = i + 2;
    let runEnd = runStart;
    while (runEnd < text.length && isKeyCharCode(text.charCodeAt(runEnd))) runEnd += 1;
    if (runEnd > runStart && text.startsWith('\\"', runEnd)) {
      const colon = skipWhitespace(text, runEnd + 2);
      if (text[colon] === ':') {
        const valueStart = skipWhitespace(text, colon + 1);
        if (text.startsWith('\\"', valueStart)) {
          const close = findClosing(valueStart + 2);
          if (close !== -1 && isSensitiveKeyRun(text, runStart, runEnd)) {
            out +=
              text.slice(cursor, i) +
              '\\"' +
              text.slice(runStart, runEnd) +
              '\\":\\"' +
              SECRET +
              '\\"';
            cursor = close + 2;
            i = text.indexOf('\\"', cursor);
            continue;
          }
        }
      }
    }
    i = text.indexOf('\\"', i + 1);
  }
  return out + text.slice(cursor);
}

function isAuthSchemeAt(text: string, pos: number): boolean {
  const word = text.slice(pos, pos + 8).toLowerCase();
  if (word.startsWith('bearer')) return isWhitespaceCode(text.charCodeAt(pos + 6));
  if (word.startsWith('basic')) return isWhitespaceCode(text.charCodeAt(pos + 5));
  return false;
}

function isStandalonePlaceholderAt(text: string, pos: number): boolean {
  for (const placeholder of ['[secret]', '[email]', '[ip]']) {
    if (text.slice(pos, pos + placeholder.length).toLowerCase() === placeholder) {
      const next = text.charCodeAt(pos + placeholder.length);
      return !(
        (next >= 48 && next <= 57) ||
        (next >= 65 && next <= 90) ||
        (next >= 97 && next <= 122) ||
        next === 95 ||
        next === 45
      );
    }
  }
  return false;
}

/**
 * Linear-time replacement for the bare `key: value` tier, anchored on each `:` and expanding
 * backwards to the maximal key run (checked once against the keyword alternation). Value
 * alternatives mirror the regex: double/single-quoted (falling back to a bare token when
 * unclosed), `[...]` plus tail, or a bare `[^\s,;}\]]+` token.
 */
function redactBareKeyValues(text: string): string {
  const findDoubleClosing = makeClosingQuoteFinder(text, '"');
  const findSingleClosing = makeClosingQuoteFinder(text, "'");
  let noBracketFrom = -1;
  let out = '';
  let cursor = 0;
  let colon = text.indexOf(':');
  while (colon !== -1) {
    let runEnd = colon;
    while (runEnd > 0 && isWhitespaceCode(text.charCodeAt(runEnd - 1))) runEnd -= 1;
    let runStart = runEnd;
    while (runStart > 0 && isKeyCharCode(text.charCodeAt(runStart - 1))) runStart -= 1;
    if (runEnd > runStart && runStart >= cursor && isSensitiveKeyRun(text, runStart, runEnd)) {
      const valueStart = skipWhitespace(text, colon + 1);
      if (
        valueStart < text.length &&
        !isAuthSchemeAt(text, valueStart) &&
        !isStandalonePlaceholderAt(text, valueStart)
      ) {
        let end = -1;
        const first = text[valueStart];
        if (first === '"') {
          const close = findDoubleClosing(valueStart + 1);
          if (close !== -1) end = close + 1;
        } else if (first === "'") {
          const close = findSingleClosing(valueStart + 1);
          if (close !== -1) end = close + 1;
        } else if (first === '[' && (noBracketFrom === -1 || valueStart < noBracketFrom)) {
          const closeBracket = text.indexOf(']', valueStart + 1);
          if (closeBracket === -1) {
            noBracketFrom = valueStart + 1;
          } else {
            end = closeBracket + 1;
            while (end < text.length) {
              const code = text.charCodeAt(end);
              if (isWhitespaceCode(code) || code === 44 || code === 59 || code === 125) break;
              end += 1;
            }
          }
        }
        if (end === -1) {
          end = valueStart;
          while (end < text.length) {
            const code = text.charCodeAt(end);
            if (isWhitespaceCode(code) || code === 44 || code === 59 || code === 125 || code === 93)
              break;
            end += 1;
          }
        }
        if (end > valueStart) {
          out += text.slice(cursor, runStart) + text.slice(runStart, runEnd) + ':' + SECRET;
          cursor = end;
          colon = text.indexOf(':', cursor);
          continue;
        }
      }
    }
    colon = text.indexOf(':', colon + 1);
  }
  return out + text.slice(cursor);
}
const SENSITIVE_TIERS: ReadonlyArray<PatternTier> = [
  {
    guard: text =>
      text.indexOf('kilo_irp_') !== -1 ||
      text.indexOf('xaat-') !== -1 ||
      text.indexOf('xapt-') !== -1 ||
      text.indexOf('sntry') !== -1 ||
      text.indexOf('phx_') !== -1,
    pattern:
      /kilo_irp_[a-z0-9-]+_[A-Za-z0-9_-]+|xaat-[A-Za-z0-9_-]+|xapt-[A-Za-z0-9_-]+|sntry[su]_[A-Za-z0-9_=-]+|phx_[A-Za-z0-9_-]+/g,
    replacement: SECRET,
  },
  {
    // UTS PATs and org bot keys (`services/uts/src/pat/format.ts`): prefix + 43-char body +
    // 6-char checksum. The prefix alone is distinctive enough to match partial forms.
    guard: text => text.indexOf('kilo_pat_') !== -1 || text.indexOf('kilo_bot_') !== -1,
    pattern: /kilo_(?:pat|bot)_[A-Za-z0-9_-]+/g,
    replacement: SECRET,
  },
  {
    guard: text => text.indexOf('sk-') !== -1,
    pattern: /sk-[A-Za-z0-9_-]{16,}/g,
    replacement: SECRET,
  },
  {
    // Quoted/serialized JSON credential fields (`"token":"…"`, `\"password\":\"…\"`, and bare
    // `token: …`): the value is consumed whole (escapes included) so serialized JSON nested in
    // a telemetry string under an innocent key cannot smuggle credentials past the scrubber.
    guard: text => text.indexOf(':') !== -1 && SECRET_HINT_RE.test(text),
    scan: redactQuotedJsonKeys,
  },
  {
    guard: text =>
      text.indexOf(':') !== -1 && text.indexOf('\\"') !== -1 && SECRET_HINT_RE.test(text),
    scan: redactEscapedJsonKeys,
  },
  {
    // Whole-line Cookie/Set-Cookie headers: the bare tier below stops at the first `;`, which
    // would leave every subsequent cookie in the header readable.
    guard: text => /cookie/i.test(text),
    pattern: /\b(?:cookie|set-cookie)[ \t]*[:=][^\r\n]*/gi,
    replacement: SECRET,
  },
  {
    // Whole-line Authorization headers whose value is not a Bearer/Basic scheme (those keep
    // their scheme via the dedicated tier below).
    guard: text => /authorization/i.test(text),
    pattern: /\b((?:proxy-)?authorization[ \t]*:[ \t]*)(?![ \t]*(?:Bearer|Basic)\s)[^\r\n]+/gi,
    replacement: `$1${SECRET}`,
  },
  {
    guard: text => text.indexOf(':') !== -1 && SECRET_HINT_RE.test(text),
    // Scanner lookaheads keep the dedicated auth-scheme tier (`Authorization: Bearer …`,
    // handled below) and already-complete placeholders (`[secret]` as the whole value)
    // intact; a placeholder with a tail (`[secret]tail`) is still consumed whole.
    scan: redactBareKeyValues,
  },
  {
    guard: text => text.indexOf('ghp_') !== -1 || text.indexOf('github_pat_') !== -1,
    pattern: /ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}/g,
    replacement: SECRET,
  },
  {
    guard: text => text.length >= 7 && /(?:bearer|basic)\s/i.test(text),
    pattern: /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi,
    replacement: `$1 ${SECRET}`,
  },
  {
    guard: text => text.indexOf('://') !== -1,
    // Connection strings and Sentry DSNs (`https://<public key>@<host>/<project id>`).
    pattern: /postgres(?:ql)?:\/\/[^\s'"]+|https?:\/\/[0-9a-f]+@[^/\s]+\/\d+/gi,
    replacement: SECRET,
  },
  {
    guard: text => text.indexOf('=') !== -1,
    pattern:
      /(?:([?&#])([A-Za-z0-9_.-]*(?:token|key|secret|signature|password|code)=)(?:"(?:[^"\\]|\\[\s\S])*(?:"|\\?$)|'(?:[^'\\]|\\[\s\S])*(?:'|\\?$)|[^&\s#'"]*)|(^|[;\s])([A-Za-z0-9_.-]*(?:token|key|secret|signature|password|code)=)(?:"(?:[^"\\]|\\[\s\S])*(?:"|\\?$)|'(?:[^'\\]|\\[\s\S])*(?:'|\\?$)|[^&\s#'";]*))/gi,
    replacement: `$1$2$3$4${SECRET}`,
  },
  {
    guard: text => text.indexOf('.') !== -1 && /\d/.test(text),
    // No \b anchors: an address embedded against word characters (`x1.2.3.4y`) is still an
    // address. Digit/dot lookarounds keep longer dotted runs and version-like tails intact
    // unless the whole run is exactly an IPv4 (octet range checked in the replacer below via
    // the dedicated pass in `redactCredentials`).
    pattern: /(?<![\d.])(?:\d{1,3}\.){3}\d{1,3}(?![\d.])/g,
    replacement: IP,
  },
  {
    guard: text => {
      const firstColon = text.indexOf(':');
      return firstColon !== -1 && text.indexOf(':', firstColon + 1) !== -1;
    },
    pattern:
      /(?<![0-9A-Za-z:.])(?:(?:[0-9a-f]{1,4}:){7}[0-9a-f]{1,4}|(?:[0-9a-f]{1,4}:){1,7}:|(?:[0-9a-f]{1,4}:){1,6}:(?:[0-9a-f]{1,4}(?::[0-9a-f]{1,4}){0,5})?|::(?:[0-9a-f]{1,4}:){0,6}[0-9a-f]{1,4}|(?:[0-9a-f]{1,4}:){3,6}(?:\d{1,3}\.){3}\d{1,3})(?![0-9A-Za-z:])/gi,
    replacement: IP,
  },
];

// Linear-time JWT redactor: scans each `eyJ…` run once (no backtracking on adversarial input,
// no payload-length cap, and catches identifier-prefixed embeddings like `jwt_eyJ…`) and redacts
// 3-segment `header.payload.signature` tokens while preserving dotted suffixes such as `.json`.
const JWT_RUN_RE = /eyJ[A-Za-z0-9_.-]+/g;

function redactJwts(text: string): string {
  return text.replace(JWT_RUN_RE, run => {
    if (!run.includes('.')) return run;
    let out = '';
    let pos = 0;
    while (pos < run.length) {
      if (run.startsWith('eyJ', pos)) {
        const firstDot = run.indexOf('.', pos);
        if (firstDot === -1) {
          out += run.slice(pos);
          break;
        }
        if (firstDot >= pos + 4) {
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
      const nextEyj = run.indexOf('eyJ', pos + 1);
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
  while (pos > boundary) {
    const code = value.charCodeAt(pos - 1);
    const step =
      code >= 0xdc00 &&
      code <= 0xdfff &&
      pos - 2 >= boundary &&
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
      const quoteFloor = Math.max(cursor, sepPos - 1 - 64);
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
      out += value.slice(cursor, localStart) + '[email]';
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
  Object.defineProperty(out, targetKey, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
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
  let out = text.indexOf('eyJ') === -1 ? text : redactJwts(text);
  for (const tier of SENSITIVE_TIERS) {
    if (!tier.guard(out)) continue;
    out = 'scan' in tier ? tier.scan(out) : out.replace(tier.pattern, tier.replacement);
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

/** Key-aware credential test shared by the telemetry scrubbers (object keys, parsed or not). */
const SENSITIVE_FIELD_KEY_RE =
  /(?:token|secret|password|passwd|passphrase|api[_-]?key|access[_-]?key|private[_-]?key|client[_-]?secret|authorization|auth[_-]?header|cookie|set[_-]?cookie|credential|jwt|session[_-]?id|connection[_-]?string|database[_-]?url|dsn)/i;
export function isSensitiveFieldKey(key: string): boolean {
  if (!SENSITIVE_FIELD_KEY_RE.test(key)) return false;
  // Count/total metrics (`token_count`, `secret_total` is still secret-bearing) stay visible:
  // a trailing count segment with no harder secret segment is a measurement, not a credential.
  const lower = key.toLowerCase();
  if (
    /(?:^|[_-])(?:count|total|sum|avg|number)$/.test(lower) &&
    !/(?:secret|password|passwd|credential|authorization|cookie|jwt|dsn|[_-]?key(?:$|[_-]))/.test(
      lower
    )
  )
    return false;
  if (/^(?:prompt|completion|cached|input|output|reasoning|total)[_-]tokens$/.test(lower))
    return false;
  if (
    /(?:^|[_-])mode$/.test(lower) &&
    !/(?:secret|password|passwd|credential|cookie|jwt|dsn|[_-]?key(?:$|[_-]))/.test(lower)
  )
    return false;
  return true;
}

/**
 * Applies `redactSensitive` to every string (keys included) of a parsed JSON value. Values nested
 * deeper than 32 levels are replaced rather than returned unredacted.
 */
export function redactSensitiveDeep(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') return redactSensitive(value);
  if (value === null || typeof value !== 'object') return value;
  if (depth >= MAX_REDACT_DEPTH) return '[truncated]';
  if (Array.isArray(value)) return value.map(item => redactSensitiveDeep(item, depth + 1));
  const out: Record<string, unknown> = {};
  const nextSuffix = new Map<string, number>();
  for (const [key, item] of Object.entries(value)) {
    assignRedactedProperty(
      out,
      redactSensitive(key),
      isSensitiveFieldKey(key) && item !== null && item !== undefined
        ? SECRET
        : redactSensitiveDeep(item, depth + 1),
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
 * An audit-safe preview of a request (APL, SQL, a path): secrets redacted, every string and
 * numeric literal replaced with `?`, whitespace collapsed, and truncated to `maxChars`.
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
