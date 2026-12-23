import { stsBrokerProof, type Env } from './env';
import {
  assignRedactedProperty,
  isSensitiveFieldKey,
  redactCredentials,
  redactEmailAddresses,
  redactSensitive,
  redactSensitiveDeep,
  utf8ByteLength,
} from './redaction';
import {
  SecretUnavailableError,
  workerSecretsFor,
  type SecretsExecutionContext,
} from '@kilocode/secrets-client';
import { readBoundedBody as readSharedBoundedBody } from '@kilocode/worker-utils';
import {
  INTERNAL_READ_PROXY_CREDENTIAL_PREFIX_PATTERN,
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
  | 'IRP_CF_PPROF_READ_TOKEN'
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

export {
  assignRedactedProperty,
  isSensitiveFieldKey,
  redactCredentials,
  redactEmailAddresses,
  redactSensitive,
  redactSensitiveDeep,
  utf8ByteLength,
};

// Canonical credential-prefix matcher shared by query guards and audit scrubbers.
export function hasCredentialPrefix(text: string): boolean {
  return INTERNAL_READ_PROXY_CREDENTIAL_PREFIX_PATTERN.test(text);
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
