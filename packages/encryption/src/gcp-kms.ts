import { z } from 'zod';
import {
  ENCRYPTED_ENVELOPE_ALGORITHM,
  ENCRYPTED_ENVELOPE_VERSION,
  type EncryptedEnvelope,
} from './envelope-constants';
import { GCP_BEARER_TOKEN_PATTERN, type GcpAccessTokenSource, type GcpFetch } from './gcp-kms-auth';
import {
  GcpKmsAuthError,
  GcpKmsConfigurationError,
  GcpKmsError,
  GcpKmsFormatError,
  GcpKmsIntegrityError,
  GcpKmsRejectedError,
  GcpKmsTransientError,
} from './gcp-kms-errors';

/**
 * GCP Cloud KMS envelope primitive (`IMP-19`, Phase 1: expand + dual-read).
 *
 * The payload is encrypted locally with AES-256-GCM under a fresh 32-byte DEK
 * and a standard 12-byte IV. The DEK is wrapped by Cloud KMS, which receives the
 * row-identity AAD natively. A stolen database dump therefore yields neither the
 * payload nor the DEK, and a ciphertext moved to another row fails authentication
 * in both layers.
 *
 * The existing RSA-OAEP (`rsa-aes-256-gcm`) path is untouched. `decryptDualEnvelope`
 * reads both formats, so a table can migrate row by row while every reader keeps
 * working: expand (write new), verify (dual-read), contract (drop the RSA key).
 */

/**
 * The canonical Cloud KMS key ring and CryptoKey catalog for `kilocode`.
 * Every service derives its key resource names from this one definition.
 */
export const KILO_KMS_KEY_RING = 'projects/kilocode/locations/europe-west3/keyRings/kilo-envelopes';

export const KILO_KMS_KEY_NAMES = {
  'scm-oauth': `${KILO_KMS_KEY_RING}/cryptoKeys/scm-oauth`,
  'slack-oauth': `${KILO_KMS_KEY_RING}/cryptoKeys/slack-oauth`,
  'byoc-credentials': `${KILO_KMS_KEY_RING}/cryptoKeys/byoc-credentials`,
  'cloud-agent-env': `${KILO_KMS_KEY_RING}/cryptoKeys/cloud-agent-env`,
  'kiloclaw-env': `${KILO_KMS_KEY_RING}/cryptoKeys/kiloclaw-env`,
} as const;

export type KiloKmsKeyName = keyof typeof KILO_KMS_KEY_NAMES;

export const GCP_KMS_ENVELOPE_SCHEME = 'gcp-kms-aes-256-gcm';
export const GCP_KMS_ENVELOPE_VERSION = 1;
export const GCP_KMS_IV_BYTES = 12;
export const GCP_KMS_TAG_BYTES = 16;
const DEK_BYTES = 32;
const AAD_MAX_BYTES = 65_536;
const KMS_BASE_URL = 'https://cloudkms.googleapis.com/v1';
const KMS_FETCH_TIMEOUT_MS = 10_000;
const KMS_MAX_ATTEMPTS = 3;
const KMS_BASE_RETRY_DELAY_MS = 100;
const KMS_MAX_RETRY_DELAY_MS = 5_000;
const KMS_MAX_RESPONSE_CHARS = 1_048_576;

const RESOURCE_COMPONENT = '[A-Za-z0-9_-]+';
const CRYPTO_KEY_NAME_PATTERN = new RegExp(
  `^projects/${RESOURCE_COMPONENT}/locations/${RESOURCE_COMPONENT}/keyRings/${RESOURCE_COMPONENT}/cryptoKeys/${RESOURCE_COMPONENT}$`,
  'u'
);
const CRYPTO_KEY_VERSION_NAME_PATTERN = new RegExp(
  `^projects/${RESOURCE_COMPONENT}/locations/${RESOURCE_COMPONENT}/keyRings/${RESOURCE_COMPONENT}/cryptoKeys/${RESOURCE_COMPONENT}/cryptoKeyVersions/[1-9][0-9]*$`,
  'u'
);

const base64Schema = z
  .string()
  .regex(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u);

const crc32cTextSchema = z.string().regex(/^(?:0|[1-9][0-9]*)$/u);

const cryptoKeyNameSchema = z
  .string()
  .regex(CRYPTO_KEY_NAME_PATTERN, 'must name a canonical Cloud KMS CryptoKey');

const cryptoKeyVersionNameSchema = z
  .string()
  .regex(CRYPTO_KEY_VERSION_NAME_PATTERN, 'must name a canonical Cloud KMS CryptoKeyVersion');

function base64Bytes(value: string): Uint8Array<ArrayBuffer> {
  const buffer = Buffer.from(value, 'base64');
  // Return a plain Uint8Array view so callers keep standard `.slice()` copy
  // semantics (Buffer#slice returns a view), without copying the decoded bytes.
  return new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
}

/**
 * Decoded byte length of a canonical padded RFC 4648 base64 string. Callers must
 * validate the value with `base64Schema` first so length and padding are exact.
 */
function base64ByteLength(value: string): number {
  if (value.length === 0) return 0;
  const padding = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0;
  return (value.length * 3) / 4 - padding;
}

function encodeBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64');
}

/**
 * Stored envelope. `kmsKeyVersionName` pins the exact key version that wrapped
 * the DEK, so a later rotation never strands a row. `ciphertext` and `tag` are
 * separate so the 12-byte IV and 16-byte tag stay explicit on disk.
 */
export const gcpKmsEnvelopeSchema = z.strictObject({
  scheme: z.literal(GCP_KMS_ENVELOPE_SCHEME),
  version: z.literal(GCP_KMS_ENVELOPE_VERSION),
  kmsKeyVersionName: cryptoKeyVersionNameSchema,
  wrappedDek: base64Schema.min(1).max(8_192),
  iv: base64Schema.refine(value => base64ByteLength(value) === GCP_KMS_IV_BYTES, {
    message: `iv must be ${GCP_KMS_IV_BYTES} bytes`,
  }),
  tag: base64Schema.refine(value => base64ByteLength(value) === GCP_KMS_TAG_BYTES, {
    message: `tag must be ${GCP_KMS_TAG_BYTES} bytes`,
  }),
  ciphertext: base64Schema,
});

export type GcpKmsEnvelope = z.infer<typeof gcpKmsEnvelopeSchema>;

function describeIssues(error: z.ZodError): string {
  return error.issues
    .map(issue => `${issue.path.map(String).join('.')}: ${issue.message}`)
    .join('; ');
}

export function parseGcpKmsEnvelope(value: unknown): GcpKmsEnvelope {
  let candidate = value;
  if (typeof value === 'string') {
    try {
      candidate = JSON.parse(value) as unknown;
    } catch {
      throw new GcpKmsFormatError('Invalid GCP KMS envelope: expected serialized JSON');
    }
  }

  const parsed = gcpKmsEnvelopeSchema.safeParse(candidate);
  if (!parsed.success) {
    throw new GcpKmsFormatError(`Invalid GCP KMS envelope: ${describeIssues(parsed.error)}`);
  }
  return parsed.data;
}

