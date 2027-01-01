import {
  aadBoundGcpKmsEnvelopeSchema,
  assertEncryptedEnvelope,
  classifyEnvelope,
  createGcpKmsDecrypter,
  createGcpKmsDekSingleFlight,
  createGcpKmsEncrypter,
  decryptDualEnvelope,
  decryptWithPrivateKey,
  EncryptionConfigurationError,
  EncryptionFormatError,
  GcpKmsConfigurationError,
  GcpKmsFormatError,
  KILO_KMS_KEY_NAMES,
  parseGcpKmsEnvelope,
  type EncryptedEnvelope,
  type GcpKmsDecrypter,
  type GcpKmsDekCache,
  type GcpKmsDekFlight,
  type GcpKmsDekSingleFlight,
} from '@kilocode/encryption';
import type { CloudAgentSecretSealer } from '@kilocode/cloud-agent-profile';
import { readLegacyBinding, SecretUnavailableError } from '@kilocode/secrets-client';
import type { Env } from './types.js';

export const CLOUD_AGENT_KMS_BYOC_KEY_NAME = KILO_KMS_KEY_NAMES['byoc-credentials'];
export const CLOUD_AGENT_KMS_ENV_KEY_NAME = KILO_KMS_KEY_NAMES['cloud-agent-env'];

export type CloudAgentKmsKey = 'byoc-credentials' | 'cloud-agent-env';

const KEY_NAMES: Record<CloudAgentKmsKey, string> = {
  'byoc-credentials': CLOUD_AGENT_KMS_BYOC_KEY_NAME,
  'cloud-agent-env': CLOUD_AGENT_KMS_ENV_KEY_NAME,
};

const DEFAULT_CLOUD_AGENT_KMS_DEK_CACHE_MAX_ENTRIES = 1000;
const DEFAULT_CLOUD_AGENT_KMS_DEK_CACHE_TTL_MS = 5 * 60 * 1000;

export type CloudAgentKmsDekCacheOptions = {
  maxEntries?: number;
  ttlMs?: number;
  /** Test seam; production uses the monotonic `performance.now()`. */
  now?: () => number;
};

export type CloudAgentKmsDekCache = {
  get(key: string): Uint8Array<ArrayBuffer> | undefined;
  set(key: string, dek: Uint8Array<ArrayBuffer>, scope?: string): void;
  runInFlight?(key: string, load: () => Promise<Uint8Array<ArrayBuffer>>): GcpKmsDekFlight;
  invalidateScope(scope: string): void;
  clear(): void;
};

const cloudAgentKmsDekCacheFlights = new WeakMap<CloudAgentKmsDekCache, GcpKmsDekSingleFlight>();

/**
 * Bounded per-isolate DEK cache. Expiry is lazy against a monotonic clock, so it
 * needs no timers and runs unchanged in Cloudflare Workers. Keys are cryptographic
 * identities supplied by the KMS decrypter; entries carry the key scope that
 * populated them so explicit invalidation clears them.
 *
 * Revocation window: a warm hit skips Cloud KMS entirely, so disabling or
 * destroying a CryptoKeyVersion, or revoking the Worker's decrypt permission,
 * takes effect in a given isolate only once the cached entry expires (at most
 * `ttlMs`, 5 minutes by default) or is evicted. Scoped invalidation clears
 * matching entries immediately; recycling the isolate or deploying new code
 * clears the whole cache.
 */
