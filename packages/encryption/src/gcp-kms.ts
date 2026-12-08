import { z } from 'zod';
import type { webcrypto } from 'node:crypto';
import type { GcpAccessTokenSource, GcpFetch } from './gcp-kms-auth';
import {
  GcpKmsAuthError,
  GcpKmsConfigurationError,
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

const base64Schema = z
  .string()
  .regex(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u);

const cryptoKeyNameSchema = z
  .string()
  .regex(
    /^projects\/[^/]+\/locations\/[^/]+\/keyRings\/[^/]+\/cryptoKeys\/[^/]+$/u,
    'must name a Cloud KMS CryptoKey'
  );

const cryptoKeyVersionNameSchema = z
  .string()
  .regex(
    /^projects\/[^/]+\/locations\/[^/]+\/keyRings\/[^/]+\/cryptoKeys\/[^/]+\/cryptoKeyVersions\/[^/]+$/u,
    'must name a Cloud KMS CryptoKeyVersion'
  );

function base64Bytes(value: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(Buffer.from(value, 'base64'));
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
  iv: base64Schema.refine(value => base64Bytes(value).length === GCP_KMS_IV_BYTES, {
    message: `iv must be ${GCP_KMS_IV_BYTES} bytes`,
  }),
  tag: base64Schema.refine(value => base64Bytes(value).length === GCP_KMS_TAG_BYTES, {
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

export type GcpKmsEncrypter = {
  readonly scheme: typeof GCP_KMS_ENVELOPE_SCHEME;
  /** Returns the serialized `GcpKmsEnvelope` JSON. */
  encrypt(plaintext: string, aad: string): Promise<string>;
};

export type GcpKmsDecrypter = {
  readonly scheme: typeof GCP_KMS_ENVELOPE_SCHEME;
  decrypt(envelope: string | GcpKmsEnvelope, aad: string): Promise<string>;
};

export type GcpKmsCommonOptions = {
  /** CryptoKey resource name, not a CryptoKeyVersion. */
  keyName: string;
  getAccessToken: GcpAccessTokenSource;
  fetch?: GcpFetch;
  /** 1-5; the default is 3. */
  maxAttempts?: number;
  /** 0-10_000; the default is 100. Tests pass 0. */
  baseRetryDelayMs?: number;
  timeoutMs?: number;
};

export type GcpKmsDekCacheOptions = {
  ttlMs: number;
  maxEntries: number;
};

export type GcpKmsDecrypterOptions = GcpKmsCommonOptions & {
  /**
   * Opt-in plaintext-DEK cache. Bounded by `maxEntries` and `ttlMs`; the default
   * keeps nothing. Use it only for read-heavy paths where one row is decrypted
   * repeatedly inside one request or one batch.
   */
  dekCache?: GcpKmsDekCacheOptions;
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
});

const encryptResponseSchema = z.object({
  name: cryptoKeyVersionNameSchema,
  ciphertext: base64Schema.min(1),
});

const decryptResponseSchema = z.object({
  plaintext: base64Schema.min(1),
});

function aadBytes(aad: string): Uint8Array<ArrayBuffer> {
  if (typeof aad !== 'string' || aad.length === 0) {
    throw new GcpKmsConfigurationError('AAD must be a non-empty string');
  }
  const bytes = new TextEncoder().encode(aad);
  if (bytes.length > AAD_MAX_BYTES) {
    throw new GcpKmsConfigurationError('AAD exceeds the 64 KiB Cloud KMS limit');
  }
  return bytes;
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
    fetch: assertFetch(options.fetch),
    getAccessToken: assertTokenSource(options.getAccessToken),
    maxAttempts: parsed.data.maxAttempts ?? KMS_MAX_ATTEMPTS,
    baseRetryDelayMs: parsed.data.baseRetryDelayMs ?? KMS_BASE_RETRY_DELAY_MS,
    timeoutMs: parsed.data.timeoutMs ?? KMS_FETCH_TIMEOUT_MS,
  };
}

function retryDelayMs(
  response: Response | undefined,
  attempt: number,
  baseDelayMs: number
): number {
  const header = response?.headers.get('retry-after') ?? null;
  const seconds = header === null ? Number.NaN : Number(header);
  const delay =
    Number.isFinite(seconds) && seconds >= 0
      ? seconds * 1000
      : baseDelayMs * 2 ** (attempt - 1);
  return Math.min(delay, KMS_MAX_RETRY_DELAY_MS);
}

function sleep(milliseconds: number): Promise<void> {
  if (milliseconds <= 0) return Promise.resolve();
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, milliseconds);
  return promise;
}

async function readJsonBody(
  response: Response,
  operation: 'encrypt' | 'decrypt'
): Promise<unknown> {
  let text: string;
  try {
    text = await response.text();
  } catch {
    throw new GcpKmsFormatError(`Cloud KMS ${operation} response could not be read`);
  }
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

function createKmsTransport(options: GcpKmsCommonOptions): KmsTransport {
  const parsed = parseCommonOptions(options);
  const { keyName, fetch: fetchImpl, getAccessToken, maxAttempts, baseRetryDelayMs, timeoutMs } =
    parsed;

  async function call(
    operation: 'encrypt' | 'decrypt',
    name: string,
    body: Record<string, string>
  ): Promise<unknown> {
    const url = `${KMS_BASE_URL}/${name}:${operation}`;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      let accessToken: string;
      try {
        const token = await getAccessToken();
        if (typeof token.accessToken !== 'string' || !/^[\x21-\x7e]+$/u.test(token.accessToken)) {
          throw new GcpKmsAuthError('Cloud KMS access token is not usable');
        }
        accessToken = token.accessToken;
      } catch (error) {
        if (error instanceof GcpKmsAuthError) throw error;
        throw new GcpKmsAuthError('Cloud KMS access token is unavailable');
      }

      let response: Response;
      try {
        response = await fetchImpl(url, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch {
        if (attempt < maxAttempts) {
          await sleep(retryDelayMs(undefined, attempt, baseRetryDelayMs));
          continue;
        }
        throw new GcpKmsTransientError(`Cloud KMS ${operation} request did not complete`);
      }

      if (response.ok) return readJsonBody(response, operation);

      if (response.status === 401 || response.status === 403) {
        throw new GcpKmsAuthError(`Cloud KMS ${operation} was refused`, response.status);
      }

      if (response.status === 429 || response.status >= 500) {
        if (attempt < maxAttempts) {
          await sleep(retryDelayMs(response, attempt, baseRetryDelayMs));
          continue;
        }
        throw new GcpKmsTransientError(
          `Cloud KMS ${operation} is unavailable`,
          response.status
        );
      }

      throw new GcpKmsRejectedError(`Cloud KMS ${operation} rejected the request`, response.status);
    }

    throw new GcpKmsTransientError(`Cloud KMS ${operation} is unavailable`);
  }

  return { keyName, call };
}

async function importAesKey(
  dek: Uint8Array<ArrayBuffer>,
  usage: 'encrypt' | 'decrypt'
): Promise<webcrypto.CryptoKey> {
  return globalThis.crypto.subtle.importKey('raw', dek, { name: 'AES-GCM' }, false, [usage]);
}

async function sealPayload(
  dek: Uint8Array<ArrayBuffer>,
  iv: Uint8Array<ArrayBuffer>,
  aad: Uint8Array<ArrayBuffer>,
  plaintext: string
): Promise<{ ciphertext: string; tag: string }> {
  const key = await importAesKey(dek, 'encrypt');
  const sealed = new Uint8Array(
    await globalThis.crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: aad, tagLength: GCP_KMS_TAG_BYTES * 8 },
      key,
      new TextEncoder().encode(plaintext)
    )
  );
  const ciphertext = sealed.subarray(0, sealed.length - GCP_KMS_TAG_BYTES);
  const tag = sealed.subarray(sealed.length - GCP_KMS_TAG_BYTES);
  return {
    ciphertext: Buffer.from(ciphertext).toString('base64'),
    tag: Buffer.from(tag).toString('base64'),
  };
}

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

  let plaintext: Uint8Array;
  try {
    plaintext = new Uint8Array(
      await globalThis.crypto.subtle.decrypt(
        { name: 'AES-GCM', iv, additionalData: aad, tagLength: GCP_KMS_TAG_BYTES * 8 },
        key,
        sealed
      )
    );
  } catch {
    throw new GcpKmsIntegrityError();
  }
  return new TextDecoder().decode(plaintext);
}