/**
 * CRC32C (Castagnoli) as Google Cloud KMS uses it for request and response
 * integrity. Returned as an unsigned 32-bit number; the JSON API carries the
 * int64 value as a decimal string.
 */
const CRC32C_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let crc = index;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc & 1) === 1 ? (crc >>> 1) ^ 0x82f63b78 : crc >>> 1;
    }
    table[index] = crc >>> 0;
  }
  return table;
})();

export function crc32c(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc = CRC32C_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function crc32cText(bytes: Uint8Array): string {
  return String(crc32c(bytes));
}

/**
 * A DEK already wrapped by Cloud KMS under one AAD. `seal` runs AES-256-GCM locally
 * with no network call, so a caller can wrap before a provider exchange or a database
 * lock and seal inside it. The handle is one-shot: `seal` zeroes the DEK when it
 * finishes, and `wipe` zeroes it when the caller abandons the write. A second `seal`,
 * or a `seal` after `wipe`, throws `GcpKmsConfigurationError`.
 */
export type PreparedGcpKmsSeal = {
  /** Returns the serialized `GcpKmsEnvelope` JSON. */
  seal(plaintext: string): Promise<string>;
  wipe(): void;
};

export type GcpKmsEncrypter = {
  readonly scheme: typeof GCP_KMS_ENVELOPE_SCHEME;
  /** Returns the serialized `GcpKmsEnvelope` JSON. */
  encrypt(plaintext: string, aad: string): Promise<string>;
  /** Wraps a fresh DEK under `aad` now; the returned handle seals one value offline. */
  prepareSeal(aad: string): Promise<PreparedGcpKmsSeal>;
};

export type GcpKmsDecrypter = {
  readonly scheme: typeof GCP_KMS_ENVELOPE_SCHEME;
  decrypt(envelope: string | GcpKmsEnvelope, aad: string): Promise<string>;
};

/**
 * A Cloudflare `federated_credentials` binding (`provider: "gcp"`). Its `fetch`
 * attaches the exchanged GCP credential itself, so the caller holds no token.
 */
export type GcpFederatedBinding = { fetch: GcpFetch };

/** The caller mints a bearer token; `fetch` defaults to the global `fetch`. */
export type GcpKmsTokenSourceAuth = {
  getAccessToken: GcpAccessTokenSource;
  fetch?: GcpFetch;
  federatedBinding?: never;
};

/** The binding authenticates every request; no `Authorization` header is sent. */
export type GcpKmsFederatedAuth = {
  federatedBinding: GcpFederatedBinding;
  getAccessToken?: never;
  fetch?: never;
};

export type GcpKmsAuthOptions = GcpKmsTokenSourceAuth | GcpKmsFederatedAuth;

export type GcpKmsCommonOptions = {
  /** CryptoKey resource name, not a CryptoKeyVersion. */
  keyName: string;
  /** 1-5; the default is 3. */
  maxAttempts?: number;
  /** 0-10_000; the default is 100. Tests pass 0. */
  baseRetryDelayMs?: number;
  timeoutMs?: number;
} & GcpKmsAuthOptions;

export type GcpKmsDekCacheOptions = {
  ttlMs: number;
  maxEntries: number;
  /** Test seam; production uses the monotonic `performance.now()`. */
  now?: () => number;
};

/**
 * One caller's view of an in-flight DEK unwrap. `dek` resolves to a caller-owned
 * copy of the unwrapped DEK. `commit` records the DEK in the backing cache at
 * most once, after local authentication succeeds under it.
 */
export type GcpKmsDekFlight = {
  dek: Promise<Uint8Array<ArrayBuffer>>;
  commit(dek: Uint8Array<ArrayBuffer>): void;
};

/**
 * Caller-supplied plaintext-DEK cache, for runtimes whose timer cannot `unref`.
 * Keys are derived from the envelope's exact cryptographic identity (key
 * version, wrapped DEK, and SHA-256 of the AAD). `get` returns a caller-owned
 * copy; `set` receives a DEK the caller wipes after the call. `runInFlight` is
 * an optional hook that coalesces concurrent misses for the same key; stores
 * without it gain coalescing through a per-store fallback.
 */
export type GcpKmsDekCache = {
  get(key: string): Uint8Array<ArrayBuffer> | undefined;
  set(key: string, dek: Uint8Array<ArrayBuffer>): void;
  runInFlight?(key: string, load: () => Promise<Uint8Array<ArrayBuffer>>): GcpKmsDekFlight;
};

export type GcpKmsDekSingleFlightOptions = {
  /** Defaults to `10_000`, matching the built-in DEK cache bound. */
  maxEntries?: number;
  set(key: string, dek: Uint8Array<ArrayBuffer>, scope?: string): void;
};

export type GcpKmsDekSingleFlight = {
  runInFlight(
    key: string,
    scope: string | undefined,
    load: () => Promise<Uint8Array<ArrayBuffer>>
  ): GcpKmsDekFlight;
  /** Detach and disable commits for every entry tagged with `scope`. */
  invalidateScope(scope: string | undefined): void;
  /** Detach and disable commits for every in-flight entry. */
  clear(): void;
};

export type GcpKmsDecrypterOptions = GcpKmsCommonOptions & {
  /**
   * Opt-in plaintext-DEK cache. Bounded by `maxEntries` and `ttlMs`; the default
   * keeps nothing. A cached DEK is valid only for its key version, wrapped DEK,
   * and AAD, and the cache hands each caller its own copy.
   */
  dekCache?: GcpKmsDekCacheOptions;
  /**
   * Caller-supplied DEK cache shared across decrypter instances. Mutually
   * exclusive with `dekCache`; unlike it, needs no timer support.
   */
  dekCacheStore?: GcpKmsDekCache;
};

const commonOptionsSchema = z.object({
  keyName: cryptoKeyNameSchema,
  maxAttempts: z.number().int().min(1).max(5).optional(),
  baseRetryDelayMs: z.number().int().min(0).max(10_000).optional(),
  timeoutMs: z.number().int().min(1).max(60_000).optional(),
});

const dekCacheOptionsSchema = z.object({
  ttlMs: z.number().int().positive(),
  maxEntries: z.number().int().positive().max(10_000),
  now: z.custom<() => number>(value => typeof value === 'function').optional(),
});

const encryptResponseSchema = z.object({
  name: cryptoKeyVersionNameSchema,
  ciphertext: base64Schema.min(1),
  ciphertextCrc32c: crc32cTextSchema,
  verifiedPlaintextCrc32c: z.literal(true),
  verifiedAdditionalAuthenticatedDataCrc32c: z.literal(true),
});

const decryptResponseSchema = z.object({
  plaintext: base64Schema.min(1),
  plaintextCrc32c: crc32cTextSchema,
});

function assertWellFormed(value: string, label: string): void {
  if (!value.isWellFormed()) {
    throw new GcpKmsConfigurationError(`${label} is not well-formed UTF-16`);
  }
}

function aadBytes(aad: string): Uint8Array<ArrayBuffer> {
  if (typeof aad !== 'string' || aad.length === 0) {
    throw new GcpKmsConfigurationError('AAD must be a non-empty string');
  }
  assertWellFormed(aad, 'AAD');
  const encoded = new TextEncoder().encode(aad);
  if (encoded.length > AAD_MAX_BYTES) {
    throw new GcpKmsConfigurationError('AAD exceeds the 64 KiB Cloud KMS limit');
  }
  const bytes = new Uint8Array(new ArrayBuffer(encoded.length));
  bytes.set(encoded);
  return bytes;
}

async function aadFingerprint(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return encodeBase64(new Uint8Array(digest));
}

function assertFetch(fetchImpl: GcpFetch | undefined): GcpFetch {
  if (fetchImpl === undefined) return fetch;
  if (typeof fetchImpl !== 'function') {
    throw new GcpKmsConfigurationError('fetch must be a function');
  }
  return fetchImpl;
}

function assertTokenSource(source: GcpAccessTokenSource): GcpAccessTokenSource {
  if (typeof source !== 'function') {
    throw new GcpKmsConfigurationError('getAccessToken must be a function');
  }
  return source;
}

type KmsAuth =
  | { kind: 'token'; getAccessToken: GcpAccessTokenSource; fetch: GcpFetch }
  | { kind: 'federated'; binding: GcpFederatedBinding };

function parseAuth(options: GcpKmsAuthOptions): KmsAuth {
  if ((options.getAccessToken === undefined) === (options.federatedBinding === undefined)) {
    throw new GcpKmsConfigurationError('Pass exactly one of getAccessToken or federatedBinding');
  }
  if (options.federatedBinding === undefined) {
    return {
      kind: 'token',
      getAccessToken: assertTokenSource(options.getAccessToken),
      fetch: assertFetch(options.fetch),
    };
  }
  if (options.fetch !== undefined) {
    throw new GcpKmsConfigurationError('fetch cannot be combined with federatedBinding');
  }
  const binding: unknown = options.federatedBinding;
  if (
    binding === null ||
    typeof binding !== 'object' ||
    typeof Reflect.get(binding, 'fetch') !== 'function'
  ) {
    throw new GcpKmsConfigurationError('federatedBinding must expose a fetch function');
  }
  return { kind: 'federated', binding: options.federatedBinding };
}

function parseCommonOptions(options: GcpKmsCommonOptions) {
  const parsed = commonOptionsSchema.safeParse({
    keyName: options.keyName,
    maxAttempts: options.maxAttempts,
    baseRetryDelayMs: options.baseRetryDelayMs,
    timeoutMs: options.timeoutMs,
  });
  if (!parsed.success) {
    throw new GcpKmsConfigurationError(
      `Invalid Cloud KMS options: ${describeIssues(parsed.error)}`
    );
  }
  return {
    ...parsed.data,
    auth: parseAuth(options),
    maxAttempts: parsed.data.maxAttempts ?? KMS_MAX_ATTEMPTS,
    baseRetryDelayMs: parsed.data.baseRetryDelayMs ?? KMS_BASE_RETRY_DELAY_MS,
    timeoutMs: parsed.data.timeoutMs ?? KMS_FETCH_TIMEOUT_MS,
  };
}

/**
 * Parse a `Retry-After` header in either RFC 9110 form: delay-seconds or an
 * HTTP-date. Returns `undefined` when the header is absent or unusable.
 */
export function parseRetryAfterMs(header: string | null, now = Date.now()): number | undefined {
  if (header === null) return undefined;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const date = Date.parse(header);
  if (Number.isNaN(date)) return undefined;
  return Math.max(0, date - now);
}

function retryDelayMs(
  response: Response | undefined,
  attempt: number,
  baseDelayMs: number
): number {
  const parsed = parseRetryAfterMs(response?.headers.get('retry-after') ?? null);
  const delay = parsed ?? baseDelayMs * 2 ** (attempt - 1);
  return Math.min(delay, KMS_MAX_RETRY_DELAY_MS);
}

function sleep(milliseconds: number): Promise<void> {
  if (milliseconds <= 0) return Promise.resolve();
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, milliseconds);
  return promise;
}

