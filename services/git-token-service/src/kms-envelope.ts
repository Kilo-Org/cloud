import {
  createGcpKmsDecrypter,
  createGcpKmsDekCache,
  createGcpKmsEncrypter,
  GcpKmsError,
  GcpKmsIntegrityError,
  getGcpKmsDekCacheKey,
  invalidateGcpKmsDekCacheForAad,
  KILO_KMS_KEY_NAMES,
  parseGcpKmsEnvelope,
  type GcpKmsDecrypter,
  type GcpKmsDekCache,
  type GcpKmsEncrypter,
  type GcpKmsEnvelope,
  type PreparedGcpKmsSeal,
} from '@kilocode/encryption';

export const GIT_TOKEN_KMS_SCM_OAUTH_KEY_NAME = KILO_KMS_KEY_NAMES['scm-oauth'];

const GIT_TOKEN_KMS_DEK_CACHE_TTL_MS = 5 * 60 * 1000;
const GIT_TOKEN_KMS_DEK_CACHE_MAX_ENTRIES = 1024;

/** Per-isolate bounded DEK cache shared by KMS envelope reads. */
const gitTokenKmsDekCache = createGcpKmsDekCache({
  ttlMs: GIT_TOKEN_KMS_DEK_CACHE_TTL_MS,
  maxEntries: GIT_TOKEN_KMS_DEK_CACHE_MAX_ENTRIES,
});

type KmsEnv = Pick<CloudflareEnv, 'KMS_GCP'>;

/** Returns null where the production-only `KMS_GCP` binding is absent (dev, local). */
export function createGitTokenKmsEncrypter(env: KmsEnv): GcpKmsEncrypter | null {
  if (!env.KMS_GCP) return null;
  return createGcpKmsEncrypter({
    keyName: GIT_TOKEN_KMS_SCM_OAUTH_KEY_NAME,
    federatedBinding: env.KMS_GCP,
  });
}

/** Returns null where the production-only `KMS_GCP` binding is absent (dev, local). */
export function createGitTokenKmsDecrypter(
  env: KmsEnv,
  dekCacheStore?: GcpKmsDekCache
): GcpKmsDecrypter | null {
  if (!env.KMS_GCP) return null;
  return createGcpKmsDecrypter({
    keyName: GIT_TOKEN_KMS_SCM_OAUTH_KEY_NAME,
    federatedBinding: env.KMS_GCP,
    ...(dekCacheStore ? { dekCacheStore } : {}),
  });
}

/** Drops the cached DEK for one KMS envelope/AAD pair, if present. */
export async function invalidateGitTokenKmsEnvelopeDek(
  ciphertext: string,
  aad: string
): Promise<void> {
  let envelope: GcpKmsEnvelope;
  try {
    envelope = parseGcpKmsEnvelope(ciphertext);
  } catch {
    return;
  }
  try {
    gitTokenKmsDekCache.delete(await getGcpKmsDekCacheKey(envelope, aad));
  } catch {
    // A malformed AAD cannot have produced a cache entry.
  }
}

/** Drops every cached DEK bound to one AAD, regardless of ciphertext version. */
export async function invalidateGitTokenKmsEnvelopesForAad(aad: string): Promise<void> {
  try {
    await invalidateGcpKmsDekCacheForAad(gitTokenKmsDekCache, aad);
  } catch {
    // A malformed AAD cannot have produced a cache entry.
  }
}

/** Drops every cached DEK in this isolate. */
export function clearGitTokenKmsDekCache(): void {
  gitTokenKmsDekCache.clear();
}