type DekCache = {
  get(wrappedDek: string): Uint8Array<ArrayBuffer> | undefined;
  set(wrappedDek: string, dek: Uint8Array<ArrayBuffer>): void;
};

function createDekCache(options: GcpKmsDekCacheOptions): DekCache {
  const parsed = dekCacheOptionsSchema.safeParse(options);
  if (!parsed.success) {
    throw new GcpKmsConfigurationError(
      `Invalid DEK cache options: ${describeIssues(parsed.error)}`
    );
  }
  const { ttlMs, maxEntries } = parsed.data;
  const entries = new Map<string, { dek: Uint8Array<ArrayBuffer>; expiresAt: number }>();

  return {
    get(wrappedDek) {
      const entry = entries.get(wrappedDek);
      if (!entry) return undefined;
      if (entry.expiresAt <= Date.now()) {
        entries.delete(wrappedDek);
        return undefined;
      }
      // Refresh insertion order so the bound evicts the least recently used.
      entries.delete(wrappedDek);
      entries.set(wrappedDek, entry);
      return entry.dek;
    },
    set(wrappedDek, dek) {
      if (entries.size >= maxEntries) {
        const oldest = entries.keys().next();
        if (!oldest.done) entries.delete(oldest.value);
      }
      entries.set(wrappedDek, { dek: dek.slice(), expiresAt: Date.now() + ttlMs });
    },
  };
}