function parseJsonText(text: string, operation: 'encrypt' | 'decrypt'): unknown {
  if (text.length > KMS_MAX_RESPONSE_CHARS) {
    throw new GcpKmsFormatError(`Cloud KMS ${operation} response is too large`);
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new GcpKmsFormatError(`Cloud KMS ${operation} response is not valid JSON`);
  }
}

type KmsTransport = {
  keyName: string;
  call(
    operation: 'encrypt' | 'decrypt',
    name: string,
    body: Record<string, string>
  ): Promise<unknown>;
};

async function acquireAccessToken(getAccessToken: GcpAccessTokenSource): Promise<string> {
  try {
    const token = await getAccessToken();
    if (
      typeof token.accessToken !== 'string' ||
      !GCP_BEARER_TOKEN_PATTERN.test(token.accessToken)
    ) {
      throw new GcpKmsAuthError('Cloud KMS access token is not usable');
    }
    if (!Number.isFinite(token.expiresAt) || token.expiresAt <= Date.now()) {
      throw new GcpKmsAuthError('Cloud KMS access token is expired');
    }
    return token.accessToken;
  } catch (error) {
    if (error instanceof GcpKmsError) throw error;
    throw new GcpKmsAuthError('Cloud KMS access token is unavailable');
  }
}

/**
 * Cloudflare `federated_credentials` throws an `Error` whose message starts with
 * a stable code. Only `gcp_unavailable` is retryable; every other `gcp_*` code
 * and `authorization_error` stays refused on every attempt. A message without a
 * code (`Internal error`, timeouts) returns `undefined` so the caller retries it
 * like any transport failure.
 */
function federatedRefusal(
  error: unknown,
  operation: 'encrypt' | 'decrypt'
): GcpKmsError | undefined {
  if (!(error instanceof Error)) return undefined;
  const code = /^(gcp_[a-z0-9_]+|authorization_error)(?![a-z0-9_])/u.exec(error.message)?.[1];
  if (code === undefined || code === 'gcp_unavailable') return undefined;
  if (code === 'gcp_host_not_allowed' || code === 'authorization_error') {
    return new GcpKmsConfigurationError(
      `Cloud KMS ${operation} federated binding is misconfigured (${code})`
    );
  }
  return new GcpKmsAuthError(`Cloud KMS ${operation} federated credential was refused (${code})`);
}

const JSON_HEADERS = { 'Content-Type': 'application/json', Accept: 'application/json' };