export function createCloudAgentKmsDekCache(
  options: CloudAgentKmsDekCacheOptions = {}
): CloudAgentKmsDekCache {
  const requestedMaxEntries = options.maxEntries ?? DEFAULT_CLOUD_AGENT_KMS_DEK_CACHE_MAX_ENTRIES;
  const maxEntries = Number.isFinite(requestedMaxEntries)
    ? Math.max(1, Math.floor(requestedMaxEntries))
    : 1;
  const requestedTtlMs = options.ttlMs ?? DEFAULT_CLOUD_AGENT_KMS_DEK_CACHE_TTL_MS;
  const ttlMs = Number.isFinite(requestedTtlMs) ? Math.max(0, requestedTtlMs) : 0;
  const now = options.now ?? (() => performance.now());
  const entries = new Map<
    string,
    { dek: Uint8Array<ArrayBuffer>; expiresAt: number; scope?: string }
  >();

  function drop(key: string): void {
    const entry = entries.get(key);
    if (!entry) return;
    entry.dek.fill(0);
    entries.delete(key);
  }

  function sweepExpired(current: number): void {
    for (const [key, entry] of entries) {
      if (entry.expiresAt <= current) drop(key);
    }
  }

  function setEntry(key: string, dek: Uint8Array<ArrayBuffer>, scope?: string): void {
    drop(key);
    const current = now();
    sweepExpired(current);
    while (entries.size >= maxEntries) {
      const oldest = entries.keys().next();
      if (oldest.done) break;
      drop(oldest.value);
    }
    entries.set(key, {
      dek: dek.slice(),
      expiresAt: current + ttlMs,
      ...(scope === undefined ? {} : { scope }),
    });
  }

  const singleFlight = createGcpKmsDekSingleFlight({ maxEntries, set: setEntry });

  const cache: CloudAgentKmsDekCache = {
    get(key) {
      const entry = entries.get(key);
      if (!entry) return undefined;
      if (entry.expiresAt <= now()) {
        drop(key);
        return undefined;
      }
      // Refresh recency without extending the insertion-based expiry.
      entries.delete(key);
      entries.set(key, entry);
      return entry.dek.slice();
    },
    set: setEntry,
    runInFlight(key, load) {
      return singleFlight.runInFlight(key, undefined, load);
    },
    invalidateScope(scope) {
      for (const [key, entry] of entries) {
        if (entry.scope === scope || entry.scope === undefined) drop(key);
      }
      singleFlight.invalidateScope(scope);
      singleFlight.invalidateScope(undefined);
    },
    clear() {
      for (const key of entries.keys()) drop(key);
      entries.clear();
      singleFlight.clear();
    },
  };
  cloudAgentKmsDekCacheFlights.set(cache, singleFlight);
  return cache;
}

const defaultCloudAgentKmsDekCache = createCloudAgentKmsDekCache();

/** Adapts the shared cache for one decrypter call, tagging populated entries with `scope`. */
export function cloudAgentKmsDekCacheStoreFor(scope: string): GcpKmsDekCache {
  const flights = cloudAgentKmsDekCacheFlights.get(defaultCloudAgentKmsDekCache);
  return {
    get: key => defaultCloudAgentKmsDekCache.get(key),
    set: (key, dek) => defaultCloudAgentKmsDekCache.set(key, dek, scope),
    ...(flights === undefined
      ? {}
      : {
          runInFlight: (key, load) => flights.runInFlight(key, scope, load),
        }),
  };
}

export function invalidateCloudAgentKmsDekCacheScope(scope: string): void {
  defaultCloudAgentKmsDekCache.invalidateScope(scope);
}

/** Operational kill switch for the per-isolate cache; tests also call it between cases. */
export function clearCloudAgentKmsDekCache(): void {
  defaultCloudAgentKmsDekCache.clear();
}

export type CloudAgentKmsDecryptOptions = {
  /** Shared per-isolate DEK cache; omitted uses the scoped per-isolate cache. */
  dekCacheStore?: GcpKmsDekCache;
};

/**
 * Decrypt-only. `kilo-kms-cloud-agent-next` decrypts under both keys.
 * Returns null where the production-only `KMS_GCP` binding is absent (dev, local).
 */
export function createCloudAgentKmsDecrypter(
  env: Pick<Env, 'KMS_GCP'>,
  key: CloudAgentKmsKey,
  options: CloudAgentKmsDecryptOptions = {}
): GcpKmsDecrypter | null {
  if (!env.KMS_GCP) return null;
  return createGcpKmsDecrypter({
    keyName: KEY_NAMES[key],
    federatedBinding: env.KMS_GCP,
    dekCacheStore: options.dekCacheStore ?? cloudAgentKmsDekCacheStoreFor(key),
  });
}

