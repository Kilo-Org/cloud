import {
  createGcpKmsDecrypter,
  createGcpKmsEncrypter,
  GcpKmsError,
  GcpKmsIntegrityError,
  parseGcpKmsEnvelope,
  type GcpKmsDecrypter,
  type GcpKmsEncrypter,
  type GcpKmsEnvelope,
} from '@kilocode/encryption';

export const GIT_TOKEN_KMS_SCM_OAUTH_KEY_NAME =
  'projects/kilocode/locations/europe-west3/keyRings/kilo-envelopes/cryptoKeys/scm-oauth';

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
export function createGitTokenKmsDecrypter(env: KmsEnv): GcpKmsDecrypter | null {
  if (!env.KMS_GCP) return null;
  return createGcpKmsDecrypter({
    keyName: GIT_TOKEN_KMS_SCM_OAUTH_KEY_NAME,
    federatedBinding: env.KMS_GCP,
  });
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
    const decrypter = createGitTokenKmsDecrypter(env);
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
 * Neither failure is a reason to write RSA instead: a caller that reached this seal
 * fails the write and keeps the stored row unchanged.
 */
export type GitTokenKmsEncryptResult =
  | { status: 'sealed'; ciphertext: string }
  | { status: 'configuration_error' }
  | { status: 'temporarily_unavailable' };

type GitTokenKmsEncryptFailure = Exclude<GitTokenKmsEncryptResult, { status: 'sealed' }>;

/** Seals a refreshed credential under `scm-oauth`, bound to the reader's exact AAD. */
export async function encryptGitTokenKmsEnvelope(
  env: KmsEnv,
  plaintext: string,
  aad: string
): Promise<GitTokenKmsEncryptResult> {
  try {
    // Construction validates the binding; a malformed one is a configuration error.
    const encrypter = createGitTokenKmsEncrypter(env);
    if (!encrypter) return kmsEncryptFailure({ status: 'configuration_error' }, 'binding_missing');
    return { status: 'sealed', ciphertext: await encrypter.encrypt(plaintext, aad) };
  } catch (error) {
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