function createKmsTransport(options: GcpKmsCommonOptions): KmsTransport {
  const parsed = parseCommonOptions(options);
  const { keyName, auth, maxAttempts, baseRetryDelayMs, timeoutMs } = parsed;

  async function call(
    operation: 'encrypt' | 'decrypt',
    name: string,
    body: Record<string, string>
  ): Promise<unknown> {
    const url = `${KMS_BASE_URL}/${name}:${operation}`;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      let headers: Record<string, string> = JSON_HEADERS;
      if (auth.kind === 'token') {
        let accessToken: string;
        try {
          accessToken = await acquireAccessToken(auth.getAccessToken);
        } catch (error) {
          if (error instanceof GcpKmsTransientError && attempt < maxAttempts) {
            await sleep(retryDelayMs(undefined, attempt, baseRetryDelayMs));
            continue;
          }
          throw error;
        }
        headers = { Authorization: `Bearer ${accessToken}`, ...JSON_HEADERS };
      }

      const init: RequestInit = {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      };
      let response: Response;
      try {
        if (auth.kind === 'federated') {
          // A Workers `Fetcher` must be invoked as a method on its binding.
          response = await auth.binding.fetch(url, init);
        } else {
          // Called unbound so a caller-supplied global `fetch` keeps its receiver.
          const fetchImpl = auth.fetch;
          response = await fetchImpl(url, init);
        }
      } catch (error) {
        if (auth.kind === 'federated') {
          const refusal = federatedRefusal(error, operation);
          if (refusal) throw refusal;
        }
        if (attempt < maxAttempts) {
          await sleep(retryDelayMs(undefined, attempt, baseRetryDelayMs));
          continue;
        }
        throw new GcpKmsTransientError(`Cloud KMS ${operation} request did not complete`);
      }

      if (response.status >= 300 && response.status < 400) {
        void response.body?.cancel().catch(() => undefined);
        throw new GcpKmsRejectedError(
          `Cloud KMS ${operation} redirected the request`,
          response.status
        );
      }

      if (response.ok) {
        let text: string;
        try {
          text = await response.text();
        } catch {
          void response.body?.cancel().catch(() => undefined);
          if (attempt < maxAttempts) {
            await sleep(retryDelayMs(undefined, attempt, baseRetryDelayMs));
            continue;
          }
          throw new GcpKmsTransientError(`Cloud KMS ${operation} response could not be read`);
        }
        return parseJsonText(text, operation);
      }

      void response.body?.cancel().catch(() => undefined);

      if (response.status === 401 || response.status === 403) {
        throw new GcpKmsAuthError(`Cloud KMS ${operation} was refused`, response.status);
      }

      if (response.status === 429 || response.status >= 500) {
        if (attempt < maxAttempts) {
          await sleep(retryDelayMs(response, attempt, baseRetryDelayMs));
          continue;
        }
        throw new GcpKmsTransientError(`Cloud KMS ${operation} is unavailable`, response.status);
      }

      throw new GcpKmsRejectedError(`Cloud KMS ${operation} rejected the request`, response.status);
    }

    throw new GcpKmsTransientError(`Cloud KMS ${operation} is unavailable`);
  }

  return { keyName, call };
}

function assertDekBytes(dek: unknown, source: string): asserts dek is Uint8Array<ArrayBuffer> {
  if (!(dek instanceof Uint8Array)) {
    throw new GcpKmsFormatError(`${source} returned a non-Uint8Array DEK`);
  }
  if (dek.length !== DEK_BYTES) {
    dek.fill(0);
    throw new GcpKmsFormatError(`${source} returned a DEK of the wrong length`);
  }
}

async function importAesKey(dek: Uint8Array<ArrayBuffer>, usage: 'encrypt' | 'decrypt') {
  return crypto.subtle.importKey('raw', dek, { name: 'AES-GCM' }, false, [usage]);
}

async function sealPayload(
  dek: Uint8Array<ArrayBuffer>,
  iv: Uint8Array<ArrayBuffer>,
  aad: Uint8Array<ArrayBuffer>,
  plaintext: string
): Promise<{ ciphertext: string; tag: string }> {
  const key = await importAesKey(dek, 'encrypt');
  const sealed = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: aad, tagLength: GCP_KMS_TAG_BYTES * 8 },
      key,
      new TextEncoder().encode(plaintext)
    )
  );
  const ciphertext = sealed.subarray(0, sealed.length - GCP_KMS_TAG_BYTES);
  const tag = sealed.subarray(sealed.length - GCP_KMS_TAG_BYTES);
  return { ciphertext: encodeBase64(ciphertext), tag: encodeBase64(tag) };
}

const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

async function openPayload(
  dek: Uint8Array<ArrayBuffer>,
  iv: Uint8Array<ArrayBuffer>,
  aad: Uint8Array<ArrayBuffer>,
  ciphertext: Uint8Array<ArrayBuffer>,
  tag: Uint8Array<ArrayBuffer>
): Promise<string> {
  const key = await importAesKey(dek, 'decrypt');
  const sealed = new Uint8Array(ciphertext.length + tag.length);
  sealed.set(ciphertext);
  sealed.set(tag, ciphertext.length);

  let plaintext: Uint8Array<ArrayBuffer>;
  try {
    plaintext = new Uint8Array(
      await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv, additionalData: aad, tagLength: GCP_KMS_TAG_BYTES * 8 },
        key,
        sealed
      )
    );
  } catch {
    throw new GcpKmsIntegrityError('Envelope authentication failed', 'envelope_auth');
  }
  try {
    return UTF8_DECODER.decode(plaintext);
  } catch {
    throw new GcpKmsFormatError('Envelope plaintext is not valid UTF-8');
  }
}

type DekCache = GcpKmsDekCache;

function assertDekCacheStore(store: GcpKmsDekCache): GcpKmsDekCache {
  if (
    store === null ||
    typeof store !== 'object' ||
    typeof store.get !== 'function' ||
    typeof store.set !== 'function' ||
    (store.runInFlight !== undefined && typeof store.runInFlight !== 'function')
  ) {
    throw new GcpKmsConfigurationError('dekCacheStore must expose get and set functions');
  }
  return store;
}

const DEFAULT_DEK_SINGLE_FLIGHT_MAX_ENTRIES = 10_000;

type FlightEntry = {
  ref: WeakRef<FlightEntry> | undefined;
  deferred: PromiseWithResolvers<Uint8Array<ArrayBuffer>>;
  scope: string | undefined;
  cacheable: boolean;
  committed: boolean;
  settled: boolean;
  waiters: number;
  shared: Uint8Array<ArrayBuffer> | undefined;
};

/**
 * Bounded per-key single-flight for plaintext DEK unwraps. A settled flight
 * hands every waiter its own byte copy and zeroes the shared buffer once the
 * last waiter has copied it. `set` errors are swallowed so the cache stays a
 * pure optimization.
 */