/**
 * The `/v1` writers' sealer for profile and environment secrets. `byoc-credentials` is
 * decrypt-only. Without `KMS_GCP`, the caller keeps the local RSA writer.
 */
export function createCloudAgentKmsSealer(
  env: Pick<Env, 'KMS_GCP'>
): CloudAgentSecretSealer | null {
  if (!env.KMS_GCP) return null;
  const encrypter = createGcpKmsEncrypter({
    keyName: CLOUD_AGENT_KMS_ENV_KEY_NAME,
    federatedBinding: env.KMS_GCP,
  });
  return {
    async seal(plaintext, aad) {
      return parseGcpKmsEnvelope(await encrypter.encrypt(plaintext, aad));
    },
  };
}

/**
 * The decrypter for one CryptoKey, created on first use. A KMS envelope read where the binding is
 * absent fails closed with a configuration error; it is never handed to the RSA path.
 */
function cloudAgentKmsDecrypt(
  env: Pick<Env, 'KMS_GCP'>,
  key: CloudAgentKmsKey
): Pick<GcpKmsDecrypter, 'decrypt'> {
  let decrypter: GcpKmsDecrypter | null | undefined;
  return {
    decrypt(envelope, aad) {
      if (decrypter === undefined) decrypter = createCloudAgentKmsDecrypter(env, key);
      if (decrypter === null) {
        throw new GcpKmsConfigurationError('The KMS_GCP binding is not configured');
      }
      return decrypter.decrypt(envelope, aad);
    },
  };
}

export type EnvelopeKeys = {
  kms: Pick<GcpKmsDecrypter, 'decrypt'>;
  /** Local and preview only. Production snapshots follow the same rules as fresh reads. */
  legacyPrivateKey?(): Promise<string | undefined>;
};

export function requiresCloudAgentKms(env: Pick<Env, 'KMS_GCP' | 'ENVIRONMENT'>): boolean {
  return Boolean(env.KMS_GCP) || env.ENVIRONMENT?.trim().toLowerCase() === 'production';
}

export function cloudAgentEnvelopeKeys(
  env: Pick<Env, 'KMS_GCP' | 'ENVIRONMENT' | 'AGENT_ENV_VARS_PRIVATE_KEY'>,
  key: CloudAgentKmsKey
): EnvelopeKeys {
  const kms = cloudAgentKmsDecrypt(env, key);
  if (requiresCloudAgentKms(env)) return { kms };
  let legacy: Promise<string | undefined> | undefined;
  return {
    kms,
    legacyPrivateKey: () =>
      (legacy ??= readLegacyBinding(env, 'AGENT_ENV_VARS_PRIVATE_KEY').catch(error => {
        if (error instanceof SecretUnavailableError && error.retryable) throw error;
        return undefined;
      })),
  };
}

async function requireLegacyPrivateKey(keys: EnvelopeKeys): Promise<string> {
  if (!keys.legacyPrivateKey) {
    throw new EncryptionFormatError('Legacy RSA envelopes are not supported with KMS_GCP');
  }
  const key = await keys.legacyPrivateKey();
  if (!key) {
    throw new EncryptionConfigurationError('Private key is required to decrypt encrypted secrets');
  }
  return key;
}

export function openByocEnvelope(
  value: unknown,
  keys: EnvelopeKeys,
  aad: string,
  legacy: (value: unknown, privateKey: string) => string
): Promise<string> {
  return decryptDualEnvelope(value, {
    aad,
    gcp: keys.kms,
    legacy: async envelope => legacy(envelope, await requireLegacyPrivateKey(keys)),
  });
}

export function hasLegacyRsaNetworkSecrets(secrets: Record<string, unknown> | undefined): boolean {
  if (!secrets) return false;
  return Object.values(secrets).some(
    entry =>
      typeof entry === 'object' &&
      entry !== null &&
      'envelope' in entry &&
      classifyEnvelope(entry.envelope) !== 'gcp-kms'
  );
}