/**
 * - `configuration_error`: the binding is absent, Cloud KMS refused the Worker's identity
 *   (401/403), answered with a redirect or another non-400 4xx (404 missing key), or the
 *   envelope names a different CryptoKey (the KMS counterpart of an RSA key-id mismatch).
 * - `temporarily_unavailable`: Cloud KMS stayed unavailable after the bounded retries, or
 *   its answer was unusable (bad JSON, oversized, wrong DEK length, CRC32C mismatch).
 * - `unreadable`: proof that this row cannot be read. `proof` says which:
 *   - `stored_envelope`: the stored value is not a well-formed KMS envelope, or its
 *     payload failed local AES-GCM authentication under the DEK Cloud KMS released.
 *   - `kms_rejected`: Cloud KMS answered 400 to the unwrap. That is an AAD mismatch (a
 *     moved row) but also any other INVALID_ARGUMENT or FAILED_PRECONDITION (a disabled
 *     key version); the transport keeps no body, so the two cannot be told apart.
 */
export type GitTokenKmsDecryptResult =
  | { status: 'available'; plaintext: string }
  | { status: 'configuration_error' }
  | { status: 'temporarily_unavailable' }
  | { status: 'unreadable'; proof: 'stored_envelope' | 'kms_rejected' };

type GitTokenKmsDecryptFailure = Exclude<GitTokenKmsDecryptResult, { status: 'available' }>;

/**
 * Opens a `gcp-kms` envelope on `scm-oauth`. Callers reach this only after
 * `classifyEnvelope` returned `gcp-kms`, so no failure here falls back to RSA.
 * The envelope shape and its CryptoKey are checked before any Cloud KMS call, so
 * every later format error comes from the Cloud KMS answer, never from the row.
 */
export async function decryptGitTokenKmsEnvelope(
  env: KmsEnv,
  ciphertext: string,
  aad: string
): Promise<GitTokenKmsDecryptResult> {
  let envelope: GcpKmsEnvelope;
  try {
    envelope = parseGcpKmsEnvelope(ciphertext);
  } catch {
    return kmsDecryptFailure({ status: 'unreadable', proof: 'stored_envelope' }, 'format');
  }
  const keyVersionPrefix = `${GIT_TOKEN_KMS_SCM_OAUTH_KEY_NAME}/cryptoKeyVersions/`;
  if (!envelope.kmsKeyVersionName.startsWith(keyVersionPrefix)) {
    return kmsDecryptFailure({ status: 'configuration_error' }, 'key_mismatch');
  }

  try {
    // Construction validates the binding; a malformed one is a configuration error.
    const decrypter = createGitTokenKmsDecrypter(env, gitTokenKmsDekCache);
    if (!decrypter) return kmsDecryptFailure({ status: 'configuration_error' }, 'binding_missing');
    return { status: 'available', plaintext: await decrypter.decrypt(envelope, aad) };
  } catch (error) {
    if (!(error instanceof GcpKmsError)) {
      return kmsDecryptFailure({ status: 'temporarily_unavailable' }, 'unexpected');
    }
    switch (error.kind) {
      case 'auth':
      case 'configuration':
        return kmsDecryptFailure({ status: 'configuration_error' }, error.kind);
      case 'transient':
      case 'format':
        return kmsDecryptFailure({ status: 'temporarily_unavailable' }, error.kind);
      case 'rejected':
        return error.status === 400
          ? kmsDecryptFailure({ status: 'unreadable', proof: 'kms_rejected' }, error.kind)
          : kmsDecryptFailure({ status: 'configuration_error' }, `${error.kind}_${error.status}`);
      case 'integrity':
        return error instanceof GcpKmsIntegrityError && error.reason === 'envelope_auth'
          ? kmsDecryptFailure({ status: 'unreadable', proof: 'stored_envelope' }, error.kind)
          : kmsDecryptFailure({ status: 'temporarily_unavailable' }, 'kms_crc32c');
    }
  }
}

/**
 * - `configuration_error`: the binding is absent or malformed, or Cloud KMS refused the
 *   Worker's identity or the request (any 4xx: a missing key, a disabled version).
 * - `temporarily_unavailable`: Cloud KMS stayed unavailable after the bounded retries, or
 *   its answer was unusable (bad JSON, wrong key, CRC32C mismatch).
 *
 * Neither failure is a reason to write RSA instead: the caller fails the write and
 * keeps the stored row unchanged.
 */