export function createGcpKmsDekSingleFlight(
  options: GcpKmsDekSingleFlightOptions
): GcpKmsDekSingleFlight {
  const requestedMaxEntries = options.maxEntries ?? DEFAULT_DEK_SINGLE_FLIGHT_MAX_ENTRIES;
  const maxEntries = Number.isFinite(requestedMaxEntries)
    ? Math.max(1, Math.floor(requestedMaxEntries))
    : 1;
  const inFlight = new Map<string, FlightEntry>();
  // Entries stay tracked after settlement until they commit (or are collected),
  // so invalidateScope/clear also catch the window between load() settling and
  // local AES-GCM authentication committing the DEK to the cache.
  const pending = new Set<WeakRef<FlightEntry>>();
  let nextPruneAt = 1024;

  function untrack(entry: FlightEntry): void {
    if (entry.ref !== undefined) pending.delete(entry.ref);
  }

  function prunePending(): void {
    for (const ref of pending) {
      const entry = ref.deref();
      if (entry === undefined || !entry.cacheable || entry.committed) pending.delete(ref);
    }
  }

  function track(entry: FlightEntry): void {
    if (pending.size >= nextPruneAt) {
      prunePending();
      nextPruneAt = Math.max(1024, pending.size * 2);
    }
    const ref = new WeakRef(entry);
    entry.ref = ref;
    pending.add(ref);
  }

  function detach(key: string, entry: FlightEntry): void {
    if (inFlight.get(key) === entry) inFlight.delete(key);
  }

  function releaseWaiter(entry: FlightEntry): void {
    entry.waiters -= 1;
    if (entry.waiters === 0 && entry.settled && entry.shared !== undefined) {
      entry.shared.fill(0);
      entry.shared = undefined;
    }
  }

  function waitOn(entry: FlightEntry): Promise<Uint8Array<ArrayBuffer>> {
    entry.waiters += 1;
    return entry.deferred.promise.then(
      shared => {
        try {
          return shared.slice();
        } finally {
          releaseWaiter(entry);
        }
      },
      error => {
        releaseWaiter(entry);
        throw error;
      }
    );
  }

  function commitFor(key: string, entry: FlightEntry) {
    return (dek: Uint8Array<ArrayBuffer>): void => {
      if (!entry.cacheable || entry.committed) return;
      entry.committed = true;
      untrack(entry);
      try {
        options.set(key, dek, entry.scope);
      } catch {
        // Best-effort: a failed cache write must not fail a valid decrypt.
      }
    };
  }

  function invokeLoad(
    load: () => Promise<Uint8Array<ArrayBuffer>>
  ): Promise<Uint8Array<ArrayBuffer>> {
    try {
      return Promise.resolve(load());
    } catch (error) {
      return Promise.reject(error);
    }
  }

  function runUntracked(load: () => Promise<Uint8Array<ArrayBuffer>>): GcpKmsDekFlight {
    return {
      dek: invokeLoad(load),
      commit: () => undefined,
    };
  }

  return {
    runInFlight(key, scope, load) {
      const existing = inFlight.get(key);
      if (existing !== undefined) {
        if (existing.scope !== scope) return runUntracked(load);
        return { dek: waitOn(existing), commit: commitFor(key, existing) };
      }
      if (inFlight.size >= maxEntries) return runUntracked(load);

      const entry: FlightEntry = {
        ref: undefined,
        deferred: Promise.withResolvers<Uint8Array<ArrayBuffer>>(),
        scope,
        cacheable: true,
        committed: false,
        settled: false,
        waiters: 0,
        shared: undefined,
      };
      track(entry);
      inFlight.set(key, entry);
      const dek = waitOn(entry);
      invokeLoad(load).then(
        shared => {
          entry.settled = true;
          detach(key, entry);
          entry.shared = shared;
          entry.deferred.resolve(shared);
        },
        error => {
          entry.settled = true;
          entry.cacheable = false;
          detach(key, entry);
          untrack(entry);
          entry.deferred.reject(error);
        }
      );
      return { dek, commit: commitFor(key, entry) };
    },
    invalidateScope(scope) {
      for (const [key, entry] of inFlight) {
        if (entry.scope !== scope) continue;
        entry.cacheable = false;
        untrack(entry);
        detach(key, entry);
      }
      for (const ref of pending) {
        const entry = ref.deref();
        if (entry === undefined || !entry.cacheable || entry.committed) {
          pending.delete(ref);
          continue;
        }
        if (entry.scope !== scope) continue;
        entry.cacheable = false;
        pending.delete(ref);
      }
    },
    clear() {
      for (const entry of inFlight.values()) entry.cacheable = false;
      inFlight.clear();
      for (const ref of pending) {
        const entry = ref.deref();
        if (entry !== undefined) entry.cacheable = false;
      }
      pending.clear();
    },
  };
}

const dekStoreSingleFlights = new WeakMap<GcpKmsDekCache, GcpKmsDekSingleFlight>();

function singleFlightForStore(store: GcpKmsDekCache): GcpKmsDekSingleFlight {
  let flight = dekStoreSingleFlights.get(store);
  if (flight === undefined) {
    flight = createGcpKmsDekSingleFlight({
      set: (key, dek) => store.set(key, dek),
    });
    dekStoreSingleFlights.set(store, flight);
  }
  return flight;
}

function cacheKeyOf(versionName: string, wrappedDek: string, aadSha256: string): string {
  return `${versionName}\n${wrappedDek}\n${aadSha256}`;
}

function assertTimerUnrefSupport(): void {
  const probe = setTimeout(() => undefined, 2 ** 30);
  const unref: unknown =
    typeof probe === 'object' && probe !== null ? Reflect.get(probe, 'unref') : undefined;
  clearTimeout(probe);
  if (typeof unref !== 'function') {
    throw new GcpKmsConfigurationError(
      'DEK cache requires setTimeout(...).unref(); keep dekCache disabled on this runtime'
    );
  }
}