export function hasLegacyRsaProfileEnvelope(
  profile:
    | {
        encryptedSecrets?: Record<string, unknown>;
        networkSecrets?: Record<string, unknown>;
        mcpServers?: Record<
          string,
          | { type: 'local'; environment?: Record<string, unknown> }
          | { type: 'remote'; headers?: Record<string, unknown> }
        >;
      }
    | undefined
): boolean {
  if (!profile) return false;
  for (const value of Object.values(profile.encryptedSecrets ?? {})) {
    if (classifyEnvelope(value) !== 'gcp-kms') return true;
  }
  if (hasLegacyRsaNetworkSecrets(profile.networkSecrets)) return true;
  for (const server of Object.values(profile.mcpServers ?? {})) {
    const record = server.type === 'local' ? server.environment : server.headers;
    for (const value of Object.values(record ?? {})) {
      if (typeof value !== 'string' && classifyEnvelope(value) !== 'gcp-kms') return true;
    }
  }
  return false;
}

export type LegacyEnvelopeDecrypt = (envelope: EncryptedEnvelope, privateKey: string) => string;

/**
 * Opens one secret a session, build or grant carries. A KMS envelope opens with its carried row
 * AAD. Only local readers can open a legacy RSA envelope, without AAD.
 */
export async function openStoredEnvelope(
  value: unknown,
  keys: EnvelopeKeys,
  legacy: LegacyEnvelopeDecrypt = decryptWithPrivateKey
): Promise<string> {
  switch (classifyEnvelope(value)) {
    case 'gcp-kms': {
      const parsed = aadBoundGcpKmsEnvelopeSchema.safeParse(value);
      if (!parsed.success) {
        throw new GcpKmsFormatError(
          'Invalid GCP KMS secret: expected an envelope with its row AAD'
        );
      }
      const { aad, ...envelope } = parsed.data;
      return keys.kms.decrypt(envelope, aad);
    }
    case 'legacy-rsa': {
      assertEncryptedEnvelope(value);
      return legacy(value, await requireLegacyPrivateKey(keys));
    }
    case 'unknown':
      throw new EncryptionFormatError('Invalid envelope: expected a legacy RSA or GCP KMS secret');
  }
}

/** At most this many secrets of one read open at a time, bounding Cloud KMS bursts. */
export const ENVELOPE_OPEN_CONCURRENCY = 8;

/**
 * Runs `work` for every item with at most `ENVELOPE_OPEN_CONCURRENCY` in flight. The first
 * failure stops new work and rejects once the running items settle.
 */
export async function forEachWithConcurrency<T>(
  items: readonly T[],
  work: (item: T) => Promise<void>
): Promise<void> {
  const pending = items[Symbol.iterator]();
  let failed = false;
  const run = async () => {
    for (let item = pending.next(); !item.done && !failed; item = pending.next()) {
      try {
        await work(item.value);
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  };
  const runners = Array.from({ length: Math.min(ENVELOPE_OPEN_CONCURRENCY, items.length) }, run);
  const results = await Promise.allSettled(runners);
  const rejected = results.find(result => result.status === 'rejected');
  if (rejected) throw rejected.reason;
}

/** Opens every secret of a record through the bounded pool. */
export async function openStoredSecrets(
  secrets: Record<string, unknown>,
  keys: EnvelopeKeys
): Promise<Record<string, string>> {
  const opened: Record<string, string> = {};
  await forEachWithConcurrency(Object.entries(secrets), async ([key, value]) => {
    opened[key] = await openStoredEnvelope(value, keys);
  });
  return opened;
}

/** Plaintext env vars with the opened secrets on top; a secret wins a shared key. */
export async function mergeEnvVarsWithStoredSecrets(
  envVars: Record<string, string> | undefined,
  secrets: Record<string, unknown> | undefined,
  keys: EnvelopeKeys
): Promise<Record<string, string>> {
  return {
    ...envVars,
    ...(secrets === undefined ? {} : await openStoredSecrets(secrets, keys)),
  };
}