/**
 * Encrypt-only client. It holds no unwrap path, so an `apps/web` compromise can
 * write new credentials but cannot read existing rows through this object.
 */
export function createGcpKmsEncrypter(options: GcpKmsCommonOptions): GcpKmsEncrypter {
  const { keyName, call } = createKmsTransport(options);

  return Object.freeze({
    scheme: GCP_KMS_ENVELOPE_SCHEME,
    async encrypt(plaintext: string, aad: string): Promise<string> {
      if (typeof plaintext !== 'string') {
        throw new GcpKmsConfigurationError('Plaintext must be a string');
      }
      const boundAad = aadBytes(aad);
      const dek = globalThis.crypto.getRandomValues(new Uint8Array(DEK_BYTES));
      const iv = globalThis.crypto.getRandomValues(new Uint8Array(GCP_KMS_IV_BYTES));

      try {
        const sealed = await sealPayload(dek, iv, boundAad, plaintext);
        const response = await call('encrypt', keyName, {
          plaintext: Buffer.from(dek).toString('base64'),
          additionalAuthenticatedData: Buffer.from(boundAad).toString('base64'),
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

        return JSON.stringify({
          scheme: GCP_KMS_ENVELOPE_SCHEME,
          version: GCP_KMS_ENVELOPE_VERSION,
          kmsKeyVersionName: parsed.data.name,
          wrappedDek: parsed.data.ciphertext,
          iv: Buffer.from(iv).toString('base64'),
          tag: sealed.tag,
          ciphertext: sealed.ciphertext,
        } satisfies GcpKmsEnvelope);
      } finally {
        dek.fill(0);
      }
    },
  });
}

/**
 * Decrypt-only client. It holds no wrap path, so a Worker compromise can read
 * only the keys its service account may decrypt.
 */
export function createGcpKmsDecrypter(options: GcpKmsDecrypterOptions): GcpKmsDecrypter {
  const { keyName, call } = createKmsTransport(options);
  const cache = options.dekCache ? createDekCache(options.dekCache) : undefined;

  return Object.freeze({
    scheme: GCP_KMS_ENVELOPE_SCHEME,
    async decrypt(raw: string | GcpKmsEnvelope, aad: string): Promise<string> {
      const envelope = parseGcpKmsEnvelope(raw);
      const boundAad = aadBytes(aad);

      if (!envelope.kmsKeyVersionName.startsWith(`${keyName}/cryptoKeyVersions/`)) {
        throw new GcpKmsFormatError('Envelope was encrypted with a different Cloud KMS key');
      }

      const cachedDek = cache?.get(envelope.wrappedDek);
      let dek = cachedDek;
      if (!dek) {
        const response = await call('decrypt', envelope.kmsKeyVersionName, {
          ciphertext: envelope.wrappedDek,
          additionalAuthenticatedData: Buffer.from(boundAad).toString('base64'),
        });
        const parsed = decryptResponseSchema.safeParse(response);
        if (!parsed.success) {
          throw new GcpKmsFormatError(
            `Cloud KMS decrypt returned an unusable response: ${describeIssues(parsed.error)}`
          );
        }
        dek = base64Bytes(parsed.data.plaintext);
        if (dek.length !== DEK_BYTES) {
          throw new GcpKmsFormatError('Cloud KMS returned a DEK of the wrong length');
        }
        cache?.set(envelope.wrappedDek, dek);
      }

      try {
        return await openPayload(
          dek,
          base64Bytes(envelope.iv),
          boundAad,
          base64Bytes(envelope.ciphertext),
          base64Bytes(envelope.tag)
        );
      } finally {
        if (!cachedDek) dek.fill(0);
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
  if (envelope.algorithm === 'rsa-aes-256-gcm' && typeof envelope.encryptedDEK === 'string') {
    return true;
  }
  const ciphertext = asRecord(envelope.ciphertext);
  return (
    ciphertext !== undefined &&
    ciphertext.algorithm === 'rsa-aes-256-gcm' &&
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