function createDekCache(options: GcpKmsDekCacheOptions): DekCache {
  const parsed = dekCacheOptionsSchema.safeParse(options);
  if (!parsed.success) {
    throw new GcpKmsConfigurationError(
      `Invalid DEK cache options: ${describeIssues(parsed.error)}`
    );
  }
  assertTimerUnrefSupport();
  const { ttlMs, maxEntries } = parsed.data;
  const now = parsed.data.now ?? (() => performance.now());
  const entries = new Map<string, { dek: Uint8Array<ArrayBuffer>; expiresAt: number }>();
  let expiryTimer: ReturnType<typeof setTimeout> | undefined;
  let expiryDeadline: number | undefined;

  function cancelTimer(): void {
    if (expiryTimer === undefined) return;
    clearTimeout(expiryTimer);
    expiryTimer = undefined;
    expiryDeadline = undefined;
  }

  function armTimer(deadline: number): void {
    const delay = Math.min(Math.max(0, deadline - now()), 2_147_483_647);
    const timer = setTimeout(sweep, delay);
    const unref: unknown =
      typeof timer === 'object' && timer !== null ? Reflect.get(timer, 'unref') : undefined;
    if (typeof unref !== 'function') {
      clearTimeout(timer);
      throw new GcpKmsConfigurationError('DEK cache timer lost unref support');
    }
    Reflect.apply(unref, timer, []);
    expiryTimer = timer;
    expiryDeadline = deadline;
  }

  /**
   * One unref'ed timeout armed for the earliest expiry. Construction proved
   * `unref` support, so no entry is strongly referenced past its TTL.
   */
  function ensureTimer(): void {
    if (entries.size === 0) {
      cancelTimer();
      return;
    }
    let earliest = Number.POSITIVE_INFINITY;
    for (const entry of entries.values()) {
      if (entry.expiresAt < earliest) earliest = entry.expiresAt;
    }
    if (expiryTimer !== undefined && expiryDeadline !== undefined && expiryDeadline <= earliest) {
      return;
    }
    cancelTimer();
    armTimer(earliest);
  }

  function drop(key: string): void {
    const entry = entries.get(key);
    if (!entry) return;
    entry.dek.fill(0);
    entries.delete(key);
  }

  function sweep(): void {
    expiryTimer = undefined;
    expiryDeadline = undefined;
    const current = now();
    for (const [key, entry] of entries) {
      if (entry.expiresAt <= current) drop(key);
    }
    ensureTimer();
  }

  function setEntry(key: string, dek: Uint8Array<ArrayBuffer>): void {
    drop(key);
    if (entries.size >= maxEntries) {
      const oldest = entries.keys().next();
      if (!oldest.done) drop(oldest.value);
    }
    entries.set(key, { dek: dek.slice(), expiresAt: now() + ttlMs });
    ensureTimer();
  }

  const singleFlight = createGcpKmsDekSingleFlight({ maxEntries, set: setEntry });

  return {
    get(key) {
      const entry = entries.get(key);
      if (!entry) return undefined;
      if (entry.expiresAt <= now()) {
        drop(key);
        ensureTimer();
        return undefined;
      }
      // Refresh insertion order so the bound evicts the least recently used.
      entries.delete(key);
      entries.set(key, entry);
      return entry.dek.slice();
    },
    set: setEntry,
    runInFlight(key, load) {
      return singleFlight.runInFlight(key, undefined, load);
    },
  };
}

/**
 * Encrypt-only client. It holds no unwrap path, so an `apps/web` compromise can
 * write new credentials but cannot read existing rows through this object.
 */
export function createGcpKmsEncrypter(options: GcpKmsCommonOptions): GcpKmsEncrypter {
  const transport = createKmsTransport(options);
  const { keyName } = transport;

  async function prepareSeal(aad: string): Promise<PreparedGcpKmsSeal> {
    const boundAad = aadBytes(aad);
    const dek = crypto.getRandomValues(new Uint8Array(DEK_BYTES));
    let wrapped: { kmsKeyVersionName: string; wrappedDek: string };
    try {
      const response = await transport.call('encrypt', keyName, {
        plaintext: encodeBase64(dek),
        plaintextCrc32c: crc32cText(dek),
        additionalAuthenticatedData: encodeBase64(boundAad),
        additionalAuthenticatedDataCrc32c: crc32cText(boundAad),
      });
      const parsed = encryptResponseSchema.safeParse(response);
      if (!parsed.success) {
        throw new GcpKmsFormatError(
          `Cloud KMS encrypt returned an unusable response: ${describeIssues(parsed.error)}`
        );
      }
      if (!parsed.data.name.startsWith(`${keyName}/cryptoKeyVersions/`)) {
        throw new GcpKmsFormatError('Cloud KMS wrapped the DEK with a different key');
      }
      if (parsed.data.ciphertextCrc32c !== crc32cText(base64Bytes(parsed.data.ciphertext))) {
        throw new GcpKmsIntegrityError(
          'Cloud KMS wrapped DEK failed CRC32C verification',
          'kms_crc32c'
        );
      }
      wrapped = { kmsKeyVersionName: parsed.data.name, wrappedDek: parsed.data.ciphertext };
    } catch (error) {
      dek.fill(0);
      throw error;
    }

    let spent = false;
    const spend = () => {
      if (spent) throw new GcpKmsConfigurationError('A prepared seal is one-shot');
      spent = true;
    };
    return Object.freeze({
      async seal(plaintext: string): Promise<string> {
        spend();
        try {
          if (typeof plaintext !== 'string') {
            throw new GcpKmsConfigurationError('Plaintext must be a string');
          }
          assertWellFormed(plaintext, 'Plaintext');
          const iv = crypto.getRandomValues(new Uint8Array(GCP_KMS_IV_BYTES));
          const sealed = await sealPayload(dek, iv, boundAad, plaintext);
          return JSON.stringify({
            scheme: GCP_KMS_ENVELOPE_SCHEME,
            version: GCP_KMS_ENVELOPE_VERSION,
            kmsKeyVersionName: wrapped.kmsKeyVersionName,
            wrappedDek: wrapped.wrappedDek,
            iv: encodeBase64(iv),
            tag: sealed.tag,
            ciphertext: sealed.ciphertext,
          } satisfies GcpKmsEnvelope);
        } finally {
          dek.fill(0);
        }
      },
      wipe(): void {
        spent = true;
        dek.fill(0);
      },
    });
  }

  return Object.freeze({
    scheme: GCP_KMS_ENVELOPE_SCHEME,
    async encrypt(plaintext: string, aad: string): Promise<string> {
      if (typeof plaintext !== 'string') {
        throw new GcpKmsConfigurationError('Plaintext must be a string');
      }
      assertWellFormed(plaintext, 'Plaintext');
      const prepared = await prepareSeal(aad);
      try {
        return await prepared.seal(plaintext);
      } finally {
        prepared.wipe();
      }
    },
    prepareSeal,
  });
}

/**
 * Decrypt-only client. It holds no wrap path, so a Worker compromise can read
 * only the keys its service account may decrypt.
 */