type GitTokenKmsEncryptFailure =
  | { status: 'configuration_error' }
  | { status: 'temporarily_unavailable' };

/**
 * DEKs wrapped by Cloud KMS ahead of a provider exchange, one per credential kind.
 * `seal` runs locally with no network call, so a refresh commits inside its
 * transaction without Cloud KMS I/O. Each kind seals once; `wipe` zeroes every
 * unused DEK and belongs in a `finally`.
 */
export type PreparedGitTokenKmsSeals<Kind extends string> = {
  seal: (kind: Kind, plaintext: string) => Promise<string>;
  wipe: () => void;
};

export type GitTokenKmsPrepareResult<Kind extends string> =
  | { status: 'prepared'; seals: PreparedGitTokenKmsSeals<Kind> }
  | GitTokenKmsEncryptFailure;

/**
 * Wraps one DEK per AAD (on `scm-oauth`, bound to the reader's exact AAD) before the
 * caller spends a single-use provider refresh token. Any failure wipes the DEKs
 * already wrapped; the caller then gives back its lease untouched.
 */
export async function prepareGitTokenKmsSeals<Kind extends string>(
  env: KmsEnv,
  aads: Readonly<Record<Kind, string>>
): Promise<GitTokenKmsPrepareResult<Kind>> {
  let created: GcpKmsEncrypter | null;
  try {
    // Construction validates the binding; a malformed one is a configuration error.
    created = createGitTokenKmsEncrypter(env);
  } catch (error) {
    return classifyKmsEncryptError(error);
  }
  if (!created) return kmsEncryptFailure({ status: 'configuration_error' }, 'binding_missing');
  const encrypter = created;

  // `Object.keys` loses the key type; every key came from `aads`, whose keys are `Kind`.
  const kinds = Object.keys(aads) as Kind[];
  const settled = await Promise.allSettled(kinds.map(kind => encrypter.prepareSeal(aads[kind])));
  const prepared = new Map<Kind, PreparedGcpKmsSeal>();
  let failure: unknown;
  settled.forEach((result, index) => {
    if (result.status === 'fulfilled') prepared.set(kinds[index], result.value);
    else failure ??= result.reason;
  });
  const wipe = () => {
    for (const seal of prepared.values()) seal.wipe();
  };
  if (prepared.size !== kinds.length) {
    wipe();
    return classifyKmsEncryptError(failure);
  }
  return {
    status: 'prepared',
    seals: {
      seal(kind, plaintext) {
        const seal = prepared.get(kind);
        if (!seal) throw new Error('No prepared seal for this credential kind');
        return seal.seal(plaintext);
      },
      wipe,
    },
  };
}

function classifyKmsEncryptError(error: unknown): GitTokenKmsEncryptFailure {
  if (!(error instanceof GcpKmsError)) {
    return kmsEncryptFailure({ status: 'temporarily_unavailable' }, 'unexpected');
  }
  switch (error.kind) {
    case 'auth':
    case 'configuration':
    case 'rejected':
      return kmsEncryptFailure({ status: 'configuration_error' }, error.kind);
    case 'transient':
    case 'format':
    case 'integrity':
      return kmsEncryptFailure({ status: 'temporarily_unavailable' }, error.kind);
  }
}

function kmsEncryptFailure<Failure extends GitTokenKmsEncryptFailure>(
  failure: Failure,
  kind: string
): Failure {
  // The kind only: a token, envelope, AAD, or provider message never reaches a log.
  console.warn(JSON.stringify({ logTag: 'git_token_kms_encrypt_failed', ...failure, kind }));
  return failure;
}

function kmsDecryptFailure<Failure extends GitTokenKmsDecryptFailure>(
  failure: Failure,
  kind: string
): Failure {
  // The kind only: an envelope, AAD, or provider message never reaches a log.
  console.warn(JSON.stringify({ logTag: 'git_token_kms_decrypt_failed', ...failure, kind }));
  return failure;
}