export function createGcpKmsDecrypter(options: GcpKmsDecrypterOptions): GcpKmsDecrypter {
  const transport = createKmsTransport(options);
  const { keyName } = transport;
  if (options.dekCache !== undefined && options.dekCacheStore !== undefined) {
    throw new GcpKmsConfigurationError('Pass at most one of dekCache or dekCacheStore');
  }
  const cache = options.dekCache
    ? createDekCache(options.dekCache)
    : options.dekCacheStore !== undefined
      ? assertDekCacheStore(options.dekCacheStore)
      : undefined;

  return Object.freeze({
    scheme: GCP_KMS_ENVELOPE_SCHEME,
    async decrypt(raw: string | GcpKmsEnvelope, aad: string): Promise<string> {
      const envelope = parseGcpKmsEnvelope(raw);
      const boundAad = aadBytes(aad);

      if (!envelope.kmsKeyVersionName.startsWith(`${keyName}/cryptoKeyVersions/`)) {
        throw new GcpKmsFormatError('Envelope was encrypted with a different Cloud KMS key');
      }

      let dek: Uint8Array<ArrayBuffer> | undefined;
      let cacheKey: string | undefined;
      if (cache) {
        cacheKey = cacheKeyOf(
          envelope.kmsKeyVersionName,
          envelope.wrappedDek,
          await aadFingerprint(boundAad)
        );
        dek = cache.get(cacheKey);
        if (dek !== undefined) {
          assertDekBytes(dek, 'DEK cache');
        }
      }

      let commit: ((dek: Uint8Array<ArrayBuffer>) => void) | undefined;
      if (!dek) {
        const load = async (): Promise<Uint8Array<ArrayBuffer>> => {
          // Symmetric decrypt takes the CryptoKey, never a CryptoKeyVersion.
          const response = await transport.call('decrypt', keyName, {
            ciphertext: envelope.wrappedDek,
            ciphertextCrc32c: crc32cText(base64Bytes(envelope.wrappedDek)),
            additionalAuthenticatedData: encodeBase64(boundAad),
            additionalAuthenticatedDataCrc32c: crc32cText(boundAad),
          });
          const parsed = decryptResponseSchema.safeParse(response);
          if (!parsed.success) {
            throw new GcpKmsFormatError(
              `Cloud KMS decrypt returned an unusable response: ${describeIssues(parsed.error)}`
            );
          }
          const unwrapped = base64Bytes(parsed.data.plaintext);
          try {
            if (unwrapped.length !== DEK_BYTES) {
              throw new GcpKmsFormatError('Cloud KMS returned a DEK of the wrong length');
            }
            if (parsed.data.plaintextCrc32c !== crc32cText(unwrapped)) {
              throw new GcpKmsIntegrityError(
                'Cloud KMS unwrapped DEK failed CRC32C verification',
                'kms_crc32c'
              );
            }
          } catch (error) {
            unwrapped.fill(0);
            throw error;
          }
          return unwrapped;
        };

        if (cache && cacheKey !== undefined) {
          const flight =
            cache.runInFlight !== undefined
              ? cache.runInFlight(cacheKey, load)
              : singleFlightForStore(cache).runInFlight(cacheKey, undefined, load);
          const flightDek: unknown = await flight.dek;
          assertDekBytes(flightDek, 'DEK single-flight');
          dek = flightDek;
          commit = value => flight.commit(value);
        } else {
          dek = await load();
        }
      }

      try {
        const plaintext = await openPayload(
          dek,
          base64Bytes(envelope.iv),
          boundAad,
          base64Bytes(envelope.ciphertext),
          base64Bytes(envelope.tag)
        );
        // Cache only after local AES-GCM authentication succeeds, so a tampered
        // envelope can never poison the cache with a DEK it did not authenticate.
        // The cache is an optimization: a failed write must not fail a valid decrypt.
        if (commit !== undefined) {
          try {
            commit(dek);
          } catch {
            // Best-effort: the next decrypt simply unwraps through Cloud KMS again.
          }
        }
        return plaintext;
      } finally {
        dek.fill(0);
      }
    },
  });
}

export type EnvelopeClassification = 'gcp-kms' | 'legacy-rsa' | 'unknown';

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function envelopeJson(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return undefined;
  }
}

/** True when the stored value is a legacy RSA-OAEP envelope (raw or keyed wrapper). */
export function isLegacyRsaEnvelope(value: unknown): boolean {
  const envelope = asRecord(envelopeJson(value));
  if (!envelope) return false;
  if (
    envelope.algorithm === ENCRYPTED_ENVELOPE_ALGORITHM &&
    typeof envelope.encryptedDEK === 'string'
  ) {
    return true;
  }
  const ciphertext = asRecord(envelope.ciphertext);
  return (
    ciphertext !== undefined &&
    ciphertext.algorithm === ENCRYPTED_ENVELOPE_ALGORITHM &&
    typeof ciphertext.encryptedDEK === 'string'
  );
}

/**
 * Strict predicate: true only for a complete, well-formed GCP KMS envelope. A
 * tampered envelope with the GCP scheme classifies as `gcp-kms` so decryption
 * reports the exact field that is wrong instead of falling back to RSA.
 */
export function isGcpKmsEnvelope(value: unknown): boolean {
  return gcpKmsEnvelopeSchema.safeParse(envelopeJson(value)).success;
}

export function classifyEnvelope(value: unknown): EnvelopeClassification {
  const envelope = asRecord(envelopeJson(value));
  if (envelope?.scheme === GCP_KMS_ENVELOPE_SCHEME) return 'gcp-kms';
  if (isLegacyRsaEnvelope(envelope)) return 'legacy-rsa';
  return 'unknown';
}

export type EncryptedEnvelopeSchemaOptions = {
  minLength?: number;
  maxEncryptedDataLength?: number;
  maxEncryptedDekLength?: number;
  encryptedDataDescription?: string;
  encryptedDekDescription?: string;
};

function encryptedEnvelopeFieldSchema(
  minLength: number | undefined,
  maxLength: number | undefined,
  description: string | undefined
) {
  let schema = z.string();
  if (minLength !== undefined) schema = schema.min(minLength);
  if (maxLength !== undefined) schema = schema.max(maxLength);
  if (description !== undefined) schema = schema.describe(description);
  return schema;
}

/**
 * Builds the legacy RSA envelope schema with per-consumer bounds and descriptions.
 * Callers that validate stored rows leave fields unbounded; request schemas cap them.
 */
export function createEncryptedEnvelopeSchema(options: EncryptedEnvelopeSchemaOptions = {}) {
  const {
    minLength,
    maxEncryptedDataLength,
    maxEncryptedDekLength,
    encryptedDataDescription,
    encryptedDekDescription,
  } = options;
  return z.object({
    encryptedData: encryptedEnvelopeFieldSchema(
      minLength,
      maxEncryptedDataLength,
      encryptedDataDescription
    ),
    encryptedDEK: encryptedEnvelopeFieldSchema(
      minLength,
      maxEncryptedDekLength,
      encryptedDekDescription
    ),
    algorithm: z.literal(ENCRYPTED_ENVELOPE_ALGORITHM),
    version: z.literal(ENCRYPTED_ENVELOPE_VERSION),
  });
}

/**
 * The raw legacy RSA envelope `encryptWithPublicKey` writes. Field emptiness is left to
 * `assertEncryptedEnvelope` at decryption, as the readers that parse stored rows always did.
 */
export const encryptedEnvelopeSchema = createEncryptedEnvelopeSchema();

/** Either stored format of a migrating column: a legacy RSA envelope or a GCP KMS envelope. */
export const anyEncryptedEnvelopeSchema = z.union([encryptedEnvelopeSchema, gcpKmsEnvelopeSchema]);

export type AnyEncryptedEnvelope = EncryptedEnvelope | GcpKmsEnvelope;

const BOUND_AAD_MAX_CHARS = 2_048;

/**
 * A KMS envelope carried with the row-identity AAD it was sealed under. A reader that loads the
 * row derives the AAD from the row's immutable identity and attaches it here, so a later reader
 * that no longer holds the row (a session snapshot, a grant) still opens it with the exact AAD.
 */
export const aadBoundGcpKmsEnvelopeSchema = gcpKmsEnvelopeSchema.extend({
  aad: z.string().min(1).max(BOUND_AAD_MAX_CHARS),
});

export type AadBoundGcpKmsEnvelope = z.infer<typeof aadBoundGcpKmsEnvelopeSchema>;

/**
 * A secret as it travels after its row was read: a legacy RSA envelope, which legacy writers
 * sealed with no AAD, or a KMS envelope bound to its row AAD.
 */
export const aadBoundEnvelopeSchema = z.union([
  encryptedEnvelopeSchema,
  aadBoundGcpKmsEnvelopeSchema,
]);

export type AadBoundEnvelope = EncryptedEnvelope | AadBoundGcpKmsEnvelope;

/**
 * Attaches the row AAD to a KMS envelope. A legacy RSA envelope is returned unchanged and its
 * AAD is never derived, so an unusual legacy row cannot fail on an AAD it never had.
 */
export function bindEnvelopeAad(
  envelope: AnyEncryptedEnvelope,
  aad: () => string
): AadBoundEnvelope {
  return 'scheme' in envelope ? { ...envelope, aad: aad() } : envelope;
}

/**
 * One AAD segment. Every segment must be non-empty. A segment that is not the one free segment
 * of its AAD must not contain `:`, so the colon-joined string has exactly one parse.
 */
function aadSegment(name: string, value: string, mayContainColon = false): string {
  if (value.length === 0) throw new GcpKmsFormatError(`AAD ${name} must not be empty`);
  if (!mayContainColon && value.includes(':')) {
    throw new GcpKmsFormatError(`AAD ${name} must not contain ':'`);
  }
  return value;
}

/**
 * A segment that names a PostgreSQL `uuid` column. Postgres reads a UUID back in lowercase while a
 * writer may hold the caller's spelling, so both sides bind the lowercase form.
 */
function uuidAadSegment(name: string, value: string): string {
  return aadSegment(name, value.toLowerCase());
}

/** The immutable owner of a repository environment. */
export type AgentEnvironmentAadOwner = { type: 'user' | 'organization'; id: string };

/**
 * Environment secrets bind the owner and key, not the environment id: a setup run copies
 * ciphertext between a target and its draft (fork, publish, revert), and the encrypt-only web
 * app cannot re-wrap it. The owner never changes across those copies, so a row still cannot
 * move to another tenant.
 *
 * A personal user id can contain `:` (`oauth/google:123`), so the owner id is the free segment
 * and the key, an environment-variable name, must not contain `:`. The type is a fixed literal,
 * so the string has exactly one parse. An organization id is a `uuid` and binds in lowercase; a
 * user id is case-sensitive text and binds as is.
 */
function environmentSecretAad(
  purpose: 'agent-env-var' | 'agent-network-secret',
  owner: AgentEnvironmentAadOwner,
  key: string
): string {
  if (owner.type !== 'user' && owner.type !== 'organization') {
    throw new GcpKmsFormatError('AAD owner type must be user or organization');
  }
  const ownerId =
    owner.type === 'organization'
      ? uuidAadSegment('ownerId', owner.id)
      : aadSegment('ownerId', owner.id, true);
  return `${purpose}:v1:${owner.type}:${ownerId}:${aadSegment('key', key)}`;
}

/** `cloud_agent_environment_vars.value` of an env secret. */
export function buildAgentEnvVarAad(owner: AgentEnvironmentAadOwner, key: string): string {
  return environmentSecretAad('agent-env-var', owner, key);
}

/** `cloud_agent_environment_vars.value` of a `{ network: <envelope> }` row. */
export function buildAgentNetworkSecretAad(owner: AgentEnvironmentAadOwner, key: string): string {
  return environmentSecretAad('agent-network-secret', owner, key);
}

/** `agent_environment_profile_vars.value` of an env secret. */
export function buildAgentProfileVarAad(profileId: string, key: string): string {
  return `agent-profile-var:v1:${uuidAadSegment('profileId', profileId)}:${aadSegment('key', key, true)}`;
}

/** `agent_environment_profile_vars.value` of a `{ network: <envelope> }` row. */
export function buildAgentProfileNetworkSecretAad(profileId: string, key: string): string {
  return `agent-profile-network-secret:v1:${uuidAadSegment('profileId', profileId)}:${aadSegment('key', key, true)}`;
}

export type AgentProfileMcpSection = 'environment' | 'headers';

/** One `environment` or `headers` leaf of `agent_environment_profile_mcp_servers.config`. */
export function buildAgentProfileMcpSecretAad(
  profileId: string,
  serverId: string,
  section: AgentProfileMcpSection,
  leaf: string
): string {
  return `agent-profile-mcp:v1:${uuidAadSegment('profileId', profileId)}:${uuidAadSegment('serverId', serverId)}:${aadSegment('section', section)}:${aadSegment('leaf', leaf, true)}`;
}

/**
 * The `put_secret` value Web seals for the Worker. The owner key of a personal account is
 * `user:<id>` and may contain `:`, so the parameter name is the segment that must not.
 */
export function buildAwsEc2PutSecretAad(ownerKey: string, parameterName: string): string {
  return `aws-ec2-put-secret:v1:${aadSegment('ownerKey', ownerKey, true)}:${aadSegment('parameterName', parameterName)}`;
}

export type DualEnvelopeDecryptOptions = {
  /** The same row-identity AAD the writer used. */
  aad: string;
  gcp: Pick<GcpKmsDecrypter, 'decrypt'>;
  /**
   * Legacy RSA decryption, typically `decryptKeyedEnvelope` with the row's
   * scheme and private-key slots. It receives the stored value as-is.
   */
  legacy: (value: unknown, aad: string) => string | Promise<string>;
};

/**
 * Read either envelope format. Use `classifyEnvelope` (or `isLegacyRsaEnvelope`)
 * on the same row to decide whether an online re-wrap is still owed.
 */
export async function decryptDualEnvelope(
  value: unknown,
  options: DualEnvelopeDecryptOptions
): Promise<string> {
  const kind = classifyEnvelope(value);
  if (kind === 'gcp-kms') {
    return options.gcp.decrypt(
      typeof value === 'string' ? value : JSON.stringify(value),
      options.aad
    );
  }
  if (kind === 'legacy-rsa') return options.legacy(value, options.aad);
  throw new GcpKmsFormatError('Unrecognized envelope: expected GCP KMS or legacy RSA');
}
